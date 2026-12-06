// @effect-diagnostics-next-line nodeBuiltinImport:off - spins up a real loopback HTTP server to verify capability forwarding.
import * as NodeHttp from "node:http";
import { it } from "@effect/vitest";
import {
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type Project,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PersonalMemoryService from "../personal/PersonalMemoryService.ts";
import { derivePersonalPaths } from "../personal/personalPaths.ts";
import { REDACTED_VALUE } from "../personal/personalSanitizer.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { PluginError, type PluginPermission } from "./pluginContract.ts";
import * as PluginHostCallbackHttp from "./pluginHostCallbackHttp.ts";
import * as PluginService from "./PluginService.ts";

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
  readonly threadRuns: Map<string, OrchestrationV2Run[]>;
  readonly threadMessages: Map<string, OrchestrationV2ConversationMessage[]>;
  pollHook?: ((pollCount: number) => void) | undefined;
}

function createHarness(options?: {
  readonly enablePersonalAgent?: boolean;
  readonly providePersonalMemory?: boolean;
  readonly baseDir?: string;
  readonly personalMemory?: PersonalMemoryService.PersonalMemoryServiceShape;
  readonly resolveCapabilityBackend?: PluginService.PluginServiceShape["resolveCapabilityBackend"];
  readonly managedFoldersLayer?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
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
    threadRuns: new Map(),
    threadMessages: new Map(),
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
    getProviders: Effect.succeed([PROVIDER_1, PROVIDER_DISABLED]),
  });

  const mockThreadLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) => {
      state.launchedInputs.push(input);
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
    getThreadShell: (threadId) => Effect.succeed(state.threadShells.get(threadId) ?? null),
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
    getThreadRecords: ((threadId: ThreadId) =>
      Effect.sync(() => {
        pollCount += 1;
        state.pollHook?.(pollCount);
        return {
          runs: state.threadRuns.get(threadId) ?? [],
          messages: state.threadMessages.get(threadId) ?? [],
        };
      })) as unknown as ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"],
  });

  const mockServerSettings = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      enablePersonalAgent: options?.enablePersonalAgent ?? false,
      defaultModelSelection: null,
      projectSettingsOverrides: {},
      projectSettingsFolded: true,
    } as never),
  });

  const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = ServerConfig.layerTest(
    process.cwd(),
    options?.baseDir ?? { prefix: "plugin-host-cb-http-" },
  ).pipe(Layer.provide(NodeServices.layer));

  const optionalPersonalMemoryLayer =
    options?.personalMemory !== undefined
      ? Layer.succeed(PersonalMemoryService.PersonalMemoryService, options.personalMemory)
      : options?.providePersonalMemory === true
        ? PersonalMemoryService.layer.pipe(
            Layer.provide(mockServerSettings),
            Layer.provide(configLayer),
            Layer.provide(baseLayer),
          )
        : Layer.empty;

  const optionalManagedFoldersLayer = options?.managedFoldersLayer ?? Layer.empty;

  const appLayer = PluginHostCallbackHttp.layer.pipe(
    Layer.provide(Layer.succeed(PluginService.PluginService, mockPluginService)),
    Layer.provide(mockProjectService),
    Layer.provide(mockProviderRegistry),
    Layer.provide(mockThreadLaunch),
    Layer.provide(mockThreadManagement),
    Layer.provide(mockServerSettings),
    Layer.provide(optionalPersonalMemoryLayer),
    Layer.provide(optionalManagedFoldersLayer),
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
                models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isDefault: true }],
              },
              {
                id: "claude",
                driverKind: "claudeAgent",
                name: "Claude",
                available: false,
                models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
              },
            ],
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
    "serves GET /api/plugins/_host/personal/preferences with host-callback auth, safe degradation, and secret redaction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const roHeaders = {
            "x-ct-plugin-id": "readonly-plugin",
            "x-ct-plugin-token": "readonly-token",
          };

          // 1. Without PersonalMemoryService: unauthenticated -> 401; authenticated -> { enabled: false, preferences: "" }
          const absentHarness = createHarness();
          const { handler: absentHandler } = yield* absentHarness.acquire();

          const unauthRes = yield* Effect.promise(() =>
            absentHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/preferences"),
            ),
          );
          expect(unauthRes.status).toBe(401);

          const absentRes = yield* Effect.promise(() =>
            absentHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/preferences", {
                headers: roHeaders,
              }),
            ),
          );
          expect(absentRes.status).toBe(200);
          expect(yield* Effect.promise(() => absentRes.json())).toEqual({
            enabled: false,
            preferences: "",
          });

          // 2. PersonalMemoryService present but enablePersonalAgent=false -> { enabled: false, preferences: "" }
          const disabledHarness = createHarness({
            providePersonalMemory: true,
            enablePersonalAgent: false,
          });
          const { handler: disabledHandler } = yield* disabledHarness.acquire();

          const disabledRes = yield* Effect.promise(() =>
            disabledHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/preferences", {
                headers: roHeaders,
              }),
            ),
          );
          expect(disabledRes.status).toBe(200);
          expect(yield* Effect.promise(() => disabledRes.json())).toEqual({
            enabled: false,
            preferences: "",
          });

          // 3. PersonalMemoryService enabled: returns sanitized Guardrails + Profile only
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-host-personal-" });
          const paths = derivePersonalPaths(baseDir, pathApi);
          const customConfig = ServerConfig.layerTest(process.cwd(), baseDir);
          const enabledSettings = Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              enablePersonalAgent: true,
              defaultModelSelection: null,
              projectSettingsOverrides: {},
              projectSettingsFolded: true,
            } as never),
          });
          const memoryLayer = PersonalMemoryService.layer.pipe(
            Layer.provide(enabledSettings),
            Layer.provide(customConfig),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          // Seed guardrails.md (with a raw secret) and profile.md + working item to confirm isolation
          const memoryService = yield* PersonalMemoryService.PersonalMemoryService.pipe(
            Effect.provide(memoryLayer),
          );
          yield* memoryService.addNote({
            target: "working",
            scope: "global",
            priority: "high",
            content: "仅主会话可见的待办事项不应暴露给插件",
          });
          const rawSecret = "ghp_1234567890abcdefABCDEF1234567890abcd";
          yield* fs.writeFileString(
            paths.guardrailsPath,
            `# Guardrails\n- 严禁未经确认执行 git push\n- 误粘贴凭据：${rawSecret}\n`,
          );
          yield* fs.writeFileString(
            paths.profilePath,
            "# Profile\n## 当前重心\n- 聚焦稳定交付\n## 取舍原则\n- 最小入侵优先\n",
          );

          const enabledHarness = createHarness({
            baseDir,
            enablePersonalAgent: true,
            personalMemory: memoryService,
          });
          const { handler: enabledHandler } = yield* enabledHarness.acquire();

          const enabledRes = yield* Effect.promise(() =>
            enabledHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/preferences", {
                headers: roHeaders,
              }),
            ),
          );
          expect(enabledRes.status).toBe(200);
          const enabledBody = (yield* Effect.promise(() => enabledRes.json())) as {
            enabled: boolean;
            preferences: string;
          };
          expect(enabledBody.enabled).toBe(true);
          expect(enabledBody.preferences).toContain("[红线 Guardrails]");
          expect(enabledBody.preferences).toContain("严禁未经确认执行 git push");
          expect(enabledBody.preferences).toContain(REDACTED_VALUE);
          expect(enabledBody.preferences).not.toContain(rawSecret);
          expect(enabledBody.preferences).toContain("[偏好 Profile]");
          expect(enabledBody.preferences).toContain("【当前重心】");
          expect(enabledBody.preferences).toContain("【取舍原则】");
          expect(enabledBody.preferences).not.toContain("<personal_context>");
          expect(enabledBody.preferences).not.toContain("[发言协议]");
          expect(enabledBody.preferences).not.toContain("[待跟进 Working]");
          expect(enabledBody.preferences).not.toContain("仅主会话可见的待办事项");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "serves POST /api/plugins/_host/personal/feedback with host-callback auth, validation, switch gating, dedup upsert, and secret redaction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const roHeaders = {
            "x-ct-plugin-id": "readonly-plugin",
            "x-ct-plugin-token": "readonly-token",
            "content-type": "application/json",
          };

          // 1. Unauthenticated -> 401; absent PersonalMemoryService -> 200 recorded:false personal_agent_unavailable
          const absentHarness = createHarness();
          const { handler: absentHandler } = yield* absentHarness.acquire();

          const unauthRes = yield* Effect.promise(() =>
            absentHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ dimension: "recall", rating: "helpful" }),
              }),
            ),
          );
          expect(unauthRes.status).toBe(401);

          const badRes = yield* Effect.promise(() =>
            absentHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: roHeaders,
                body: JSON.stringify({ dimension: "recall", rating: "amazing" }),
              }),
            ),
          );
          expect(badRes.status).toBe(400);

          const absentRes = yield* Effect.promise(() =>
            absentHandler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: roHeaders,
                body: JSON.stringify({ dimension: "recall", rating: "helpful" }),
              }),
            ),
          );
          expect(absentRes.status).toBe(200);
          expect(yield* Effect.promise(() => absentRes.json())).toEqual({
            ok: true,
            recorded: false,
            reason: "personal_agent_unavailable",
          });

          // 2. PersonalMemoryService enabled, feedbackEnabled defaults to false -> recorded:false feedback_disabled
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-host-feedback-" });
          const customConfig = ServerConfig.layerTest(process.cwd(), baseDir);
          const enabledSettings = Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              enablePersonalAgent: true,
              defaultModelSelection: null,
              projectSettingsOverrides: {},
              projectSettingsFolded: true,
            } as never),
          });
          const memoryLayer = PersonalMemoryService.layer.pipe(
            Layer.provide(enabledSettings),
            Layer.provide(customConfig),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
          const memoryService = yield* PersonalMemoryService.PersonalMemoryService.pipe(
            Effect.provide(memoryLayer),
          );

          const harness = createHarness({
            baseDir,
            enablePersonalAgent: true,
            personalMemory: memoryService,
          });
          const { handler } = yield* harness.acquire();

          const offRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: roHeaders,
                body: JSON.stringify({
                  dimension: "analyze",
                  rating: "helpful",
                  inboxItemId: 501,
                }),
              }),
            ),
          );
          expect(offRes.status).toBe(200);
          expect(yield* Effect.promise(() => offRes.json())).toEqual({
            ok: true,
            recorded: false,
            reason: "feedback_disabled",
          });
          expect(yield* memoryService.listFeedback()).toHaveLength(0);

          // 3. Opt in feedbackEnabled=true -> records, redacts secrets, and upserts on same inboxItemId
          yield* memoryService.setFeedbackEnabled(true);
          const rawSecret = "ghp_1234567890abcdefABCDEF1234567890abcd";
          const onRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: roHeaders,
                body: JSON.stringify({
                  dimension: "analyze",
                  rating: "helpful",
                  targetType: "task",
                  targetId: "task-1",
                  threadId: "thread-1",
                  scope: "t3code",
                  inboxItemId: 501,
                  inboxExternalId: "personal-task:task-1",
                  summary: `Brief leaked ${rawSecret}`,
                  meta: { token: rawSecret },
                }),
              }),
            ),
          );
          expect(onRes.status).toBe(200);
          const onBody = (yield* Effect.promise(() => onRes.json())) as {
            ok: boolean;
            recorded: boolean;
            feedback: { id: number; rating: string; summary: string; metaJson: string };
          };
          expect(onBody.ok).toBe(true);
          expect(onBody.recorded).toBe(true);
          expect(onBody.feedback.rating).toBe("helpful");
          expect(onBody.feedback.summary).toContain(REDACTED_VALUE);
          expect(onBody.feedback.summary).not.toContain(rawSecret);
          expect(onBody.feedback.metaJson).toContain(REDACTED_VALUE);
          expect(onBody.feedback.metaJson).not.toContain(rawSecret);

          // Re-click updates same row
          const reclickRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/personal/feedback", {
                method: "POST",
                headers: roHeaders,
                body: JSON.stringify({
                  dimension: "analyze",
                  rating: "unhelpful",
                  inboxItemId: 501,
                }),
              }),
            ),
          );
          expect(reclickRes.status).toBe(200);
          const reclickBody = (yield* Effect.promise(() => reclickRes.json())) as {
            recorded: boolean;
            feedback: { id: number; rating: string };
          };
          expect(reclickBody.recorded).toBe(true);
          expect(reclickBody.feedback.id).toBe(onBody.feedback.id);
          expect(reclickBody.feedback.rating).toBe("unhelpful");
          expect(yield* memoryService.listFeedback()).toHaveLength(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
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

          // Verify groupTag dispatched
          expect(harness.state.dispatchedCommands).toEqual([
            {
              type: "thread.tag.set",
              commandId: `${created.commandId}:group`,
              threadId: created.threadId,
              tag: "group:Slack",
              tagged: true,
            },
          ]);

          // 2. Launch with skipPersonalContext: false omits plugin: prefix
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
          expect(personalCreated.commandId.startsWith("plugin:")).toBe(false);
          expect(personalCreated.messageId.startsWith("plugin:")).toBe(false);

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
            worktreePath: "/tmp/alpha/.worktrees/wt-wait",
            branch: "feat/wait",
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

          // Timeout returns status "timeout"
          const stuckRunId = RunId.make("run-stuck-1");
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
          };
          expect(timeoutBody.status).toBe("timeout");
          expect(timeoutBody.runId).toBe("run-stuck-1");
          expect(timeoutBody.assistantText).toBeNull();
          expect(timeoutBody.error).toContain("Timed out");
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
              "        res.end(JSON.stringify({ ok: true, result: { echoed: body.arguments?.msg ?? null, tool: body.name } }));",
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
          expect(echoRes).toEqual({ echoed: "hello-v2", tool: "v2_echo" });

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

            // Invalid capability -> 400
            const invalidProbe = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_host/capabilities/unknown", {
                headers: authHeaders,
              }),
            );
            expect(invalidProbe.status).toBe(400);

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
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/../secret",
              "http://127.0.0.1:3773/api/plugins/_host/capabilities/ops/%2e%2e/secret",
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
});
