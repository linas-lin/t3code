import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  hasDeliveredPromptOnNativeThread,
  isEligibleTurnContextTurn,
  resolveTurnPluginContext,
  toTurnContextProjectSlug,
  type TurnContextEligibleMessageFields,
  type TurnContextHistoryMessage,
} from "./pluginTurnContext.ts";
import * as PluginService from "./PluginService.ts";

const TOP_LEVEL_LINEAGE: OrchestrationV2AppThreadLineage = {
  parentThreadId: null,
  rootThreadId: ThreadId.make("thread-1"),
  relationshipToParent: null,
  sideChat: false,
  workflowStep: false,
};

const SUBAGENT_LINEAGE: OrchestrationV2AppThreadLineage = {
  parentThreadId: ThreadId.make("thread-parent"),
  rootThreadId: ThreadId.make("thread-parent"),
  relationshipToParent: "subagent",
  sideChat: false,
  workflowStep: false,
};

function makeMessage(
  overrides: Partial<TurnContextHistoryMessage> = {},
): TurnContextHistoryMessage {
  return {
    id: MessageId.make("msg-user-1"),
    role: "user",
    text: "Help me review this PR",
    createdBy: "user",
    scheduledTaskId: undefined,
    senderThreadId: undefined,
    linkedSender: undefined,
    notification: undefined,
    delegatedCompletion: undefined,
    idleCompaction: undefined,
    workflowScript: undefined,
    ...overrides,
  };
}

describe("pluginTurnContext pure eligibility & resolution", () => {
  it("normalizes project slugs safely", () => {
    expect(toTurnContextProjectSlug("  CT Studio / Main  ")).toBe("ct-studio-main");
    expect(toTurnContextProjectSlug("///")).toBe("general");
  });

  it("allows direct top-level user turns and rejects ineligible turns", () => {
    const baseThread = {
      lineage: TOP_LEVEL_LINEAGE,
      delegatedFrom: undefined,
      workflowRun: undefined,
    };
    const userMsg = makeMessage();

    expect(
      isEligibleTurnContextTurn({
        thread: baseThread,
        providerMessage: userMsg,
        messages: [userMsg],
        slashCommand: false,
        manualResume: false,
      }),
    ).toBe(true);

    // Subagent thread -> ineligible
    expect(
      isEligibleTurnContextTurn({
        thread: { ...baseThread, lineage: SUBAGENT_LINEAGE },
        providerMessage: userMsg,
        messages: [userMsg],
        slashCommand: false,
        manualResume: false,
      }),
    ).toBe(false);

    // Delegated thread -> ineligible
    expect(
      isEligibleTurnContextTurn({
        thread: {
          ...baseThread,
          delegatedFrom: {
            environmentId: "env-1",
            threadId: ThreadId.make("parent-1"),
          } as never,
        },
        providerMessage: userMsg,
        messages: [userMsg],
        slashCommand: false,
        manualResume: false,
      }),
    ).toBe(false);

    // Slash command -> ineligible
    expect(
      isEligibleTurnContextTurn({
        thread: baseThread,
        providerMessage: userMsg,
        slashCommand: true,
        manualResume: false,
      }),
    ).toBe(false);

    // Compact -> ineligible
    expect(
      isEligibleTurnContextTurn({
        thread: baseThread,
        providerMessage: userMsg,
        slashCommand: false,
        compact: true,
        manualResume: false,
      }),
    ).toBe(false);

    // Manual resume without unsent message -> ineligible
    expect(
      isEligibleTurnContextTurn({
        thread: baseThread,
        providerMessage: userMsg,
        slashCommand: false,
        manualResume: true,
        unsentResumeMessage: undefined,
      }),
    ).toBe(false);

    // Automated external message prefix -> ineligible
    for (const id of [
      "plugin:ct-ops:msg:1",
      "plugin-proxy:ct-slack-relay:msg:2",
      "personal-heartbeat:msg:3",
    ]) {
      const extMsg: TurnContextEligibleMessageFields = makeMessage({ id: MessageId.make(id) });
      expect(
        isEligibleTurnContextTurn({
          thread: baseThread,
          providerMessage: extMsg,
          slashCommand: false,
          manualResume: false,
        }),
      ).toBe(false);
    }
  });

  it("detects when native thread already has a delivered eligible prompt", () => {
    const msg1 = makeMessage({ id: MessageId.make("m-1"), text: "First prompt" });
    const msgSlash = makeMessage({ id: MessageId.make("m-slash"), text: "/plan" });

    expect(
      hasDeliveredPromptOnNativeThread({
        acceptedAttempts: [{ runId: RunId.make("run-1"), nativeThreadId: "native-1" }],
        loadedNativeThreadId: "native-1",
        sameNativeThread: true,
        runs: [{ id: RunId.make("run-1"), ordinal: 1, userMessageId: msg1.id }],
        messages: [msg1],
        currentRunOrdinal: 2,
      }),
    ).toBe(true);

    // Slash-only prior turn does NOT count as delivered prompt
    expect(
      hasDeliveredPromptOnNativeThread({
        acceptedAttempts: [{ runId: RunId.make("run-1"), nativeThreadId: "native-1" }],
        loadedNativeThreadId: "native-1",
        sameNativeThread: true,
        runs: [{ id: RunId.make("run-1"), ordinal: 1, userMessageId: msgSlash.id }],
        messages: [msgSlash],
        currentRunOrdinal: 2,
        isSlashCommandMessage: (m) => m.text.startsWith("/"),
      }),
    ).toBe(false);
  });

  it.effect(
    "returns handled=false without plugin providers, handled=true with zero I/O on ineligible turns, and joins plugin contexts without falling back",
    () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        const userMessage = makeMessage();
        let projectLookupCalls = 0;
        let collectCalls: PluginService.PluginTurnContextRequest[] = [];

        const makeBaseInput = (
          pluginService: Option.Option<
            Pick<
              PluginService.PluginServiceShape,
              "hasEnabledTurnContextPlugins" | "collectTurnContexts"
            >
          >,
          overrides: Partial<Parameters<typeof resolveTurnPluginContext>[0]> = {},
        ) => ({
          pluginService,
          projects: {
            get: () => {
              projectLookupCalls += 1;
              return Effect.succeedSome({
                title: "CT Studio",
                workspaceRoot: "/workspace/ct-studio",
              });
            },
          },
          pathService,
          nowIso: "2026-12-06T12:00:00.000Z",
          projection: {
            thread: {
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("proj-1"),
              lineage: TOP_LEVEL_LINEAGE,
              delegatedFrom: undefined,
              workflowRun: undefined,
            },
            runs: [],
            messages: [userMessage],
          },
          acceptedAttempts: [],
          loadedNativeThreadId: null,
          sameNativeThread: false,
          currentRunOrdinal: 1,
          providerMessage: { ...userMessage, attachments: [] },
          slashCommand: false,
          manualResume: false,
          ...overrides,
        });

        // 1. PluginService absent -> handled=false, zero I/O
        const noService = yield* resolveTurnPluginContext(makeBaseInput(Option.none()));
        expect(noService).toEqual({ handled: false, context: "" });
        expect(projectLookupCalls).toBe(0);

        // 2. No enabled turnContext plugins -> handled=false, zero I/O
        const noProviders = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: () => Effect.succeed(false),
              collectTurnContexts: (req) => {
                collectCalls.push(req);
                return Effect.succeed(["should-not-run"]);
              },
            }),
          ),
        );
        expect(noProviders).toEqual({ handled: false, context: "" });
        expect(projectLookupCalls).toBe(0);
        expect(collectCalls).toHaveLength(0);

        // 3. Enabled plugin, ineligible turn (slashCommand=true) -> handled=true, empty, zero I/O
        const ineligible = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: () => Effect.succeed(true),
              collectTurnContexts: (req) => {
                collectCalls.push(req);
                return Effect.succeed(["should-not-run"]);
              },
            }),
            { slashCommand: true },
          ),
        );
        expect(ineligible).toEqual({ handled: true, context: "" });
        expect(projectLookupCalls).toBe(0);
        expect(collectCalls).toHaveLength(0);

        // 4. Enabled plugin, eligible turn -> collects & joins with "\n\n"
        const eligible = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: () => Effect.succeed(true),
              collectTurnContexts: (req) => {
                collectCalls.push(req);
                return Effect.succeed(["  <ctx_a>Alpha</ctx_a>  ", "", "<ctx_b>Beta</ctx_b>"]);
              },
            }),
          ),
        );
        expect(eligible).toEqual({
          handled: true,
          context: "<ctx_a>Alpha</ctx_a>\n\n<ctx_b>Beta</ctx_b>",
        });
        expect(projectLookupCalls).toBe(1);
        expect(collectCalls).toEqual([
          {
            threadId: "thread-1",
            projectId: "proj-1",
            projectTitle: "CT Studio",
            projectSlug: "ct-studio",
            workspaceRoot: "/workspace/ct-studio",
            userMessage: "Help me review this PR",
            nowIso: "2026-12-06T12:00:00.000Z",
          },
        ]);

        // 5. Enabled plugin returns empty -> handled=true, context="" (no legacy fallback!)
        const emptyResult = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: () => Effect.succeed(true),
              collectTurnContexts: () => Effect.succeed([]),
            }),
          ),
        );
        expect(emptyResult).toEqual({ handled: true, context: "" });

        // 6. Follow-up turn without any follow-up opted-in plugin -> handled=true, zero project lookup/HTTP
        const followUpOverrides: Partial<Parameters<typeof resolveTurnPluginContext>[0]> = {
          projection: {
            thread: {
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("proj-1"),
              lineage: TOP_LEVEL_LINEAGE,
              delegatedFrom: undefined,
              workflowRun: undefined,
            },
            runs: [{ id: RunId.make("run-1"), ordinal: 1, userMessageId: userMessage.id }],
            messages: [userMessage],
          },
          acceptedAttempts: [{ runId: RunId.make("run-1"), nativeThreadId: "native-1" }],
          loadedNativeThreadId: "native-1",
          sameNativeThread: true,
          currentRunOrdinal: 2,
        };
        const projectLookupsBeforeFollowUp = projectLookupCalls;
        const collectCallsBeforeFollowUp = collectCalls.length;
        const followUpSkipped = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: (opts) => Effect.succeed(opts?.followUpOnly !== true),
              collectTurnContexts: (req) => {
                collectCalls.push(req);
                return Effect.succeed(["should-not-run"]);
              },
            }),
            followUpOverrides,
          ),
        );
        expect(followUpSkipped).toEqual({ handled: true, context: "" });
        expect(projectLookupCalls).toBe(projectLookupsBeforeFollowUp);
        expect(collectCalls).toHaveLength(collectCallsBeforeFollowUp);

        // 7. Follow-up turn with opted-in plugin -> collects with isFollowUpTurn=true
        const followUpCollected = yield* resolveTurnPluginContext(
          makeBaseInput(
            Option.some({
              hasEnabledTurnContextPlugins: () => Effect.succeed(true),
              collectTurnContexts: (req) => {
                collectCalls.push(req);
                return Effect.succeed(["<delta>Turn 2 lesson</delta>"]);
              },
            }),
            followUpOverrides,
          ),
        );
        expect(followUpCollected).toEqual({
          handled: true,
          context: "<delta>Turn 2 lesson</delta>",
        });
        expect(collectCalls.at(-1)?.isFollowUpTurn).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("PluginService.collectTurnContexts live backend integration", () => {
  it.live(
    "collects contexts concurrently in plugin order, enforces per-plugin timeout, and silently skips failing/invalid plugins",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const pluginService = yield* PluginService.PluginService;

          expect(yield* pluginService.hasEnabledTurnContextPlugins()).toBe(false);
          expect(
            yield* pluginService.collectTurnContexts({
              threadId: "t-0",
              projectId: "p-0",
              projectTitle: "Demo",
              projectSlug: "demo",
              workspaceRoot: "/tmp/demo",
              userMessage: "hi",
              nowIso: "2026-12-06T12:00:00.000Z",
            }),
          ).toEqual([]);

          const root = yield* fs.makeTempDirectoryScoped({ prefix: "turn-ctx-plugins-" });

          const installLocalBackendPlugin = (
            id: string,
            turnContextPath: string,
            timeoutMs: number | undefined,
            handlerBody: string,
            includeFollowUpTurns?: boolean,
          ) =>
            Effect.gen(function* () {
              const dir = pathApi.join(root, id);
              yield* fs.makeDirectory(dir, { recursive: true });
              yield* fs.writeFileString(
                pathApi.join(dir, "ct-plugin.json"),
                JSON.stringify(
                  {
                    id,
                    name: id,
                    version: "1.0.0",
                    apiVersion: 1,
                    permissions: ["backend", "threads"],
                    backend: {
                      activation: "startup",
                      command: [process.execPath, "server.mjs"],
                      healthcheck: "/api/health",
                    },
                    contributes: {
                      turnContext: {
                        path: turnContextPath,
                        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                        ...(includeFollowUpTurns !== undefined ? { includeFollowUpTurns } : {}),
                      },
                    },
                  },
                  null,
                  2,
                ),
              );
              yield* fs.writeFileString(
                pathApi.join(dir, "server.mjs"),
                [
                  'import http from "node:http";',
                  "const expectedToken = process.env.CT_PLUGIN_TOKEN;",
                  "const server = http.createServer((req, res) => {",
                  '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
                  `  if (req.url === ${JSON.stringify(turnContextPath)} && req.method === "POST") {`,
                  '    if (req.headers["x-ct-plugin-token"] !== expectedToken) {',
                  '      res.writeHead(401, { "content-type": "application/json" });',
                  '      res.end(JSON.stringify({ error: "unauthorized" }));',
                  "      return;",
                  "    }",
                  "    const chunks = [];",
                  '    req.on("data", (c) => chunks.push(c));',
                  '    req.on("end", () => {',
                  '      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
                  handlerBody,
                  "    });",
                  "    return;",
                  "  }",
                  "  res.writeHead(404); res.end();",
                  "});",
                  'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
                ].join("\n"),
              );
              yield* pluginService.install({ source: "local", path: dir });
              yield* pluginService.ensureBackendReady(id);
            });

          yield* installLocalBackendPlugin(
            "ctx-alpha",
            "/api/turn-context",
            1500,
            'res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ context: `  [alpha:${payload.projectSlug}:${payload.userMessage}]  ` }));',
          );
          yield* installLocalBackendPlugin(
            "ctx-slow",
            "/api/turn-context",
            120,
            'setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ context: "too-late" })); }, 600);',
          );
          yield* installLocalBackendPlugin(
            "ctx-broken",
            "/api/turn-context",
            1500,
            'res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "boom" }));',
          );
          yield* installLocalBackendPlugin(
            "ctx-beta",
            "/api/turn-context",
            1500,
            'res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ context: payload.isFollowUpTurn ? `[beta-followup:${payload.userMessage}]` : "[beta]" }));',
            true,
          );

          expect(yield* pluginService.hasEnabledTurnContextPlugins()).toBe(true);
          expect(yield* pluginService.hasEnabledTurnContextPlugins({ followUpOnly: true })).toBe(
            true,
          );

          const contexts = yield* pluginService.collectTurnContexts({
            threadId: "thread-live-1",
            projectId: "proj-live-1",
            projectTitle: "My Repo",
            projectSlug: "my-repo",
            workspaceRoot: "/tmp/my-repo",
            userMessage: "hello",
            nowIso: "2026-12-06T12:00:00.000Z",
          });

          expect(contexts).toEqual(["[alpha:my-repo:hello]", "[beta]"]);

          // Follow-up turn only invokes plugins declaring includeFollowUpTurns: true
          const followUpContexts = yield* pluginService.collectTurnContexts({
            threadId: "thread-live-1",
            projectId: "proj-live-1",
            projectTitle: "My Repo",
            projectSlug: "my-repo",
            workspaceRoot: "/tmp/my-repo",
            userMessage: "second-topic",
            nowIso: "2026-12-06T12:01:00.000Z",
            isFollowUpTurn: true,
          });
          expect(followUpContexts).toEqual(["[beta-followup:second-topic]"]);

          // Disabling alpha excludes it from subsequent collection
          yield* pluginService.setEnabled("ctx-alpha", false);
          const afterDisable = yield* pluginService.collectTurnContexts({
            threadId: "thread-live-1",
            projectId: "proj-live-1",
            projectTitle: "My Repo",
            projectSlug: "my-repo",
            workspaceRoot: "/tmp/my-repo",
            userMessage: "hello",
            nowIso: "2026-12-06T12:00:00.000Z",
          });
          expect(afterDisable).toEqual(["[beta]"]);

          // Disabling beta leaves no follow-up opted-in plugin
          yield* pluginService.setEnabled("ctx-beta", false);
          expect(yield* pluginService.hasEnabledTurnContextPlugins({ followUpOnly: true })).toBe(
            false,
          );
        }),
      ).pipe(
        Effect.provide(
          (() => {
            const base = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              FetchHttpClient.layer,
              NetService.layer,
              ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
            );
            const configLayer = ServerConfig.layerTest(process.cwd(), {
              prefix: "plugin-turn-ctx-live-",
            }).pipe(Layer.provide(NodeServices.layer));
            const pluginLayer = PluginService.PluginService.layer.pipe(
              Layer.provide(configLayer),
              Layer.provide(base),
            );
            return Layer.mergeAll(base, configLayer, pluginLayer);
          })(),
        ),
      ),
  );
});
