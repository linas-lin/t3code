import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PersonalMemoryService from "./PersonalMemoryService.ts";
import {
  DEFAULT_PERSONAL_CONTEXT_MAX_BYTES,
  buildPersonalContextBlock,
  selectRelevantPersonalTasks,
} from "./personalContext.ts";
import * as PersonalHttp from "./personalHttp.ts";
import { PersonalTaskTriggerHook, type PersonalTaskTriggerHookShape } from "./personalMcp.ts";
import { derivePersonalPaths } from "./personalPaths.ts";
import { REDACTED_VALUE } from "./personalSanitizer.ts";
import {
  createPersonalStore,
  serializeWorkingMarkdown,
  type PersonalStore,
} from "./personalStore.ts";
import {
  MAX_PREPARED_BRIEF_CHARS,
  createPersonalTaskDb,
  personalTaskToWorkingItem,
  workingItemToTaskUpsert,
} from "./personalTaskDb.ts";
import type { HeartbeatStatsSummary, PersonalTask, WorkingItem } from "./personalTypes.ts";

const environmentId = EnvironmentId.make("environment-personal-task-db-test");
const callerThreadId = ThreadId.make("thread-personal-task-db-caller");
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const threadInvocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-personal-task-db-test",
  thread: {
    threadId: callerThreadId,
    providerSessionId: "provider-session-personal-task-db-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "personal-task-db-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "personal-task-db-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callMcpTool = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = threadInvocation,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return {
      result,
      payload: decodeJson(text),
    };
  });

const makeMcpTestLayer = (triggerHook?: PersonalTaskTriggerHookShape) => {
  const baseServices = Layer.mergeAll(
    McpToolAccessTestkit.liveThreadsLayer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-personal-task-mcp-" }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const withMemory = PersonalMemoryService.layer.pipe(Layer.provideMerge(baseServices));
  const services =
    triggerHook === undefined
      ? withMemory
      : Layer.merge(withMemory, Layer.succeed(PersonalTaskTriggerHook, triggerHook));

  return McpHttpServer.layerPersonalToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(services),
  );
};

function makeAuthLayer(scopes: ReadonlyArray<AuthEnvironmentScope>) {
  return Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () => Effect.succeed({ scopes }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);
}

function makeSettingsLayer(enablePersonalAgent: boolean) {
  return Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      enablePersonalAgent,
    }),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);
}

function acquireHttpHandler(options?: {
  readonly baseDir?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly enablePersonalAgent?: boolean;
}) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const baseLayer = NodeServices.layer;
      const configLayer = ServerConfig.layerTest(
        process.cwd(),
        options?.baseDir ?? { prefix: "personal-task-http-" },
      ).pipe(Layer.provide(baseLayer));
      const settingsLayer = makeSettingsLayer(options?.enablePersonalAgent ?? true);
      const memoryLayer = PersonalMemoryService.layer.pipe(
        Layer.provide(settingsLayer),
        Layer.provide(configLayer),
        Layer.provide(baseLayer),
      );
      const appLayer = Layer.mergeAll(
        PersonalHttp.layer,
        ServerHttp.layerBrowserApiCors,
        makeAuthLayer(
          options?.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        ),
      ).pipe(Layer.provide(memoryLayer), Layer.provide(configLayer), Layer.provide(baseLayer));
      return {
        webHandler: HttpRouter.toWebHandler(appLayer, { disableLogger: true }),
        memoryLayer,
      };
    }),
    ({ webHandler }) => Effect.promise(() => webHandler.dispose()),
  );
}

const runGitStdout = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [stdout, exitCode] = yield* spawner
      .spawn(ChildProcess.make("git", [...args], { cwd }))
      .pipe(
        Effect.flatMap((handle) =>
          Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
            concurrency: "unbounded",
          }),
        ),
        Effect.scoped,
      );
    expect(exitCode).toBe(0);
    return stdout.trim();
  });

const makeTaskFixture = (overrides: Partial<PersonalTask> = {}): PersonalTask => ({
  id: "pt-fixture",
  source: "user",
  sourceRef: null,
  title: "排查支付超时",
  detail: "关注 checkout-service 延迟",
  scope: "ct-studio",
  keywords: ["支付", "checkout", "超时"],
  triggerMode: "on_chat",
  actionKind: "remind",
  priority: "medium",
  status: "pending",
  reminded: false,
  remindAt: null,
  expiresAt: null,
  nextRunAt: null,
  cooldownMinutes: 60,
  runCount: 0,
  lastRunAt: null,
  lastError: null,
  preparedBrief: null,
  detailPath: null,
  sourceThreadIds: [],
  analysisThreadId: null,
  inboxSource: null,
  inboxExternalId: null,
  inboxItemId: null,
  deliveredInboxExternalId: null,
  createdAt: "2026-11-30T08:00:00.000Z",
  updatedAt: "2026-11-30T08:00:00.000Z",
  ...overrides,
});

describe("personalTaskDb", () => {
  it.effect(
    "supports schema creation, sourceRef deduplication, secret redaction, brief clamping, KV, and working item mapping",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-db-" });
        const dbPath = path.join(dir, "personal.db");
        const db = createPersonalTaskDb(dbPath);
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        const now1 = "2026-11-30T10:00:00.000Z";
        const now2 = "2026-11-30T10:05:00.000Z";

        // KV round-trip
        expect(db.getKv("migrated_working_md")).toBeNull();
        db.setKv("migrated_working_md", "1", now1);
        expect(db.getKv("migrated_working_md")).toBe("1");
        db.setKv("migrated_working_md", "2", now2);
        expect(db.getKv("migrated_working_md")).toBe("2");

        // Upsert with secret redaction, long preparedBrief clamping, fallback keyword extraction
        const longBrief = "A".repeat(MAX_PREPARED_BRIEF_CHARS + 200);
        const created = db.upsertTaskDetailed(
          {
            source: "inbox",
            sourceRef: "inbox:github:pr-42",
            title: "检查 PR-42 token ghp_1234567890abcdef1234567890abcdef1234",
            detail: "排查 checkout-api 延迟回归",
            scope: "CT Studio",
            triggerMode: "auto",
            actionKind: "analyze",
            priority: "high",
            preparedBrief: longBrief,
            sourceThreadIds: ["thread-a"],
            inboxSource: "github",
            inboxExternalId: "pr-42",
            inboxItemId: 42,
          },
          now1,
        );
        expect(created.created).toBe(true);
        expect(created.redactedCount).toBeGreaterThan(0);
        expect(created.task.title).toContain(REDACTED_VALUE);
        expect(created.task.title).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
        expect(created.task.scope).toBe("ct-studio");
        expect(created.task.preparedBrief?.length).toBe(MAX_PREPARED_BRIEF_CHARS);
        expect(created.task.keywords.length).toBeGreaterThan(0);

        // Deduplicate by sourceRef: updates same task and merges sourceThreadIds
        const deduped = db.upsertTaskDetailed(
          {
            source: "inbox",
            sourceRef: "inbox:github:pr-42",
            title: "检查 PR-42 延迟回归（已更新）",
            status: "ready",
            sourceThreadIds: ["thread-b"],
          },
          now2,
        );
        expect(deduped.created).toBe(false);
        expect(deduped.task.id).toBe(created.task.id);
        expect(deduped.task.status).toBe("ready");
        expect(deduped.task.sourceThreadIds).toEqual(["thread-a", "thread-b"]);
        expect(db.getTaskBySourceRef("inbox:github:pr-42")?.id).toBe(created.task.id);
        expect(db.listTasks({ includeClosed: true })).toHaveLength(1);

        // WorkingItem <-> PersonalTask status conversion
        const asWorking = personalTaskToWorkingItem(deduped.task);
        expect(asWorking.status).toBe("open");
        expect(asWorking.summary).toBe("检查 PR-42 延迟回归（已更新）");

        const doneTask = db.updateTaskStatus(created.task.id, "done", {
          nowIso: now2,
          reminded: true,
          incrementRunCount: true,
          deliveredInboxExternalId: "personal:task:pr-42",
        });
        expect(doneTask?.status).toBe("done");
        expect(doneTask?.runCount).toBe(1);
        expect(db.getTaskByDeliveredInboxExternalId("personal:task:pr-42")?.id).toBe(
          created.task.id,
        );
        expect(personalTaskToWorkingItem(doneTask!).status).toBe("done");

        const backToUpsert = workingItemToTaskUpsert(
          {
            ...asWorking,
            status: "dismissed",
            priority: "low",
            remindAt: null,
          },
          { source: "migrated_working" },
        );
        expect(backToUpsert.status).toBe("dismissed");
        expect(backToUpsert.triggerMode).toBe("on_chat");
        expect(backToUpsert.actionKind).toBe("remind");

        // Close & re-open transparently
        db.close();
        expect(db.getTask(created.task.id)?.status).toBe("done");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "filters due auto tasks and deduplicates banner tasks already delivered to ct-inbox",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-due-" });
        const db = createPersonalTaskDb(path.join(dir, "personal.db"));
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        const now = "2026-11-30T10:00:00.000Z";

        // 1. Due auto analyze task (immediate)
        db.upsertTask(
          {
            id: "pt-auto-due",
            title: "预分析订单延迟告警",
            triggerMode: "auto",
            actionKind: "analyze",
            priority: "high",
            status: "pending",
          },
          now,
        );
        // 2. Snoozed auto task whose nextRunAt is now due
        db.upsertTask(
          {
            id: "pt-snoozed-due",
            title: "延后到期任务",
            triggerMode: "auto",
            actionKind: "remind",
            priority: "medium",
            status: "snoozed",
            remindAt: "2026-11-30T09:50:00.000Z",
            nextRunAt: "2026-11-30T09:50:00.000Z",
          },
          now,
        );
        // 3. Future auto task
        db.upsertTask(
          {
            id: "pt-auto-future",
            title: "未来自动任务",
            triggerMode: "auto",
            actionKind: "analyze",
            priority: "high",
            status: "pending",
            nextRunAt: "2026-11-30T11:00:00.000Z",
          },
          now,
        );
        // 4. Expired auto task
        db.upsertTask(
          {
            id: "pt-auto-expired",
            title: "已过期自动任务",
            triggerMode: "auto",
            actionKind: "analyze",
            priority: "high",
            status: "pending",
            expiresAt: "2026-11-30T09:00:00.000Z",
          },
          now,
        );
        // 5. on_chat task (never due for auto heartbeat)
        db.upsertTask(
          {
            id: "pt-on-chat",
            title: "按需分析任务",
            triggerMode: "on_chat",
            actionKind: "analyze",
            priority: "high",
            status: "pending",
          },
          now,
        );
        // 6. Due timed reminder ALREADY delivered to ct-inbox -> MUST NOT appear in banner
        db.upsertTask(
          {
            id: "pt-inbox-delivered",
            title: "已投递到 Inbox 的高优提醒",
            triggerMode: "auto",
            actionKind: "remind",
            priority: "high",
            status: "pending",
            remindAt: "2026-11-30T09:30:00.000Z",
            deliveredInboxExternalId: "personal:reminder:pt-inbox-delivered",
          },
          now,
        );
        // 7. Due timed reminder NOT yet delivered to ct-inbox -> appears in banner
        db.upsertTask(
          {
            id: "pt-banner-visible",
            title: "原生横幅兜底提醒",
            triggerMode: "auto",
            actionKind: "remind",
            priority: "medium",
            status: "pending",
            remindAt: "2026-11-30T09:40:00.000Z",
          },
          now,
        );

        const dueAuto = db.listDueAutoTasks(now);
        expect(dueAuto.map((t) => t.id)).toEqual([
          "pt-inbox-delivered",
          "pt-auto-due",
          "pt-banner-visible",
          "pt-snoozed-due",
        ]);
        expect(db.listDueAutoTasks(now, 2).map((t) => t.id)).toEqual([
          "pt-inbox-delivered",
          "pt-auto-due",
        ]);

        const dueBanner = db.listDueBannerTasks(now);
        // Delivered inbox item is excluded; untimed high & due timed undelivered items appear
        expect(dueBanner.map((t) => t.id)).not.toContain("pt-inbox-delivered");
        expect(dueBanner.map((t) => t.id)).toContain("pt-banner-visible");
        expect(dueBanner.map((t) => t.id)).toContain("pt-snoozed-due");

        // Clearing deliveredInboxExternalId (e.g. on snooze) makes it eligible again
        db.updateTaskStatus("pt-inbox-delivered", "snoozed", {
          nowIso: now,
          reminded: false,
          remindAt: "2026-11-30T09:59:00.000Z",
          nextRunAt: "2026-11-30T09:59:00.000Z",
          deliveredInboxExternalId: null,
        });
        expect(db.listDueBannerTasks(now).map((t) => t.id)).toContain("pt-inbox-delivered");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aggregates heartbeat_runs across 24h and 7d windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-hb-" });
      const db = createPersonalTaskDb(path.join(dir, "personal.db"));
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

      const now = "2026-11-30T12:00:00.000Z";

      // Within 24h: noop, triage (2 autoClosed + 1 pushedInbox), analyzed, error
      db.recordHeartbeatRun({
        ranAt: "2026-11-30T11:30:00.000Z",
        outcome: "noop",
        durationMs: 12,
      });
      db.recordHeartbeatRun({
        ranAt: "2026-11-30T10:00:00.000Z",
        outcome: "triage",
        inboxDelta: 3,
        tasksDue: 1,
        triageActionsJson: JSON.stringify({
          actions: [
            { type: "close_task", taskId: "pt-1" },
            { type: "auto_close", taskId: "pt-2" },
            { type: "push_inbox", taskId: "pt-3" },
          ],
        }),
        model: "gpt-4.1-mini",
        inputTokens: 1000,
        outputTokens: 200,
        durationMs: 850,
      });
      db.recordHeartbeatRun({
        ranAt: "2026-11-30T06:00:00.000Z",
        outcome: "analyzed",
        tasksDue: 1,
        triageActionsJson: JSON.stringify({ pushedInboxCount: 2 }),
        model: "claude-sonnet",
        inputTokens: 4000,
        outputTokens: 900,
        tokensEstimated: true,
        durationMs: 3200,
      });
      db.recordHeartbeatRun({
        ranAt: "2026-11-29T18:00:00.000Z",
        outcome: "error",
        error: "provider timeout",
        durationMs: 500,
      });

      // Within 7d but outside 24h
      db.recordHeartbeatRun({
        ranAt: "2026-11-26T12:00:00.000Z",
        outcome: "triage",
        triageActionsJson: JSON.stringify({ autoClosedCount: 1, pushedInboxCount: 1 }),
        inputTokens: 500,
        outputTokens: 100,
        durationMs: 400,
      });

      // Older than 7d (excluded from 7d stats, still visible in recentRuns if limit allows)
      db.recordHeartbeatRun({
        ranAt: "2026-11-10T12:00:00.000Z",
        outcome: "noop",
        inputTokens: 9999,
        outputTokens: 9999,
        durationMs: 10,
      });

      const stats = db.getHeartbeatStats(now, 3);
      expect(stats.last24h).toEqual({
        totalRuns: 4,
        noopRuns: 1,
        triageRuns: 1,
        analyzedRuns: 1,
        failedAnalyzeRuns: 0,
        errorRuns: 1,
        totalInputTokens: 5000,
        totalOutputTokens: 1100,
        autoClosedCount: 2,
        pushedInboxCount: 3,
      });
      expect(stats.last7d).toEqual({
        totalRuns: 5,
        noopRuns: 1,
        triageRuns: 2,
        analyzedRuns: 1,
        failedAnalyzeRuns: 0,
        errorRuns: 1,
        totalInputTokens: 5500,
        totalOutputTokens: 1200,
        autoClosedCount: 3,
        pushedInboxCount: 4,
      });
      expect(stats.recentRuns).toHaveLength(3);
      expect(stats.recentRuns.map((r) => r.outcome)).toEqual(["noop", "triage", "analyzed"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks failedAnalyzeRuns separately from triage errors while keeping errorRuns totals exact",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3code-personal-failed-analyze-stats-",
        });
        const db = createPersonalTaskDb(path.join(dir, "personal.db"));
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        const now = "2026-11-30T12:00:00.000Z";

        // Failed background analysis attempt: increments BOTH errorRuns and failedAnalyzeRuns
        db.recordHeartbeatRun({
          ranAt: "2026-11-30T11:30:00.000Z",
          outcome: "error",
          triageActionsJson: JSON.stringify({
            analyzeAttempt: true,
            failedAnalyzeTaskId: "pt-timeout-1",
            timedOut: true,
          }),
          error: "Background analysis timed out after 480000ms.",
          durationMs: 480_000,
        });

        // Normal triage error: increments ONLY errorRuns, NOT failedAnalyzeRuns
        db.recordHeartbeatRun({
          ranAt: "2026-11-30T11:00:00.000Z",
          outcome: "error",
          triageActionsJson: null,
          error: "triage LLM parse failure",
          durationMs: 800,
        });

        // Successful analyzed run for completeness
        db.recordHeartbeatRun({
          ranAt: "2026-11-30T10:30:00.000Z",
          outcome: "analyzed",
          durationMs: 12_000,
        });

        const stats = db.getHeartbeatStats(now, 10);
        expect(stats.last24h.totalRuns).toBe(3);
        expect(stats.last24h.analyzedRuns).toBe(1);
        expect(stats.last24h.errorRuns).toBe(2);
        expect(stats.last24h.failedAnalyzeRuns).toBe(1);
        expect(
          stats.last24h.noopRuns +
            stats.last24h.triageRuns +
            stats.last24h.analyzedRuns +
            stats.last24h.errorRuns,
        ).toBe(stats.last24h.totalRuns);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "records, sanitizes, filters, paginates, and prunes personal_activity_log (14-day retention & 2000-row cap)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-activity-" });
        const db = createPersonalTaskDb(path.join(dir, "personal.db"));
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        // Insert an old row (>14 days before reference time) — should be pruned on next insert
        const oldRow = db.recordActivity(
          {
            kind: "heartbeat",
            outcome: "noop",
            title: "旧心跳",
            summary: "15 天前的心跳记录",
            reason: "定期巡检",
            scope: "global",
            createdAt: "2026-11-01T00:00:00.000Z",
          },
          "2026-11-01T00:00:00.000Z",
        );
        expect(oldRow.id).toBeGreaterThan(0);

        const secret = "ghp_1234567890abcdef1234567890abcdef1234";
        const row1 = db.recordActivity(
          {
            kind: "heartbeat",
            outcome: "noop",
            title: `巡检完成 ${secret}`,
            summary: `无变化 ${secret}`,
            reason: `例行检查 ${secret}`,
            scope: "CT Studio",
            contextJson: JSON.stringify({ token: secret }),
            refsJson: JSON.stringify({ heartbeatRunId: 1 }),
            model: null,
            inputTokens: 0,
            outputTokens: 0,
            durationMs: 5,
            error: `debug ${secret}`,
            createdAt: "2026-11-20T10:00:00.000Z",
          },
          "2026-11-20T10:00:00.000Z",
        );
        expect(row1.title).toContain(REDACTED_VALUE);
        expect(row1.title).not.toContain(secret);
        expect(row1.summary).toContain(REDACTED_VALUE);
        expect(row1.reason).toContain(REDACTED_VALUE);
        expect(row1.contextJson).toContain(REDACTED_VALUE);
        expect(row1.contextJson).not.toContain(secret);
        expect(row1.error).toContain(REDACTED_VALUE);
        expect(row1.scope).toBe("ct-studio");

        // Old >14d row must have been pruned!
        const testNowIso = "2026-11-20T12:00:00.000Z";
        expect(
          db
            .listActivities({ includeNoop: true, nowIso: testNowIso })
            .items.some((r) => r.id === oldRow.id),
        ).toBe(false);

        const row2 = db.recordActivity(
          {
            kind: "analyze",
            outcome: "acted",
            title: "后台分析完成",
            summary: "已定位慢查询",
            reason: "到期自动分析",
            scope: "ct-studio",
            createdAt: "2026-11-20T10:05:00.000Z",
          },
          "2026-11-20T10:05:00.000Z",
        );
        const row3 = db.recordActivity(
          {
            kind: "reflection",
            outcome: "error",
            title: "反思失败",
            summary: "模型超时",
            reason: "定时增量反思",
            scope: "global",
            error: "timeout",
            createdAt: "2026-11-20T10:10:00.000Z",
          },
          "2026-11-20T10:10:00.000Z",
        );

        // includeNoop: false excludes row1
        const nonNoop = db.listActivities({ includeNoop: false, nowIso: testNowIso });
        expect(nonNoop.total).toBe(2);
        expect(nonNoop.items.map((r) => r.id)).toEqual([row3.id, row2.id]);
        expect(nonNoop.nextBeforeId).toBeNull();

        // Filter by kind and outcome
        const onlyAnalyze = db.listActivities({
          kind: ["analyze"],
          outcome: ["acted"],
          nowIso: testNowIso,
        });
        expect(onlyAnalyze.total).toBe(1);
        expect(onlyAnalyze.items[0]?.id).toBe(row2.id);

        // Pagination with limit + beforeId
        const page1 = db.listActivities({ includeNoop: true, limit: 2, nowIso: testNowIso });
        expect(page1.total).toBe(3);
        expect(page1.items.map((r) => r.id)).toEqual([row3.id, row2.id]);
        expect(page1.nextBeforeId).toBe(row2.id);

        const page2 = db.listActivities({
          includeNoop: true,
          limit: 2,
          beforeId: page1.nextBeforeId!,
          nowIso: testNowIso,
        });
        expect(page2.items.map((r) => r.id)).toEqual([row1.id]);
        expect(page2.nextBeforeId).toBeNull();

        // 2000-row cap: insert 2005 rows inside retention window and verify cap at 2000
        for (let idx = 0; idx < 2005; idx += 1) {
          db.recordActivity(
            {
              kind: "memory",
              outcome: "acted",
              title: `条目 ${idx}`,
              summary: `摘要 ${idx}`,
              reason: "批量写入验证上限",
              scope: "global",
              createdAt: "2026-11-20T11:00:00.000Z",
            },
            "2026-11-20T11:00:00.000Z",
          );
        }
        const capped = db.listActivities({ includeNoop: true, limit: 1, nowIso: testNowIso });
        expect(capped.total).toBe(2000);
        expect(capped.items[0]?.title).toBe("条目 2004");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces 14-day retention window on listActivities even without subsequent inserts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-activity-retention-" });
        const db = createPersonalTaskDb(`${dir}/personal.sqlite`);
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        const olderRow = db.recordActivity(
          {
            kind: "heartbeat",
            outcome: "acted",
            title: "旧记录",
            summary: "15 天前写入的记录",
            reason: "测试读时过期过滤",
            scope: "global",
            createdAt: "2026-11-01T10:00:00.000Z",
          },
          "2026-11-01T10:00:00.000Z",
        );
        const recentRow = db.recordActivity(
          {
            kind: "analyze",
            outcome: "acted",
            title: "近记录",
            summary: "1 天前写入的记录",
            reason: "测试读时保留",
            scope: "global",
            createdAt: "2026-11-15T10:00:00.000Z",
          },
          "2026-11-15T10:00:00.000Z",
        );

        // At 2026-11-16T10:00:00.000Z (15 days after olderRow, 1 day after recentRow),
        // without any new insert triggering DELETE, listActivities must exclude olderRow from both items and total.
        const listed = db.listActivities({
          includeNoop: true,
          nowIso: "2026-11-16T10:00:00.000Z",
        });
        expect(listed.total).toBe(1);
        expect(listed.items.map((r) => r.id)).toEqual([recentRow.id]);
        expect(listed.items.some((r) => r.id === olderRow.id)).toBe(false);

        // At 2026-11-15T10:00:00.000Z (exactly 14 days after olderRow), both rows are still within retention.
        const atBoundary = db.listActivities({
          includeNoop: true,
          nowIso: "2026-11-15T10:00:00.000Z",
        });
        expect(atBoundary.total).toBe(2);
        expect(atBoundary.items.map((r) => r.id)).toEqual([recentRow.id, olderRow.id]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supports personal_lessons CRUD, hit counting without mutating updatedAt, and stale zero-hit archival",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-lessons-db-" });
        const db = createPersonalTaskDb(path.join(dir, "personal.db"));
        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));

        const oldIso = "2026-09-01T10:00:00.000Z";
        const recentIso = "2026-11-20T10:00:00.000Z";
        const nowIso = "2026-11-26T10:00:00.000Z";
        const cutoffIso = "2026-10-12T10:00:00.000Z";

        const staleZero = db.upsertLesson(
          {
            scope: "global",
            title: "Stale zero-hit rule",
            body: "Never recalled in 80 days.",
            keywords: ["stale", "old"],
            source: "reflection",
          },
          oldIso,
        );
        const staleHit = db.upsertLesson(
          {
            scope: "t3code",
            title: "Old high-hit rule",
            body: "Frequently recalled rule.",
            keywords: ["sqlite", "wal"],
            source: "user",
          },
          oldIso,
        );
        const recentZero = db.upsertLesson(
          {
            scope: "t3code",
            title: "Recent rule",
            body: "Added recently.",
            keywords: ["recent"],
            source: "agent",
          },
          recentIso,
        );

        expect(db.getLesson(staleZero.id)?.title).toBe("Stale zero-hit rule");
        expect(db.listLessons({ scope: "t3code" })).toHaveLength(2);

        // Update lesson fields
        const updated = db.updateLesson(
          recentZero.id,
          { title: "Recent rule updated", keywords: ["recent", "updated"] },
          "2026-11-21T10:00:00.000Z",
        );
        expect(updated?.title).toBe("Recent rule updated");
        expect(updated?.keywords).toEqual(["recent", "updated"]);

        // recordLessonHits increments hitCount & sets lastHitAt without bumping updatedAt
        const hitUpdated = db.recordLessonHits([staleHit.id, staleHit.id], nowIso);
        expect(hitUpdated).toBe(1);
        const afterHit = db.getLesson(staleHit.id);
        expect(afterHit?.hitCount).toBe(1);
        expect(afterHit?.lastHitAt).toBe(nowIso);
        expect(afterHit?.updatedAt).toBe(oldIso);

        // archiveStaleZeroHitLessons only archives active lessons with hitCount === 0 and updatedAt < cutoffIso
        const archivedIds = db.archiveStaleZeroHitLessons(cutoffIso, nowIso);
        expect(archivedIds).toEqual([staleZero.id]);
        expect(db.getLesson(staleZero.id)?.status).toBe("archived");
        expect(db.getLesson(staleHit.id)?.status).toBe("active");
        expect(db.getLesson(recentZero.id)?.status).toBe("active");

        expect(db.listLessons({ status: "archived" }).map((l) => l.id)).toEqual([staleZero.id]);
        expect(db.listLessons({ status: "active" })).toHaveLength(2);

        // Delete removes permanently
        expect(db.deleteLesson(staleZero.id)).toBe(true);
        expect(db.deleteLesson(staleZero.id)).toBe(false);
        expect(db.getLesson(staleZero.id)).toBeNull();

        // runInTransaction commits on success and rolls back completely on error
        db.runInTransaction(() => {
          db.setKv("tx_ok", "1", nowIso);
        });
        expect(db.getKv("tx_ok")).toBe("1");

        expect(() =>
          db.runInTransaction(() => {
            db.setKv("tx_rolled_back", "1", nowIso);
            db.upsertLesson(
              {
                scope: "global",
                title: "Should roll back",
                body: "Must not persist if transaction throws.",
              },
              nowIso,
            );
            throw new Error("simulated failure");
          }),
        ).toThrow("simulated failure");
        expect(db.getKv("tx_rolled_back")).toBeNull();
        expect(db.listLessons().some((l) => l.title === "Should roll back")).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("personalStore working.md auto-migration & brief files", () => {
  it.effect(
    "migrates legacy working.md into personal.db, backs it up to .bak, untracks from git, and stays idempotent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-personal-mig-" });
        const paths = derivePersonalPaths(baseDir, path);
        const store: PersonalStore = createPersonalStore({ paths, fs, path, spawner });
        yield* Effect.addFinalizer(() => Effect.sync(() => store.close()));

        const nowIso = "2026-11-30T10:00:00.000Z";
        yield* TestClock.setTime(Date.parse(nowIso));

        // Seed a legacy personal repo with a tracked working.md BEFORE initialization
        yield* fs.makeDirectory(paths.personalDir, { recursive: true });
        const legacyItems: ReadonlyArray<WorkingItem> = [
          {
            id: "w-timed",
            priority: "medium",
            scope: "global",
            reminded: false,
            status: "open",
            expiresAt: null,
            remindAt: "2026-11-30T09:30:00.000Z",
            sourceThreadIds: ["thread-1"],
            createdAt: "2026-11-29T08:00:00.000Z",
            updatedAt: "2026-11-29T08:00:00.000Z",
            summary: "核对周报数据",
          },
          {
            id: "w-high",
            priority: "high",
            scope: "ct-studio",
            reminded: false,
            status: "open",
            expiresAt: null,
            remindAt: null,
            sourceThreadIds: [],
            createdAt: "2026-11-29T09:00:00.000Z",
            updatedAt: "2026-11-29T09:00:00.000Z",
            summary: "跟进线上报警根因",
          },
          {
            id: "w-routine",
            priority: "low",
            scope: "ct-studio",
            reminded: false,
            status: "open",
            expiresAt: null,
            remindAt: null,
            sourceThreadIds: [],
            createdAt: "2026-11-29T10:00:00.000Z",
            updatedAt: "2026-11-29T10:00:00.000Z",
            summary: "顺手整理脚本注释",
          },
          {
            id: "w-closed",
            priority: "medium",
            scope: "global",
            reminded: true,
            status: "done",
            expiresAt: null,
            remindAt: null,
            sourceThreadIds: [],
            createdAt: "2026-11-28T10:00:00.000Z",
            updatedAt: "2026-11-28T12:00:00.000Z",
            summary: "已完成的历史条目",
          },
        ];
        yield* fs.writeFileString(paths.workingPath, serializeWorkingMarkdown(legacyItems));
        yield* runGitStdout(paths.personalDir, ["init"]);
        yield* runGitStdout(paths.personalDir, ["config", "user.name", "Test"]);
        yield* runGitStdout(paths.personalDir, ["config", "user.email", "test@local"]);
        yield* runGitStdout(paths.personalDir, ["add", "working.md"]);
        yield* runGitStdout(paths.personalDir, ["commit", "-m", "legacy working"]);

        // First initialization triggers migration
        yield* store.ensureInitialized();

        expect(yield* fs.exists(paths.tasksDbPath)).toBe(true);
        expect(yield* fs.exists(paths.workingPath)).toBe(false);
        expect(yield* fs.exists(path.join(paths.personalDir, "working.md.migrated.bak"))).toBe(
          true,
        );
        expect(yield* store.getKv("migrated_working_md")).toBe("1");

        // working.md was untracked from git
        const trackedFiles = yield* runGitStdout(paths.personalDir, ["ls-files"]);
        expect(trackedFiles.split("\n")).not.toContain("working.md");
        expect(trackedFiles.split("\n")).not.toContain("personal.db");

        // Verify migrated tasks & trigger modes
        const migrated = yield* store.listTasks({ includeClosed: true });
        expect(migrated).toHaveLength(4);
        const byId = new Map(migrated.map((t) => [t.id, t]));
        expect(byId.get("w-timed")).toMatchObject({
          source: "migrated_working",
          triggerMode: "auto",
          actionKind: "remind",
          status: "pending",
          remindAt: "2026-11-30T09:30:00.000Z",
        });
        expect(byId.get("w-high")).toMatchObject({
          source: "migrated_working",
          triggerMode: "auto",
          actionKind: "remind",
          status: "pending",
        });
        expect(byId.get("w-routine")).toMatchObject({
          source: "migrated_working",
          triggerMode: "on_chat",
          actionKind: "remind",
          status: "pending",
        });
        expect(byId.get("w-closed")).toMatchObject({
          source: "migrated_working",
          status: "done",
          reminded: true,
        });

        // Re-running ensureInitialized is idempotent even if another working.md somehow reappears
        yield* store.ensureInitialized();
        expect(yield* store.listTasks({ includeClosed: true })).toHaveLength(4);

        // writeTaskBriefFile writes sanitized markdown under briefs/
        const briefPath = yield* store.writeTaskBriefFile(
          "pt/unsafe..id",
          "# 预分析报告\n泄露 token ghp_1234567890abcdef1234567890abcdef1234",
        );
        expect(briefPath.startsWith(paths.briefsDir)).toBe(true);
        const briefText = yield* fs.readFileString(briefPath);
        expect(briefText).toContain("# 预分析报告");
        expect(briefText).toContain(REDACTED_VALUE);
        expect(briefText).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

        // searchMemory searches personal_tasks
        yield* store.upsertTask({
          id: "pt-search-target",
          title: "排查 Kafka 消费堆积",
          detail: "order-events topic lag 升高",
          preparedBrief: "初步定位是 consumer group rebalance 频繁触发",
          scope: "ct-studio",
        });
        const searchHits = yield* store.searchMemory({
          query: "rebalance",
          scope: "ct-studio",
        });
        expect(
          searchHits.some(
            (hit) => hit.source === "personal_tasks" && hit.snippet.includes("rebalance"),
          ),
        ).toBe(true);

        // Snooze clears deliveredInboxExternalId so it can re-deliver
        yield* store.upsertTask({
          id: "pt-snooze-redeliver",
          title: "已推 Inbox 待延后提醒",
          remindAt: "2026-11-30T09:00:00.000Z",
          deliveredInboxExternalId: "personal:reminder:pt-snooze-redeliver",
        });
        expect(
          (yield* store.listDueReminders(nowIso)).some((item) => item.id === "pt-snooze-redeliver"),
        ).toBe(false);
        const snoozed = yield* store.snoozeWorkingItem(
          "pt-snooze-redeliver",
          "2026-11-30T10:30:00.000Z",
        );
        expect(snoozed?.status).toBe("open");
        const snoozedTask = yield* store.getTask("pt-snooze-redeliver");
        expect(snoozedTask).toMatchObject({
          status: "snoozed",
          reminded: false,
          remindAt: "2026-11-30T10:30:00.000Z",
          nextRunAt: "2026-11-30T10:30:00.000Z",
          deliveredInboxExternalId: null,
        });
        expect(
          (yield* store.listDueReminders("2026-11-30T10:30:00.000Z")).some(
            (item) => item.id === "pt-snooze-redeliver",
          ),
        ).toBe(true);

        // Verify readMemoryOverview returns guardrails, profile, lessons (global first), and state
        yield* store.addNote({
          target: "lesson",
          scope: "t3code",
          content: "先跑单测再提交",
          reason: "避免回归",
        });
        const overview = yield* store.readMemoryOverview();
        expect(overview.guardrails.length).toBeGreaterThan(0);
        expect(overview.profile.length).toBeGreaterThan(0);
        expect(overview.lessons[0]?.scope).toBe("global");
        expect(overview.lessons.some((l) => l.scope === "t3code")).toBe(true);
        expect(overview.state.version).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("PersonalMemoryService.addNote records a kind='memory' activity row with reason", () =>
    Effect.gen(function* () {
      const memory = yield* PersonalMemoryService.PersonalMemoryService;
      yield* memory.addNote({
        target: "lesson",
        scope: "ct-studio",
        content: "不要在自动关闭规则外静默关掉 Inbox 条目",
        reason: "用户在 Tracking 页纠偏",
      });
      const activities = yield* memory.listActivities({
        kind: ["memory"],
        includeNoop: true,
      });
      expect(activities.total).toBe(1);
      expect(activities.items[0]?.outcome).toBe("acted");
      expect(activities.items[0]?.scope).toBe("ct-studio");
      expect(activities.items[0]?.reason).toBe("用户在 Tracking 页纠偏");
      expect(activities.items[0]?.summary).toContain("不要在自动关闭规则外静默关掉");
    }).pipe(Effect.provide(makeMcpTestLayer())),
  );
});

describe("personalContext contextual task injection", () => {
  it("selects relevant personalTasks by userPrompt, surfaces preparedBrief & on_chat analyze hints, and excludes banner reminders", () => {
    const nowIso = "2026-11-30T10:00:00.000Z";
    const tasks: ReadonlyArray<PersonalTask> = [
      // Excluded: delivered to inbox
      makeTaskFixture({
        id: "pt-delivered",
        title: "支付回调失败告警（已进 Inbox）",
        keywords: ["支付", "checkout"],
        deliveredInboxExternalId: "personal:inbox:1",
      }),
      // Excluded: timed pure reminder
      makeTaskFixture({
        id: "pt-timed-remind",
        title: "十点检查支付报表",
        keywords: ["支付"],
        remindAt: "2026-11-30T10:00:00.000Z",
        actionKind: "remind",
      }),
      // Excluded: untimed high pure remind without preparedBrief
      makeTaskFixture({
        id: "pt-high-remind",
        title: "高优必达支付提醒",
        keywords: ["支付"],
        priority: "high",
        actionKind: "remind",
        preparedBrief: null,
      }),
      // Excluded: unrelated project scope
      makeTaskFixture({
        id: "pt-other-scope",
        scope: "other-repo",
        title: "支付相关其他仓库任务",
        keywords: ["支付"],
        status: "ready",
        preparedBrief: "不应跨项目注入",
      }),
      // Included #1: ready with preparedBrief + detailPath + matching userPrompt
      makeTaskFixture({
        id: "pt-ready-brief",
        scope: "ct-studio",
        title: "checkout 支付超时根因",
        keywords: ["支付", "checkout", "redis"],
        status: "ready",
        triggerMode: "auto",
        actionKind: "analyze",
        preparedBrief: "Redis 连接池在高峰期打满导致 p99 超过 3s，建议把 maxPoolSize 调至 64。",
        detailPath: "/tmp/personal/briefs/pt-ready-brief.md",
      }),
      // Included #2: on_chat + analyze still pending
      makeTaskFixture({
        id: "pt-onchat-analyze",
        scope: "ct-studio",
        title: "排查支付网关重放日志",
        keywords: ["支付", "网关", "重放"],
        status: "pending",
        triggerMode: "on_chat",
        actionKind: "analyze",
      }),
      // Included #3: routine remind matching prompt
      makeTaskFixture({
        id: "pt-routine-remind",
        scope: "global",
        title: "整理支付回归测试用例",
        keywords: ["支付", "回归"],
        status: "pending",
        triggerMode: "on_chat",
        actionKind: "remind",
      }),
      // Lower relevance filler (should be cut off by top 3 cap)
      makeTaskFixture({
        id: "pt-low-filler",
        scope: "global",
        title: "整理文档目录",
        keywords: ["文档"],
        priority: "low",
        status: "pending",
        triggerMode: "on_chat",
        actionKind: "remind",
      }),
    ];

    const selected = selectRelevantPersonalTasks(
      tasks,
      "ct-studio",
      nowIso,
      "帮我看看 checkout 支付超时和网关重放的问题",
    );

    expect(selected.map((t) => t.id)).toEqual([
      "pt-ready-brief",
      "pt-onchat-analyze",
      "pt-routine-remind",
    ]);

    const block = buildPersonalContextBlock({
      input: {
        threadId: "thread-context-test",
        projectSlug: "ct-studio",
        projectTitle: "CT Studio",
        userPrompt: "帮我看看 checkout 支付超时和网关重放的问题",
        nowIso,
      },
      isOptOut: false,
      guardrails: "- 回答直接给结论",
      profile: "- 偏好中文",
      lessons: {},
      personalTasks: tasks,
    });

    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(
      DEFAULT_PERSONAL_CONTEXT_MAX_BYTES,
    );
    expect(block).toContain("[已预分析]");
    expect(block).toContain("Redis 连接池在高峰期打满");
    expect(block).toContain("/tmp/personal/briefs/pt-ready-brief.md");
    expect(block).toContain("[按需分析: 可调 personal_task_trigger]");
    expect(block).toContain("[待跟进]");
    expect(block).toContain("personal_tasks_list");
    expect(block).toContain("personal_task_upsert");
    expect(block).toContain("personal_task_trigger");
    expect(block).not.toContain("pt-delivered");
    expect(block).not.toContain("pt-timed-remind");
    expect(block).not.toContain("pt-high-remind");
    expect(block).not.toContain("pt-other-scope");
  });
});

describe("personalMcp task & heartbeat tools", () => {
  it.effect(
    "supports personal_task_upsert, personal_tasks_list, personal_heartbeat_stats, and unwired personal_task_trigger",
    () =>
      Effect.gen(function* () {
        const memory = yield* PersonalMemoryService.PersonalMemoryService;

        // Upsert via MCP
        const upserted = yield* callMcpTool("personal_task_upsert", {
          source: "user",
          sourceRef: "mcp:task:1",
          title: "预分析订单退款接口",
          detail: "定位 502 错误来源",
          scope: "CT Studio",
          keywords: ["退款", "502"],
          triggerMode: "on_chat",
          actionKind: "analyze",
          priority: "high",
        });
        expect(upserted.result.isError).not.toBe(true);
        const task = (upserted.payload as { readonly task: PersonalTask }).task;
        expect(task.scope).toBe("ct-studio");
        expect(task.sourceRef).toBe("mcp:task:1");
        expect(task.sourceThreadIds).toEqual([callerThreadId]);

        // Upsert again with same sourceRef deduplicates
        const updated = yield* callMcpTool("personal_task_upsert", {
          sourceRef: "mcp:task:1",
          title: "预分析订单退款接口（含日志）",
          status: "ready",
          preparedBrief: "上游支付服务超时导致 502。",
        });
        expect(updated.result.isError).not.toBe(true);
        expect((updated.payload as { readonly task: PersonalTask }).task.id).toBe(task.id);

        // List with filter
        const listed = yield* callMcpTool("personal_tasks_list", {
          scope: "ct-studio",
          statuses: ["ready"],
          actionKind: "analyze",
        });
        expect(listed.result.isError).not.toBe(true);
        const listPayload = listed.payload as { readonly tasks: ReadonlyArray<PersonalTask> };
        expect(listPayload.tasks).toHaveLength(1);
        expect(listPayload.tasks[0]?.preparedBrief).toBe("上游支付服务超时导致 502。");

        // Record heartbeat run & query stats
        yield* memory.recordHeartbeatRun({
          ranAt: "2026-11-30T11:55:00.000Z",
          outcome: "triage",
          inboxDelta: 2,
          tasksDue: 1,
          inputTokens: 320,
          outputTokens: 80,
          durationMs: 250,
        });
        const statsCall = yield* callMcpTool("personal_heartbeat_stats", { recentLimit: 5 });
        expect(statsCall.result.isError).not.toBe(true);
        const statsPayload = statsCall.payload as HeartbeatStatsSummary;
        expect(statsPayload.recentRuns).toHaveLength(1);
        expect(statsPayload.recentRuns[0]?.outcome).toBe("triage");

        // Trigger fails cleanly when PersonalTaskTriggerHook is not yet wired
        const triggerMissing = yield* callMcpTool("personal_task_trigger", {
          taskId: "no-such-task",
        });
        expect(triggerMissing.result.isError).toBe(true);
        expect(triggerMissing.payload).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "task_not_found",
        });

        const triggerUnwired = yield* callMcpTool("personal_task_trigger", { taskId: task.id });
        expect(triggerUnwired.result.isError).toBe(true);
        expect(triggerUnwired.payload).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "orchestration_error",
          message: expect.stringContaining("PersonalHeartbeatService"),
        });

        // Thread opt-out blocks personal_task_upsert
        yield* memory.setThreadOptOut(callerThreadId, true);
        const blocked = yield* callMcpTool("personal_task_upsert", {
          title: "不应写入的隐私线程任务",
        });
        expect(blocked.result.isError).toBe(true);
        expect(blocked.payload).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
        });
      }).pipe(Effect.provide(makeMcpTestLayer())),
  );

  it.effect("invokes PersonalTaskTriggerHook when wired for Step 2", () =>
    Effect.gen(function* () {
      const triggerCalls: Array<{
        readonly taskId: string;
        readonly reason?: string | undefined;
        readonly callerThreadId?: string | undefined;
      }> = [];

      const hook: PersonalTaskTriggerHookShape = {
        triggerTask: (input) =>
          Effect.sync(() => {
            triggerCalls.push(input);
            return {
              triggered: true,
              taskId: input.taskId,
              status: "running",
              analysisThreadId: "thread-analysis-99",
              message: "Background analysis started",
            };
          }),
      };

      return yield* Effect.gen(function* () {
        const created = yield* callMcpTool("personal_task_upsert", {
          title: "按需分析任务",
          triggerMode: "on_chat",
          actionKind: "analyze",
        });
        const taskId = (created.payload as { readonly task: PersonalTask }).task.id;

        const triggered = yield* callMcpTool("personal_task_trigger", {
          taskId,
          reason: "用户在对话中提及此问题",
        });
        expect(triggered.result.isError).not.toBe(true);
        expect(triggered.payload).toEqual({
          triggered: true,
          taskId,
          status: "running",
          analysisThreadId: "thread-analysis-99",
          message: "Background analysis started",
        });
        expect(triggerCalls).toEqual([
          {
            taskId,
            reason: "用户在对话中提及此问题",
            callerThreadId,
          },
        ]);
      }).pipe(Effect.provide(makeMcpTestLayer(hook)));
    }),
  );
});

describe("personalHttp task & heartbeat endpoints", () => {
  it.live("supports GET/POST /api/personal/tasks and GET /api/personal/heartbeat/stats", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-task-http-" });
        const { webHandler, memoryLayer } = yield* acquireHttpHandler({ baseDir });

        // POST create task
        const createRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/tasks", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                source: "inbox",
                sourceRef: "http:task:1",
                title: "监控大盘延迟排查",
                detail: "排查 p99 尖刺",
                scope: "ct-studio",
                triggerMode: "auto",
                actionKind: "analyze",
                priority: "high",
                preparedBrief: "已定位到慢查询。",
              }),
            }),
          ),
        );
        expect(createRes.status).toBe(200);
        const createdBody = (yield* Effect.promise(() => createRes.json())) as {
          readonly task: PersonalTask;
        };
        expect(createdBody.task.title).toBe("监控大盘延迟排查");
        expect(createdBody.task.preparedBrief).toBe("已定位到慢查询。");

        // POST invalid payload -> 400
        const badRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/tasks", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "  " }),
            }),
          ),
        );
        expect(badRes.status).toBe(400);

        // GET list tasks with filters
        const listRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(
              "http://127.0.0.1:3773/api/personal/tasks?scope=ct-studio&triggerMode=auto&actionKind=analyze&limit=10",
            ),
          ),
        );
        expect(listRes.status).toBe(200);
        const listBody = (yield* Effect.promise(() => listRes.json())) as {
          readonly enabled: boolean;
          readonly tasks: ReadonlyArray<PersonalTask>;
        };
        expect(listBody.enabled).toBe(true);
        expect(listBody.tasks).toHaveLength(1);
        expect(listBody.tasks[0]?.id).toBe(createdBody.task.id);

        // Seed heartbeat run & GET stats
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* PersonalMemoryService.PersonalMemoryService.use((memory) =>
          memory.recordHeartbeatRun({
            ranAt: nowIso,
            outcome: "analyzed",
            tasksDue: 1,
            inputTokens: 1200,
            outputTokens: 300,
            durationMs: 1500,
          }),
        ).pipe(Effect.provide(memoryLayer));

        const statsRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/heartbeat/stats?recentLimit=5"),
          ),
        );
        expect(statsRes.status).toBe(200);
        const statsBody = (yield* Effect.promise(() => statsRes.json())) as {
          readonly enabled: boolean;
          readonly stats: HeartbeatStatsSummary;
        };
        expect(statsBody.enabled).toBe(true);
        expect(statsBody.stats.last24h.analyzedRuns).toBe(1);
        expect(statsBody.stats.last24h.totalInputTokens).toBe(1200);
        expect(statsBody.stats.recentRuns).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
