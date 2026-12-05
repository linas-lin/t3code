import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type Project,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  DEFAULT_ANALYSIS_TIMEOUT_MS,
  MAX_ANALYSIS_TIMEOUT_MS,
  MIN_ANALYSIS_TIMEOUT_MS,
  PersonalHeartbeatService,
  layerTaskTriggerHook,
  makeLayer,
  parseHeartbeatTriageOutput,
  type HeartbeatTickResult,
} from "./PersonalHeartbeatService.ts";
import * as PersonalMemoryService from "./PersonalMemoryService.ts";
import {
  canAutoCloseInboxItem,
  type InboxCloseAction,
  type InboxCloseItemResult,
  type InboxIngestResult,
  type InboxItemView,
  type PersonalInboxBridge,
  type PersonalInboxIngestItem,
  type ReopenedAgentFeedback,
} from "./personalInboxBridge.ts";
import { PersonalTaskTriggerHook } from "./personalMcp.ts";

interface FakeInboxState {
  available: boolean;
  externalItems: Array<InboxItemView>;
  agentItems: Array<InboxItemView>;
  reopenFeedback: Array<ReopenedAgentFeedback>;
  closedCalls: Array<{ id: number; action: InboxCloseAction; reason: string }>;
  ingestedBatches: Array<ReadonlyArray<PersonalInboxIngestItem>>;
}

function makeFakeInboxBridge(state: FakeInboxState): PersonalInboxBridge {
  return {
    fetchExternalOpenDelta: (updatedAfter) =>
      Effect.sync(() => {
        if (!state.available) return { available: false, items: [] };
        const afterMs = updatedAfter ? Date.parse(updatedAfter) : NaN;
        const items = state.externalItems.filter((item) => {
          if (item.status !== "open") return false;
          if (Number.isFinite(afterMs)) {
            return Date.parse(item.updatedAt) > afterMs;
          }
          return true;
        });
        return { available: true, items };
      }),
    fetchAgentItems: () =>
      Effect.sync(() =>
        state.available
          ? { available: true, items: [...state.agentItems] }
          : { available: false, items: [] },
      ),
    fetchRecentlyReopenedFeedback: () =>
      Effect.sync(() =>
        state.available
          ? { available: true, feedback: [...state.reopenFeedback] }
          : { available: false, feedback: [] },
      ),
    ingestItems: (items) =>
      Effect.sync((): InboxIngestResult => {
        if (!state.available) {
          return {
            available: false,
            ok: false,
            inserted: 0,
            updated: 0,
            unchanged: 0,
            error: "unavailable",
          };
        }
        state.ingestedBatches.push(items);
        return {
          available: true,
          ok: true,
          inserted: items.length,
          updated: 0,
          unchanged: 0,
        };
      }),
    closeItemAsAgent: (item, action, reason) =>
      Effect.sync((): InboxCloseItemResult => {
        const check = canAutoCloseInboxItem(item);
        if (!check.allowed) {
          return { available: true, closed: false, blocked: true, blockedReason: check.reason };
        }
        if (!state.available) {
          return { available: false, closed: false, blocked: false, error: "unavailable" };
        }
        state.closedCalls.push({ id: item.id, action, reason });
        return { available: true, closed: true, blocked: false };
      }),
  };
}

function makeInboxItem(overrides?: Partial<InboxItemView>): InboxItemView {
  return {
    id: 1,
    externalId: "ext-1",
    source: "github-assist",
    kind: "pr",
    title: "Routine PR notification",
    summary: "Dependabot minor bump",
    url: null,
    actor: null,
    occurredAt: null,
    payload: null,
    lane: "fyi",
    priority: "low",
    audience: "me",
    status: "open",
    surfaces: ["inbox"],
    tone: "neutral",
    expiresAt: null,
    target: null,
    pinned: false,
    snoozeUntil: null,
    closeReason: null,
    closedBy: null,
    closedReasonDetail: null,
    scope: null,
    createdAt: "2026-04-20T09:00:00.000Z",
    updatedAt: "2026-04-20T10:00:00.000Z",
    agentPolicy: "auto",
    ...overrides,
  };
}

interface HarnessOptions {
  readonly enablePersonalAgent?: boolean;
  readonly nowMs?: () => number;
  readonly triageResponses?: Array<string>;
  readonly inboxState?: Partial<FakeInboxState>;
  readonly activeHumanThreads?: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly branch: string | null;
    readonly updatedAtMs: number;
    readonly userText: string;
  }>;
  readonly analysisResponseText?: string;
  readonly analysisLaunchError?: string;
  readonly analysisTimedOut?: boolean;
  readonly analysisWaitError?: string;
  readonly interruptThreadError?: string;
  readonly interruptThreadResultType?: "interrupt_requested" | "already_terminal" | "no_active_run";
  readonly analysisTimeoutMs?: number;
  readonly driftCheckMinIntervalMs?: number;
  readonly driftNudgeCooldownMs?: number;
}

function makeHarness(options: HarnessOptions = {}) {
  const projMain = ProjectId.make("proj-t3code");
  const projects: ReadonlyArray<Project> = [
    {
      id: projMain,
      title: "T3 Code",
      workspaceRoot: "/work/t3code",
      deletedAt: null,
    } as unknown as Project,
  ];
  const projectMap = new Map(projects.map((p) => [p.id, p]));

  const inboxState: FakeInboxState = {
    available: options.inboxState?.available ?? true,
    externalItems: options.inboxState?.externalItems ?? [],
    agentItems: options.inboxState?.agentItems ?? [],
    reopenFeedback: options.inboxState?.reopenFeedback ?? [],
    closedCalls: [],
    ingestedBatches: [],
  };

  const triageQueue = [...(options.triageResponses ?? [])];
  const triagePrompts: Array<string> = [];
  const triageModels: Array<{
    readonly instanceId?: string;
    readonly provider?: string;
    readonly model: string;
  }> = [];
  const launchedAnalyses: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly messageId: string;
    readonly prompt: string;
    readonly projectId: ProjectId;
    readonly modelSelection?: {
      readonly instanceId?: string;
      readonly provider?: string;
      readonly model: string;
    };
  }> = [];
  const settledThreadIds: Array<ThreadId> = [];
  const interruptedThreadIds: Array<ThreadId> = [];
  const interruptedCalls: Array<{
    readonly threadId: ThreadId;
    readonly runId?: RunId | undefined;
  }> = [];
  const forceStoppedThreadIds: Array<ThreadId> = [];
  const deletedThreadIds: Array<ThreadId> = [];

  const analysisThreads = new Map<
    ThreadId,
    {
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly branch: string | null;
      readonly updatedAt: DateTime.Utc;
      readonly lineage: { readonly kind: "root" };
      readonly messages: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
    }
  >();

  let currentNow = options.nowMs ? options.nowMs() : Date.parse("2026-04-20T12:00:00.000Z");
  const getNowMs = () => (options.nowMs ? options.nowMs() : currentNow);
  const setNowMs = (ms: number) => {
    currentNow = ms;
  };

  let dynamicActiveThreads = [...(options.activeHumanThreads ?? [])];
  const setActiveThreads = (threads: NonNullable<HarnessOptions["activeHumanThreads"]>) => {
    dynamicActiveThreads = [...threads];
  };

  let dynamicAnalysisTimedOut = options.analysisTimedOut === true;
  const setAnalysisTimedOut = (timedOut: boolean) => {
    dynamicAnalysisTimedOut = timedOut;
  };

  const baseLayer = NodeServices.layer;
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "personal-heartbeat-test-",
  }).pipe(Layer.provide(baseLayer));

  const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      enablePersonalAgent: options.enablePersonalAgent ?? true,
      defaultModelSelection: {
        provider: "claudeAgent",
        model: "claude-haiku-4-5",
      },
    }),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);

  const memoryLayer = PersonalMemoryService.layer.pipe(
    Layer.provide(settingsLayer),
    Layer.provide(configLayer),
    Layer.provide(baseLayer),
  );

  const textGenLayer = Layer.succeed(TextGeneration.TextGeneration, {
    generateTranscriptionPostProcessing: (input: {
      readonly prompt: string;
      readonly modelSelection: {
        readonly instanceId?: string;
        readonly provider?: string;
        readonly model: string;
      };
    }) =>
      Effect.sync(() => {
        triagePrompts.push(input.prompt);
        triageModels.push(input.modelSelection);
        const next = triageQueue.shift() ?? "{}";
        return { transcription: next };
      }),
  } as unknown as TextGeneration.TextGeneration["Service"]);

  const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
    getById: (id: ProjectId) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
    snapshot: Effect.succeed({ projects }),
  } as unknown as ProjectService.ProjectService["Service"]);

  interface FakeThreadSnapshot {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly branch: string | null;
    readonly updatedAt: DateTime.Utc;
    readonly lineage: { readonly kind: "root" };
    readonly messages: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
  }

  const resolveThreadSnapshot = (
    threadId: ThreadId,
  ): Effect.Effect<FakeThreadSnapshot, { readonly message: string }> => {
    const analysis = analysisThreads.get(threadId);
    if (analysis) {
      return Effect.succeed(analysis);
    }
    const active = dynamicActiveThreads.find((t) => t.id === threadId);
    if (active) {
      return Effect.succeed({
        id: active.id,
        projectId: active.projectId,
        title: active.title,
        branch: active.branch,
        updatedAt: DateTime.makeUnsafe(active.updatedAtMs),
        lineage: { kind: "root" as const },
        messages: [
          {
            id: `user-${active.id}` as OrchestrationV2ConversationMessage["id"],
            role: "user" as const,
            text: active.userText,
            createdBy: "user" as const,
          },
        ],
      });
    }
    return Effect.fail({ message: "thread not found" });
  };

  const threadManagementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    listProjectThreads: () =>
      Effect.sync(() =>
        dynamicActiveThreads.map((t) => ({
          id: t.id,
          projectId: t.projectId,
          title: t.title,
          branch: t.branch,
          updatedAt: DateTime.makeUnsafe(t.updatedAtMs),
          lineage: { kind: "root" as const },
        })),
      ),
    readThread: (threadId: ThreadId) => Effect.suspend(() => resolveThreadSnapshot(threadId)),
    getThreadShell: (threadId: ThreadId) => Effect.suspend(() => resolveThreadSnapshot(threadId)),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.suspend(() =>
        Effect.map(resolveThreadSnapshot(threadId), (snap) => ({
          messages: snap.messages,
          runs: [],
        })),
      ),
    waitForThread: (input: { readonly threadId: ThreadId }) =>
      Effect.suspend(() => {
        if (options.analysisWaitError) {
          return Effect.fail({ message: options.analysisWaitError });
        }
        return Effect.succeed({
          threadId: input.threadId,
          timedOut: dynamicAnalysisTimedOut,
          resultRun: { status: "completed" as const },
          run: { status: "completed" as const },
        });
      }),
    interruptThread: (input: { readonly threadId: ThreadId; readonly runId?: RunId | undefined }) =>
      Effect.suspend(() => {
        interruptedThreadIds.push(input.threadId);
        interruptedCalls.push({ threadId: input.threadId, runId: input.runId });
        if (options.interruptThreadError) {
          return Effect.fail({ message: options.interruptThreadError });
        }
        return Effect.succeed({
          type: options.interruptThreadResultType ?? "interrupt_requested",
        });
      }),
    forceStopThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        forceStoppedThreadIds.push(input.threadId);
      }),
    deleteThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        deletedThreadIds.push(input.threadId);
      }),
    settleThread: (input: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        settledThreadIds.push(input.threadId);
      }),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const threadLaunchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly modelSelection?: {
        readonly instanceId?: string;
        readonly provider?: string;
        readonly model: string;
      };
      readonly initialMessage: {
        readonly messageId: string;
        readonly text: string;
      };
    }) =>
      Effect.suspend(() => {
        if (options.analysisLaunchError) {
          return Effect.fail({ message: options.analysisLaunchError });
        }
        const runId = RunId.make(`run-${input.threadId}`);
        launchedAnalyses.push({
          threadId: input.threadId,
          runId,
          messageId: String(input.initialMessage.messageId),
          prompt: input.initialMessage.text,
          projectId: input.projectId,
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        });
        analysisThreads.set(input.threadId, {
          id: input.threadId,
          projectId: input.projectId,
          title: input.title,
          branch: "linas-lab",
          updatedAt: DateTime.makeUnsafe(getNowMs()),
          lineage: { kind: "root" },
          messages: [
            {
              id: input.initialMessage.messageId as OrchestrationV2ConversationMessage["id"],
              role: "user",
              text: input.initialMessage.text,
            },
            {
              id: `assistant-${input.threadId}` as OrchestrationV2ConversationMessage["id"],
              role: "assistant",
              text:
                options.analysisResponseText ??
                "## 结论\nPR #42 有 1 处并发边界问题需要修。\n\n## 详情\n详见 `apps/server/src/personal/PersonalHeartbeatService.ts`。",
            },
          ],
        });
        return Effect.succeed({
          threadId: input.threadId,
          projection: {
            runs: [{ id: runId }],
          },
        });
      }),
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const pluginServiceLayer = Layer.succeed(PluginService.PluginService, {
    ensureBackendReady: () => Effect.fail({ message: "not used when inboxBridge injected" }),
  } as unknown as PluginService.PluginService["Service"]);

  const heartbeatLayer = makeLayer({
    enableScheduler: false,
    inboxBridge: makeFakeInboxBridge(inboxState),
    now: getNowMs,
    ...(options.analysisTimeoutMs !== undefined
      ? { analysisTimeoutMs: options.analysisTimeoutMs }
      : {}),
    ...(options.driftCheckMinIntervalMs !== undefined
      ? { driftCheckMinIntervalMs: options.driftCheckMinIntervalMs }
      : {}),
    ...(options.driftNudgeCooldownMs !== undefined
      ? { driftNudgeCooldownMs: options.driftNudgeCooldownMs }
      : {}),
  }).pipe(
    Layer.provide(memoryLayer),
    Layer.provide(settingsLayer),
    Layer.provide(textGenLayer),
    Layer.provide(threadLaunchLayer),
    Layer.provide(threadManagementLayer),
    Layer.provide(projectServiceLayer),
    Layer.provide(pluginServiceLayer),
    Layer.provide(baseLayer),
  );

  const fullLayer = Layer.mergeAll(
    memoryLayer,
    heartbeatLayer,
    layerTaskTriggerHook.pipe(Layer.provide(heartbeatLayer)),
    baseLayer,
  );

  return {
    fullLayer,
    inboxState,
    triageQueue,
    triagePrompts,
    triageModels,
    launchedAnalyses,
    settledThreadIds,
    interruptedThreadIds,
    interruptedCalls,
    forceStoppedThreadIds,
    deletedThreadIds,
    projMain,
    setNowMs,
    setActiveThreads,
    setAnalysisTimedOut,
  };
}

describe("PersonalHeartbeatService", () => {
  it.effect("returns skipped with zero LLM calls when Personal Agent is disabled", () => {
    const h = makeHarness({ enablePersonalAgent: false });
    return Effect.gen(function* () {
      const heartbeat = yield* PersonalHeartbeatService;
      const result = yield* heartbeat.runHeartbeatNow({ force: true });
      expect(result.skipped).toBe(true);
      expect(result.outcome).toBe("skipped");
      expect(h.triagePrompts).toHaveLength(0);
    }).pipe(Effect.provide(h.fullLayer));
  });

  it.effect(
    "hits 0-token noop fast-path when no inbox delta, no due tasks, and no active focus",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const heartbeat = yield* PersonalHeartbeatService;
        const memory = yield* PersonalMemoryService.PersonalMemoryService;

        const res = yield* heartbeat.runHeartbeatNow();
        expect(res.outcome).toBe("noop");
        expect(res.inputTokens).toBe(0);
        expect(res.outputTokens).toBe(0);
        expect(h.triagePrompts).toHaveLength(0);

        const stats = yield* memory.getHeartbeatStats("2026-04-20T12:00:00.000Z", 10);
        expect(stats.last7d.totalRuns).toBe(1);
        expect(stats.last7d.noopRuns).toBe(1);
        expect(stats.last7d.totalInputTokens).toBe(0);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "executes Capability A triage in auto mode with hard auto-close guardrails, digests, task mutations, banner dedupe, and cursor advance",
    () => {
      const dueTaskTitle = "检查部署前配置";
      const h = makeHarness({
        inboxState: {
          externalItems: [
            makeInboxItem({
              id: 10,
              source: "github-assist",
              title: "Dependabot patch PR",
              lane: "fyi",
              priority: "low",
              audience: "me",
              updatedAt: "2026-04-20T11:30:00.000Z",
            }),
            makeInboxItem({
              id: 11,
              source: "slack-assist",
              title: "Urgent prod alert",
              lane: "fyi",
              priority: "high",
              audience: "team",
              updatedAt: "2026-04-20T11:31:00.000Z",
            }),
            makeInboxItem({
              id: 12,
              source: "github-assist",
              title: "PR review requested from me",
              lane: "action",
              priority: "low",
              audience: "me",
              updatedAt: "2026-04-20T11:32:00.000Z",
            }),
            makeInboxItem({
              id: 13,
              source: "github-assist",
              title: "CI info notice A",
              lane: "fyi",
              priority: "normal",
              audience: "team",
              updatedAt: "2026-04-20T11:33:00.000Z",
            }),
          ],
        },
      });

      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        const dueTask = yield* memory.upsertTask({
          source: "user",
          title: dueTaskTitle,
          triggerMode: "auto",
          actionKind: "remind",
          priority: "high",
          nextRunAt: "2026-04-20T11:00:00.000Z",
          remindAt: "2026-04-20T11:00:00.000Z",
        });

        h.triageQueue.push(
          JSON.stringify({
            autoClose: [
              { inboxItemId: 10, action: "done", reason: "Dependabot noise" },
              { inboxItemId: 11, action: "mute", reason: "Attempted high-priority close" },
              { inboxItemId: 12, action: "done", reason: "Attempted action+me close" },
            ],
            digests: [
              {
                title: "CI 汇总",
                summary: "1 条 CI 通知已合并",
                markdown: "- CI info notice A",
                closeInboxItemIds: [13],
                surfaces: ["inbox"],
                tone: "info",
                priority: "low",
              },
            ],
            upsertTasks: [
              {
                sourceRef: "inbox:12",
                title: "评审 PR #99",
                scope: "t3code",
                keywords: ["PR #99", "review"],
                triggerMode: "on_chat",
                actionKind: "remind",
                priority: "medium",
              },
            ],
            pushInbox: [
              {
                taskId: dueTask.id,
                kind: "reminder",
                title: dueTaskTitle,
                summary: "部署前请检查环境变量",
                lane: "action",
                priority: "high",
                tone: "warning",
                surfaces: ["inbox", "threadBanner"],
              },
            ],
          }),
        );

        const res: HeartbeatTickResult = yield* heartbeat.runHeartbeatNow();
        expect(res.outcome).toBe("triage");
        expect(res.autoClosedCount).toBe(2); // item 10 + digest-closed item 13
        expect(res.blockedAutoCloseCount).toBe(2); // item 11 (high) + item 12 (action+me)
        expect(res.digestCount).toBe(1);
        expect(res.upsertedTasksCount).toBe(1);
        expect(res.pushedInboxCount).toBe(2); // 1 digest + 1 reminder
        expect(res.inputTokens).toBeGreaterThan(0);
        expect(res.outputTokens).toBeGreaterThan(0);
        expect(h.inboxState.closedCalls.map((c) => c.id)).toEqual([10, 13]);

        // Banner dedupe: deliveredInboxExternalId was set -> native listDueReminders omits it!
        const updatedTask = yield* memory.getTask(dueTask.id);
        expect(updatedTask?.deliveredInboxExternalId).toBe(`personal-task:${dueTask.id}`);
        const nativeReminders = yield* memory.listDueReminders("2026-04-20T12:00:00.000Z");
        expect(nativeReminders.find((r) => r.id === dueTask.id)).toBeUndefined();

        // Cursor advanced to 11:33:00 -> immediate second tick is 0-token noop!
        const second = yield* heartbeat.runHeartbeatNow();
        expect(second.outcome).toBe("noop");
        expect(second.inputTokens).toBe(0);

        const stats = yield* memory.getHeartbeatStats("2026-04-20T12:00:00.000Z", 10);
        expect(stats.last7d.triageRuns).toBe(1);
        expect(stats.last7d.noopRuns).toBe(1);
        expect(stats.last7d.autoClosedCount).toBe(2);
        expect(stats.last7d.pushedInboxCount).toBe(2);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect("respects suggest and off autoTriageMode settings", () => {
    const h = makeHarness({
      inboxState: {
        externalItems: [
          makeInboxItem({
            id: 21,
            title: "Low-priority FYI",
            lane: "fyi",
            priority: "low",
            updatedAt: "2026-04-20T11:40:00.000Z",
          }),
        ],
      },
    });

    return Effect.gen(function* () {
      const heartbeat = yield* PersonalHeartbeatService;

      const updatedSuggest = yield* heartbeat.updateConfig({ autoTriageMode: "suggest" });
      expect(updatedSuggest.autoTriageMode).toBe("suggest");

      h.triageQueue.push(
        JSON.stringify({
          autoClose: [{ inboxItemId: 21, action: "mute", reason: "noise" }],
          digests: [
            {
              title: "FYI 摘要",
              summary: "汇总",
              closeInboxItemIds: [21],
            },
          ],
        }),
      );

      const suggestRes = yield* heartbeat.runHeartbeatNow();
      expect(suggestRes.autoClosedCount).toBe(0);
      expect(h.inboxState.closedCalls).toHaveLength(0);
      expect(suggestRes.digestCount).toBe(1);
      // 1 suggest-close card + 1 digest card
      expect(suggestRes.pushedInboxCount).toBe(2);

      // Now switch to "off" -> neither autoClose nor digests execute
      const updatedOff = yield* heartbeat.updateConfig({ autoTriageMode: "off" });
      expect(updatedOff.autoTriageMode).toBe("off");

      h.inboxState.externalItems.push(
        makeInboxItem({
          id: 22,
          title: "Another FYI",
          lane: "fyi",
          priority: "low",
          updatedAt: "2026-04-20T11:45:00.000Z",
        }),
      );
      h.triageQueue.push(
        JSON.stringify({
          autoClose: [{ inboxItemId: 22, action: "done", reason: "noise" }],
          digests: [{ title: "Should be skipped", closeInboxItemIds: [22] }],
        }),
      );

      const offRes = yield* heartbeat.runHeartbeatNow();
      expect(offRes.autoClosedCount).toBe(0);
      expect(offRes.digestCount).toBe(0);
      expect(offRes.pushedInboxCount).toBe(0);
      expect(h.inboxState.closedCalls).toHaveLength(0);
    }).pipe(Effect.provide(h.fullLayer));
  });

  it.effect(
    "enforces 4-hour drift_nudge cooldown and respects Pause directives in guardrails",
    () => {
      const startMs = Date.parse("2026-04-20T12:00:00.000Z");
      const h = makeHarness({
        driftCheckMinIntervalMs: 30 * 60_000,
        driftNudgeCooldownMs: 4 * 60 * 60_000,
      });
      h.setNowMs(startMs);
      h.setActiveThreads([
        {
          id: ThreadId.make("th-focus-1"),
          projectId: h.projMain,
          title: "Random side quest refactor",
          branch: "exp",
          updatedAtMs: startMs - 5 * 60_000,
          userText: "Let's refactor icons instead of shipping the P0 bugfix",
        },
      ]);

      return Effect.gen(function* () {
        const heartbeat = yield* PersonalHeartbeatService;
        const memory = yield* PersonalMemoryService.PersonalMemoryService;

        // 1st tick: driftCheckDue = true -> drift_nudge allowed & targets primary thread!
        h.triageQueue.push(
          JSON.stringify({
            pushInbox: [
              {
                kind: "drift_nudge",
                title: "小提醒：当前偏离主线重心",
                summary: "你当前重心是完成 P0 缺陷修复，图标重构可延后。",
                surfaces: ["inbox", "threadPanel"],
                targetPrimaryThread: true,
              },
            ],
          }),
        );
        const first = yield* heartbeat.runHeartbeatNow();
        expect(first.driftCheckDue).toBe(true);
        expect(first.driftNudgesPushed).toBe(1);
        expect(first.driftNudgesSuppressed).toBe(0);
        expect(h.inboxState.ingestedBatches[0]?.[0]).toMatchObject({
          kind: "drift_nudge",
          surfaces: ["inbox", "threadPanel"],
          target: {
            projectId: h.projMain,
            threadId: ThreadId.make("th-focus-1"),
          },
        });

        // 1 hour later with new activity: driftCheckDue = true, but drift_nudge MUST be suppressed by 4h cooldown!
        h.setNowMs(startMs + 60 * 60_000);
        h.setActiveThreads([
          {
            id: ThreadId.make("th-focus-1"),
            projectId: h.projMain,
            title: "Random side quest refactor",
            branch: "exp",
            updatedAtMs: startMs + 55 * 60_000,
            userText: "Still refactoring icons",
          },
        ]);
        h.triageQueue.push(
          JSON.stringify({
            pushInbox: [
              {
                kind: "drift_nudge",
                title: "第二次提醒（应被 4h 冷却拦截）",
                summary: "冷却中不应发送",
              },
            ],
          }),
        );
        const second = yield* heartbeat.runHeartbeatNow();
        expect(second.driftNudgesPushed).toBe(0);
        expect(second.driftNudgesSuppressed).toBe(1);

        // 5 hours later (past 4h cooldown) BUT with Pause directive in guardrails -> suppressed!
        h.setNowMs(startMs + 5 * 60 * 60_000);
        yield* memory.addNote({
          target: "guardrails",
          content: "Pause: t3-code until 2099-01-01",
        });
        h.setActiveThreads([
          {
            id: ThreadId.make("th-focus-1"),
            projectId: h.projMain,
            title: "Random side quest refactor",
            branch: "exp",
            updatedAtMs: startMs + 5 * 60 * 60_000 - 60_000,
            userText: "Continuing icon work",
          },
        ]);
        h.triageQueue.push(
          JSON.stringify({
            pushInbox: [
              {
                kind: "drift_nudge",
                title: "Pause 期内应被拦截",
                summary: "不应发送",
              },
            ],
          }),
        );
        const third = yield* heartbeat.runHeartbeatNow();
        expect(third.driftNudgesPushed).toBe(0);
        expect(third.driftNudgesSuppressed).toBe(1);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "syncs closed/muted/snoozed agent items back to personal_tasks and records deduplicated calibration lessons on reopen feedback",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        const tDone = yield* memory.upsertTask({
          source: "user",
          title: "已完成的卡片",
          triggerMode: "on_chat",
        });
        yield* memory.updateTask(tDone.id, {
          deliveredInboxExternalId: `personal-task:${tDone.id}`,
        });

        const tMuted = yield* memory.upsertTask({
          source: "user",
          title: "已静音的卡片",
          triggerMode: "on_chat",
        });
        yield* memory.updateTask(tMuted.id, {
          deliveredInboxExternalId: `personal-task:${tMuted.id}`,
        });

        const tSnoozed = yield* memory.upsertTask({
          source: "user",
          title: "已延后的卡片",
          triggerMode: "auto",
        });
        yield* memory.updateTask(tSnoozed.id, {
          deliveredInboxExternalId: `personal-task:${tSnoozed.id}`,
        });

        h.inboxState.agentItems.push(
          makeInboxItem({
            id: 501,
            source: "personal-agent",
            externalId: `personal-task:${tDone.id}`,
            status: "closed",
            closeReason: "done",
          }),
          makeInboxItem({
            id: 502,
            source: "personal-agent",
            externalId: `personal-task:${tMuted.id}`,
            status: "closed",
            closeReason: "muted",
          }),
          makeInboxItem({
            id: 503,
            source: "personal-agent",
            externalId: `personal-task:${tSnoozed.id}`,
            status: "snoozed",
            snoozeUntil: "2026-04-21T08:00:00.000Z",
          }),
        );

        h.inboxState.reopenFeedback.push({
          item: makeInboxItem({
            id: 601,
            source: "slack-assist",
            title: "Production Redis latency warning",
            lane: "fyi",
            priority: "normal",
            audience: "team",
          }),
          eventId: 77,
          reopenedAt: "2026-04-20T11:50:00.000Z",
        });

        h.triageQueue.push("{}");
        const first = yield* heartbeat.runHeartbeatNow();
        expect(first.syncedAgentTasks).toBe(3);
        expect(first.reopenFeedbackCount).toBe(1);
        expect(h.triagePrompts[0]).toContain("Production Redis latency warning");

        expect((yield* memory.getTask(tDone.id))?.status).toBe("done");
        expect((yield* memory.getTask(tMuted.id))?.status).toBe("dismissed");
        expect((yield* memory.getTask(tSnoozed.id))?.status).toBe("snoozed");
        expect((yield* memory.getTask(tSnoozed.id))?.nextRunAt).toBe("2026-04-21T08:00:00.000Z");

        const snapshot1 = yield* memory.readSnapshotForReflection();
        // Reopen calibration must NOT pollute personal_lessons / lessons/global.md.
        const lessonMatches1 =
          (snapshot1.lessons.global ?? "").match(/Production Redis latency warning/g) ?? [];
        expect(lessonMatches1).toHaveLength(0);
        expect(
          snapshot1.lessonItems?.some((item) =>
            item.body.includes("Production Redis latency warning"),
          ) ?? false,
        ).toBe(false);

        const rawCalibrations1 = yield* memory.getKv("inbox_triage_calibrations");
        expect(rawCalibrations1).toBeTruthy();
        const parsedCalibrations1 = JSON.parse(rawCalibrations1 ?? "[]") as ReadonlyArray<{
          readonly inboxItemId: number;
          readonly title: string;
        }>;
        expect(parsedCalibrations1).toHaveLength(1);
        expect(parsedCalibrations1[0]?.inboxItemId).toBe(601);
        expect(parsedCalibrations1[0]?.title).toContain("Production Redis latency warning");

        // Second tick with same reopen feedback must dedupe and hit 0-token noop!
        const second = yield* heartbeat.runHeartbeatNow();
        expect(second.reopenFeedbackCount).toBe(0);
        expect(second.outcome).toBe("noop");
        const rawCalibrations2 = yield* memory.getKv("inbox_triage_calibrations");
        expect(JSON.parse(rawCalibrations2 ?? "[]")).toHaveLength(1);

        // A subsequent tick with a new inbox item must still receive persisted calibration notes in the triage prompt.
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 602,
            source: "slack-assist",
            title: "Staging Redis alert",
            lane: "fyi",
            priority: "normal",
            audience: "team",
          }),
        );
        h.triageQueue.push("{}");
        const third = yield* heartbeat.runHeartbeatNow();
        expect(third.inboxDeltaCount).toBeGreaterThanOrEqual(1);
        expect(h.triagePrompts[h.triagePrompts.length - 1]).toContain("历史误关校准");
        expect(h.triagePrompts[h.triagePrompts.length - 1]).toContain(
          "Production Redis latency warning",
        );
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "runs Capability B read-only background analysis, writes brief file, pushes ct-inbox card, enforces cooldown & daily budget, and wires PersonalTaskTriggerHook",
    () => {
      const startMs = Date.parse("2026-04-20T12:00:00.000Z");
      const h = makeHarness({});
      h.setNowMs(startMs);
      h.setActiveThreads([
        {
          id: ThreadId.make("th-active-main"),
          projectId: h.projMain,
          title: "Working on heartbeat",
          branch: "linas-lab",
          updatedAtMs: startMs - 5 * 60_000,
          userText: "Working on personal heartbeat",
        },
      ]);

      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;
        const triggerHook = yield* PersonalTaskTriggerHook;
        const fs = yield* FileSystem.FileSystem;

        const task = yield* memory.upsertTask({
          source: "inbox",
          title: "分析 PR #42 的并发问题",
          detail: "请检查锁与边界条件",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "medium",
          cooldownMinutes: 60,
        });

        // Trigger via PersonalTaskTriggerHook (same entry point as MCP personal_task_trigger)
        const hookRes = yield* triggerHook.triggerTask({
          taskId: task.id,
          reason: "user asked for pre-analysis",
        });
        expect(hookRes.triggered).toBe(true);
        expect(hookRes.status).toBe("ready");
        expect(hookRes.analysisThreadId).toBeTruthy();

        expect(h.launchedAnalyses).toHaveLength(1);
        expect(h.launchedAnalyses[0]?.messageId.startsWith("personal-heartbeat:msg:")).toBe(true);
        expect(h.launchedAnalyses[0]?.prompt).toContain("只读");
        expect(h.settledThreadIds).toHaveLength(1);

        const readyTask = yield* memory.getTask(task.id);
        expect(readyTask?.status).toBe("ready");
        expect(readyTask?.runCount).toBe(1);
        expect(readyTask?.preparedBrief).toContain("PR #42");
        expect(readyTask?.detailPath).toBeTruthy();
        expect(yield* fs.exists(readyTask!.detailPath!)).toBe(true);
        expect(readyTask?.deliveredInboxExternalId).toBe(`personal-task:${task.id}`);

        // Verify ct-inbox brief card with focus_thread action and analysis.md attachment
        const card = h.inboxState.ingestedBatches.at(-1)?.[0];
        expect(card).toMatchObject({
          externalId: `personal-task:${task.id}`,
          kind: "brief",
          surfaces: ["inbox", "threadPanel"],
          target: {
            projectId: h.projMain,
            threadId: ThreadId.make("th-active-main"),
          },
          actions: [
            {
              id: "open-analysis",
              kind: "focus_thread",
              threadId: readyTask?.analysisThreadId,
            },
          ],
          attachments: [
            {
              name: "analysis.md",
              mime: "text/markdown",
              path: readyTask?.detailPath,
              kind: "file",
            },
          ],
        });

        // Non-forced re-trigger of an already-ready task -> skipped by ready-status guard
        const readySkipRes = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          force: false,
        });
        expect(readySkipRes.triggered).toBe(false);
        expect(readySkipRes.message).toContain("already ready");

        // Non-forced re-trigger of a pending task within 60-minute cooldown -> skipped with cooldown message
        yield* memory.updateTask(task.id, { status: "pending" });
        const cooldownRes = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          force: false,
        });
        expect(cooldownRes.triggered).toBe(false);
        expect(cooldownRes.message?.toLowerCase()).toContain("cooldown");

        // Enforce daily budget = 1 (already ran 1 analyzed task!)
        yield* heartbeat.updateConfig({ dailyAnalyzeLimit: 1 });
        const secondTask = yield* memory.upsertTask({
          source: "user",
          title: "第二项分析",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
        });
        const budgetRes = yield* heartbeat.triggerTaskAnalysis({
          taskId: secondTask.id,
          force: false,
        });
        expect(budgetRes.triggered).toBe(false);
        expect(budgetRes.message?.toLowerCase()).toContain("budget");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "recovers gracefully on Capability B launch error and falls back to native banner when ct-inbox is unavailable",
    () => {
      const h = makeHarness({
        inboxState: { available: false },
        analysisLaunchError: "provider offline",
      });

      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        const analyzeTask = yield* memory.upsertTask({
          source: "user",
          title: "离线测试分析",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          cooldownMinutes: 30,
        });

        const failRes = yield* heartbeat.triggerTaskAnalysis({
          taskId: analyzeTask.id,
          force: true,
        });
        expect(failRes.triggered).toBe(false);
        expect(failRes.status).toBe("pending");
        const afterFail = yield* memory.getTask(analyzeTask.id);
        expect(afterFail?.status).toBe("pending");
        expect(afterFail?.lastError).toContain("provider offline");
        expect(afterFail?.nextRunAt).not.toBeNull();

        // Native banner fallback when ct-inbox is unavailable:
        const dueRemind = yield* memory.upsertTask({
          source: "user",
          title: "无 ct-inbox 时的兜底提醒",
          triggerMode: "auto",
          actionKind: "remind",
          priority: "high",
          remindAt: "2026-04-20T11:00:00.000Z",
          nextRunAt: "2026-04-20T11:00:00.000Z",
        });
        h.triageQueue.push(
          JSON.stringify({
            pushInbox: [
              {
                taskId: dueRemind.id,
                kind: "reminder",
                title: dueRemind.title,
                summary: "测试兜底",
              },
            ],
          }),
        );
        const tick = yield* heartbeat.runHeartbeatNow();
        expect(tick.inboxAvailable).toBe(false);
        expect(tick.pushedInboxCount).toBe(0);
        const afterTick = yield* memory.getTask(dueRemind.id);
        expect(afterTick?.deliveredInboxExternalId).toBeNull();
        const nativeReminders = yield* memory.listDueReminders("2026-04-20T12:00:00.000Z");
        expect(nativeReminders.some((r) => r.id === dueRemind.id)).toBe(true);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "does not double-count tokens in heartbeat_runs when multiple Capability B analyses execute in a single tick",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 701,
            source: "github-assist",
            title: "PR #100 & PR #101 need deep analysis",
            updatedAt: "2026-04-20T11:55:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            queueAnalyze: [
              { title: "深度分析 PR #100", scope: "t3code", priority: "medium" },
              { title: "深度分析 PR #101", scope: "t3code", priority: "medium" },
            ],
          }),
        );

        const tick = yield* heartbeat.runHeartbeatNow();
        expect(tick.analyzedTasksCount).toBe(2);

        const stats = yield* memory.getHeartbeatStats("2026-04-20T12:05:00.000Z", 10);
        expect(stats.last24h.analyzedRuns).toBe(2);
        expect(stats.last24h.totalInputTokens).toBe(tick.inputTokens);
        expect(stats.last24h.totalOutputTokens).toBe(tick.outputTokens);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "uses textGenerationModelSelection for lightweight triage, defaultModelSelection for Capability B analysis, and enforces transcription JSON envelope",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const heartbeat = yield* PersonalHeartbeatService;

        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 801,
            source: "github-assist",
            title: "PR #200 needs background check",
            updatedAt: "2026-04-20T11:55:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            queueAnalyze: [{ title: "深度分析 PR #200", scope: "t3code", priority: "medium" }],
          }),
        );

        const tick = yield* heartbeat.runHeartbeatNow();
        expect(tick.outcome).toBe("analyzed");
        expect(h.triagePrompts[0]).toContain('{"transcription":');
        expect(h.triageModels[0]?.model).toBe(
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        );
        expect(h.launchedAnalyses[0]?.modelSelection?.model).toBe("claude-haiku-4-5");

        // Empty transcription string should parse cleanly as a no-action triage.
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 802,
            source: "slack-assist",
            title: "Quiet update",
            updatedAt: "2026-04-20T12:01:00.000Z",
          }),
        );
        h.triageQueue.push("");
        const emptyTick = yield* heartbeat.runHeartbeatNow();
        expect(emptyTick.outcome).toBe("triage");
        expect(emptyTick.error).toBeUndefined();
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "records heartbeat and analyze activity rows with optional summary/reason, fallback synthesis, suppressed, and error states",
    () => {
      const h = makeHarness({
        activeHumanThreads: [
          {
            id: ThreadId.make("human-focus-act"),
            projectId: ProjectId.make("proj-t3code"),
            title: "开发 Personal Agent 追踪页",
            branch: "linas-lab",
            updatedAtMs: Date.parse("2026-04-20T11:55:00.000Z"),
            userText: "正在实现 activity log 与追踪面板",
          },
        ],
      });
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        // Parse helper unit checks (backward-compatible + optional summary/reason/per-action reason)
        const parsed = parseHeartbeatTriageOutput(
          JSON.stringify({
            summary: "推送了一条重点 PR 提醒并安排了后台分析。",
            reason: "该 PR 涉及线上支付超时修复，需尽快关注。",
            pushInbox: [
              {
                kind: "reminder",
                title: "关注 PR #501",
                summary: "支付超时修复待 review",
                reason: "P0 线上回归相关",
              },
            ],
            queueAnalyze: [
              {
                title: "后台预分析 PR #501",
                scope: "t3code",
                reason: "提前整理 diff 风险",
              },
            ],
          }),
        );
        expect(parsed).not.toBeNull();
        expect(parsed?.summary).toBe("推送了一条重点 PR 提醒并安排了后台分析。");
        expect(parsed?.reason).toBe("该 PR 涉及线上支付超时修复，需尽快关注。");
        expect(parsed?.pushInbox[0]?.reason).toBe("P0 线上回归相关");
        expect(parsed?.queueAnalyze[0]?.reason).toBe("提前整理 diff 风险");

        const legacyParsed = parseHeartbeatTriageOutput(JSON.stringify({ digests: [] }));
        expect(legacyParsed).not.toBeNull();
        expect(legacyParsed?.summary).toBeUndefined();
        expect(legacyParsed?.reason).toBeUndefined();

        // 1. Noop fast-path -> outcome: "noop" (mark drift check as recently run so fast-path triggers)
        yield* memory.setKv("heartbeat_last_drift_check_at", "2026-04-20T11:55:00.000Z");
        const noopTick = yield* heartbeat.runHeartbeatNow();
        expect(noopTick.outcome).toBe("noop");
        const afterNoop = yield* memory.listActivities({ kind: ["heartbeat"], includeNoop: true });
        expect(afterNoop.total).toBe(1);
        expect(afterNoop.items[0]?.outcome).toBe("noop");
        expect(afterNoop.items[0]?.summary.length).toBeGreaterThan(0);
        const noopCtx = JSON.parse(afterNoop.items[0]?.contextJson ?? "{}") as {
          readonly activeFocusThreads?: ReadonlyArray<{ readonly title: string }>;
        };
        expect(noopCtx.activeFocusThreads?.[0]?.title).toBe("开发 Personal Agent 追踪页");

        // 2. Acted triage + Capability B analyze success -> heartbeat(acted) + analyze(acted)
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 901,
            source: "github-assist",
            title: "PR #501 payment timeout",
            updatedAt: "2026-04-20T12:01:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            summary: "针对 PR #501 推送了提醒并触发了后台预分析。",
            reason: "新增一条高优先级 PR 动态。",
            pushInbox: [
              {
                kind: "reminder",
                title: "跟进 PR #501",
                summary: "支付超时相关改动",
                reason: "高优先级线上相关",
              },
            ],
            queueAnalyze: [
              {
                title: "深度分析 PR #501",
                scope: "t3code",
                priority: "high",
                reason: "预先梳理风险点",
              },
            ],
          }),
        );
        const actedTick = yield* heartbeat.runHeartbeatNow();
        expect(actedTick.outcome).toBe("analyzed");

        const allActs = yield* memory.listActivities({ includeNoop: true });
        const hbActed = allActs.items.find((r) => r.kind === "heartbeat" && r.outcome === "acted");
        const analyzeActed = allActs.items.find(
          (r) => r.kind === "analyze" && r.outcome === "acted",
        );
        expect(hbActed?.summary).toBe("针对 PR #501 推送了提醒并触发了后台预分析。");
        expect(hbActed?.reason).toBe("新增一条高优先级 PR 动态。");
        const hbRefs = JSON.parse(hbActed?.refsJson ?? "{}") as {
          readonly inboxItemIds?: ReadonlyArray<number>;
        };
        expect(hbRefs.inboxItemIds).toEqual([901]);
        expect(analyzeActed?.title).toContain("深度分析 PR #501");
        expect(analyzeActed?.reason).toBe("预先梳理风险点");
        const analyzeRefs = JSON.parse(analyzeActed?.refsJson ?? "{}") as {
          readonly taskId?: string;
          readonly threadId?: string;
          readonly detailPath?: string;
        };
        expect(analyzeRefs.taskId).toBeTruthy();
        expect(analyzeRefs.threadId).toBe(h.launchedAnalyses[0]?.threadId);
        expect(analyzeRefs.detailPath).toBeTruthy();

        // 3. Suppressed triage (model only attempts blocked auto-close on a pinned/action item, without summary/reason -> fallback Chinese synthesis)
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 902,
            source: "slack-assist",
            lane: "action",
            priority: "high",
            pinned: true,
            title: "重要审批勿自动关闭",
            updatedAt: "2026-04-20T12:02:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            autoClose: [{ inboxItemId: 902, action: "done", reason: "尝试自动关闭" }],
          }),
        );
        const suppressedTick = yield* heartbeat.runHeartbeatNow();
        expect(suppressedTick.blockedAutoCloseCount).toBe(1);
        const suppressedList = yield* memory.listActivities({
          kind: ["heartbeat"],
          outcome: ["suppressed"],
          includeNoop: true,
        });
        expect(suppressedList.total).toBe(1);
        expect(suppressedList.items[0]?.summary).toContain("未对外生效");
        expect(suppressedList.items[0]?.reason).toContain("保护规则");

        // 4. Error triage (invalid JSON from model) -> outcome: "error"
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 903,
            source: "github-assist",
            title: "Malformed response trigger",
            updatedAt: "2026-04-20T12:03:00.000Z",
          }),
        );
        h.triageQueue.push("{not-valid-json");
        const errorTick = yield* heartbeat.runHeartbeatNow();
        expect(errorTick.outcome).toBe("error");
        const errList = yield* memory.listActivities({
          kind: ["heartbeat"],
          outcome: ["error"],
          includeNoop: true,
        });
        expect(errList.total).toBe(1);
        expect(errList.items[0]?.error).toBeTruthy();
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect("persists and validates analysisTimeoutMs config with options fallback", () => {
    const h = makeHarness({ analysisTimeoutMs: 240_000 });
    return Effect.gen(function* () {
      const heartbeat = yield* PersonalHeartbeatService;

      // Default falls back to options.analysisTimeoutMs when KV is unset
      const initial = yield* heartbeat.getConfig();
      expect(initial.analysisTimeoutMs).toBe(240_000);
      expect(DEFAULT_ANALYSIS_TIMEOUT_MS).toBe(480_000);

      // Valid update persists to KV
      const updated = yield* heartbeat.updateConfig({ analysisTimeoutMs: 300_000 });
      expect(updated.analysisTimeoutMs).toBe(300_000);
      const reread = yield* heartbeat.getConfig();
      expect(reread.analysisTimeoutMs).toBe(300_000);

      // Out-of-range values fail cleanly
      const tooLow = yield* Effect.exit(
        heartbeat.updateConfig({ analysisTimeoutMs: MIN_ANALYSIS_TIMEOUT_MS - 1 }),
      );
      expect(tooLow._tag).toBe("Failure");
      const tooHigh = yield* Effect.exit(
        heartbeat.updateConfig({ analysisTimeoutMs: MAX_ANALYSIS_TIMEOUT_MS + 1 }),
      );
      expect(tooHigh._tag).toBe("Failure");
    }).pipe(Effect.provide(h.fullLayer));
  });

  it.effect(
    "interrupts orphan analyze thread on timeout with runId, handles already_terminal without forceStopThread, and falls back only on error",
    () => {
      const hTimeout = makeHarness({ analysisTimedOut: true });
      const hAlreadyTerminal = makeHarness({
        analysisTimedOut: true,
        interruptThreadResultType: "already_terminal",
      });
      const hFallback = makeHarness({
        analysisTimedOut: true,
        interruptThreadError: "interrupt rpc timeout",
      });
      return Effect.gen(function* () {
        // Case A: interruptThread succeeds with interrupt_requested and receives launched runId
        yield* Effect.gen(function* () {
          const memory = yield* PersonalMemoryService.PersonalMemoryService;
          const heartbeat = yield* PersonalHeartbeatService;
          const task = yield* memory.upsertTask({
            source: "user",
            title: "超时中断测试任务",
            scope: "t3code",
            triggerMode: "on_chat",
            actionKind: "analyze",
            priority: "high",
          });

          const res = yield* heartbeat.triggerTaskAnalysis({
            taskId: task.id,
            reason: "手动触发超时验证",
            force: true,
          });
          expect(res.triggered).toBe(true);
          expect(res.status).toBe("pending");
          expect(hTimeout.launchedAnalyses).toHaveLength(1);
          const launched = hTimeout.launchedAnalyses[0]!;
          expect(res.analysisThreadId).toBe(launched.threadId);
          expect(hTimeout.interruptedCalls).toEqual([
            { threadId: launched.threadId, runId: launched.runId },
          ]);
          expect(hTimeout.forceStoppedThreadIds).toEqual([]);
          expect(hTimeout.deletedThreadIds).toEqual([]);

          const acts = yield* memory.listActivities({
            kind: ["analyze"],
            outcome: ["error"],
            includeNoop: true,
          });
          expect(acts.total).toBe(1);
          expect(acts.items[0]?.title).toContain("后台分析超时");
          expect(acts.items[0]?.summary).toContain("已发送中断请求");
          const ctx = JSON.parse(acts.items[0]?.contextJson ?? "{}") as {
            readonly cleanupOutcome?: string;
          };
          expect(ctx.cleanupOutcome).toBe("interrupt_requested");
          const refs = JSON.parse(acts.items[0]?.refsJson ?? "{}") as {
            readonly taskId?: string;
            readonly threadId?: string;
          };
          expect(refs.taskId).toBe(task.id);
          expect(refs.threadId).toBe(launched.threadId);
        }).pipe(Effect.provide(hTimeout.fullLayer));

        // Case B: interruptThread returns already_terminal -> does NOT call forceStopThread and reports already_terminal
        yield* Effect.gen(function* () {
          const memory = yield* PersonalMemoryService.PersonalMemoryService;
          const heartbeat = yield* PersonalHeartbeatService;
          const task = yield* memory.upsertTask({
            source: "user",
            title: "已终止超时测试任务",
            scope: "t3code",
            triggerMode: "on_chat",
            actionKind: "analyze",
          });

          const res = yield* heartbeat.triggerTaskAnalysis({
            taskId: task.id,
            force: true,
          });
          expect(res.triggered).toBe(true);
          expect(res.status).toBe("pending");
          const launched = hAlreadyTerminal.launchedAnalyses[0]!;
          expect(hAlreadyTerminal.interruptedCalls).toEqual([
            { threadId: launched.threadId, runId: launched.runId },
          ]);
          expect(hAlreadyTerminal.forceStoppedThreadIds).toEqual([]);
          expect(hAlreadyTerminal.deletedThreadIds).toEqual([]);

          const acts = yield* memory.listActivities({
            kind: ["analyze"],
            outcome: ["error"],
            includeNoop: true,
          });
          expect(acts.total).toBe(1);
          expect(acts.items[0]?.summary).toContain("等待结束时该运行已终止");
          const ctx = JSON.parse(acts.items[0]?.contextJson ?? "{}") as {
            readonly cleanupOutcome?: string;
          };
          expect(ctx.cleanupOutcome).toBe("already_terminal");
        }).pipe(Effect.provide(hAlreadyTerminal.fullLayer));

        // Case C: interruptThread fails -> falls back to forceStopThread without masking failAnalysis
        yield* Effect.gen(function* () {
          const memory = yield* PersonalMemoryService.PersonalMemoryService;
          const heartbeat = yield* PersonalHeartbeatService;
          const task = yield* memory.upsertTask({
            source: "user",
            title: "兜底强停测试任务",
            scope: "t3code",
            triggerMode: "on_chat",
            actionKind: "analyze",
          });

          const res = yield* heartbeat.triggerTaskAnalysis({
            taskId: task.id,
            force: true,
          });
          expect(res.triggered).toBe(true);
          expect(res.status).toBe("pending");
          const launched = hFallback.launchedAnalyses[0]!;
          expect(res.analysisThreadId).toBe(launched.threadId);
          expect(hFallback.interruptedCalls).toEqual([
            { threadId: launched.threadId, runId: launched.runId },
          ]);
          expect(hFallback.forceStoppedThreadIds).toEqual([launched.threadId]);
          expect(hFallback.deletedThreadIds).toEqual([]);

          const acts = yield* memory.listActivities({
            kind: ["analyze"],
            outcome: ["error"],
            includeNoop: true,
          });
          expect(acts.total).toBe(1);
          expect(acts.items[0]?.summary).toContain("已尝试强制停止");
          const ctx = JSON.parse(acts.items[0]?.contextJson ?? "{}") as {
            readonly cleanupOutcome?: string;
          };
          expect(ctx.cleanupOutcome).toBe("force_stopped");
        }).pipe(Effect.provide(hFallback.fullLayer));
      });
    },
  );

  it.effect(
    "does not double-count analyze budget across multiple queued tasks within the same heartbeat tick",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;
        yield* heartbeat.updateConfig({ dailyAnalyzeLimit: 3 });

        const task1 = yield* memory.upsertTask({
          source: "user",
          title: "同轮预算任务 1",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
        });
        const task2 = yield* memory.upsertTask({
          source: "user",
          title: "同轮预算任务 2",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
        });
        const task3 = yield* memory.upsertTask({
          source: "user",
          title: "同轮预算任务 3",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
        });
        const task4 = yield* memory.upsertTask({
          source: "user",
          title: "同轮预算任务 4",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
        });

        h.triageQueue.push(
          JSON.stringify({
            autoClose: [],
            digests: [],
            queueAnalyze: [
              { taskId: task1.id, title: task1.title, reason: "第 1 个任务" },
              { taskId: task2.id, title: task2.title, reason: "第 2 个任务" },
              { taskId: task3.id, title: task3.title, reason: "第 3 个任务" },
              { taskId: task4.id, title: task4.title, reason: "第 4 个任务（应超限被抑制）" },
            ],
            reminders: [],
          }),
        );

        const tick = yield* heartbeat.runHeartbeatNow({ force: true });
        expect(tick.analyzedTasksCount).toBe(3);
        expect(h.launchedAnalyses).toHaveLength(3);

        const refreshed1 = yield* memory.getTask(task1.id);
        const refreshed2 = yield* memory.getTask(task2.id);
        const refreshed3 = yield* memory.getTask(task3.id);
        const refreshed4 = yield* memory.getTask(task4.id);
        expect(refreshed1?.status).toBe("ready");
        expect(refreshed2?.status).toBe("ready");
        expect(refreshed3?.status).toBe("ready");
        expect(refreshed4?.status).toBe("pending");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "immediately pauses auto-retry on timeout, consumes 24h analyze budget, blocks auto re-queue, and still allows manual force retry",
    () => {
      const startMs = Date.parse("2026-04-20T12:00:00.000Z");
      const h = makeHarness({ analysisTimedOut: true });
      h.setNowMs(startMs);
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;
        yield* heartbeat.updateConfig({ dailyAnalyzeLimit: 1 });

        const task = yield* memory.upsertTask({
          source: "inbox",
          sourceRef: "inbox:901",
          title: "重度调研 PR #901",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
          cooldownMinutes: 60,
        });

        h.triageQueue.push(
          JSON.stringify({
            queueAnalyze: [{ taskId: task.id, title: task.title, reason: "首次自动分析" }],
          }),
        );
        const tick1 = yield* heartbeat.runHeartbeatNow({ force: true });
        expect(tick1.analyzedTasksCount).toBe(0);
        expect(h.launchedAnalyses).toHaveLength(1);

        const afterTimeout = yield* memory.getTask(task.id);
        expect(afterTimeout?.status).toBe("pending");
        expect(afterTimeout?.runCount).toBe(1);
        expect(afterTimeout?.triggerMode).toBe("on_chat");
        expect(afterTimeout?.nextRunAt).toBeNull();
        expect(afterTimeout?.lastError).toContain("timed out");
        expect(afterTimeout?.analysisThreadId).toBe(h.launchedAnalyses[0]?.threadId);

        // Activity records attemptCount, autoRetryPaused, and pause guidance
        const acts = yield* memory.listActivities({
          kind: ["analyze"],
          outcome: ["error"],
          includeNoop: true,
        });
        expect(acts.total).toBe(1);
        expect(acts.items[0]?.summary).toContain("已暂停自动重试");
        const actCtx = JSON.parse(acts.items[0]?.contextJson ?? "{}") as {
          readonly attemptCount?: number;
          readonly autoRetryPaused?: boolean;
        };
        expect(actCtx.attemptCount).toBe(1);
        expect(actCtx.autoRetryPaused).toBe(true);

        // Even after advancing past cooldown (+2h), listDueAutoTasks no longer picks it up
        const laterMs = startMs + 2 * 60 * 60_000;
        const laterIso = DateTime.formatIso(DateTime.makeUnsafe(laterMs));
        h.setNowMs(laterMs);
        const dueAfterCooldown = yield* memory.listDueAutoTasks(laterIso);
        expect(dueAfterCooldown.some((item) => item.id === task.id)).toBe(false);

        // Failed timeout analysis counts toward failedAnalyzeRuns and consumes the 24h budget
        const stats = yield* memory.getHeartbeatStats(laterIso, 10);
        expect(stats.last24h.failedAnalyzeRuns).toBe(1);
        expect(stats.last24h.errorRuns).toBe(1);

        const otherTask = yield* memory.upsertTask({
          source: "user",
          title: "同日第二个任务（应受失败预算限制）",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
        });
        const budgetBlocked = yield* heartbeat.triggerTaskAnalysis({
          taskId: otherTask.id,
          force: true,
        });
        expect(budgetBlocked.triggered).toBe(false);
        expect(budgetBlocked.message).toContain("Daily analysis budget reached (1/1)");

        // Raise budget and verify subsequent automatic (!force) queueAnalyze is still hard-blocked
        yield* heartbeat.updateConfig({ dailyAnalyzeLimit: 5 });
        h.triageQueue.push(
          JSON.stringify({
            queueAnalyze: [{ taskId: task.id, title: task.title, reason: "再次自动排队" }],
          }),
        );
        const tick2 = yield* heartbeat.runHeartbeatNow({ force: true });
        expect(tick2.analyzedTasksCount).toBe(0);
        expect(h.launchedAnalyses).toHaveLength(1);

        const autoBlocked = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          force: false,
        });
        expect(autoBlocked.triggered).toBe(false);
        expect(autoBlocked.message).toContain(
          "Automatic analysis is paused after previous failure",
        );

        // Manual force retry still works after user fixes condition
        h.setAnalysisTimedOut(false);
        const manualRetry = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          reason: "用户手动重跑",
          force: true,
        });
        expect(manualRetry.triggered).toBe(true);
        expect(manualRetry.status).toBe("ready");
        expect(h.launchedAnalyses).toHaveLength(2);
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "allows one automatic retry on non-timeout failure, then pauses auto-retry on the second failure",
    () => {
      const startMs = Date.parse("2026-04-20T12:00:00.000Z");
      const h = makeHarness({ analysisLaunchError: "transient network glitch" });
      h.setNowMs(startMs);
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        const task = yield* memory.upsertTask({
          source: "user",
          title: "偶发失败自动重试任务",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
          cooldownMinutes: 60,
        });

        // Failure #1: runCount=1, stays auto with nextRunAt set after cooldown
        const fail1 = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          reason: "第 1 次自动执行",
          force: false,
        });
        expect(fail1.status).toBe("pending");
        const afterFail1 = yield* memory.getTask(task.id);
        expect(afterFail1?.runCount).toBe(1);
        expect(afterFail1?.triggerMode).toBe("auto");
        expect(afterFail1?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(startMs + 60 * 60_000)),
        );
        expect(afterFail1?.lastError).toContain("transient network glitch");

        // Advance past cooldown -> task is due again for automatic retry #2
        const retryMs = startMs + 61 * 60_000;
        const retryIso = DateTime.formatIso(DateTime.makeUnsafe(retryMs));
        h.setNowMs(retryMs);
        const dueForRetry = yield* memory.listDueAutoTasks(retryIso);
        expect(dueForRetry.some((item) => item.id === task.id)).toBe(true);

        // Failure #2: runCount=2, downgrades to on_chat and clears nextRunAt
        const fail2 = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          reason: "第 2 次自动执行",
          force: false,
        });
        expect(fail2.status).toBe("pending");
        const afterFail2 = yield* memory.getTask(task.id);
        expect(afterFail2?.runCount).toBe(2);
        expect(afterFail2?.triggerMode).toBe("on_chat");
        expect(afterFail2?.nextRunAt).toBeNull();

        const laterMs = retryMs + 2 * 60 * 60_000;
        const laterIso = DateTime.formatIso(DateTime.makeUnsafe(laterMs));
        h.setNowMs(laterMs);
        const dueAfterSecondFail = yield* memory.listDueAutoTasks(laterIso);
        expect(dueAfterSecondFail.some((item) => item.id === task.id)).toBe(false);

        const acts = yield* memory.listActivities({
          kind: ["analyze"],
          outcome: ["error"],
          includeNoop: true,
        });
        expect(acts.total).toBe(2);
        expect(acts.items[0]?.summary).toContain("已暂停自动重试");
        const latestCtx = JSON.parse(acts.items[0]?.contextJson ?? "{}") as {
          readonly attemptCount?: number;
          readonly autoRetryPaused?: boolean;
        };
        expect(latestCtx.attemptCount).toBe(2);
        expect(latestCtx.autoRetryPaused).toBe(true);

        // Subsequent automatic (!force) attempt is hard-blocked
        const blocked = yield* heartbeat.triggerTaskAnalysis({
          taskId: task.id,
          force: false,
        });
        expect(blocked.triggered).toBe(false);
        expect(blocked.message).toContain("Automatic analysis is paused after previous failure");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "enriches dueTasks in buildHeartbeatTriagePrompt with runCount, lastRunAt, lastError, and analysisThreadId",
    () => {
      const nowMs = Date.parse("2026-04-20T14:00:00.000Z");
      const h = makeHarness({ triageResponses: ["{}"] });
      h.setNowMs(nowMs);
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        const prevThreadId = ThreadId.make("thread-prev-analysis-123");
        const prevRunAt = "2026-04-20T12:30:00.000Z";
        const task = yield* memory.upsertTask({
          source: "user",
          title: "曾失败的到期任务",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
          priority: "high",
          nextRunAt: "2026-04-20T13:30:00.000Z",
        });
        yield* memory.updateTask(task.id, {
          runCount: 1,
          lastRunAt: prevRunAt,
          lastError: "Failed while waiting for analysis thread: network reset",
          analysisThreadId: prevThreadId,
        });

        const tick = yield* heartbeat.runHeartbeatNow({ force: false });
        expect(tick.dueTasksCount).toBe(1);
        expect(h.triagePrompts).toHaveLength(1);
        const prompt = h.triagePrompts[0]!;
        expect(prompt).toContain(`taskId=${task.id}`);
        expect(prompt).toContain("runCount=1");
        expect(prompt).toContain(`lastRunAt=${prevRunAt}`);
        expect(prompt).toContain(
          "lastError=Failed while waiting for analysis thread: network reset",
        );
        expect(prompt).toContain(`analysisThreadId=${prevThreadId}`);
        expect(prompt).toContain("lastError / analysisThreadId");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect("automatic queueAnalyze skips tasks that are already ready or done", () => {
    const h = makeHarness({});
    return Effect.gen(function* () {
      const memory = yield* PersonalMemoryService.PersonalMemoryService;
      const heartbeat = yield* PersonalHeartbeatService;

      const readyTask = yield* memory.upsertTask({
        source: "user",
        title: "已就绪的分析任务",
        scope: "t3code",
        triggerMode: "auto",
        actionKind: "analyze",
        priority: "high",
      });
      yield* memory.updateTask(readyTask.id, { status: "ready" });

      const doneTask = yield* memory.upsertTask({
        source: "user",
        title: "已完成的分析任务",
        scope: "t3code",
        triggerMode: "auto",
        actionKind: "analyze",
        priority: "high",
      });
      yield* memory.updateTask(doneTask.id, { status: "done" });

      h.triageQueue.push(
        JSON.stringify({
          queueAnalyze: [
            { taskId: readyTask.id, title: readyTask.title, reason: "误重排 ready 任务" },
            { taskId: doneTask.id, title: doneTask.title, reason: "误重排 done 任务" },
          ],
        }),
      );

      const tick = yield* heartbeat.runHeartbeatNow({ force: true });
      expect(tick.analyzedTasksCount).toBe(0);
      expect(h.launchedAnalyses).toHaveLength(0);

      const directReady = yield* heartbeat.triggerTaskAnalysis({
        taskId: readyTask.id,
        force: false,
      });
      expect(directReady.triggered).toBe(false);
      expect(directReady.status).toBe("ready");
      expect(directReady.message).toBe("Task is already ready; skipping automatic re-analysis.");

      const directDone = yield* heartbeat.triggerTaskAnalysis({
        taskId: doneTask.id,
        force: false,
      });
      expect(directDone.triggered).toBe(false);
      expect(directDone.status).toBe("done");
      expect(directDone.message).toBe("Task is already done; skipping automatic re-analysis.");

      // Manual force re-analysis of a ready task still succeeds
      const manualReady = yield* heartbeat.triggerTaskAnalysis({
        taskId: readyTask.id,
        force: true,
      });
      expect(manualReady.triggered).toBe(true);
      expect(manualReady.status).toBe("ready");
      expect(h.launchedAnalyses).toHaveLength(1);
    }).pipe(Effect.provide(h.fullLayer));
  });

  it.effect(
    "serializes agentPolicy into triage prompt, skips ignore items, blocks observe auto-close/duplicate digests, and handles mixed digests safely",
    () => {
      const h = makeHarness({
        inboxState: {
          externalItems: [
            makeInboxItem({
              id: 1001,
              source: "system-noise",
              title: "Should be ignored completely",
              lane: "fyi",
              priority: "low",
              agentPolicy: "ignore",
              updatedAt: "2026-04-20T11:50:00.000Z",
            }),
          ],
        },
      });

      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        // 1. Only ignore items -> 0-token noop fast-path (never sent to LLM)
        const ignoreOnlyTick = yield* heartbeat.runHeartbeatNow();
        expect(ignoreOnlyTick.outcome).toBe("noop");
        expect(ignoreOnlyTick.inboxDeltaCount).toBe(0);
        expect(h.triagePrompts).toHaveLength(0);

        // 2. Observe item visible as read-only context; LLM tries autoClose + observe-only digest + upsertTask
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 1002,
            source: "ba-pulse",
            title: "Daily BA Pulse dashboard",
            summary: "Conversion dipped 3%",
            lane: "fyi",
            priority: "low",
            audience: "team",
            agentPolicy: "observe",
            updatedAt: "2026-04-20T11:55:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            autoClose: [
              { inboxItemId: 1002, action: "done", reason: "LLM wrongly tried to close observe" },
            ],
            digests: [
              {
                title: "Duplicate observe digest",
                summary: "Should NOT be emitted",
                closeInboxItemIds: [1002],
              },
            ],
            upsertTasks: [
              {
                sourceRef: "inbox:1002",
                title: "关注 BA 转化率下降 3%",
                scope: "global",
                triggerMode: "on_chat",
                actionKind: "remind",
                priority: "medium",
              },
            ],
          }),
        );

        const observeTick = yield* heartbeat.runHeartbeatNow();
        expect(observeTick.outcome).toBe("triage");
        expect(observeTick.autoClosedCount).toBe(0);
        expect(observeTick.digestCount).toBe(0);
        expect(observeTick.pushedInboxCount).toBe(0);
        expect(observeTick.blockedAutoCloseCount).toBe(2); // 1 from autoClose + 1 from blocked observe-only digest
        expect(observeTick.upsertedTasksCount).toBe(1);
        expect(h.inboxState.closedCalls).toHaveLength(0);
        expect(h.inboxState.ingestedBatches).toHaveLength(0);

        const prompt = h.triagePrompts[0]!;
        expect(prompt).toContain("id=1002");
        expect(prompt).toContain("agentPolicy=observe");
        expect(prompt).not.toContain("id=1001");
        expect(prompt).not.toContain("Should be ignored completely");

        const tracked = yield* memory.getTaskBySourceRef("inbox:1002");
        expect(tracked?.title).toBe("关注 BA 转化率下降 3%");

        // 3. Mixed digest referencing both an auto item and an observe item -> emits digest, closes only auto item
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 1003,
            source: "github-assist",
            title: "Auto-eligible CI notice",
            lane: "fyi",
            priority: "low",
            agentPolicy: "auto",
            updatedAt: "2026-04-20T11:58:00.000Z",
          }),
          makeInboxItem({
            id: 1004,
            source: "ba-pulse",
            title: "Second observe report",
            lane: "fyi",
            priority: "low",
            agentPolicy: "observe",
            updatedAt: "2026-04-20T11:59:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            digests: [
              {
                title: "Mixed digest",
                summary: "Should emit and close only #1003",
                closeInboxItemIds: [1003, 1004],
              },
            ],
          }),
        );

        const mixedTick = yield* heartbeat.runHeartbeatNow();
        expect(mixedTick.digestCount).toBe(1);
        expect(mixedTick.pushedInboxCount).toBe(1);
        expect(mixedTick.autoClosedCount).toBe(1);
        expect(mixedTick.blockedAutoCloseCount).toBe(1);
        expect(h.inboxState.closedCalls.map((c) => c.id)).toEqual([1003]);
        expect(h.triagePrompts[1]).toContain("agentPolicy=auto");
        expect(h.triagePrompts[1]).toContain("agentPolicy=observe");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "sanitizes secrets in persisted reopen calibration titles and deduplicates same-tick reopenFeedback from triageCalibrations",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        // Pre-seed an earlier calibration note (id=700) so triageCalibrations section is non-empty
        yield* memory.setKv(
          "inbox_triage_calibrations",
          JSON.stringify([
            {
              key: "inbox:700",
              inboxItemId: 700,
              source: "github-assist",
              lane: "fyi",
              priority: "normal",
              audience: "team",
              title: "Earlier calibration note",
              note: "Inbox 分诊校准：id=700 Earlier calibration note",
              reopenedAt: "2026-04-19T08:00:00.000Z",
              recordedAt: "2026-04-19T08:05:00.000Z",
            },
          ]),
        );

        const secretToken = "ghp_1234567890abcdefABCDEF1234567890abcd";
        h.inboxState.reopenFeedback.push({
          item: makeInboxItem({
            id: 701,
            source: "slack-assist",
            title: `Leaked token ${secretToken} in alert`,
            lane: "fyi",
            priority: "normal",
            audience: "team",
          }),
          eventId: 91,
          reopenedAt: "2026-04-20T11:55:00.000Z",
        });

        h.triageQueue.push("{}");
        const tick = yield* heartbeat.runHeartbeatNow();
        expect(tick.reopenFeedbackCount).toBe(1);

        // Persisted calibration note must redact the secret token
        const rawCalibrations = yield* memory.getKv("inbox_triage_calibrations");
        expect(rawCalibrations).toBeTruthy();
        expect(rawCalibrations).not.toContain(secretToken);
        const parsed = JSON.parse(rawCalibrations ?? "[]") as ReadonlyArray<{
          readonly inboxItemId: number;
          readonly title: string;
        }>;
        const saved701 = parsed.find((c) => c.inboxItemId === 701);
        expect(saved701).toBeDefined();
        expect(saved701?.title).not.toContain(secretToken);

        // On the discovery tick, id=701 appears in reopenFeedback but NOT duplicated inside 历史误关校准
        const prompt = h.triagePrompts[0]!;
        const calibrationSection = prompt.split("[历史误关校准")[1]?.split("\n\n[")[0] ?? "";
        expect(calibrationSection).toContain("id=700");
        expect(calibrationSection).not.toContain("Leaked token");
        expect(calibrationSection).not.toContain("slack-assist");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it.effect(
    "attaches inline feedback actions to brief/digest/suggest_close/reminder/drift_nudge cards ONLY when feedbackEnabled is true",
    () => {
      const h = makeHarness({});
      return Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;
        const heartbeat = yield* PersonalHeartbeatService;

        // Default config has feedbackEnabled=false
        const initialCfg = yield* heartbeat.getConfig();
        expect(initialCfg.feedbackEnabled).toBe(false);

        // 1. Switch OFF: digest + reminder + brief must NOT have feedback actions
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 2001,
            source: "github-assist",
            title: "Dependabot update",
            lane: "fyi",
            priority: "low",
            updatedAt: "2026-04-20T11:55:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            digests: [
              {
                title: "Daily FYI digest",
                summary: "1 item merged",
                closeInboxItemIds: [2001],
              },
            ],
            pushInbox: [
              {
                kind: "reminder",
                title: "Check staging deploy",
                summary: "Staging deploy reminder",
              },
            ],
          }),
        );
        yield* heartbeat.runHeartbeatNow();
        const offItems = h.inboxState.ingestedBatches.flat();
        expect(offItems.length).toBeGreaterThanOrEqual(2);
        for (const item of offItems) {
          const hasFeedbackAction = (item.actions ?? []).some((a) => a.kind === "feedback");
          expect(hasFeedbackAction).toBe(false);
        }

        // 2. Switch ON via updateConfig({ feedbackEnabled: true })
        const updatedCfg = yield* heartbeat.updateConfig({
          feedbackEnabled: true,
          autoTriageMode: "suggest",
        });
        expect(updatedCfg.feedbackEnabled).toBe(true);
        expect(yield* memory.isFeedbackEnabled()).toBe(true);

        h.inboxState.ingestedBatches.length = 0;
        h.inboxState.externalItems.push(
          makeInboxItem({
            id: 2002,
            source: "github-assist",
            title: "Another FYI notice",
            lane: "fyi",
            priority: "low",
            updatedAt: "2026-04-20T11:58:00.000Z",
          }),
        );
        h.triageQueue.push(
          JSON.stringify({
            autoClose: [{ inboxItemId: 2002, action: "done", reason: "Low priority" }],
            digests: [
              {
                title: "Suggest digest",
                summary: "Digest summary",
                closeInboxItemIds: [2002],
              },
            ],
            pushInbox: [
              {
                kind: "reminder",
                title: "Follow up on PR",
                summary: "Needs review",
              },
              {
                kind: "drift_nudge",
                title: "High-priority task waiting",
                summary: "Consider switching back",
              },
            ],
          }),
        );
        yield* heartbeat.runHeartbeatNow({ force: true });

        const onItems = h.inboxState.ingestedBatches.flat();
        const suggestItem = onItems.find((item) =>
          item.externalId.startsWith("personal-suggest-close:"),
        );
        const digestItem = onItems.find((item) => item.externalId.startsWith("personal-digest:"));
        const reminderItem = onItems.find((item) => item.kind === "reminder");
        const driftItem = onItems.find((item) => item.kind === "drift_nudge");

        expect(suggestItem?.actions?.map((a) => a.kind)).toEqual([
          "feedback",
          "feedback",
          "feedback",
        ]);
        expect(
          suggestItem?.actions?.[0]?.kind === "feedback"
            ? suggestItem.actions[0].payload.dimension
            : null,
        ).toBe("triage");

        expect(digestItem?.actions?.map((a) => a.kind)).toEqual([
          "feedback",
          "feedback",
          "feedback",
        ]);
        expect(
          digestItem?.actions?.[0]?.kind === "feedback"
            ? digestItem.actions[0].payload.dimension
            : null,
        ).toBe("triage");

        expect(reminderItem?.actions?.map((a) => a.kind)).toEqual([
          "feedback",
          "feedback",
          "feedback",
        ]);
        expect(
          reminderItem?.actions?.[0]?.kind === "feedback"
            ? reminderItem.actions[0].payload.dimension
            : null,
        ).toBe("reminder");

        expect(driftItem?.actions?.map((a) => a.kind)).toEqual([
          "feedback",
          "feedback",
          "feedback",
        ]);
        expect(
          driftItem?.actions?.[0]?.kind === "feedback"
            ? driftItem.actions[0].payload.dimension
            : null,
        ).toBe("drift_nudge");

        // 3. Task brief appends 3 analyze feedback actions after open-analysis (4 total <= 5)
        h.inboxState.ingestedBatches.length = 0;
        const task = yield* memory.upsertTask({
          source: "user",
          title: "Analyze latency spike",
          scope: "t3code",
          triggerMode: "auto",
          actionKind: "analyze",
        });
        yield* heartbeat.triggerTaskAnalysis({ taskId: task.id, force: true });
        const briefItem = h.inboxState.ingestedBatches.flat().find((item) => item.kind === "brief");
        expect(briefItem?.actions).toHaveLength(4);
        expect(briefItem?.actions?.[0]?.id).toBe("open-analysis");
        expect(briefItem?.actions?.slice(1).map((a) => a.kind)).toEqual([
          "feedback",
          "feedback",
          "feedback",
        ]);
        expect(
          briefItem?.actions?.[1]?.kind === "feedback"
            ? briefItem.actions[1].payload.dimension
            : null,
        ).toBe("analyze");
      }).pipe(Effect.provide(h.fullLayer));
    },
  );

  it("always includes inbox in parsed heartbeat triage surfaces when omitted by LLM", () => {
    const parsed = parseHeartbeatTriageOutput(
      JSON.stringify({
        digests: [
          {
            title: "Digest",
            summary: "Summary",
            closeInboxItemIds: [1],
            surfaces: ["threadPanel"],
          },
        ],
        pushInbox: [
          {
            kind: "reminder",
            title: "Reminder",
            summary: "Check this",
            surfaces: ["threadBanner"],
          },
          {
            kind: "drift_nudge",
            title: "Drift",
            summary: "Switch back",
            surfaces: ["threadPanel", "inbox"],
          },
        ],
      }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.digests[0]?.surfaces).toEqual(["inbox", "threadPanel"]);
    expect(parsed?.pushInbox[0]?.surfaces).toEqual(["inbox", "threadBanner"]);
    expect(parsed?.pushInbox[1]?.surfaces).toEqual(["threadPanel", "inbox"]);
  });
});
