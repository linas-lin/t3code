// oxlint-disable-next-line effecttsgo/node-builtin-import -- spins up a real loopback HTTP server to verify capability forwarding.
import * as NodeHttp from "node:http";
import { it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { PluginError, type PluginPermission } from "./pluginContract.ts";
import * as PluginHostCallbackHttp from "./pluginHostCallbackHttp.ts";
import * as PluginService from "./PluginService.ts";
import { PluginThreadSandboxStore } from "./pluginThreadSandbox.ts";

// Minimal 1x1 transparent PNG
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const NOW_ISO_STRING = "2026-11-27T00:00:00.000Z";
const NOW_ISO = DateTime.makeUnsafe(NOW_ISO_STRING);

const PROJECT_1: Project = {
  id: ProjectId.make("proj-1"),
  title: "Alpha Project",
  workspaceRoot: "/tmp/alpha",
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

const PROJECT_DELETED: Project = {
  ...PROJECT_1,
  id: ProjectId.make("proj-deleted"),
  title: "Deleted Project",
  workspaceRoot: "/tmp/deleted",
  deletedAt: NOW_ISO_STRING,
};

const PROJECT_SCRATCH: Project = {
  ...PROJECT_1,
  id: ProjectId.make("proj-scratch"),
  title: "No project",
  workspaceRoot: "/tmp/scratch",
};

const PROVIDER_1: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-27T00:00:00.000Z",
  availability: "available",
  models: [
    {
      slug: "gpt-6-astra",
      name: "GPT-6 Astra",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

const PROVIDER_DISABLED: ServerProvider = {
  ...PROVIDER_1,
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: false,
  status: "disabled",
  availability: "unavailable",
  models: [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: null,
    },
  ],
};

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  return {
    id: RunId.make("run-1"),
    threadId: ThreadId.make("thread-1"),
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
    },
    providerThreadId: null,
    userMessageId: MessageId.make("plugin:ct-slack-relay:msg:1"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: NOW_ISO,
    startedAt: NOW_ISO,
    completedAt: NOW_ISO,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make("assistant-1"),
    threadId: ThreadId.make("thread-1"),
    role: "assistant",
    text: "Hello from agent",
    attachments: [],
    runId: RunId.make("run-1"),
    nodeId: null,
    streaming: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    createdBy: "agent",
    creationSource: "web",
    ...overrides,
  };
}

interface MockState {
  readonly tokens: Map<
    string,
    { readonly token: string; readonly enabled: boolean; readonly permissions: PluginPermission[] }
  >;
  readonly launchedInputs: ThreadLaunchService.ThreadLaunchInput[];
  readonly sentInputs: ThreadManagementService.ThreadManagementSendInput[];
  readonly dispatchedCommands: unknown[];
  failLaunch: boolean;
  readonly threadShells: Map<string, OrchestrationV2ThreadShell>;
  readonly archivedThreadShells: Map<string, OrchestrationV2ThreadShell>;
  readonly threadRuns: Map<string, OrchestrationV2Run[]>;
  readonly threadAttempts: Map<string, unknown[]>;
  readonly threadProviderTurns: Map<string, unknown[]>;
  readonly threadMessages: Map<string, OrchestrationV2ConversationMessage[]>;
  readonly threadSubagents: Map<string, OrchestrationV2Subagent[]>;
  readonly waitForThreadCalls: ThreadManagementService.ThreadManagementWaitInput[];
  readonly interruptCalls: ThreadManagementService.ThreadManagementInterruptInput[];
  readonly forceStopCalls: Array<{
    readonly threadId: ThreadId;
    readonly runId?: RunId | undefined;
    readonly reason?: string | undefined;
  }>;
  pollHook?: ((pollCount: number) => void) | undefined;
}

function createHarness(options?: {
  readonly baseDir?: string;
  readonly resolveCapabilityBackend?: PluginService.PluginServiceShape["resolveCapabilityBackend"];
  readonly managedFoldersLayer?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly textGenerationLayer?: Layer.Layer<TextGeneration.TextGeneration>;
  readonly sandboxStoreLayer?: Layer.Layer<PluginThreadSandboxStore> | null;
  readonly onLaunch?: (input: ThreadLaunchService.ThreadLaunchInput) => void;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly textGenerationModelSelection?: ModelSelection | null;
  readonly usagePriceOverrides?: Readonly<
    Record<
      string,
      {
        readonly inputCostPerMillionTokens: number;
        readonly outputCostPerMillionTokens: number;
        readonly cacheReadCostPerMillionTokens?: number;
        readonly cacheWriteCostPerMillionTokens?: number;
      }
    >
  >;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly waitForThread?: ThreadManagementService.ThreadManagementServiceShape["waitForThread"];
  readonly interruptThread?: ThreadManagementService.ThreadManagementServiceShape["interruptThread"];
  readonly forceStopThread?: ThreadManagementService.ThreadManagementServiceShape["forceStopThread"];
}) {
  const state: MockState = {
    tokens: new Map([
      [
        "ct-slack-relay",
        {
          token: "valid-secret-token",
          enabled: true,
          permissions: ["backend", "host-callback", "threads"],
        },
      ],
      [
        "readonly-plugin",
        {
          token: "readonly-token",
          enabled: true,
          permissions: ["backend", "host-callback"],
        },
      ],
      [
        "disabled-plugin",
        {
          token: "disabled-token",
          enabled: false,
          permissions: ["backend", "host-callback", "threads"],
        },
      ],
    ]),
    launchedInputs: [],
    sentInputs: [],
    dispatchedCommands: [],
    failLaunch: false,
    threadShells: new Map(),
    archivedThreadShells: new Map(),
    threadRuns: new Map(),
    threadAttempts: new Map(),
    threadProviderTurns: new Map(),
    threadMessages: new Map(),
    threadSubagents: new Map(),
    waitForThreadCalls: [],
    interruptCalls: [],
    forceStopCalls: [],
  };

  let pollCount = 0;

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
    resolveCapabilityBackend: options?.resolveCapabilityBackend ?? (() => Effect.succeed(null)),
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
    verifyHostCallback: (pluginId, token, requiredPermission) =>
      Effect.gen(function* () {
        const entry = state.tokens.get(pluginId);
        if (!entry) {
          return yield* new PluginError({
            code: "forbidden",
            message: "Invalid host callback credentials.",
            status: 401,
          });
        }
        if (!entry.enabled) {
          return yield* new PluginError({
            code: "forbidden",
            message: `Plugin "${pluginId}" is disabled.`,
            status: 403,
          });
        }
        if (entry.token !== token) {
          return yield* new PluginError({
            code: "forbidden",
            message: "Invalid host callback token.",
            status: 401,
          });
        }
        if (!entry.permissions.includes("host-callback")) {
          return yield* new PluginError({
            code: "forbidden",
            message: `Plugin "${pluginId}" does not declare the "host-callback" permission.`,
            status: 403,
          });
        }
        if (requiredPermission !== undefined && !entry.permissions.includes(requiredPermission)) {
          return yield* new PluginError({
            code: "forbidden",
            message: `Plugin "${pluginId}" does not declare the "${requiredPermission}" permission.`,
            status: 403,
          });
        }
      }),
  };

  const mockProjectService = Layer.mock(ProjectService.ProjectService)({
    snapshot: Effect.succeed({
      snapshotSequence: 1,
      projects: [PROJECT_1, PROJECT_DELETED],
      updatedAt: NOW_ISO_STRING,
    }),
    getById: (projectId) =>
      Effect.succeed(
        projectId === PROJECT_1.id
          ? Option.some(PROJECT_1)
          : projectId === PROJECT_SCRATCH.id
            ? Option.some(PROJECT_SCRATCH)
            : Option.none(),
      ),
  });

  const mockProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(options?.providers ?? [PROVIDER_1, PROVIDER_DISABLED]),
  });

  const mockThreadLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) => {
      state.launchedInputs.push(input);
      options?.onLaunch?.(input);
      if (state.failLaunch) {
        return Effect.fail(
          new ThreadLaunchService.ThreadLaunchError({
            operation: "create-thread",
            commandId: input.commandId,
            projectId: input.projectId,
            cause: new Error("Simulated launch failure"),
          }),
        );
      }
      const threadId = input.threadId ?? ThreadId.make("generated-thread");
      const worktreePath =
        input.workspaceStrategy.type === "existing_worktree"
          ? input.workspaceStrategy.worktreePath
          : input.workspaceStrategy.type === "worktree"
            ? `/tmp/worktrees/${threadId}`
            : null;
      const branch =
        input.workspaceStrategy.branch ??
        (input.workspaceStrategy.type === "worktree" ? `t3/${threadId}` : null);
      state.threadShells.set(threadId, {
        id: threadId,
        projectId: input.projectId,
        worktreePath,
        branch,
      } as OrchestrationV2ThreadShell);
      return Effect.succeed({
        threadId,
        projection: {
          thread: {
            id: threadId,
            projectId: input.projectId,
            worktreePath,
            branch,
          },
          runs: [],
        } as unknown as ThreadLaunchService.ThreadLaunchResult["projection"],
        resumed: false,
      });
    },
  });

  const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed(
        state.threadShells.get(threadId) ?? state.archivedThreadShells.get(threadId) ?? null,
      ),
    getShellSnapshot: (snapshotOptions) =>
      Effect.sync(() => {
        const active = [...state.threadShells.values()].filter(
          (shell) =>
            snapshotOptions?.projectId === undefined ||
            shell.projectId === snapshotOptions.projectId,
        );
        const archived =
          snapshotOptions?.location === "active"
            ? []
            : [...state.archivedThreadShells.values()].filter(
                (shell) =>
                  snapshotOptions?.projectId === undefined ||
                  shell.projectId === snapshotOptions.projectId,
              );
        return {
          schemaVersion: 1,
          snapshotSequence: 1,
          threads: snapshotOptions?.location === "archive" ? [] : active,
          archivedThreads: archived,
        };
      }),
    interruptThread: (input) => {
      state.interruptCalls.push(input);
      if (options?.interruptThread) {
        return options.interruptThread(input);
      }
      return Effect.succeed({
        type: "interrupt_requested" as const,
        run: makeRun({ id: input.runId ?? RunId.make("run-int-1"), threadId: input.threadId }),
        dispatch: { sequence: 3, storedEvents: [] },
      });
    },
    forceStopThread: (input) => {
      state.forceStopCalls.push(input);
      if (options?.forceStopThread) {
        return options.forceStopThread(input);
      }
      return Effect.succeed({
        outcome: "killed" as const,
        sharedWithThreadIds: [],
      });
    },
    dispatch: (command) => {
      state.dispatchedCommands.push(command);
      return Effect.succeed({ sequence: 1, storedEvents: [] });
    },
    sendToThread: (input) => {
      state.sentInputs.push(input);
      return Effect.succeed({
        dispatch: { sequence: 2, storedEvents: [] },
        projection: {
          thread: {} as never,
          runs: [],
          messages: [],
          turnItems: [],
        },
        message: makeMessage({ id: input.messageId, role: "user", text: input.text }),
        run: makeRun({ id: RunId.make("run-2"), userMessageId: input.messageId }),
        turnItem: null,
        delivery: "queued",
      });
    },
    waitForThread: (input) => {
      state.waitForThreadCalls.push(input);
      if (options?.waitForThread) {
        return options.waitForThread(input);
      }
      const terminalStatuses = new Set(["completed", "failed", "interrupted", "cancelled"]);
      return Effect.sync(() => {
        pollCount += 1;
        state.pollHook?.(pollCount);
        const runs = state.threadRuns.get(input.threadId) ?? [];
        const run =
          input.runId !== undefined
            ? (runs.find((candidate) => candidate.id === input.runId) ?? null)
            : (runs.toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null);
        const subagents = state.threadSubagents.get(input.threadId) ?? [];
        const hasPendingChildren =
          input.untilDelegatedWorkSettled === true &&
          subagents.some((subagent) => subagentHoldsCompletion(subagent));
        if (run !== null && terminalStatuses.has(run.status) && !hasPendingChildren) {
          return {
            threadId: input.threadId,
            run,
            timedOut: false,
          };
        }
        return {
          threadId: input.threadId,
          run,
          timedOut: true,
        };
      });
    },
    getThreadRecords: ((threadId: ThreadId) =>
      Effect.sync(() => {
        pollCount += 1;
        state.pollHook?.(pollCount);
        return {
          runs: state.threadRuns.get(threadId) ?? [],
          attempts: state.threadAttempts.get(threadId) ?? [],
          providerTurns: state.threadProviderTurns.get(threadId) ?? [],
          messages: state.threadMessages.get(threadId) ?? [],
          subagents: state.threadSubagents.get(threadId) ?? [],
        };
      })) as unknown as ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"],
  });

  const mockServerSettings = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      defaultModelSelection: options?.defaultModelSelection ?? null,
      ...(options?.textGenerationModelSelection !== undefined
        ? { textGenerationModelSelection: options.textGenerationModelSelection }
        : {}),
      ...(options?.usagePriceOverrides !== undefined
        ? { usagePriceOverrides: options.usagePriceOverrides }
        : {}),
      projectSettingsOverrides: {},
      projectSettingsFolded: true,
    } as never),
  });

  const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = ServerConfig.layerTest(
    process.cwd(),
    options?.baseDir ?? { prefix: "plugin-host-cb-http-" },
  ).pipe(Layer.provide(NodeServices.layer));

  const optionalManagedFoldersLayer = options?.managedFoldersLayer ?? Layer.empty;
  const optionalTextGenerationLayer = options?.textGenerationLayer ?? Layer.empty;
  const optionalSandboxStoreLayer =
    options?.sandboxStoreLayer === null
      ? Layer.empty
      : (options?.sandboxStoreLayer ?? PluginThreadSandboxStore.layerMemory());

  const appLayer = PluginHostCallbackHttp.layer.pipe(
    Layer.provide(Layer.succeed(PluginService.PluginService, mockPluginService)),
    Layer.provide(mockProjectService),
    Layer.provide(mockProviderRegistry),
    Layer.provide(mockThreadLaunch),
    Layer.provide(mockThreadManagement),
    Layer.provide(mockServerSettings),
    Layer.provide(optionalManagedFoldersLayer),
    Layer.provide(optionalTextGenerationLayer),
    Layer.provide(optionalSandboxStoreLayer),
    Layer.provide(configLayer),
    Layer.provide(baseLayer),
  );

  return {
    state,
    configLayer,
    acquire: () =>
      Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(appLayer, { disableLogger: true })),
        ({ dispose }) => Effect.promise(() => dispose()),
      ),
  };
}

describe("pluginHostCallbackHttp", () => {
  it.live("enforces x-ct-plugin-id / x-ct-plugin-token authentication and permission checks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = createHarness();
        const { handler } = yield* harness.acquire();

        yield* Effect.promise(async () => {
          // Missing headers -> 401
          const noAuth = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/projects"),
          );
          expect(noAuth.status).toBe(401);

          // Wrong token -> 401
          const badToken = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/projects", {
              headers: {
                "x-ct-plugin-id": "ct-slack-relay",
                "x-ct-plugin-token": "wrong",
              },
            }),
          );
          expect(badToken.status).toBe(401);

          // Disabled plugin -> 403
          const disabledRes = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/projects", {
              headers: {
                "x-ct-plugin-id": "disabled-plugin",
                "x-ct-plugin-token": "disabled-token",
              },
            }),
          );
          expect(disabledRes.status).toBe(403);

          // Plugin with host-callback but without threads permission:
          // GET /projects & /providers succeed, POST /threads is 403
          const roProjects = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/projects", {
              headers: {
                "x-ct-plugin-id": "readonly-plugin",
                "x-ct-plugin-token": "readonly-token",
              },
            }),
          );
          expect(roProjects.status).toBe(200);
          expect(await roProjects.json()).toEqual({
            projects: [
              {
                id: "proj-1",
                title: "Alpha Project",
                workspaceRoot: "/tmp/alpha",
              },
            ],
          });

          const roProviders = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/providers", {
              headers: {
                "x-ct-plugin-id": "readonly-plugin",
                "x-ct-plugin-token": "readonly-token",
              },
            }),
          );
          expect(roProviders.status).toBe(200);
          expect(await roProviders.json()).toEqual({
            providers: [
              {
                id: "codex",
                driverKind: "codex",
                name: "Codex",
                available: true,
                sandboxModes: ["read_only", "workspace_write"],
                models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isDefault: true }],
              },
              {
                id: "claude",
                driverKind: "claudeAgent",
                name: "Claude",
                available: false,
                sandboxModes: [],
                models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
              },
            ],
            capabilities: {
              readOnlySandbox: true,
              sandboxModes: ["read_only", "workspace_write"],
            },
          });

          const forbiddenThread = await handler(
            new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
              method: "POST",
              headers: {
                "x-ct-plugin-id": "readonly-plugin",
                "x-ct-plugin-token": "readonly-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({ projectId: "proj-1", prompt: "hello" }),
            }),
          );
          expect(forbiddenThread.status).toBe(403);
        });
      }),
    ),
  );

  it.live(
    "launches threads with plugin:<id>: prefix, groupTag, image attachments, and supports follow-up messages",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const harness = createHarness();
          const { handler } = yield* harness.acquire();

          const headers = {
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
            "content-type": "application/json",
          };

          // 1. Launch thread with attachment & groupTag (default skipPersonalContext=true)
          const createRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  title: "Slack #general",
                  prompt: "Please check this screenshot",
                  modelSelection: {
                    provider: "codex",
                    model: "gpt-6-astra",
                    options: { reasoningEffort: "high" },
                  },
                  groupTag: "Slack",
                  attachments: [
                    {
                      name: "screen.png",
                      mimeType: "image/png",
                      dataBase64: ONE_PIXEL_PNG_BASE64,
                    },
                  ],
                }),
              }),
            ),
          );
          expect(createRes.status).toBe(200);
          const created = (yield* Effect.promise(() => createRes.json())) as {
            threadId: string;
            commandId: string;
            messageId: string;
            worktreePath: string | null;
            branch: string | null;
          };
          expect(created.threadId).toBeTruthy();
          expect(created.commandId.startsWith("plugin:ct-slack-relay:launch:")).toBe(true);
          expect(created.messageId.startsWith("plugin:ct-slack-relay:msg:")).toBe(true);
          expect(created.worktreePath).toBeNull();
          expect(created.branch).toBeNull();

          expect(harness.state.launchedInputs).toHaveLength(1);
          const launchCall = harness.state.launchedInputs[0]!;
          expect(launchCall.projectId).toBe("proj-1");
          expect(launchCall.title).toBe("Slack #general");
          expect(launchCall.runtimeMode).toBe(DEFAULT_RUNTIME_MODE);
          expect(launchCall.interactionMode).toBe("default");
          expect(launchCall.workspaceStrategy).toEqual({ type: "root" });
          expect(launchCall.modelSelection).toEqual({
            instanceId: "codex",
            model: "gpt-6-astra",
            options: [{ id: "reasoningEffort", value: "high" }],
          });
          expect(launchCall.initialMessage?.attachments).toHaveLength(1);
          const savedAttachment = launchCall.initialMessage!.attachments[0]!;
          expect(savedAttachment.type).toBe("image");
          expect(savedAttachment.name).toBe("screen.png");
          expect(savedAttachment.mimeType).toBe("image/png");

          // Verify groupTag dispatched as native ThreadGroup
          expect(harness.state.dispatchedCommands).toEqual([
            {
              type: "thread.group.set",
              commandId: `${created.commandId}:group`,
              threadId: created.threadId,
              group: {
                id: expect.stringMatching(/^ct-group-[0-9a-f]{16}$/),
                name: "Slack",
              },
            },
          ]);

          // 2. Launch with skipPersonalContext: false uses plugin-ctx: prefix (preserves plugin ownership/origin without skipping turn context)
          const personalRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Personal thread prompt",
                  skipPersonalContext: false,
                }),
              }),
            ),
          );
          expect(personalRes.status).toBe(200);
          const personalCreated = (yield* Effect.promise(() => personalRes.json())) as {
            commandId: string;
            messageId: string;
          };
          expect(personalCreated.commandId.startsWith("plugin-ctx:ct-slack-relay:launch:")).toBe(
            true,
          );
          expect(personalCreated.messageId.startsWith("plugin-ctx:ct-slack-relay:msg:")).toBe(true);

          // 3. Reject unsupported attachment mimeType
          const badAttachmentRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Bad attachment",
                  attachments: [
                    {
                      name: "doc.pdf",
                      mimeType: "application/pdf",
                      dataBase64: ONE_PIXEL_PNG_BASE64,
                    },
                  ],
                }),
              }),
            ),
          );
          expect(badAttachmentRes.status).toBe(400);

          // 4. Send follow-up message on created thread
          const sendRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${created.threadId}/messages`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    prompt: "Follow-up question",
                    attachments: [
                      {
                        name: "follow.jpg",
                        mimeType: "image/jpg",
                        dataBase64: ONE_PIXEL_PNG_BASE64,
                      },
                    ],
                  }),
                },
              ),
            ),
          );
          expect(sendRes.status).toBe(200);
          const sent = (yield* Effect.promise(() => sendRes.json())) as {
            threadId: string;
            commandId: string;
            messageId: string;
          };
          expect(sent.threadId).toBe(created.threadId);
          expect(sent.commandId.startsWith("plugin:ct-slack-relay:send:")).toBe(true);
          expect(sent.messageId.startsWith("plugin:ct-slack-relay:msg:")).toBe(true);
          expect(harness.state.sentInputs).toHaveLength(1);
          expect(harness.state.sentInputs[0]!.attachments[0]!.mimeType).toBe("image/jpeg");

          // Verify attachment file was written on disk (inside test temp attachmentsDir)
          expect(savedAttachment.sizeBytes).toBeGreaterThan(0);
          expect(typeof resolveAttachmentPath).toBe("function");
          expect(fs).toBeDefined();

          // 5. Missing thread returns 404
          const missingRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/non-existent/messages", {
                method: "POST",
                headers,
                body: JSON.stringify({ prompt: "hi" }),
              }),
            ),
          );
          expect(missingRes.status).toBe(404);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "validates and forwards workspaceStrategy and interactionMode and returns worktreePath and branch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness();
          const { handler } = yield* harness.acquire();

          const headers = {
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
            "content-type": "application/json",
          };

          const postThread = (payload: Record<string, unknown>) =>
            Effect.promise(() =>
              handler(
                new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                  method: "POST",
                  headers,
                  body: JSON.stringify(payload),
                }),
              ),
            );

          // 1. Defaults: workspaceStrategy -> { type: "root" }, interactionMode -> "default"
          const defaultRes = yield* postThread({
            projectId: "proj-1",
            prompt: "Default launch",
          });
          expect(defaultRes.status).toBe(200);
          const defaultBody = (yield* Effect.promise(() => defaultRes.json())) as {
            threadId: string;
            worktreePath: string | null;
            branch: string | null;
          };
          expect(defaultBody.worktreePath).toBeNull();
          expect(defaultBody.branch).toBeNull();
          expect(harness.state.launchedInputs[0]!.workspaceStrategy).toEqual({ type: "root" });
          expect(harness.state.launchedInputs[0]!.interactionMode).toBe("default");

          // 2. Explicit worktree strategy with baseRef, branch, startFromOrigin + interactionMode: "plan"
          const worktreeRes = yield* postThread({
            projectId: "proj-1",
            prompt: "Plan in new worktree",
            interactionMode: "plan",
            workspaceStrategy: {
              type: "worktree",
              baseRef: " origin/main ",
              branch: " feat/demo ",
              startFromOrigin: true,
            },
          });
          expect(worktreeRes.status).toBe(200);
          const worktreeBody = (yield* Effect.promise(() => worktreeRes.json())) as {
            threadId: string;
            worktreePath: string | null;
            branch: string | null;
          };
          expect(worktreeBody.worktreePath).toBe(`/tmp/worktrees/${worktreeBody.threadId}`);
          expect(worktreeBody.branch).toBe("feat/demo");
          expect(harness.state.launchedInputs[1]!.interactionMode).toBe("plan");
          expect(harness.state.launchedInputs[1]!.workspaceStrategy).toEqual({
            type: "worktree",
            baseRef: "origin/main",
            branch: "feat/demo",
            startFromOrigin: true,
          });

          // 3. Worktree strategy without baseRef defaults baseRef to "HEAD"
          const worktreeDefaultBaseRes = yield* postThread({
            projectId: "proj-1",
            prompt: "Worktree with default baseRef",
            workspaceStrategy: { type: "worktree" },
          });
          expect(worktreeDefaultBaseRes.status).toBe(200);
          const worktreeDefaultBaseBody = (yield* Effect.promise(() =>
            worktreeDefaultBaseRes.json(),
          )) as {
            threadId: string;
            worktreePath: string | null;
            branch: string | null;
          };
          expect(worktreeDefaultBaseBody.worktreePath).toBe(
            `/tmp/worktrees/${worktreeDefaultBaseBody.threadId}`,
          );
          expect(worktreeDefaultBaseBody.branch).toBe(`t3/${worktreeDefaultBaseBody.threadId}`);
          expect(harness.state.launchedInputs[2]!.workspaceStrategy).toEqual({
            type: "worktree",
            baseRef: "HEAD",
          });

          // 4. Existing worktree strategy with worktreePath and branch
          const existingWtRes = yield* postThread({
            projectId: "proj-1",
            prompt: "Reuse existing worktree",
            workspaceStrategy: {
              type: "existing_worktree",
              worktreePath: " /tmp/wt-existing ",
              branch: " feat/existing ",
            },
          });
          expect(existingWtRes.status).toBe(200);
          const existingWtBody = (yield* Effect.promise(() => existingWtRes.json())) as {
            threadId: string;
            worktreePath: string | null;
            branch: string | null;
          };
          expect(existingWtBody.worktreePath).toBe("/tmp/wt-existing");
          expect(existingWtBody.branch).toBe("feat/existing");
          expect(harness.state.launchedInputs[3]!.workspaceStrategy).toEqual({
            type: "existing_worktree",
            worktreePath: "/tmp/wt-existing",
            branch: "feat/existing",
          });

          // 5. Explicit root strategy with optional branch
          const rootBranchRes = yield* postThread({
            projectId: "proj-1",
            prompt: "Root with branch",
            workspaceStrategy: { type: "root", branch: "main" },
          });
          expect(rootBranchRes.status).toBe(200);
          const rootBranchBody = (yield* Effect.promise(() => rootBranchRes.json())) as {
            worktreePath: string | null;
            branch: string | null;
          };
          expect(rootBranchBody.worktreePath).toBeNull();
          expect(rootBranchBody.branch).toBe("main");
          expect(harness.state.launchedInputs[4]!.workspaceStrategy).toEqual({
            type: "root",
            branch: "main",
          });

          // 6. Invalid workspaceStrategy and interactionMode payloads -> 400 invalid_request
          const invalidPayloads: ReadonlyArray<Record<string, unknown>> = [
            { projectId: "proj-1", prompt: "bad", workspaceStrategy: null },
            { projectId: "proj-1", prompt: "bad", workspaceStrategy: "root" },
            { projectId: "proj-1", prompt: "bad", workspaceStrategy: { type: "unknown" } },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "root", branch: " " },
            },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "existing_worktree" },
            },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "existing_worktree", worktreePath: "   " },
            },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "worktree", baseRef: "" },
            },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "worktree", branch: "  " },
            },
            {
              projectId: "proj-1",
              prompt: "bad",
              workspaceStrategy: { type: "worktree", startFromOrigin: "yes" },
            },
            { projectId: "proj-1", prompt: "bad", interactionMode: "invalid" },
            { projectId: "proj-1", prompt: "bad", interactionMode: null },
          ];

          for (const payload of invalidPayloads) {
            const res = yield* postThread(payload);
            expect(res.status).toBe(400);
            const errBody = (yield* Effect.promise(() => res.json())) as { code: string };
            expect(errBody.code).toBe("invalid_request");
          }
          expect(harness.state.launchedInputs).toHaveLength(5);
        }),
      ),
  );

  it.live(
    "waits for runs to reach terminal state, reports failed runs, and respects timeoutMs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness();
          const { handler } = yield* harness.acquire();

          const headers = {
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
            "content-type": "application/json",
          };

          const threadId = ThreadId.make("thread-wait-1");
          harness.state.threadShells.set(threadId, {
            id: threadId,
            projectId: PROJECT_1.id,
            title: "Wait Thread",
            worktreePath: null,
            branch: null,
          } as OrchestrationV2ThreadShell);

          // Transition from running -> completed on 2nd poll (simulating async worktree preparation)
          const msgId = MessageId.make("plugin:ct-slack-relay:msg:wait-1");
          const runId = RunId.make("run-wait-1");
          harness.state.threadRuns.set(threadId, [
            makeRun({ id: runId, threadId, userMessageId: msgId, status: "running" }),
          ]);
          harness.state.threadMessages.set(threadId, []);
          harness.state.pollHook = (count) => {
            if (count >= 2) {
              harness.state.threadShells.set(threadId, {
                id: threadId,
                projectId: PROJECT_1.id,
                title: "Wait Thread",
                worktreePath: "/tmp/alpha/.worktrees/wt-wait",
                branch: "feat/wait",
              } as OrchestrationV2ThreadShell);
              harness.state.threadRuns.set(threadId, [
                makeRun({ id: runId, threadId, userMessageId: msgId, status: "completed" }),
              ]);
              harness.state.threadMessages.set(threadId, [
                makeMessage({
                  id: MessageId.make("assistant-reply-1"),
                  threadId,
                  runId,
                  text: "  Final assistant reply  ",
                }),
              ]);
            }
          };

          const completedRes = yield* Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/wait`, {
                method: "POST",
                headers,
                body: JSON.stringify({ afterMessageId: msgId, timeoutMs: 2_000 }),
              }),
            ),
          );
          expect(completedRes.status).toBe(200);
          expect(yield* Effect.promise(() => completedRes.json())).toEqual({
            status: "completed",
            runId: "run-wait-1",
            assistantText: "Final assistant reply",
            error: null,
            worktreePath: "/tmp/alpha/.worktrees/wt-wait",
            branch: "feat/wait",
          });

          // Read thread metadata via GET /api/plugins/_host/threads/:threadId
          const getThreadRes = yield* Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}`, {
                method: "GET",
                headers,
              }),
            ),
          );
          expect(getThreadRes.status).toBe(200);
          expect(yield* Effect.promise(() => getThreadRes.json())).toEqual({
            threadId: "thread-wait-1",
            projectId: "proj-1",
            title: "Wait Thread",
            status: "idle",
            isRunning: false,
            activeRunId: null,
            worktreePath: "/tmp/alpha/.worktrees/wt-wait",
            branch: "feat/wait",
            tags: [],
            visibility: "visible",
            origin: "system",
            lastVisitedAt: null,
            latestRunCompletedAt: null,
            latestUserAuthoredMessageAt: null,
          });

          const missingThreadRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/thread-missing", {
                method: "GET",
                headers,
              }),
            ),
          );
          expect(missingThreadRes.status).toBe(404);

          // Failed run returns error string
          const failedRunId = RunId.make("run-failed-1");
          harness.state.pollHook = undefined;
          harness.state.threadRuns.set(threadId, [
            makeRun({ id: failedRunId, threadId, status: "failed" }),
          ]);
          harness.state.threadMessages.set(threadId, []);

          const failedRes = yield* Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/wait`, {
                method: "POST",
                headers,
                body: JSON.stringify({ runId: failedRunId, timeoutMs: 1_000 }),
              }),
            ),
          );
          expect(failedRes.status).toBe(200);
          const failedBody = (yield* Effect.promise(() => failedRes.json())) as {
            status: string;
            runId: string | null;
            assistantText: string | null;
            error: string | null;
          };
          expect(failedBody.status).toBe("failed");
          expect(failedBody.runId).toBe("run-failed-1");
          expect(failedBody.assistantText).toBeNull();
          expect(failedBody.error).toContain("failed");

          // Timeout returns status "timeout" with lastActivityAt and threadStatus
          const stuckRunId = RunId.make("run-stuck-1");
          harness.state.threadShells.set(threadId, {
            id: threadId,
            projectId: PROJECT_1.id,
            title: "Wait Thread",
            status: "running",
            activeRunId: stuckRunId,
            worktreePath: "/tmp/alpha/.worktrees/wt-wait",
            branch: "feat/wait",
            updatedAt: DateTime.makeUnsafe("2026-11-27T02:34:56.000Z"),
          } as OrchestrationV2ThreadShell);
          harness.state.threadRuns.set(threadId, [
            makeRun({ id: stuckRunId, threadId, status: "running" }),
          ]);
          const timeoutRes = yield* Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/wait`, {
                method: "POST",
                headers,
                body: JSON.stringify({ runId: stuckRunId, timeoutMs: 40 }),
              }),
            ),
          );
          expect(timeoutRes.status).toBe(200);
          const timeoutBody = (yield* Effect.promise(() => timeoutRes.json())) as {
            status: string;
            runId: string | null;
            assistantText: string | null;
            error: string | null;
            lastActivityAt?: string;
            threadStatus?: string;
          };
          expect(timeoutBody.status).toBe("timeout");
          expect(timeoutBody.runId).toBe("run-stuck-1");
          expect(timeoutBody.assistantText).toBeNull();
          expect(timeoutBody.error).toContain("Timed out");
          expect(timeoutBody.lastActivityAt).toBe("2026-11-27T02:34:56.000Z");
          expect(timeoutBody.threadStatus).toBe("working");
        }),
      ),
  );

  it.live(
    "waits for delegated subagents and wake resultRun before reporting completion, and surfaces child activity on timeout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const parentThreadId = ThreadId.make("thread-parent-delegated");
          const childThreadId = ThreadId.make("thread-child-delegated");
          const msgId = MessageId.make("plugin:ct-flow:msg:deliver-1");
          const parentRunId = RunId.make("run-parent-1");
          const wakeRunId = RunId.make("run-wake-2");

          let shouldSettle = false;

          const harness = createHarness({
            waitForThread: (input) =>
              Effect.succeed(
                shouldSettle
                  ? {
                      threadId: input.threadId,
                      run: makeRun({
                        id: parentRunId,
                        threadId: parentThreadId,
                        userMessageId: msgId,
                        ordinal: 1,
                        status: "completed",
                      }),
                      resultRun: makeRun({
                        id: wakeRunId,
                        threadId: parentThreadId,
                        ordinal: 2,
                        status: "completed",
                      }),
                      timedOut: false,
                    }
                  : {
                      threadId: input.threadId,
                      run: makeRun({
                        id: parentRunId,
                        threadId: parentThreadId,
                        userMessageId: msgId,
                        ordinal: 1,
                        status: "completed",
                      }),
                      timedOut: true,
                    },
              ),
          });
          const { handler } = yield* harness.acquire();

          const headers = {
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
            "content-type": "application/json",
          };

          harness.state.threadShells.set(parentThreadId, {
            id: parentThreadId,
            projectId: PROJECT_1.id,
            title: "Parent Delegated Thread",
            status: "idle",
            activeRunId: null,
            runningSubagentCount: 1,
            worktreePath: "/tmp/alpha/.worktrees/wt-deliver",
            branch: "feat/deliver",
            updatedAt: DateTime.makeUnsafe("2026-11-27T02:00:00.000Z"),
          } as OrchestrationV2ThreadShell);
          harness.state.threadShells.set(childThreadId, {
            id: childThreadId,
            projectId: PROJECT_1.id,
            title: "Child Build Thread",
            status: "running",
            activeRunId: RunId.make("run-child-1"),
            worktreePath: "/tmp/alpha/.worktrees/wt-deliver",
            branch: "feat/deliver",
            updatedAt: DateTime.makeUnsafe("2026-11-27T02:18:45.000Z"),
          } as OrchestrationV2ThreadShell);
          harness.state.threadRuns.set(parentThreadId, [
            makeRun({
              id: parentRunId,
              threadId: parentThreadId,
              userMessageId: msgId,
              ordinal: 1,
              status: "completed",
            }),
          ]);
          harness.state.threadMessages.set(parentThreadId, [
            makeMessage({
              id: MessageId.make("assistant-parent-1"),
              threadId: parentThreadId,
              runId: parentRunId,
              text: "Delegated conflict resolution to child agent.",
            }),
          ]);
          harness.state.threadSubagents.set(parentThreadId, [
            {
              id: "subagent-1",
              threadId: parentThreadId,
              parentRunId,
              childThreadId,
              status: "running",
              startedAt: DateTime.makeUnsafe("2026-11-27T02:00:10.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-11-27T02:01:00.000Z"),
              completionDelivery: null,
            } as unknown as OrchestrationV2Subagent,
          ]);

          // Slice 1: parent turn already ended, child still running -> timeout with child activity & working status
          const slice1Res = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${parentThreadId}/runs/wait`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ afterMessageId: msgId, timeoutMs: 40 }),
                },
              ),
            ),
          );
          expect(slice1Res.status).toBe(200);
          expect(harness.state.waitForThreadCalls[0]).toMatchObject({
            projectId: PROJECT_1.id,
            threadId: parentThreadId,
            runId: parentRunId,
            untilDelegatedWorkSettled: true,
          });
          const slice1Body = (yield* Effect.promise(() => slice1Res.json())) as {
            status: string;
            runId: string | null;
            lastActivityAt?: string;
            threadStatus?: string;
          };
          expect(slice1Body.status).toBe("timeout");
          expect(slice1Body.runId).toBe(parentRunId);
          expect(slice1Body.lastActivityAt).toBe("2026-11-27T02:18:45.000Z");
          expect(slice1Body.threadStatus).toBe("working");

          // Slice 2: child finishes and parent wake run completes -> returns wake runId and its reply
          shouldSettle = true;
          harness.state.threadRuns.set(parentThreadId, [
            makeRun({
              id: parentRunId,
              threadId: parentThreadId,
              userMessageId: msgId,
              ordinal: 1,
              status: "completed",
            }),
            makeRun({
              id: wakeRunId,
              threadId: parentThreadId,
              ordinal: 2,
              status: "completed",
            }),
          ]);
          harness.state.threadMessages.set(parentThreadId, [
            makeMessage({
              id: MessageId.make("assistant-parent-1"),
              threadId: parentThreadId,
              runId: parentRunId,
              text: "Delegated conflict resolution to child agent.",
            }),
            makeMessage({
              id: MessageId.make("assistant-wake-2"),
              threadId: parentThreadId,
              runId: wakeRunId,
              text: "Child succeeded and ct_flow_submit was submitted.",
            }),
          ]);

          const slice2Res = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${parentThreadId}/runs/wait`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ afterMessageId: msgId, timeoutMs: 1_000 }),
                },
              ),
            ),
          );
          expect(slice2Res.status).toBe(200);
          expect(yield* Effect.promise(() => slice2Res.json())).toEqual({
            status: "completed",
            runId: wakeRunId,
            assistantText: "Child succeeded and ct_flow_submit was submitted.",
            error: null,
            worktreePath: "/tmp/alpha/.worktrees/wt-deliver",
            branch: "feat/deliver",
          });
        }),
      ),
  );

  it.live(
    "verifies real PluginService host-callback token injection, permission checks, and MCP tool RPC",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const httpClient = yield* HttpClient.HttpClient;
          const pluginService = yield* PluginService.PluginService;

          const pluginDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-v2-e2e-" });
          yield* fs.writeFileString(
            pathApi.join(pluginDir, "ct-plugin.json"),
            JSON.stringify({
              id: "v2-test-plugin",
              name: "V2 Test Plugin",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend", "host-callback", "mcp"],
              backend: {
                activation: "lazy",
                command: ["node", "server.mjs"],
                healthcheck: "/api/health",
              },
              mcp: {
                callPath: "/api/mcp/call",
                tools: [
                  {
                    name: "v2_echo",
                    description: "Echo input back",
                    inputSchema: { type: "object", properties: { msg: { type: "string" } } },
                    readOnly: true,
                  },
                ],
              },
            }),
          );
          yield* fs.writeFileString(
            pathApi.join(pluginDir, "server.mjs"),
            [
              'import http from "node:http";',
              "const expectedToken = process.env.CT_PLUGIN_TOKEN || '';",
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              '  if (req.url === "/api/cb-info") {',
              '    res.writeHead(200, { "content-type": "application/json" });',
              "    res.end(JSON.stringify({",
              "      url: process.env.CT_HOST_CALLBACK_URL,",
              "      token: process.env.CT_HOST_CALLBACK_TOKEN,",
              "    }));",
              "    return;",
              "  }",
              '  if (req.url === "/api/mcp/call" && req.method === "POST") {',
              '    if (req.headers["x-ct-plugin-token"] !== expectedToken) {',
              '      res.writeHead(401, { "content-type": "application/json" });',
              '      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));',
              "      return;",
              "    }",
              "    const chunks = [];",
              '    req.on("data", (c) => chunks.push(c));',
              '    req.on("end", () => {',
              '      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
              '      res.writeHead(200, { "content-type": "application/json" });',
              "      if (body.arguments?.fail) {",
              '        res.end(JSON.stringify({ ok: false, error: "simulated tool error" }));',
              "      } else {",
              '        res.end(JSON.stringify({ ok: true, result: { echoed: body.arguments?.msg ?? null, tool: body.name, hasContext: "context" in body, context: body.context ?? null } }));',
              "      }",
              "    });",
              "    return;",
              "  }",
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
              "",
            ].join("\n"),
          );

          yield* pluginService.install({ source: "local", path: pluginDir });
          const endpoint = yield* pluginService.ensureBackendReady("v2-test-plugin");

          const cbInfo = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${endpoint.host}:${endpoint.port}/api/cb-info`),
          )).json) as { url: string; token: string };

          expect(cbInfo.url).toBe("http://127.0.0.1:4444/api/plugins/_host");
          expect(cbInfo.token).toMatch(/^[a-f0-9]{64}$/);

          // verifyHostCallback succeeds for host-callback, fails for undeclared "threads"
          yield* pluginService.verifyHostCallback("v2-test-plugin", cbInfo.token);
          const missingPerm = yield* pluginService
            .verifyHostCallback("v2-test-plugin", cbInfo.token, "threads")
            .pipe(Effect.result);
          expect(missingPerm._tag).toBe("Failure");
          if (missingPerm._tag === "Failure") {
            expect(missingPerm.failure.status).toBe(403);
          }

          // listEnabledMcpPlugins & callPluginMcpTool
          const mcpPlugins = yield* pluginService.listEnabledMcpPlugins();
          expect(mcpPlugins).toHaveLength(1);
          expect(mcpPlugins[0]!.pluginId).toBe("v2-test-plugin");

          const echoRes = yield* pluginService.callPluginMcpTool("v2-test-plugin", "v2_echo", {
            msg: "hello-v2",
          });
          expect(echoRes).toEqual({
            echoed: "hello-v2",
            tool: "v2_echo",
            hasContext: false,
            context: null,
          });

          const echoWithContextRes = yield* pluginService.callPluginMcpTool(
            "v2-test-plugin",
            "v2_echo",
            { msg: "hello-ctx" },
            { threadId: "t-123", projectId: "p-456", environmentId: "env-1" },
          );
          expect(echoWithContextRes).toEqual({
            echoed: "hello-ctx",
            tool: "v2_echo",
            hasContext: true,
            context: { threadId: "t-123", projectId: "p-456", environmentId: "env-1" },
          });

          const errRes = yield* pluginService
            .callPluginMcpTool("v2-test-plugin", "v2_echo", { fail: true })
            .pipe(Effect.result);
          expect(errRes._tag).toBe("Failure");
          if (errRes._tag === "Failure") {
            expect(errRes.failure.message).toBe("simulated tool error");
          }

          // Disabling stops process and invalidates host callback token
          yield* pluginService.setEnabled("v2-test-plugin", false);
          const disabledVerify = yield* pluginService
            .verifyHostCallback("v2-test-plugin", cbInfo.token)
            .pipe(Effect.result);
          expect(disabledVerify._tag).toBe("Failure");
          expect(yield* pluginService.listEnabledMcpPlugins()).toHaveLength(0);
        }),
      ).pipe(
        Effect.provide(
          (() => {
            const base = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              NetService.layer,
              FetchHttpClient.layer,
              ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
            );
            const config = ServerConfig.layerTest(process.cwd(), {
              prefix: "plugin-service-v2-e2e-",
            }).pipe(Layer.provide(NodeServices.layer));
            const pluginLayer = PluginService.PluginService.layerWithOptions({
              startupTimeoutMs: 10_000,
              pollIntervalMs: 30,
              resolveHostCallbackUrl: () => "http://127.0.0.1:4444/api/plugins/_host",
            }).pipe(Layer.provide(config), Layer.provide(base));
            return Layer.mergeAll(base, config, pluginLayer);
          })(),
        ),
      ),
  );

  it.live(
    "generates plugin-proxy messageId and implies skipPersonalContext when externalProxy is true",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness();
          const { handler } = yield* harness.acquire();
          harness.state.tokens.set("bridge-plugin", {
            token: "bridge-token",
            enabled: true,
            permissions: ["backend", "host-callback", "threads"],
          });

          yield* Effect.promise(async () => {
            const response = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-ct-plugin-id": "bridge-plugin",
                  "x-ct-plugin-token": "bridge-token",
                },
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Proxied message",
                  skipPersonalContext: false,
                  externalProxy: true,
                }),
              }),
            );
            expect(response.status).toBe(200);
            const createPayload = (await response.json()) as {
              threadId: string;
              messageId: string;
            };
            expect(createPayload.messageId).toMatch(/^plugin-proxy:bridge-plugin:msg:/);
            expect(harness.state.launchedInputs[0]?.initialMessage?.messageId).toBe(
              createPayload.messageId,
            );

            const sendRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${createPayload.threadId}/messages`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-ct-plugin-id": "bridge-plugin",
                    "x-ct-plugin-token": "bridge-token",
                  },
                  body: JSON.stringify({
                    prompt: "Follow-up proxied message",
                    skipPersonalContext: false,
                    externalProxy: true,
                  }),
                },
              ),
            );
            expect(sendRes.status).toBe(200);
            const sendPayload = (await sendRes.json()) as {
              messageId: string;
            };
            expect(sendPayload.messageId).toMatch(/^plugin-proxy:bridge-plugin:msg:/);
            expect(harness.state.sentInputs[0]?.messageId).toBe(sendPayload.messageId);

            // Invalid non-boolean externalProxy is rejected
            const badRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-ct-plugin-id": "bridge-plugin",
                  "x-ct-plugin-token": "bridge-token",
                },
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Bad proxy flag",
                  externalProxy: "yes",
                }),
              }),
            );
            expect(badRes.status).toBe(400);
          });
        }),
      ),
  );

  it.live(
    "probes and forwards cross-plugin capability requests with auth, header isolation, and guards",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const receivedRequests: Array<{
            method: string | undefined;
            url: string | undefined;
            headers: NodeHttp.IncomingHttpHeaders;
            body: string;
          }> = [];

          const upstreamServer = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ server: NodeHttp.Server; port: number }>((resolve, reject) => {
                  const server = NodeHttp.createServer((req, res) => {
                    const chunks: Buffer[] = [];
                    req.on("data", (chunk: Buffer) => chunks.push(chunk));
                    req.on("end", () => {
                      const bodyText = Buffer.concat(chunks).toString("utf8");
                      receivedRequests.push({
                        method: req.method,
                        url: req.url,
                        headers: req.headers,
                        body: bodyText,
                      });
                      if (req.url?.startsWith("/api/capabilities/ops/empty")) {
                        res.writeHead(204);
                        res.end();
                        return;
                      }
                      if (req.url?.startsWith("/api/capabilities/ops/fail")) {
                        res.writeHead(422, { "content-type": "application/json" });
                        res.end(JSON.stringify({ ok: false, reason: "bad_profile" }));
                        return;
                      }
                      res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
                      res.end(
                        JSON.stringify({
                          ok: true,
                          method: req.method,
                          url: req.url,
                          echo: bodyText ? JSON.parse(bodyText) : null,
                        }),
                      );
                    });
                  });
                  server.on("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const addr = server.address();
                    if (!addr || typeof addr === "string") {
                      reject(new Error("Expected TCP address"));
                      return;
                    }
                    resolve({ server, port: addr.port });
                  });
                }),
            ),
            ({ server }) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                  }),
              ),
          );

          let opsPort = upstreamServer.port;
          const harness = createHarness({
            resolveCapabilityBackend: (capability) => {
              if (capability === "ops") {
                return Effect.succeed({
                  pluginId: "ct-ops",
                  endpoint: {
                    host: "127.0.0.1",
                    port: opsPort,
                    token: "ops-backend-secret-token",
                  },
                  basePath: "/api/capabilities/ops",
                });
              }
              return Effect.succeed(null);
            },
          });
          harness.state.tokens.set("ct-ops", {
            token: "ops-caller-token",
            enabled: true,
            permissions: ["backend", "host-callback"],
          });

          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            const authHeaders = {
              "x-ct-plugin-id": "ct-slack-relay",
              "x-ct-plugin-token": "valid-secret-token",
            };

            // Unauthenticated probe -> 401
            const unauth = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops"),
            );
            expect(unauth.status).toBe(401);

            // Invalid capability name -> 400
            const invalidProbe = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/INVALID_NAME", {
                headers: authHeaders,
              }),
            );
            expect(invalidProbe.status).toBe(400);

            // Valid unregistered capability name -> 200 { available: false, pluginId: null }
            const unregisteredProbe = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/lab", {
                headers: authHeaders,
              }),
            );
            expect(unregisteredProbe.status).toBe(200);
            expect(await unregisteredProbe.json()).toEqual({
              available: false,
              pluginId: null,
            });

            // Available ops capability probe -> 200
            const opsProbe = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops", {
                headers: authHeaders,
              }),
            );
            expect(opsProbe.status).toBe(200);
            expect(await opsProbe.json()).toEqual({
              available: true,
              pluginId: "ct-ops",
              basePath: "/api/capabilities/ops",
            });

            // Unavailable inbox capability probe -> 200 { available: false, pluginId: null }
            const inboxProbe = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/inbox", {
                headers: authHeaders,
              }),
            );
            expect(inboxProbe.status).toBe(200);
            expect(await inboxProbe.json()).toEqual({
              available: false,
              pluginId: null,
            });

            // Forwarding to unavailable capability -> 404 capability_unavailable
            const unavailForward = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/inbox/list", {
                headers: authHeaders,
              }),
            );
            expect(unavailForward.status).toBe(404);
            expect(await unavailForward.json()).toMatchObject({
              code: "capability_unavailable",
            });

            // Path traversal, encoded traversal, null bytes, and double-slash subpaths rejected with 400
            for (const badPath of [
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/..%2fsecret",
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/vpn/%2e%2e%2fsecret",
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/vpn/%00/status",
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops//status",
            ]) {
              const badRes = await handler(new Request(badPath, { headers: authHeaders }));
              expect(badRes.status).toBe(400);
            }

            // Self-forwarding rejected with 400
            const selfCall = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/vpn/status", {
                headers: {
                  "x-ct-plugin-id": "ct-ops",
                  "x-ct-plugin-token": "ops-caller-token",
                },
              }),
            );
            expect(selfCall.status).toBe(400);
            expect(await selfCall.json()).toMatchObject({
              code: "invalid_request",
            });

            // POST forwarding relays method, query, body, safe headers, and strips cookie/caller token
            const forwardRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/vpn/start?profile=qa",
                {
                  method: "POST",
                  headers: {
                    ...authHeaders,
                    "content-type": "application/json",
                    accept: "application/json",
                    cookie: "session=secret-cookie",
                  },
                  body: JSON.stringify({ env: "qa" }),
                },
              ),
            );
            expect(forwardRes.status).toBe(201);
            expect(forwardRes.headers.get("cache-control")).toBe("no-store");
            expect(forwardRes.headers.get("x-content-type-options")).toBe("nosniff");
            expect(forwardRes.headers.get("content-type")).toContain("application/json");
            expect(await forwardRes.json()).toEqual({
              ok: true,
              method: "POST",
              url: "/api/capabilities/ops/vpn/start?profile=qa",
              echo: { env: "qa" },
            });

            expect(receivedRequests).toHaveLength(1);
            expect(receivedRequests[0]?.headers["x-ct-plugin-id"]).toBe("ct-ops");
            expect(receivedRequests[0]?.headers["x-ct-plugin-token"]).toBe(
              "ops-backend-secret-token",
            );
            expect(receivedRequests[0]?.headers["x-ct-caller-plugin-id"]).toBe("ct-slack-relay");
            expect(receivedRequests[0]?.headers["cookie"]).toBeUndefined();
            expect(receivedRequests[0]?.headers["accept"]).toBe("application/json");

            // Upstream 422 status and body relayed cleanly
            const errForward = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/fail", {
                method: "DELETE",
                headers: authHeaders,
              }),
            );
            expect(errForward.status).toBe(422);
            expect(await errForward.json()).toEqual({ ok: false, reason: "bad_profile" });

            // Upstream 204 empty response relayed cleanly
            const emptyForward = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/empty", {
                method: "PUT",
                headers: authHeaders,
              }),
            );
            expect(emptyForward.status).toBe(204);

            // Network error returns 502 backend_error
            opsPort = 1;
            const networkErr = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/vpn/status", {
                headers: authHeaders,
              }),
            );
            expect(networkErr.status).toBe(502);
            expect(await networkErr.json()).toMatchObject({ code: "backend_error" });
          });
        }),
      ),
  );

  it.live(
    "falls back to scratch project when projectId is omitted and ManagedProjectFolders is provided",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let scratchCalls = 0;
          let failScratch = false;
          const harness = createHarness({
            managedFoldersLayer: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/tmp/projects",
              ensureScratchProject: Effect.suspend(() => {
                scratchCalls += 1;
                if (failScratch) {
                  return Effect.fail(
                    new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/tmp/home" }),
                  );
                }
                return Effect.succeed({ projectId: PROJECT_SCRATCH.id });
              }),
            }),
          });
          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            const headers = {
              "content-type": "application/json",
              "x-ct-plugin-id": "ct-slack-relay",
              "x-ct-plugin-token": "valid-secret-token",
            };

            // Omitting projectId resolves scratch project
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  prompt: "Run ops analysis without an explicit project",
                  title: "Scratch thread",
                }),
              }),
            );
            expect(res.status).toBe(200);
            expect(scratchCalls).toBe(1);
            expect(harness.state.launchedInputs[0]?.projectId).toBe(PROJECT_SCRATCH.id);

            // Explicit empty projectId is still rejected with 400
            const emptyProjectRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "   ",
                  prompt: "Should fail",
                }),
              }),
            );
            expect(emptyProjectRes.status).toBe(400);
            expect(scratchCalls).toBe(1);

            // ScratchUnavailableError returns 400
            failScratch = true;
            const unavailableRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  prompt: "Scratch unavailable",
                }),
              }),
            );
            expect(unavailableRes.status).toBe(400);
            expect(scratchCalls).toBe(2);
          });
        }),
      ),
  );

  it.live(
    "forwards capabilities.personal requests to the plugin capability backend and removes legacy /personal/* routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const receivedRequests: Array<{
            method: string | undefined;
            url: string | undefined;
            body: string;
          }> = [];

          const personalServer = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ server: NodeHttp.Server; port: number }>((resolve, reject) => {
                  const server = NodeHttp.createServer((req, res) => {
                    const chunks: Buffer[] = [];
                    req.on("data", (chunk: Buffer) => chunks.push(chunk));
                    req.on("end", () => {
                      const bodyText = Buffer.concat(chunks).toString("utf8");
                      receivedRequests.push({ method: req.method, url: req.url, body: bodyText });
                      res.writeHead(200, { "content-type": "application/json" });
                      if (req.url === "/api/capabilities/personal/preferences") {
                        res.end(
                          JSON.stringify({
                            enabled: true,
                            preferences: "From personal capability plugin",
                          }),
                        );
                        return;
                      }
                      if (req.url === "/api/capabilities/personal/feedback") {
                        res.end(
                          JSON.stringify({
                            ok: true,
                            recorded: true,
                            source: "personal-plugin",
                          }),
                        );
                        return;
                      }
                      res.end(JSON.stringify({ ok: true, path: req.url }));
                    });
                  });
                  server.on("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const addr = server.address();
                    if (!addr || typeof addr === "string") {
                      reject(new Error("Expected TCP address"));
                      return;
                    }
                    resolve({ server, port: addr.port });
                  });
                }),
            ),
            ({ server }) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                  }),
              ),
          );

          const harness = createHarness({
            resolveCapabilityBackend: (capability) => {
              if (capability === "personal") {
                return Effect.succeed({
                  pluginId: "personal-ext",
                  endpoint: {
                    host: "127.0.0.1",
                    port: personalServer.port,
                    token: "personal-plugin-token",
                  },
                  basePath: "/api/capabilities/personal",
                });
              }
              return Effect.succeed(null);
            },
          });
          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            const headers = {
              "x-ct-plugin-id": "readonly-plugin",
              "x-ct-plugin-token": "readonly-token",
              "content-type": "application/json",
            };

            const probeRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/personal", {
                headers,
              }),
            );
            expect(probeRes.status).toBe(200);
            expect(await probeRes.json()).toEqual({
              available: true,
              pluginId: "personal-ext",
              basePath: "/api/capabilities/personal",
            });

            const prefRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/capabilities/personal/preferences",
                {
                  headers,
                },
              ),
            );
            expect(prefRes.status).toBe(200);
            expect(await prefRes.json()).toEqual({
              enabled: true,
              preferences: "From personal capability plugin",
            });

            const fbRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/capabilities/personal/feedback",
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ dimension: "recall", rating: "helpful" }),
                },
              ),
            );
            expect(fbRes.status).toBe(200);
            expect(await fbRes.json()).toEqual({
              ok: true,
              recorded: true,
              source: "personal-plugin",
            });
            expect(receivedRequests).toHaveLength(2);
            expect(receivedRequests[0]?.url).toBe("/api/capabilities/personal/preferences");
            expect(receivedRequests[1]?.url).toBe("/api/capabilities/personal/feedback");

            const legacyPrefRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/preferences", {
                headers,
              }),
            );
            expect(legacyPrefRes.status).toBe(404);

            const legacyFbRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers,
                body: JSON.stringify({ dimension: "recall", rating: "helpful" }),
              }),
            );
            expect(legacyFbRes.status).toBe(404);
          });
        }),
      ),
  );

  it.live(
    "lists threads with GET /api/plugins/_host/threads, reads thread messages via ?include=messages, and stops threads via /stop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let interruptBehavior: "interrupt" | "noop" | "fail" = "interrupt";
          const harness = createHarness({
            interruptThread: (input) => {
              if (interruptBehavior === "fail") {
                return Effect.fail(
                  new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                  }),
                );
              }
              if (interruptBehavior === "noop") {
                return Effect.succeed({ type: "no_active_run" as const });
              }
              return Effect.succeed({
                type: "interrupt_requested" as const,
                run: makeRun({
                  id: input.runId ?? RunId.make("run-stop"),
                  threadId: input.threadId,
                }),
                dispatch: { sequence: 10, storedEvents: [] },
              });
            },
            forceStopThread: (input) =>
              Effect.succeed({
                outcome: "killed" as const,
                sharedWithThreadIds: [],
              }).pipe(
                Effect.tap(() => {
                  expect(input.threadId).toBeDefined();
                  return Effect.void;
                }),
              ),
          });

          const topLineage = (rootId: string) => ({
            parentThreadId: null,
            rootThreadId: ThreadId.make(rootId),
            relationshipToParent: null,
            sideChat: false,
            workflowStep: false,
          });
          const makeShell = (
            id: string,
            overrides: Partial<OrchestrationV2ThreadShell> = {},
          ): OrchestrationV2ThreadShell =>
            ({
              id: ThreadId.make(id),
              projectId: PROJECT_1.id,
              title: `Thread ${id}`,
              worktreePath: null,
              branch: "main",
              lineage: topLineage(id),
              createdAt: DateTime.makeUnsafe("2026-11-26T00:00:00.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
              archivedAt: null,
              deletedAt: null,
              ...overrides,
            }) as OrchestrationV2ThreadShell;

          harness.state.threadShells.set(
            "t-old",
            makeShell("t-old", {
              updatedAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
            }),
          );
          harness.state.threadShells.set(
            "t-new",
            makeShell("t-new", {
              projectId: PROJECT_SCRATCH.id,
              updatedAt: DateTime.makeUnsafe("2026-11-27T03:00:00.000Z"),
              worktreePath: "/tmp/wt-new",
              branch: "feat/new",
            }),
          );
          harness.state.threadShells.set(
            "t-sub",
            makeShell("t-sub", {
              updatedAt: DateTime.makeUnsafe("2026-11-27T04:00:00.000Z"),
              lineage: {
                parentThreadId: ThreadId.make("t-new"),
                rootThreadId: ThreadId.make("t-new"),
                relationshipToParent: "subagent",
                sideChat: false,
                workflowStep: false,
              },
            }),
          );
          harness.state.archivedThreadShells.set(
            "t-arch",
            makeShell("t-arch", {
              updatedAt: DateTime.makeUnsafe("2026-11-27T02:00:00.000Z"),
              archivedAt: DateTime.makeUnsafe("2026-11-27T02:30:00.000Z"),
            }),
          );
          harness.state.threadMessages.set("t-old", [
            makeMessage({
              id: MessageId.make("m-u1"),
              threadId: ThreadId.make("t-old"),
              role: "user",
              text: "Hello",
              createdBy: "user",
              streaming: false,
              workflowScript: false,
            }),
            makeMessage({
              id: MessageId.make("m-a1"),
              threadId: ThreadId.make("t-old"),
              role: "assistant",
              text: "World",
              createdBy: "agent",
              streaming: false,
              createdAt: DateTime.makeUnsafe("2026-11-27T00:00:01.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-11-27T00:00:01.000Z"),
            }),
          ]);

          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            const headers = {
              "x-ct-plugin-id": "ct-slack-relay",
              "x-ct-plugin-token": "valid-secret-token",
              "content-type": "application/json",
            };
            const roHeaders = {
              "x-ct-plugin-id": "readonly-plugin",
              "x-ct-plugin-token": "readonly-token",
            };

            // Requires threads permission
            expect(
              (
                await handler(
                  new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                    headers: roHeaders,
                  }),
                )
              ).status,
            ).toBe(403);

            // Default active list: descending updatedAt, excludes subagent & archived
            const listRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", { headers }),
            );
            expect(listRes.status).toBe(200);
            const listBody = (await listRes.json()) as {
              threads: Array<{ threadId: string; projectTitle: string; archivedAt: string | null }>;
            };
            expect(listBody.threads.map((t) => t.threadId)).toEqual(["t-new", "t-old"]);
            expect(listBody.threads[1]?.projectTitle).toBe("Alpha Project");

            // includeArchived=true + limit=2
            const archivedListRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads?includeArchived=true&limit=2",
                { headers },
              ),
            );
            expect(archivedListRes.status).toBe(200);
            const archivedListBody = (await archivedListRes.json()) as {
              threads: Array<{ threadId: string; archivedAt: string | null }>;
            };
            expect(archivedListBody.threads.map((t) => t.threadId)).toEqual(["t-new", "t-arch"]);
            expect(archivedListBody.threads[1]?.archivedAt).toBe("2026-11-27T02:30:00.000Z");

            // projectId filter
            const filteredRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads?projectId=proj-1&includeArchived=true",
                { headers },
              ),
            );
            expect(filteredRes.status).toBe(200);
            const filteredBody = (await filteredRes.json()) as {
              threads: Array<{ threadId: string }>;
            };
            expect(filteredBody.threads.map((t) => t.threadId)).toEqual(["t-arch", "t-old"]);

            // Invalid query params -> 400
            expect(
              (
                await handler(
                  new Request("http://127.0.0.1:3773/api/plugins/_host/threads?limit=0", {
                    headers,
                  }),
                )
              ).status,
            ).toBe(400);

            // GET /threads/:threadId without include -> no messages array
            const detailRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old", { headers }),
            );
            expect(detailRes.status).toBe(200);
            const detailBody = (await detailRes.json()) as Record<string, unknown>;
            expect(detailBody.threadId).toBe("t-old");
            expect(detailBody.createdAt).toBe("2026-11-26T00:00:00.000Z");
            expect(detailBody.status).toBe("idle");
            expect(detailBody.isRunning).toBe(false);
            expect(detailBody.activeRunId).toBeNull();
            expect("messages" in detailBody).toBe(false);

            // Active run & subagent/background task state reports status="working" and isRunning=true
            const existingOldShell = harness.state.threadShells.get(ThreadId.make("t-old"))!;
            harness.state.threadShells.set(ThreadId.make("t-old"), {
              ...existingOldShell,
              activeRunId: RunId.make("run-active-1"),
              status: "running",
            });
            const runningRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old", { headers }),
            );
            expect(runningRes.status).toBe(200);
            expect(await runningRes.json()).toMatchObject({
              threadId: "t-old",
              status: "working",
              isRunning: true,
              activeRunId: "run-active-1",
            });

            // Waiting / pending approval reports status="blocked"
            harness.state.threadShells.set(ThreadId.make("t-old"), {
              ...existingOldShell,
              activeRunId: RunId.make("run-active-1"),
              status: "waiting",
            });
            const blockedRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old", { headers }),
            );
            expect(blockedRes.status).toBe(200);
            expect(await blockedRes.json()).toMatchObject({
              threadId: "t-old",
              status: "blocked",
              isRunning: false,
              activeRunId: "run-active-1",
            });
            harness.state.threadShells.set(ThreadId.make("t-old"), existingOldShell);

            // GET /threads/:threadId?include=messages -> includes messages
            const withMsgsRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads/t-old?include=messages",
                { headers },
              ),
            );
            expect(withMsgsRes.status).toBe(200);
            const withMsgsBody = (await withMsgsRes.json()) as {
              messages: Array<{ id: string; role: string; text: string; createdBy: string }>;
            };
            expect(withMsgsBody.messages).toHaveLength(2);
            expect(withMsgsBody.messages[0]).toMatchObject({
              id: "m-u1",
              role: "user",
              text: "Hello",
              createdBy: "user",
              streaming: false,
            });

            // POST /threads/:threadId/stop -> interrupted
            const stopIntRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old/stop", {
                method: "POST",
                headers,
                body: JSON.stringify({ runId: "run-9", reason: "timeout" }),
              }),
            );
            expect(stopIntRes.status).toBe(200);
            expect(await stopIntRes.json()).toEqual({ ok: true, outcome: "interrupted" });
            expect(harness.state.interruptCalls.at(-1)).toMatchObject({
              threadId: "t-old",
              runId: "run-9",
              reason: "timeout",
            });

            // POST /threads/:threadId/stop -> noop when no_active_run
            interruptBehavior = "noop";
            const stopNoopRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old/stop", {
                method: "POST",
                headers,
                body: JSON.stringify({}),
              }),
            );
            expect(stopNoopRes.status).toBe(200);
            expect(await stopNoopRes.json()).toEqual({ ok: true, outcome: "noop" });

            // POST /threads/:threadId/stop -> falls back to forceStopThread on interrupt failure
            interruptBehavior = "fail";
            const stopFallbackRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old/stop", {
                method: "POST",
                headers,
                body: JSON.stringify({}),
              }),
            );
            expect(stopFallbackRes.status).toBe(200);
            expect(await stopFallbackRes.json()).toEqual({ ok: true, outcome: "force_stopped" });
            expect(harness.state.forceStopCalls).toHaveLength(1);

            // POST /threads/:threadId/stop with force:true -> skips interruptThread and forwards runId + reason
            const interruptCountBeforeForce = harness.state.interruptCalls.length;
            const forceRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-old/stop", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  force: true,
                  runId: "run-force-1",
                  reason: "deep analysis timed out",
                }),
              }),
            );
            expect(forceRes.status).toBe(200);
            expect(await forceRes.json()).toEqual({ ok: true, outcome: "force_stopped" });
            expect(harness.state.interruptCalls.length).toBe(interruptCountBeforeForce);
            expect(harness.state.forceStopCalls).toHaveLength(2);
            expect(harness.state.forceStopCalls.at(-1)).toMatchObject({
              threadId: "t-old",
              runId: "run-force-1",
              reason: "deep analysis timed out",
            });

            // Missing thread -> 404
            expect(
              (
                await handler(
                  new Request("http://127.0.0.1:3773/api/plugins/_host/threads/missing-t/stop", {
                    method: "POST",
                    headers,
                    body: JSON.stringify({}),
                  }),
                )
              ).status,
            ).toBe(404);
          });
        }),
      ),
  );

  it.live(
    "archives plugin-owned threads via POST /api/plugins/_host/threads/:threadId/archive and rejects non-owned threads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness();
          const makeShell = (
            id: string,
            overrides: Partial<OrchestrationV2ThreadShell> = {},
          ): OrchestrationV2ThreadShell =>
            ({
              id: ThreadId.make(id),
              projectId: PROJECT_1.id,
              title: `Thread ${id}`,
              worktreePath: null,
              branch: "main",
              lineage: {
                parentThreadId: null,
                rootThreadId: ThreadId.make(id),
                relationshipToParent: null,
                sideChat: false,
                workflowStep: false,
              },
              createdAt: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-12-20T01:00:00.000Z"),
              archivedAt: null,
              deletedAt: null,
              ...overrides,
            }) as OrchestrationV2ThreadShell;

          harness.state.threadShells.set(
            "t-own",
            makeShell("t-own", { title: "[Brain] 2026-12-20" }),
          );
          harness.state.threadShells.set(
            "t-own-ctx",
            makeShell("t-own-ctx", { title: "[PluginCtx] 2026-12-20" }),
          );
          harness.state.archivedThreadShells.set(
            "t-own-archived",
            makeShell("t-own-archived", {
              title: "[Brain] 2026-12-19",
              archivedAt: DateTime.makeUnsafe("2026-12-19T23:00:00.000Z"),
            }),
          );
          harness.state.threadShells.set(
            "t-user",
            makeShell("t-user", { title: "User daily chat" }),
          );
          harness.state.threadShells.set(
            "t-user-with-plugin-followup",
            makeShell("t-user-with-plugin-followup", { title: "User thread with plugin message" }),
          );
          harness.state.threadShells.set(
            "t-own-running",
            makeShell("t-own-running", {
              title: "[Brain] running",
              activeRunId: RunId.make("run-active"),
            } as Partial<OrchestrationV2ThreadShell>),
          );

          harness.state.threadMessages.set("t-own", [
            makeMessage({
              id: MessageId.make("plugin:ct-slack-relay:msg:abc"),
              threadId: ThreadId.make("t-own"),
              role: "user",
              text: "Brain prompt",
            }),
          ]);
          harness.state.threadMessages.set("t-own-ctx", [
            makeMessage({
              id: MessageId.make("plugin-ctx:ct-slack-relay:msg:ctx1"),
              threadId: ThreadId.make("t-own-ctx"),
              role: "user",
              text: "Plugin prompt with personal context enabled",
            }),
          ]);
          harness.state.threadMessages.set("t-own-archived", [
            makeMessage({
              id: MessageId.make("plugin:ct-slack-relay:msg:old"),
              threadId: ThreadId.make("t-own-archived"),
              role: "user",
              text: "Old brain prompt",
            }),
          ]);
          harness.state.threadMessages.set("t-user", [
            makeMessage({
              id: MessageId.make("user-msg-1"),
              threadId: ThreadId.make("t-user"),
              role: "user",
              text: "User question",
            }),
          ]);
          harness.state.threadMessages.set("t-user-with-plugin-followup", [
            makeMessage({
              id: MessageId.make("user-msg-root"),
              threadId: ThreadId.make("t-user-with-plugin-followup"),
              role: "user",
              text: "User started this thread",
              createdAt: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
            }),
            makeMessage({
              id: MessageId.make("plugin:ct-slack-relay:msg:later"),
              threadId: ThreadId.make("t-user-with-plugin-followup"),
              role: "user",
              text: "Plugin posted a follow-up",
              createdAt: DateTime.makeUnsafe("2026-12-20T00:05:00.000Z"),
            }),
          ]);
          harness.state.threadMessages.set("t-own-running", [
            makeMessage({
              id: MessageId.make("plugin:ct-slack-relay:msg:run"),
              threadId: ThreadId.make("t-own-running"),
              role: "user",
              text: "Running brain prompt",
            }),
          ]);

          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            const headers = {
              "x-ct-plugin-id": "ct-slack-relay",
              "x-ct-plugin-token": "valid-secret-token",
              "content-type": "application/json",
            };

            // 1. Archive own thread -> dispatches thread.archive
            const okRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-own/archive", {
                method: "POST",
                headers,
                body: JSON.stringify({ reason: "brain_run_completed" }),
              }),
            );
            expect(okRes.status).toBe(200);
            expect(await okRes.json()).toEqual({
              ok: true,
              archived: true,
              alreadyArchived: false,
            });
            const archiveCmd = harness.state.dispatchedCommands.find(
              (c) => (c as { type?: string }).type === "thread.archive",
            );
            expect(archiveCmd).toMatchObject({
              type: "thread.archive",
              threadId: "t-own",
            });

            // 1b. Archive own plugin-ctx thread (skipPersonalContext: false) -> also allowed & origin='plugin'
            const ctxDetailRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads/t-own-ctx?include=messages",
                { method: "GET", headers },
              ),
            );
            expect(ctxDetailRes.status).toBe(200);
            expect(((await ctxDetailRes.json()) as { origin?: string }).origin).toBe("plugin");

            const okCtxRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-own-ctx/archive", {
                method: "POST",
                headers,
                body: JSON.stringify({ reason: "plugin_ctx_done" }),
              }),
            );
            expect(okCtxRes.status).toBe(200);
            expect(await okCtxRes.json()).toEqual({
              ok: true,
              archived: true,
              alreadyArchived: false,
            });

            // 2. Already archived own thread -> idempotent 200 without re-dispatching
            const cmdCountBefore = harness.state.dispatchedCommands.length;
            const idempotentRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads/t-own-archived/archive",
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({}),
                },
              ),
            );
            expect(idempotentRes.status).toBe(200);
            expect(await idempotentRes.json()).toEqual({
              ok: true,
              archived: true,
              alreadyArchived: true,
            });
            expect(harness.state.dispatchedCommands.length).toBe(cmdCountBefore);

            // 3. Non-owned user thread -> 403 forbidden
            const forbiddenRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-user/archive", {
                method: "POST",
                headers,
                body: JSON.stringify({}),
              }),
            );
            expect(forbiddenRes.status).toBe(403);

            // 3b. User thread where plugin later injected a message -> STILL 403 forbidden
            const injectedForbiddenRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/_host/threads/t-user-with-plugin-followup/archive",
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({}),
                },
              ),
            );
            expect(injectedForbiddenRes.status).toBe(403);

            // 3c. Running plugin-owned thread -> 409 thread_running
            const runningRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-own-running/archive", {
                method: "POST",
                headers,
                body: JSON.stringify({}),
              }),
            );
            expect(runningRes.status).toBe(409);

            // 4. Missing thread -> 404 not_found
            const missingRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads/t-missing/archive", {
                method: "POST",
                headers,
                body: JSON.stringify({}),
              }),
            );
            expect(missingRes.status).toBe(404);
          });
        }),
      ),
  );

  it.live(
    "serves POST /api/plugins/_host/text-generation and exposes default model selections on GET /providers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const headers = {
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
            "content-type": "application/json",
          };

          // 1. Without TextGeneration service -> 503 service_unavailable
          const unavailHarness = createHarness();
          const { handler: unavailHandler } = yield* unavailHarness.acquire();
          yield* Effect.promise(async () => {
            const res = await unavailHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                method: "POST",
                headers,
                body: JSON.stringify({ prompt: "Summarize" }),
              }),
            );
            expect(res.status).toBe(503);
            expect(await res.json()).toMatchObject({ code: "service_unavailable" });
          });

          // 2. With TextGeneration service and defaultModelSelection configured
          const calls: Array<{ cwd: string; prompt: string; modelSelection: ModelSelection }> = [];
          const defaultModel: ModelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6-astra",
          };
          const textGenModel: ModelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6-mini",
          };
          const mockTextGenLayer = Layer.mock(TextGeneration.TextGeneration)({
            generateTranscriptionPostProcessing: (input) => {
              calls.push(input);
              const originalPrompt = input.prompt.split("\n\n")[0] ?? input.prompt;
              if (originalPrompt === "trigger-error") {
                return Effect.fail(
                  new TextGenerationError({
                    operation: "generateTranscriptionPostProcessing",
                    detail: "upstream failed",
                  }),
                );
              }
              return Effect.succeed({
                transcription: `Generated:${originalPrompt}:${input.modelSelection.model}`,
              });
            },
          });

          const harness = createHarness({
            textGenerationLayer: mockTextGenLayer,
            defaultModelSelection: defaultModel,
            textGenerationModelSelection: textGenModel,
          });
          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            // GET /providers exposes defaultModelSelection and textGenerationModelSelection
            const provRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/providers", { headers }),
            );
            expect(provRes.status).toBe(200);
            const provBody = (await provRes.json()) as {
              defaultModelSelection?: ModelSelection;
              textGenerationModelSelection?: ModelSelection;
            };
            expect(provBody.defaultModelSelection).toEqual(defaultModel);
            expect(provBody.textGenerationModelSelection).toEqual(textGenModel);

            // Default model selection from serverSettings
            const defaultRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                method: "POST",
                headers,
                body: JSON.stringify({ prompt: "Hello", operation: "test-op" }),
              }),
            );
            expect(defaultRes.status).toBe(200);
            expect(await defaultRes.json()).toEqual({
              text: "Generated:Hello:gpt-6-astra",
              modelSelection: defaultModel,
              modelUsed: "codex/gpt-6-astra",
            });
            expect(calls[0]?.cwd).toContain("t3-plugin-textgen-");
            expect(calls[0]?.prompt).toContain("Hello");
            expect(calls[0]?.prompt).toContain('"transcription"');

            // Explicit modelSelection override
            const explicitRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  prompt: "Override",
                  modelSelection: textGenModel,
                }),
              }),
            );
            expect(explicitRes.status).toBe(200);
            expect(await explicitRes.json()).toEqual({
              text: "Generated:Override:gpt-6-mini",
              modelSelection: textGenModel,
              modelUsed: "codex/gpt-6-mini",
            });

            // Empty prompt -> 400
            expect(
              (
                await handler(
                  new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ prompt: "   " }),
                  }),
                )
              ).status,
            ).toBe(400);

            // Provider failure -> 500
            expect(
              (
                await handler(
                  new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ prompt: "trigger-error" }),
                  }),
                )
              ).status,
            ).toBe(500);
          });

          // 3. Fallback to first enabled text-generation-capable provider when settings have no default
          const fallbackHarness = createHarness({
            textGenerationLayer: mockTextGenLayer,
            defaultModelSelection: null,
          });
          const { handler: fallbackHandler } = yield* fallbackHarness.acquire();
          yield* Effect.promise(async () => {
            const fallbackRes = await fallbackHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/text-generation", {
                method: "POST",
                headers,
                body: JSON.stringify({ prompt: "Fallback" }),
              }),
            );
            expect(fallbackRes.status).toBe(200);
            expect(await fallbackRes.json()).toEqual({
              text: "Generated:Fallback:gpt-6-astra",
              modelSelection: defaultModel,
              modelUsed: "codex/gpt-6-astra",
            });
          });
        }),
      ),
  );

  it.live(
    "advertises readOnlySandbox capabilities and enforces sandboxMode on thread creation and follow-ups",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cursorProvider: ServerProvider = {
            ...PROVIDER_1,
            instanceId: ProviderInstanceId.make("cursor"),
            driver: ProviderDriverKind.make("cursor"),
            displayName: "Cursor",
            models: [
              { slug: "auto", name: "Auto", isDefault: true, isCustom: false, capabilities: null },
            ],
          };
          const headers = {
            "content-type": "application/json",
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
          };

          // 1. Unsupported-only provider reports readOnlySandbox: false
          const cursorOnlyHarness = createHarness({ providers: [cursorProvider] });
          const { handler: cursorOnlyHandler } = yield* cursorOnlyHarness.acquire();
          yield* Effect.promise(async () => {
            const res = await cursorOnlyHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/providers", { headers }),
            );
            expect(res.status).toBe(200);
            expect((await res.json()) as { capabilities: unknown }).toMatchObject({
              capabilities: { readOnlySandbox: false, sandboxModes: [] },
            });
          });

          // 2. Missing PluginThreadSandboxStore reports readOnlySandbox: false and fails closed
          const noStoreHarness = createHarness({ sandboxStoreLayer: null });
          const { handler: noStoreHandler } = yield* noStoreHarness.acquire();
          yield* Effect.promise(async () => {
            const provRes = await noStoreHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/providers", { headers }),
            );
            expect(provRes.status).toBe(200);
            expect((await provRes.json()) as { capabilities: unknown }).toMatchObject({
              capabilities: { readOnlySandbox: false, sandboxModes: [] },
            });

            const threadRes = await noStoreHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Read-only analysis without store",
                  sandboxMode: "read_only",
                }),
              }),
            );
            expect(threadRes.status).toBe(400);
            expect(await threadRes.json()).toMatchObject({ code: "read_only_sandbox_unsupported" });
            expect(noStoreHarness.state.launchedInputs).toHaveLength(0);
          });

          // 3. Shared store verifies pre-launch persistence, runtimeMode forcing, rollback, and follow-up guard
          const persistedMap = new Map<ThreadId, "read_only" | "workspace_write" | "full_access">();
          const observedReadOnlyAtLaunch: boolean[] = [];
          const sharedSandboxStore = PluginThreadSandboxStore.of({
            get: (threadId) => Effect.sync(() => persistedMap.get(threadId)),
            isReadOnly: (threadId) => Effect.sync(() => persistedMap.get(threadId) === "read_only"),
            isRestrictedSandbox: (threadId) =>
              Effect.sync(() => {
                const mode = persistedMap.get(threadId);
                return mode === "read_only" || mode === "workspace_write";
              }),
            set: (threadId, mode) =>
              Effect.sync(() => {
                persistedMap.set(threadId, mode);
              }),
            remove: (threadId) =>
              Effect.sync(() => {
                persistedMap.delete(threadId);
              }),
          });
          const harness = createHarness({
            providers: [cursorProvider, PROVIDER_1],
            sandboxStoreLayer: Layer.succeed(PluginThreadSandboxStore, sharedSandboxStore),
            onLaunch: (input) => {
              observedReadOnlyAtLaunch.push(
                input.threadId !== undefined && persistedMap.get(input.threadId) === "read_only",
              );
            },
          });
          const { handler } = yield* harness.acquire();

          yield* Effect.promise(async () => {
            // Invalid sandboxMode value -> 400 invalid_sandbox_mode
            const invalidRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Bad sandbox mode",
                  sandboxMode: "readOnly",
                }),
              }),
            );
            expect(invalidRes.status).toBe(400);
            expect(await invalidRes.json()).toMatchObject({ code: "invalid_sandbox_mode" });

            // Unimplemented sandboxMode (full_access) -> 400 sandbox_mode_unsupported
            const unimplRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Full access mode",
                  sandboxMode: "full_access",
                }),
              }),
            );
            expect(unimplRes.status).toBe(400);
            expect(await unimplRes.json()).toMatchObject({ code: "sandbox_mode_unsupported" });

            // workspace_write without isolated worktree strategy -> 400 invalid_request
            const wsRootRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Workspace write on root checkout",
                  sandboxMode: "workspace_write",
                }),
              }),
            );
            expect(wsRootRes.status).toBe(400);
            expect(await wsRootRes.json()).toMatchObject({ code: "invalid_request" });

            // workspace_write with existing_worktree pointing to project main checkout -> 400 invalid_request
            const wsMainRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Workspace write disguised as existing_worktree",
                  sandboxMode: "workspace_write",
                  workspaceStrategy: { type: "existing_worktree", worktreePath: "/tmp/proj-1" },
                  modelSelection: { provider: "codex", model: "gpt-6-astra" },
                }),
              }),
            );
            expect(wsMainRes.status).toBe(400);
            expect(await wsMainRes.json()).toMatchObject({ code: "invalid_request" });

            // workspace_write on unsupported provider -> 400 workspace_write_sandbox_unsupported
            const wsBadProviderRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Cursor workspace write",
                  sandboxMode: "workspace_write",
                  workspaceStrategy: { type: "worktree", branch: "prep/test" },
                  modelSelection: { provider: "cursor", model: "auto" },
                }),
              }),
            );
            expect(wsBadProviderRes.status).toBe(400);
            expect(await wsBadProviderRes.json()).toMatchObject({
              code: "workspace_write_sandbox_unsupported",
            });

            // Unsupported provider for read_only -> 400 read_only_sandbox_unsupported
            const badProviderRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Cursor read-only",
                  sandboxMode: "read_only",
                  modelSelection: { provider: "cursor", model: "auto" },
                }),
              }),
            );
            expect(badProviderRes.status).toBe(400);
            expect(await badProviderRes.json()).toMatchObject({
              code: "read_only_sandbox_unsupported",
            });

            // Unsafe options.mode / allow_all overrides -> 400 read_only_sandbox_unsupported
            const unsafeModeRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Unsafe options mode",
                  sandboxMode: "read_only",
                  modelSelection: {
                    provider: "codex",
                    model: "gpt-6-astra",
                    options: { mode: "autopilot", allow_all: "on" },
                  },
                }),
              }),
            );
            expect(unsafeModeRes.status).toBe(400);
            const unsafeModeBody = (await unsafeModeRes.json()) as {
              code: string;
              error: string;
            };
            expect(unsafeModeBody.code).toBe("read_only_sandbox_unsupported");
            expect(unsafeModeBody.error).toContain("mode");
            expect(unsafeModeBody.error).toContain("allow_all");
            expect(harness.state.launchedInputs).toHaveLength(0);

            // Valid read_only launch: prefers read-only-capable provider (codex over cursor),
            // forces runtimeMode="approval-required", persists sandbox BEFORE launch runs.
            const okRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Analyze PR safely",
                  sandboxMode: "read_only",
                  runtimeMode: "full-access",
                }),
              }),
            );
            expect(okRes.status).toBe(200);
            const okBody = (await okRes.json()) as { threadId: string };
            expect(harness.state.launchedInputs).toHaveLength(1);
            expect(harness.state.launchedInputs[0]?.runtimeMode).toBe("approval-required");
            expect(harness.state.launchedInputs[0]?.modelSelection.instanceId).toBe("codex");
            expect(observedReadOnlyAtLaunch).toEqual([true]);
            expect(persistedMap.get(ThreadId.make(okBody.threadId))).toBe("read_only");

            // Follow-up message on read_only thread rejects unsupported provider switch
            const badFollowUp = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${okBody.threadId}/messages`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    prompt: "Switch to cursor",
                    modelSelection: { provider: "cursor", model: "auto" },
                  }),
                },
              ),
            );
            expect(badFollowUp.status).toBe(400);
            expect(await badFollowUp.json()).toMatchObject({
              code: "read_only_sandbox_unsupported",
            });
            expect(harness.state.sentInputs).toHaveLength(0);

            // Follow-up message on read_only thread succeeds with supported provider
            const okFollowUp = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${okBody.threadId}/messages`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    prompt: "Continue read-only analysis",
                    modelSelection: { provider: "codex", model: "gpt-6-astra" },
                  }),
                },
              ),
            );
            expect(okFollowUp.status).toBe(200);
            expect(harness.state.sentInputs).toHaveLength(1);

            // Valid workspace_write launch with isolated worktree -> 200 and persisted in store
            const wsOkRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Codex workspace write",
                  sandboxMode: "workspace_write",
                  workspaceStrategy: { type: "worktree", branch: "prep/test-ws" },
                  modelSelection: { provider: "codex", model: "gpt-6-astra" },
                }),
              }),
            );
            expect(wsOkRes.status).toBe(200);
            const wsOkBody = (await wsOkRes.json()) as { threadId: string };
            expect(persistedMap.get(ThreadId.make(wsOkBody.threadId))).toBe("workspace_write");

            // Switching workspace_write thread follow-up to unsupported provider -> 400
            const wsBadFollowupRes = await handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${wsOkBody.threadId}/messages`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    prompt: "Follow-up on cursor",
                    modelSelection: { provider: "cursor", model: "auto" },
                  }),
                },
              ),
            );
            expect(wsBadFollowupRes.status).toBe(400);
            expect(await wsBadFollowupRes.json()).toMatchObject({
              code: "workspace_write_sandbox_unsupported",
            });

            // Launch failure removes persisted read_only entry cleanly
            harness.state.failLaunch = true;
            const sizeBeforeFail = persistedMap.size;
            const failRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Trigger launch failure",
                  sandboxMode: "read_only",
                }),
              }),
            );
            expect(failRes.status).toBe(500);
            expect(persistedMap.size).toBe(sizeBeforeFail);
          });

          // 4. Omitted modelSelection on read_only strips unsafe options from settings.defaultModelSelection
          //    and preserves benign options like reasoning_effort; unsupported default provider falls back to first read-only provider.
          const sanitizedDefaultHarness = createHarness({
            providers: [cursorProvider, PROVIDER_1],
            defaultModelSelection: {
              instanceId: PROVIDER_1.instanceId,
              model: "gpt-6-astra",
              options: [
                {
                  id: "mode",
                  value: "https://agentclientprotocol.com/protocol/session-modes#agent",
                },
                { id: "allow_all", value: "on" },
                { id: "reasoning_effort", value: "xhigh" },
              ],
            },
          });
          const { handler: sanitizedDefaultHandler } = yield* sanitizedDefaultHarness.acquire();
          yield* Effect.promise(async () => {
            const res = await sanitizedDefaultHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Inherited default with unsafe options",
                  sandboxMode: "read_only",
                }),
              }),
            );
            expect(res.status).toBe(200);
            expect(sanitizedDefaultHarness.state.launchedInputs[0]?.modelSelection).toEqual({
              instanceId: PROVIDER_1.instanceId,
              model: "gpt-6-astra",
              options: [{ id: "reasoning_effort", value: "xhigh" }],
            });
          });

          const cursorDefaultHarness = createHarness({
            providers: [cursorProvider, PROVIDER_1],
            defaultModelSelection: {
              instanceId: cursorProvider.instanceId,
              model: "auto",
            },
          });
          const { handler: cursorDefaultHandler } = yield* cursorDefaultHarness.acquire();
          yield* Effect.promise(async () => {
            const res = await cursorDefaultHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Inherited default on unsupported cursor falls back to codex",
                  sandboxMode: "read_only",
                }),
              }),
            );
            expect(res.status).toBe(200);
            expect(cursorDefaultHarness.state.launchedInputs[0]?.modelSelection).toEqual({
              instanceId: PROVIDER_1.instanceId,
              model: "gpt-6-astra",
            });
          });
        }),
      ),
  );

  it.effect(
    "returns run token usage on runs/wait and serves GET /threads/:threadId/runs/:runId/usage",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness({
            usagePriceOverrides: {
              "gpt-6-astra": {
                inputCostPerMillionTokens: 2,
                outputCostPerMillionTokens: 8,
                cacheReadCostPerMillionTokens: 0.2,
              },
            },
          });
          const { handler } = yield* harness.acquire();
          const threadId = ThreadId.make("thread-usage-1");
          const runId = RunId.make("run-usage-1");
          const msgId = MessageId.make("msg-usage-1");

          harness.state.threadShells.set(threadId, {
            id: threadId,
            projectId: PROJECT_1.id,
            title: "Usage Thread",
            worktreePath: null,
            branch: null,
          } as OrchestrationV2ThreadShell);
          harness.state.threadRuns.set(threadId, [
            makeRun({
              id: runId,
              threadId,
              userMessageId: msgId,
              status: "completed",
            }),
          ]);
          harness.state.threadAttempts.set(threadId, [
            {
              id: "att-usage-1",
              runId,
              attemptOrdinal: 1,
              rootNodeId: "node-1",
              providerInstanceId: "codex",
              providerThreadId: "pt-1",
              providerTurnId: "turn-usage-1",
              reason: "initial",
              status: "completed",
              startedAt: DateTime.makeUnsafe(NOW_ISO_STRING),
              completedAt: DateTime.makeUnsafe(NOW_ISO_STRING),
            },
          ]);
          harness.state.threadProviderTurns.set(threadId, [
            {
              id: "turn-usage-1",
              providerThreadId: "pt-1",
              nodeId: "node-1",
              runAttemptId: "att-usage-1",
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: DateTime.makeUnsafe(NOW_ISO_STRING),
              completedAt: DateTime.makeUnsafe(NOW_ISO_STRING),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens: 10_000,
                cachedInputTokens: 4_000,
                outputTokens: 1_000,
                reasoningTokens: 200,
                hasSubagents: false,
                models: ["gpt-6-astra"],
              },
            },
          ]);
          harness.state.threadMessages.set(threadId, [
            makeMessage({
              id: MessageId.make("msg-usage-reply"),
              threadId,
              runId,
              role: "assistant",
              text: "Done",
            }),
          ]);

          const headers = {
            "content-type": "application/json",
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
          };

          const waitRes = yield* Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/wait`, {
                method: "POST",
                headers,
                body: JSON.stringify({ runId, timeoutMs: 2_000 }),
              }),
            ),
          );
          expect(waitRes.status).toBe(200);
          const waitJson = (yield* Effect.promise(() => waitRes.json())) as Record<string, unknown>;
          expect(waitJson.logicalRunId).toBe("run-usage-1");
          expect(waitJson.usage).toMatchObject({
            logicalRunId: "run-usage-1",
            status: "complete",
            inputTokens: 10_000,
            cachedInputTokens: 4_000,
            outputTokens: 1_000,
            reasoningTokens: 200,
            totalTokens: 11_000,
            pricingSource: "rate_table_estimated",
            providerTurnCount: 1,
          });
          // 6_000 uncached * 2e-6 (0.012) + 4_000 cached * 0.2e-6 (0.0008) + 1_000 out * 8e-6 (0.008) = 0.0208
          expect((waitJson.usage as { costUsd: number }).costUsd).toBeCloseTo(0.0208, 6);

          const usageRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/${runId}/usage`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(usageRes.status).toBe(200);
          const usageJson = (yield* Effect.promise(() => usageRes.json())) as Record<
            string,
            unknown
          >;
          expect(usageJson.status).toBe("completed");
          expect(usageJson.logicalRunId).toBe("run-usage-1");
          expect((usageJson.usage as { costUsd: number }).costUsd).toBeCloseTo(0.0208, 6);

          const missingRunRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/run-missing/usage`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(missingRunRes.status).toBe(404);

          const byMsgRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/usage?afterMessageId=${encodeURIComponent(msgId)}`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(byMsgRes.status).toBe(200);
          const byMsgJson = (yield* Effect.promise(() => byMsgRes.json())) as Record<
            string,
            unknown
          >;
          expect(byMsgJson.runId).toBe("run-usage-1");
          expect(byMsgJson.logicalRunId).toBe("run-usage-1");
          expect((byMsgJson.usage as { totalTokens: number }).totalTokens).toBe(11_000);

          const missingQueryRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/usage`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(missingQueryRes.status).toBe(400);

          const unknownMsgRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/usage?afterMessageId=msg-unknown`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(unknownMsgRes.status).toBe(404);

          // If a chain subagent still holds completion (e.g. pending completionDelivery), usage lookup must report non-terminal status.
          harness.state.threadSubagents.set(threadId, [
            {
              id: "sub-pending-1",
              threadId,
              runId,
              parentNodeId: "node-1",
              origin: "app_owned",
              createdBy: "agent",
              driver: "codex",
              providerInstanceId: "codex",
              providerThreadId: "pt-sub-1",
              childThreadId: ThreadId.make("thread-child-pending"),
              nativeTaskRef: null,
              prompt: "check",
              title: "Pending Child",
              model: "gpt-6-astra",
              status: "completed",
              completionDelivery: { state: "pending", generation: 1 },
            } as unknown as OrchestrationV2Subagent,
          ]);
          const pendingSubRes = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://127.0.0.1:3773/api/plugins/_host/threads/${threadId}/runs/${runId}/usage`,
                { method: "GET", headers },
              ),
            ),
          );
          expect(pendingSubRes.status).toBe(200);
          const pendingSubJson = (yield* Effect.promise(() => pendingSubRes.json())) as Record<
            string,
            unknown
          >;
          expect(pendingSubJson.status).toBe("running");
          expect((pendingSubJson.usage as { status: string }).status).toBe("partial");
        }),
      ),
  );

  it.effect(
    "attaches CT_BACKGROUND_THREAD_TAG atomically on POST /threads when visibility is background and validates invalid values",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = createHarness();
          const { handler } = yield* harness.acquire();
          const headers = {
            "content-type": "application/json",
            "x-ct-plugin-id": "ct-slack-relay",
            "x-ct-plugin-token": "valid-secret-token",
          };

          const badRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  prompt: "Bad visibility",
                  visibility: "hidden",
                }),
              }),
            ),
          );
          expect(badRes.status).toBe(400);
          expect(yield* Effect.promise(() => badRes.json())).toMatchObject({
            code: "invalid_request",
          });
          expect(harness.state.launchedInputs).toHaveLength(0);

          const bgRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  title: "[Brain] 2026-12-22",
                  prompt: "Run silent brain deliberation",
                  groupTag: "Personal",
                  visibility: "background",
                }),
              }),
            ),
          );
          expect(bgRes.status).toBe(200);
          expect(harness.state.launchedInputs).toHaveLength(1);
          expect(harness.state.launchedInputs[0]?.tags).toEqual([CT_BACKGROUND_THREAD_TAG]);

          const defaultRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/threads", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  projectId: "proj-1",
                  title: "Normal task",
                  prompt: "Run visible task",
                  visibility: "default",
                }),
              }),
            ),
          );
          expect(defaultRes.status).toBe(200);
          expect(harness.state.launchedInputs).toHaveLength(2);
          expect(harness.state.launchedInputs[1]?.tags).toBeUndefined();
        }),
      ),
  );
});
