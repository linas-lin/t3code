import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadTag } from "@t3tools/contracts/threadTags";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildThreadDetailExtensions,
  buildThreadMessageExtensions,
  buildThreadMessagesRecordFilter,
  buildThreadSummaryExtensions,
  MAX_THREAD_DETAIL_MESSAGES_LIMIT,
  parseThreadDetailQuery,
  sortMessagesByCursorOrder,
} from "./ctThreadFeedExtensions.ts";
import { PluginError } from "./pluginContract.ts";
import * as PluginHostCallbackHttp from "./pluginHostCallbackHttp.ts";
import * as PluginService from "./PluginService.ts";
import { PluginThreadSandboxStore } from "./pluginThreadSandbox.ts";

const NOW_ISO_STRING = "2026-12-22T10:00:00.000Z";
const NOW_ISO = DateTime.makeUnsafe(NOW_ISO_STRING);
const PROJECT_ID = ProjectId.make("proj-feed");

const PROJECT: Project = {
  id: PROJECT_ID,
  title: "Feed Project",
  workspaceRoot: "/tmp/feed-project",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: NOW_ISO_STRING,
  updatedAt: NOW_ISO_STRING,
  deletedAt: null,
};

function makeShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.1-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    branch: "main",
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make(id),
      relationshipToParent: null,
      sideChat: false,
      workflowStep: false,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdBy: "user",
    creationSource: "web",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
    settledOverride: null,
    settledAt: NOW_ISO,
    deletedAt: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

describe("ctThreadFeedExtensions unit helpers", () => {
  it("builds summary and detail extensions with run state, tags, visibility, and timestamps", () => {
    const visibleShell = makeShell("t-visible", {
      status: "running",
      activeRunId: RunId.make("run-live-1"),
      tags: [ThreadTag.make("ct:focus")],
      lastVisitedAt: DateTime.makeUnsafe("2026-12-22T10:05:00.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-22T10:03:00.000Z"),
      latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-12-22T10:04:00.000Z"),
    });

    expect(buildThreadSummaryExtensions(visibleShell)).toEqual({
      status: "working",
      isRunning: true,
      activeRunId: "run-live-1",
      tags: ["ct:focus"],
      visibility: "visible",
      lastVisitedAt: "2026-12-22T10:05:00.000Z",
      latestRunCompletedAt: "2026-12-22T10:03:00.000Z",
      latestUserAuthoredMessageAt: "2026-12-22T10:04:00.000Z",
    });

    expect(buildThreadDetailExtensions(visibleShell)).toEqual({
      tags: ["ct:focus"],
      visibility: "visible",
      lastVisitedAt: "2026-12-22T10:05:00.000Z",
      latestRunCompletedAt: "2026-12-22T10:03:00.000Z",
      latestUserAuthoredMessageAt: "2026-12-22T10:04:00.000Z",
    });

    const backgroundShell = makeShell("t-bg", {
      status: "completed",
      tags: [CT_BACKGROUND_THREAD_TAG, ThreadTag.make("ct:brain")],
      lastVisitedAt: null,
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-22T09:59:00.000Z"),
      latestUserAuthoredMessageAt: null,
    });

    expect(buildThreadSummaryExtensions(backgroundShell)).toEqual({
      status: "done",
      isRunning: false,
      activeRunId: null,
      tags: ["ct:background", "ct:brain"],
      visibility: "background",
      lastVisitedAt: null,
      latestRunCompletedAt: "2026-12-22T09:59:00.000Z",
      latestUserAuthoredMessageAt: null,
    });
  });

  it("parses afterMessageId and limit from URL or URLSearchParams and validates limit bounds", () => {
    expect(
      parseThreadDetailQuery(
        "http://127.0.0.1:3773/api/plugins/_host/threads/t-1?include=messages&afterMessageId=m-2&limit=50",
      ),
    ).toEqual({
      ok: true,
      afterMessageId: MessageId.make("m-2"),
      limit: 50,
    });

    expect(parseThreadDetailQuery(new URLSearchParams("limit=999"))).toEqual({
      ok: true,
      limit: MAX_THREAD_DETAIL_MESSAGES_LIMIT,
    });

    expect(parseThreadDetailQuery("?afterMessageId=   ")).toEqual({ ok: true });

    const badZero = parseThreadDetailQuery("?limit=0");
    expect(badZero.ok).toBe(false);

    const badFloat = parseThreadDetailQuery("?limit=2.5");
    expect(badFloat.ok).toBe(false);

    const badText = parseThreadDetailQuery("?limit=abc");
    expect(badText.ok).toBe(false);

    expect(buildThreadMessagesRecordFilter({ ok: true })).toBeUndefined();
    expect(
      buildThreadMessagesRecordFilter({
        ok: true,
        afterMessageId: MessageId.make("m-2"),
        limit: 10,
      }),
    ).toEqual({
      afterMessageId: MessageId.make("m-2"),
      messageLimit: 10,
    });
  });

  it("forwards message runId only when present", () => {
    expect(
      buildThreadMessageExtensions({ runId: RunId.make("run-42") } as Pick<
        OrchestrationV2ConversationMessage,
        "runId"
      >),
    ).toEqual({ runId: RunId.make("run-42") });
    expect(
      buildThreadMessageExtensions({ runId: null } as Pick<
        OrchestrationV2ConversationMessage,
        "runId"
      >),
    ).toEqual({});
  });
});

describe("ctThreadFeedExtensions HTTP + SQLite ProjectionStore integration", () => {
  it.live(
    "serves thread feed extensions on GET /threads and incremental afterMessageId + runId on GET /threads/:threadId",
    () => {
      const databaseLayer = SqlitePersistence.layerMemory;
      const projectionLayer = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(databaseLayer),
      );
      return Effect.scoped(
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

          const visibleThreadId = ThreadId.make("t-visible-sql");
          const backgroundThreadId = ThreadId.make("t-bg-sql");

          // Seed visible thread in real SQLite ProjectionStore
          yield* projectionStore.apply({
            id: EventId.make("evt:t-visible:create"),
            type: "thread.created",
            threadId: visibleThreadId,
            occurredAt: NOW_ISO,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: visibleThreadId,
              projectId: PROJECT_ID,
              title: "Visible User Thread",
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.1-codex",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: visibleThreadId,
              },
              forkedFrom: null,
              tags: [ThreadTag.make("ct:work")],
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: DateTime.makeUnsafe("2026-12-22T10:05:00.000Z"),
              deletedAt: null,
            },
          });

          // Seed messages including two with identical createdAt to verify tie-breaking by message_id
          const seededMessages: ReadonlyArray<{
            readonly id: string;
            readonly role: "user" | "assistant";
            readonly text: string;
            readonly runId: RunId | null;
            readonly createdAt: string;
          }> = [
            {
              id: "m-1",
              role: "user",
              text: "First question",
              runId: null,
              createdAt: "2026-12-22T10:01:00.000Z",
            },
            {
              id: "m-2",
              role: "assistant",
              text: "First answer",
              runId: RunId.make("run-1"),
              createdAt: "2026-12-22T10:02:00.000Z",
            },
            {
              id: "m-3",
              role: "user",
              text: "Follow up at same ms",
              runId: null,
              createdAt: "2026-12-22T10:02:00.000Z",
            },
            {
              id: "m-4",
              role: "assistant",
              text: "Second answer",
              runId: RunId.make("run-2"),
              createdAt: "2026-12-22T10:03:00.000Z",
            },
            {
              id: "m-5",
              role: "assistant",
              text: "Third answer",
              runId: RunId.make("run-2"),
              createdAt: "2026-12-22T10:04:00.000Z",
            },
          ];

          for (const [idx, msg] of seededMessages.entries()) {
            const ts = DateTime.makeUnsafe(msg.createdAt);
            yield* projectionStore.apply({
              id: EventId.make(`evt:msg:${idx}`),
              type: "message.updated",
              threadId: visibleThreadId,
              occurredAt: ts,
              payload: {
                id: MessageId.make(msg.id),
                threadId: visibleThreadId,
                runId: msg.runId,
                nodeId: null,
                role: msg.role,
                text: msg.text,
                attachments: [],
                streaming: false,
                createdBy: msg.role === "user" ? "user" : "agent",
                creationSource: "web",
                createdAt: ts,
                updatedAt: ts,
              },
            });
          }

          const visibleShell = makeShell(visibleThreadId, {
            title: "Visible User Thread",
            status: "running",
            activeRunId: RunId.make("run-2"),
            tags: [ThreadTag.make("ct:work")],
            lastVisitedAt: DateTime.makeUnsafe("2026-12-22T10:05:00.000Z"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-12-22T10:03:30.000Z"),
            latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-12-22T10:02:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-22T10:04:00.000Z"),
          });
          const backgroundShell = makeShell(backgroundThreadId, {
            title: "[Brain] Background Observer",
            status: "completed",
            activeRunId: null,
            tags: [CT_BACKGROUND_THREAD_TAG],
            lastVisitedAt: null,
            latestRunCompletedAt: DateTime.makeUnsafe("2026-12-22T10:01:30.000Z"),
            latestUserAuthoredMessageAt: null,
            updatedAt: DateTime.makeUnsafe("2026-12-22T10:01:30.000Z"),
          });

          const shells = new Map<string, OrchestrationV2ThreadShell>([
            [visibleThreadId, visibleShell],
            [backgroundThreadId, backgroundShell],
          ]);

          const mockPluginService: PluginService.PluginServiceShape = {
            list: () => Effect.succeed([]),
            inspect: () => Effect.die("unused"),
            install: () => Effect.die("unused"),
            installMany: () => Effect.die("unused"),
            setEnabled: () => Effect.die("unused"),
            update: () => Effect.die("unused"),
            reload: () => Effect.die("unused"),
            uninstall: () => Effect.die("unused"),
            readAsset: () => Effect.die("unused"),
            ensureBackendReady: () => Effect.die("unused"),
            resolveCapabilityBackend: () => Effect.succeed(null),
            detectWorkspace: () => Effect.die("unused"),
            bindWorkspace: () => Effect.die("unused"),
            unbindWorkspace: () => Effect.die("unused"),
            previewWorkspaceClone: () => Effect.die("unused"),
            cloneWorkspace: () => Effect.die("unused"),
            listEnabledMcpPlugins: () => Effect.succeed([]),
            callPluginMcpTool: () => Effect.die("unused"),
            hasEnabledTurnContextPlugins: () => Effect.succeed(false),
            collectTurnContexts: () => Effect.succeed([]),
            subscribe: () => () => {},
            verifyHostCallback: (pluginId, token) =>
              pluginId === "ct-personal" && token === "secret-tok"
                ? Effect.void
                : Effect.fail(
                    new PluginError({
                      code: "forbidden",
                      message: "Unauthorized",
                      status: 401,
                    }),
                  ),
          };

          const threadManagementLayer = Layer.succeed(
            ThreadManagementService.ThreadManagementService,
            {
              getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [...shells.values()],
                  archivedThreads: [],
                }),
              getThreadRecords: (
                threadId: ThreadId,
                fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>,
                filter?: ProjectionStore.ProjectionRecordFilter,
              ) => projectionStore.getThreadRecords(threadId, fields, filter),
            } as unknown as ThreadManagementService.ThreadManagementServiceShape,
          );

          const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
            snapshot: Effect.succeed({
              snapshotSequence: 1,
              projects: [PROJECT],
              updatedAt: NOW_ISO_STRING,
            }),
            getById: (id: ProjectId) =>
              Effect.succeed(id === PROJECT_ID ? Option.some(PROJECT) : Option.none()),
          } as unknown as (typeof ProjectService.ProjectService)["Service"]);

          const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([]),
          } as unknown as (typeof ProviderRegistry.ProviderRegistry)["Service"]);

          const threadLaunchLayer = Layer.succeed(
            ThreadLaunchService.ThreadLaunchService,
            {} as unknown as (typeof ThreadLaunchService.ThreadLaunchService)["Service"],
          );

          const serverSettingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
            getSettings: Effect.succeed({
              defaultModelSelection: null,
              projectSettingsOverrides: {},
              projectSettingsFolded: true,
            }),
          } as unknown as (typeof ServerSettings.ServerSettingsService)["Service"]);

          const appLayer = PluginHostCallbackHttp.layer.pipe(
            Layer.provide(Layer.succeed(PluginService.PluginService, mockPluginService)),
            Layer.provide(projectServiceLayer),
            Layer.provide(providerRegistryLayer),
            Layer.provide(threadLaunchLayer),
            Layer.provide(threadManagementLayer),
            Layer.provide(serverSettingsLayer),
            Layer.provide(PluginThreadSandboxStore.layerMemory()),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "ct-thread-feed-ext-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          const { handler } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(appLayer, { disableLogger: true })),
            ({ dispose }) => Effect.promise(() => dispose()),
          );

          const headers = {
            "x-ct-plugin-id": "ct-personal",
            "x-ct-plugin-token": "secret-tok",
          };

          yield* Effect.promise(async () => {
            // 1. GET /threads returns extended summary fields for both visible and background threads
            const listRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", { headers }),
            );
            expect(listRes.status).toBe(200);
            const listBody = (await listRes.json()) as {
              threads: Array<Record<string, unknown>>;
            };
            expect(listBody.threads).toHaveLength(2);
            expect(listBody.threads[0]).toMatchObject({
              threadId: visibleThreadId,
              status: "working",
              isRunning: true,
              activeRunId: "run-2",
              tags: ["ct:work"],
              visibility: "visible",
              lastVisitedAt: "2026-12-22T10:05:00.000Z",
              latestRunCompletedAt: "2026-12-22T10:03:30.000Z",
              latestUserAuthoredMessageAt: "2026-12-22T10:02:00.000Z",
            });
            expect(listBody.threads[1]).toMatchObject({
              threadId: backgroundThreadId,
              status: "done",
              isRunning: false,
              activeRunId: null,
              tags: ["ct:background"],
              visibility: "background",
              lastVisitedAt: null,
              latestRunCompletedAt: "2026-12-22T10:01:30.000Z",
              latestUserAuthoredMessageAt: null,
            });

            // 2. GET /threads/:id returns detail extensions alongside existing run state
            const detailRes = await handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}`, {
                headers,
              }),
            );
            expect(detailRes.status).toBe(200);
            const detailBody = (await detailRes.json()) as Record<string, unknown>;
            expect(detailBody).toMatchObject({
              threadId: visibleThreadId,
              status: "working",
              isRunning: true,
              activeRunId: "run-2",
              tags: ["ct:work"],
              visibility: "visible",
              lastVisitedAt: "2026-12-22T10:05:00.000Z",
              latestRunCompletedAt: "2026-12-22T10:03:30.000Z",
              latestUserAuthoredMessageAt: "2026-12-22T10:02:00.000Z",
            });
            expect("afterMessageIdMatched" in detailBody).toBe(false);

            // 3. GET /threads/:id?include=messages&afterMessageId=m-2 returns m-3 (same timestamp tie-break), m-4, m-5 with runId
            const afterM2Res = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}?include=messages&afterMessageId=m-2`,
                { headers },
              ),
            );
            expect(afterM2Res.status).toBe(200);
            const afterM2Body = (await afterM2Res.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string; runId?: string }>;
            };
            expect(afterM2Body.afterMessageIdMatched).toBe(true);
            expect(afterM2Body.messages.map((m) => m.id)).toEqual(["m-3", "m-4", "m-5"]);
            expect(afterM2Body.messages[0]?.runId).toBeUndefined();
            expect(afterM2Body.messages[1]?.runId).toBe("run-2");
            expect(afterM2Body.messages[2]?.runId).toBe("run-2");

            // 4. GET /threads/:id?include=messages&afterMessageId=m-2&limit=2 respects limit in ascending order
            const afterM2LimitedRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}?include=messages&afterMessageId=m-2&limit=2`,
                { headers },
              ),
            );
            expect(afterM2LimitedRes.status).toBe(200);
            const afterM2LimitedBody = (await afterM2LimitedRes.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string }>;
            };
            expect(afterM2LimitedBody.afterMessageIdMatched).toBe(true);
            expect(afterM2LimitedBody.messages.map((m) => m.id)).toEqual(["m-3", "m-4"]);

            // 5. Anchor at latest message returns empty list with afterMessageIdMatched=true
            const afterLastRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}?include=messages&afterMessageId=m-5`,
                { headers },
              ),
            );
            expect(afterLastRes.status).toBe(200);
            const afterLastBody = (await afterLastRes.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string }>;
            };
            expect(afterLastBody.afterMessageIdMatched).toBe(true);
            expect(afterLastBody.messages).toEqual([]);

            // 6. Missing anchor (e.g. pruned by /compact) falls back to full thread messages with afterMessageIdMatched=false
            const missingAnchorRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}?include=messages&afterMessageId=m-pruned`,
                { headers },
              ),
            );
            expect(missingAnchorRes.status).toBe(200);
            const missingAnchorBody = (await missingAnchorRes.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string; runId?: string }>;
            };
            expect(missingAnchorBody.afterMessageIdMatched).toBe(false);
            expect(missingAnchorBody.messages.map((m) => m.id)).toEqual([
              "m-1",
              "m-2",
              "m-3",
              "m-4",
              "m-5",
            ]);
            expect(missingAnchorBody.messages[1]?.runId).toBe("run-1");

            // 7. Invalid limit returns 400
            const invalidLimitRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${visibleThreadId}?include=messages&limit=0`,
                { headers },
              ),
            );
            expect(invalidLimitRes.status).toBe(400);
          });
        }),
      ).pipe(Effect.provide(projectionLayer));
    },
  );

  it.live(
    "preserves (created_at, message_id) cursor order on GET /threads/:threadId even when ProjectionStore pushes unitemized notification messages to the end",
    () => {
      const databaseLayer = SqlitePersistence.layerMemory;
      const projectionLayer = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(databaseLayer),
      );
      return Effect.scoped(
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("t-cursor-order-sql");
          const run1 = RunId.make("run-1");

          yield* projectionStore.apply({
            id: EventId.make("evt:cursor-order:create"),
            type: "thread.created",
            threadId,
            occurredAt: NOW_ISO,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: PROJECT_ID,
              title: "Cursor Order Thread",
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.1-codex",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              tags: [],
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

          const t1 = DateTime.makeUnsafe("2026-12-25T15:30:31.071Z");
          const tNotif = DateTime.makeUnsafe("2026-12-25T15:33:57.148Z");
          const tLatest = DateTime.makeUnsafe("2026-12-25T15:35:22.487Z");

          const userId = MessageId.make("m-user");
          const notifId = MessageId.make("message:thread:t-cursor-order-sql:ordinal:66:notif");
          const assistantId = MessageId.make("message:provider:antigravity:step-528");
          const sameMsUpperId = MessageId.make("m-Z");
          const sameMsLowerId = MessageId.make("m-a");
          const tSameMs = DateTime.makeUnsafe("2026-12-25T15:36:00.000Z");

          for (const [idx, item] of (
            [
              { id: userId, role: "user", text: "Run review", ts: t1 },
              {
                id: notifId,
                role: "user",
                text: "Delegated task completed",
                ts: tNotif,
              },
              { id: assistantId, role: "assistant", text: "Final reply", ts: tLatest },
              // Mixed-case same-ms IDs verify SQLite BINARY order ("m-Z" < "m-a") matches
              // sortMessagesByCursorOrder (whereas localeCompare would invert them).
              { id: sameMsLowerId, role: "assistant", text: "Same ms lower", ts: tSameMs },
              { id: sameMsUpperId, role: "assistant", text: "Same ms upper", ts: tSameMs },
            ] as const
          ).entries()) {
            yield* projectionStore.apply({
              id: EventId.make(`evt:cursor-order:msg:${idx}`),
              type: "message.updated",
              threadId,
              occurredAt: item.ts,
              payload: {
                id: item.id,
                threadId,
                runId: run1,
                nodeId: null,
                role: item.role,
                text: item.text,
                attachments: [],
                streaming: false,
                createdBy: item.role === "user" ? "user" : "agent",
                creationSource: "web",
                createdAt: item.ts,
                updatedAt: item.ts,
              },
            });
          }

          // Seed turn items ONLY for user_message & assistant_message (mirrors real delegatedCompletion
          // notifications whose turn item has type='notification' and is omitted from messageOrdinals).
          yield* projectionStore.apply({
            id: EventId.make("evt:cursor-order:ti:1"),
            type: "turn-item.updated",
            threadId,
            occurredAt: t1,
            payload: {
              id: TurnItemId.make("ti-user"),
              threadId,
              runId: run1,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: t1,
              completedAt: t1,
              updatedAt: t1,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              messageId: userId,
              inputIntent: "turn_start",
              text: "Run review",
              attachments: [],
            },
          });
          yield* projectionStore.apply({
            id: EventId.make("evt:cursor-order:ti:2"),
            type: "turn-item.updated",
            threadId,
            occurredAt: tLatest,
            payload: {
              id: TurnItemId.make("ti-assistant"),
              threadId,
              runId: run1,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: null,
              startedAt: tLatest,
              completedAt: tLatest,
              updatedAt: tLatest,
              type: "assistant_message",
              messageId: assistantId,
              text: "Final reply",
              streaming: false,
            },
          });

          // Confirm raw ProjectionStore reproduces the tail-push of the unitemized notification.
          const rawRecords = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
          expect(rawRecords.messages.map((m) => m.id)).toEqual([
            userId,
            assistantId,
            notifId,
            sameMsLowerId,
            sameMsUpperId,
          ]);

          // Confirm pure helper sorts by (createdAt, id) ascending with binary id tie-break.
          expect(
            sortMessagesByCursorOrder([
              { id: MessageId.make("m-b"), createdAt: t1 },
              { id: MessageId.make("m-a"), createdAt: t1 },
            ]).map((m) => m.id),
          ).toEqual([MessageId.make("m-a"), MessageId.make("m-b")]);

          const shell = makeShell(threadId, {
            title: "Cursor Order Thread",
            status: "completed",
            activeRunId: null,
            updatedAt: tLatest,
          });

          const mockPluginService: PluginService.PluginServiceShape = {
            list: () => Effect.succeed([]),
            inspect: () => Effect.die("unused"),
            install: () => Effect.die("unused"),
            installMany: () => Effect.die("unused"),
            setEnabled: () => Effect.die("unused"),
            update: () => Effect.die("unused"),
            reload: () => Effect.die("unused"),
            uninstall: () => Effect.die("unused"),
            readAsset: () => Effect.die("unused"),
            ensureBackendReady: () => Effect.die("unused"),
            resolveCapabilityBackend: () => Effect.succeed(null),
            detectWorkspace: () => Effect.die("unused"),
            bindWorkspace: () => Effect.die("unused"),
            unbindWorkspace: () => Effect.die("unused"),
            previewWorkspaceClone: () => Effect.die("unused"),
            cloneWorkspace: () => Effect.die("unused"),
            listEnabledMcpPlugins: () => Effect.succeed([]),
            callPluginMcpTool: () => Effect.die("unused"),
            hasEnabledTurnContextPlugins: () => Effect.succeed(false),
            collectTurnContexts: () => Effect.succeed([]),
            subscribe: () => () => {},
            verifyHostCallback: (pluginId, token) =>
              pluginId === "ct-personal" && token === "secret-tok"
                ? Effect.void
                : Effect.fail(
                    new PluginError({
                      code: "forbidden",
                      message: "Unauthorized",
                      status: 401,
                    }),
                  ),
          };

          const appLayer = PluginHostCallbackHttp.layer.pipe(
            Layer.provide(Layer.succeed(PluginService.PluginService, mockPluginService)),
            Layer.provide(
              Layer.succeed(ProjectService.ProjectService, {
                snapshot: Effect.succeed({
                  snapshotSequence: 1,
                  projects: [PROJECT],
                  updatedAt: NOW_ISO_STRING,
                }),
                getById: (id: ProjectId) =>
                  Effect.succeed(id === PROJECT_ID ? Option.some(PROJECT) : Option.none()),
              } as unknown as (typeof ProjectService.ProjectService)["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed([]),
              } as unknown as (typeof ProviderRegistry.ProviderRegistry)["Service"]),
            ),
            Layer.provide(
              Layer.succeed(
                ThreadLaunchService.ThreadLaunchService,
                {} as unknown as (typeof ThreadLaunchService.ThreadLaunchService)["Service"],
              ),
            ),
            Layer.provide(
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadShell: (tid: ThreadId) => Effect.succeed(tid === threadId ? shell : null),
                getShellSnapshot: () =>
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 1,
                    threads: [shell],
                    archivedThreads: [],
                  }),
                getThreadRecords: (
                  tid: ThreadId,
                  fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>,
                  filter?: ProjectionStore.ProjectionRecordFilter,
                ) => projectionStore.getThreadRecords(tid, fields, filter),
              } as unknown as ThreadManagementService.ThreadManagementServiceShape),
            ),
            Layer.provide(
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed({
                  defaultModelSelection: null,
                  projectSettingsOverrides: {},
                  projectSettingsFolded: true,
                }),
              } as unknown as (typeof ServerSettings.ServerSettingsService)["Service"]),
            ),
            Layer.provide(PluginThreadSandboxStore.layerMemory()),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "ct-thread-feed-cursor-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          const { handler } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(appLayer, { disableLogger: true })),
            ({ dispose }) => Effect.promise(() => dispose()),
          );

          const headers = {
            "x-ct-plugin-id": "ct-personal",
            "x-ct-plugin-token": "secret-tok",
          };

          yield* Effect.promise(async () => {
            // 1. Full read returns strict (created_at, message_id) cursor order:
            //    notifId sits before assistantId, and mixed-case same-ms IDs use codepoint order ("m-Z" < "m-a").
            const fullRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}?include=messages`,
                { headers },
              ),
            );
            expect(fullRes.status).toBe(200);
            const fullBody = (await fullRes.json()) as { messages: Array<{ id: string }> };
            expect(fullBody.messages.map((m) => m.id)).toEqual([
              userId,
              notifId,
              assistantId,
              sameMsUpperId,
              sameMsLowerId,
            ]);

            // 2. Paginated incremental reads (afterMessageId + limit=2) crossing the unitemized notification
            //    and mixed-case tie-break neither skip nor duplicate messages.
            const page1Res = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}?include=messages&afterMessageId=${encodeURIComponent(userId)}&limit=2`,
                { headers },
              ),
            );
            expect(page1Res.status).toBe(200);
            const page1Body = (await page1Res.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string }>;
            };
            expect(page1Body.afterMessageIdMatched).toBe(true);
            expect(page1Body.messages.map((m) => m.id)).toEqual([notifId, assistantId]);

            const page2Res = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}?include=messages&afterMessageId=${encodeURIComponent(page1Body.messages[1]!.id)}&limit=2`,
                { headers },
              ),
            );
            expect(page2Res.status).toBe(200);
            const page2Body = (await page2Res.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string }>;
            };
            expect(page2Body.afterMessageIdMatched).toBe(true);
            expect(page2Body.messages.map((m) => m.id)).toEqual([sameMsUpperId, sameMsLowerId]);

            // 3. Using the returned tail (sameMsLowerId) as next cursor returns 0 messages.
            const tailCursor = page2Body.messages[page2Body.messages.length - 1]!.id;
            const nextRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}?include=messages&afterMessageId=${encodeURIComponent(tailCursor)}`,
                { headers },
              ),
            );
            expect(nextRes.status).toBe(200);
            const nextBody = (await nextRes.json()) as {
              afterMessageIdMatched: boolean;
              messages: Array<{ id: string }>;
            };
            expect(nextBody.afterMessageIdMatched).toBe(true);
            expect(nextBody.messages).toEqual([]);
          });
        }),
      ).pipe(Effect.provide(projectionLayer));
    },
  );
});
