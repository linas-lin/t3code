import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PersonalHeartbeatService from "./PersonalHeartbeatService.ts";
import * as PersonalHttp from "./personalHttp.ts";
import * as PersonalMemoryService from "./PersonalMemoryService.ts";
import * as PersonalReflectionService from "./PersonalReflectionService.ts";
import type { PersonalActivityRecord, WorkingItem } from "./personalTypes.ts";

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

function createTestWebHandler(options?: {
  readonly baseDir?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly enablePersonalAgent?: boolean;
  readonly heartbeatService?: PersonalHeartbeatService.PersonalHeartbeatServiceShape;
  readonly heartbeatLayer?: Layer.Layer<
    PersonalHeartbeatService.PersonalHeartbeatService,
    never,
    PersonalMemoryService.PersonalMemoryService
  >;
  readonly reflectionService?: PersonalReflectionService.PersonalReflectionServiceShape;
}) {
  const baseLayer = NodeServices.layer;
  const configLayer = ServerConfig.layerTest(
    process.cwd(),
    options?.baseDir ?? { prefix: "personal-http-test-" },
  ).pipe(Layer.provide(baseLayer));
  const settingsLayer = makeSettingsLayer(options?.enablePersonalAgent ?? true);
  const memoryLayer = PersonalMemoryService.layer.pipe(
    Layer.provide(settingsLayer),
    Layer.provide(configLayer),
    Layer.provide(baseLayer),
  );
  const heartbeatLayer = options?.heartbeatLayer
    ? options.heartbeatLayer
    : options?.heartbeatService
      ? Layer.succeed(PersonalHeartbeatService.PersonalHeartbeatService, options.heartbeatService)
      : Layer.empty;
  const reflectionLayer = options?.reflectionService
    ? Layer.succeed(PersonalReflectionService.PersonalReflectionService, options.reflectionService)
    : Layer.empty;

  const appLayer = Layer.mergeAll(
    PersonalHttp.layer.pipe(Layer.provide(Layer.mergeAll(heartbeatLayer, reflectionLayer))),
    ServerHttp.layerBrowserApiCors,
    makeAuthLayer(options?.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
  ).pipe(Layer.provide(memoryLayer), Layer.provide(configLayer), Layer.provide(baseLayer));

  return {
    webHandler: HttpRouter.toWebHandler(appLayer, { disableLogger: true }),
    memoryLayer,
    configLayer,
  };
}

function acquireTestWebHandler(options?: {
  readonly baseDir?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly enablePersonalAgent?: boolean;
  readonly heartbeatService?: PersonalHeartbeatService.PersonalHeartbeatServiceShape;
  readonly heartbeatLayer?: Layer.Layer<
    PersonalHeartbeatService.PersonalHeartbeatService,
    never,
    PersonalMemoryService.PersonalMemoryService
  >;
  readonly reflectionService?: PersonalReflectionService.PersonalReflectionServiceShape;
}) {
  return Effect.acquireRelease(
    Effect.sync(() => createTestWebHandler(options)),
    ({ webHandler }) => Effect.promise(() => webHandler.dispose()),
  );
}

describe("personalHttp", () => {
  it.live("enforces read and operate scopes on reminder endpoints", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const noRead = yield* acquireTestWebHandler({ scopes: [] });
        const readRes = yield* Effect.promise(() =>
          noRead.webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/reminders")),
        );
        expect(readRes.status).toBe(403);

        const readOnly = yield* acquireTestWebHandler({ scopes: [AuthOrchestrationReadScope] });
        const getRes = yield* Effect.promise(() =>
          readOnly.webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/reminders")),
        );
        expect(getRes.status).toBe(200);

        const postRes = yield* Effect.promise(() =>
          readOnly.webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/reminders/w-1", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "done" }),
            }),
          ),
        );
        expect(postRes.status).toBe(403);
      }),
    ),
  );

  it.live("returns empty reminders without touching disk when Personal Agent is disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-http-disabled-" });
        const { webHandler } = yield* acquireTestWebHandler({
          baseDir,
          enablePersonalAgent: false,
        });

        const listRes = yield* Effect.promise(() =>
          webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/reminders")),
        );
        expect(listRes.status).toBe(200);
        expect(yield* Effect.promise(() => listRes.json())).toEqual({
          enabled: false,
          reminders: [],
        });

        const feedbackRes = yield* Effect.promise(() =>
          webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/feedback")),
        );
        expect(feedbackRes.status).toBe(200);
        expect(yield* Effect.promise(() => feedbackRes.json())).toEqual({
          enabled: false,
          feedbackEnabled: false,
          summary: null,
          items: [],
        });
        expect(yield* fs.exists(path.join(baseDir, "personal"))).toBe(false);

        const mutateRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/reminders/w-1", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "done" }),
            }),
          ),
        );
        expect(mutateRes.status).toBe(409);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live("lists due reminders and supports snooze, done, dismiss, and validation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-http-enabled-" });
        const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
          baseDir,
          enablePersonalAgent: true,
        });

        // Seed due and future reminders via PersonalMemoryService
        const seeded = yield* Effect.gen(function* () {
          const memory = yield* PersonalMemoryService.PersonalMemoryService;
          const due1 = yield* memory.addNote({
            target: "working",
            content: "检查生产监控大盘",
            priority: "high",
            scope: "global",
            remindAt: "2020-01-01T10:00:00.000Z",
            sourceThreadId: "thread-origin-1",
          });
          const due2 = yield* memory.addNote({
            target: "working",
            content: "回复代码评审意见",
            priority: "medium",
            scope: "t3code",
            remindAt: "2020-01-01T09:00:00.000Z",
            sourceThreadId: "thread-origin-2",
          });
          yield* memory.addNote({
            target: "working",
            content: "未来的提醒",
            priority: "high",
            scope: "global",
            remindAt: "2099-01-01T10:00:00.000Z",
          });
          return {
            id1: due1.workingItem!.id,
            id2: due2.workingItem!.id,
          };
        }).pipe(Effect.provide(memoryLayer));

        // Desktop CORS preflight
        const preflight = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/reminders", {
              method: "OPTIONS",
              headers: {
                origin: "t3code-dev://app",
                "access-control-request-method": "GET",
                "access-control-request-headers": "authorization",
              },
            }),
          ),
        );
        expect(preflight.status).toBe(204);

        // GET returns only due items, sorted by urgency
        const listRes = yield* Effect.promise(() =>
          webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/reminders")),
        );
        expect(listRes.status).toBe(200);
        const listBody = (yield* Effect.promise(() => listRes.json())) as {
          readonly enabled: boolean;
          readonly reminders: ReadonlyArray<WorkingItem>;
        };
        expect(listBody.enabled).toBe(true);
        expect(listBody.reminders.map((item) => item.id)).toEqual([seeded.id1, seeded.id2]);

        // Snooze first item by 30 minutes -> disappears from due list
        const snoozeRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.id1}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "snooze", snoozeMinutes: 30 }),
            }),
          ),
        );
        expect(snoozeRes.status).toBe(200);
        const snoozeBody = (yield* Effect.promise(() => snoozeRes.json())) as {
          readonly item: WorkingItem;
        };
        expect(snoozeBody.item.status).toBe("open");
        expect(snoozeBody.item.reminded).toBe(false);
        expect(snoozeBody.item.remindAt).not.toBe("2020-01-01T10:00:00.000Z");

        const afterSnooze = (yield* Effect.promise(async () => {
          const res = await webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/reminders"),
          );
          return res.json();
        })) as { readonly reminders: ReadonlyArray<WorkingItem> };
        expect(afterSnooze.reminders.map((item) => item.id)).toEqual([seeded.id2]);

        // Done second item -> disappears from due list
        const doneRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.id2}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "done" }),
            }),
          ),
        );
        expect(doneRes.status).toBe(200);
        const doneBody = (yield* Effect.promise(() => doneRes.json())) as {
          readonly item: WorkingItem;
        };
        expect(doneBody.item).toMatchObject({ id: seeded.id2, status: "done", reminded: true });

        // Dismiss the snoozed item.
        const dismissRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.id1}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "dismiss" }),
            }),
          ),
        );
        expect(dismissRes.status).toBe(200);
        const dismissBody = (yield* Effect.promise(() => dismissRes.json())) as {
          readonly item: WorkingItem;
        };
        expect(dismissBody.item).toEqual({
          ...snoozeBody.item,
          status: "dismissed",
          reminded: true,
          updatedAt: expect.any(String),
        });

        const snapshot = yield* PersonalMemoryService.PersonalMemoryService.use((memory) =>
          memory.readSnapshotForReflection(),
        ).pipe(Effect.provide(memoryLayer));
        expect(
          snapshot.workingItems
            .filter((item) => item.status === "open")
            .map((item) => item.summary),
        ).toEqual(["未来的提醒"]);
        expect(snapshot.workingItems.find((item) => item.id === seeded.id2)?.status).toBe("done");
        expect(snapshot.workingItems.find((item) => item.id === seeded.id1)?.status).toBe(
          "dismissed",
        );

        // Invalid action & missing id
        const invalidRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.id1}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "invalid" }),
            }),
          ),
        );
        expect(invalidRes.status).toBe(400);

        const missingRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/reminders/w-missing", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "done" }),
            }),
          ),
        );
        expect(missingRes.status).toBe(404);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live(
    "surfaces untimed high-priority working items in /api/personal/reminders and handles snooze/done/dismiss",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-untimed-high-",
          });
          const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
          });

          const seeded = yield* Effect.gen(function* () {
            const memory = yield* PersonalMemoryService.PersonalMemoryService;
            const high1 = yield* memory.addNote({
              target: "working",
              content: "无定时的紧急发布确认",
              priority: "high",
              scope: "global",
            });
            const high2 = yield* memory.addNote({
              target: "working",
              content: "无定时的紧急回滚检查",
              priority: "high",
              scope: "t3code",
            });
            yield* memory.addNote({
              target: "working",
              content: "常规中优跟进不应上横幅",
              priority: "medium",
              scope: "global",
            });
            return {
              high1Id: high1.workingItem!.id,
              high2Id: high2.workingItem!.id,
            };
          }).pipe(Effect.provide(memoryLayer));

          const initialList = (yield* Effect.promise(async () => {
            const res = await webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reminders"),
            );
            expect(res.status).toBe(200);
            return res.json();
          })) as { readonly reminders: ReadonlyArray<WorkingItem> };
          expect(initialList.reminders.map((item) => item.id)).toEqual([
            seeded.high1Id,
            seeded.high2Id,
          ]);
          expect(initialList.reminders.every((item) => item.remindAt === null)).toBe(true);

          // Snooze first untimed high item -> hidden until due
          const snoozeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.high1Id}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "snooze", snoozeMinutes: 30 }),
              }),
            ),
          );
          expect(snoozeRes.status).toBe(200);
          const snoozed = (yield* Effect.promise(() => snoozeRes.json())) as {
            readonly item: WorkingItem;
          };
          expect(snoozed.item.remindAt).not.toBeNull();

          const afterSnooze = (yield* Effect.promise(async () => {
            const res = await webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reminders"),
            );
            return res.json();
          })) as { readonly reminders: ReadonlyArray<WorkingItem> };
          expect(afterSnooze.reminders.map((item) => item.id)).toEqual([seeded.high2Id]);

          // Done on second untimed high item -> disappears immediately
          const doneRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/reminders/${seeded.high2Id}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "done" }),
              }),
            ),
          );
          expect(doneRes.status).toBe(200);

          const afterDone = (yield* Effect.promise(async () => {
            const res = await webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reminders"),
            );
            return res.json();
          })) as { readonly reminders: ReadonlyArray<WorkingItem> };
          expect(afterDone.reminders).toEqual([]);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live("exposes task PATCH/trigger and heartbeat run/config routes with scope checks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "personal-http-heartbeat-",
        });

        let configState: PersonalHeartbeatService.HeartbeatConfig = {
          autoTriageMode: "auto",
          intervalMs: 300_000,
          dailyAnalyzeLimit: 10,
          analysisTimeoutMs: 480_000,
          feedbackEnabled: false,
        };
        const fakeHeartbeat: PersonalHeartbeatService.PersonalHeartbeatServiceShape = {
          runHeartbeatNow: (input) =>
            Effect.succeed({
              skipped: false,
              outcome: input?.force ? "triage" : "noop",
              inboxAvailable: true,
              inboxDeltaCount: 0,
              dueTasksCount: 0,
              reopenFeedbackCount: 0,
              syncedAgentTasks: 0,
              driftCheckDue: false,
              autoClosedCount: 0,
              blockedAutoCloseCount: 0,
              digestCount: 0,
              upsertedTasksCount: 0,
              completedTasksCount: 0,
              snoozedTasksCount: 0,
              pushedInboxCount: 0,
              driftNudgesPushed: 0,
              driftNudgesSuppressed: 0,
              analyzedTasksCount: 0,
              inputTokens: 0,
              outputTokens: 0,
              durationMs: 1,
            }),
          triggerTaskAnalysis: (input) =>
            Effect.succeed({
              taskId: input.taskId,
              triggered: true,
              status: "ready" as const,
              analysisThreadId: null,
              message: "ok",
            }),
          getConfig: () => Effect.succeed(configState),
          updateConfig: (patch) =>
            Effect.sync(() => {
              configState = {
                ...configState,
                ...(patch.autoTriageMode !== undefined
                  ? { autoTriageMode: patch.autoTriageMode }
                  : {}),
                ...(patch.intervalMs !== undefined ? { intervalMs: patch.intervalMs } : {}),
                ...(patch.dailyAnalyzeLimit !== undefined
                  ? { dailyAnalyzeLimit: patch.dailyAnalyzeLimit }
                  : {}),
                ...(patch.analysisTimeoutMs !== undefined
                  ? { analysisTimeoutMs: patch.analysisTimeoutMs }
                  : {}),
                ...(patch.feedbackEnabled !== undefined
                  ? { feedbackEnabled: patch.feedbackEnabled }
                  : {}),
              };
              return configState;
            }),
        };

        const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
          baseDir,
          enablePersonalAgent: true,
          heartbeatService: fakeHeartbeat,
        });

        const createdTask = yield* PersonalMemoryService.PersonalMemoryService.use((memory) =>
          memory.upsertTask({
            source: "user",
            title: "测试任务路由",
            triggerMode: "on_chat",
            priority: "medium",
          }),
        ).pipe(Effect.provide(memoryLayer));

        // GET /api/personal/tasks?status=pending
        const listRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/tasks?status=pending"),
          ),
        );
        expect(listRes.status).toBe(200);
        const listBody = (yield* Effect.promise(() => listRes.json())) as {
          readonly tasks: ReadonlyArray<{ readonly id: string }>;
        };
        expect(listBody.tasks.map((t) => t.id)).toEqual([createdTask.id]);

        // PATCH /api/personal/tasks/:id
        const patchRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/tasks/${createdTask.id}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ priority: "high", title: "更新后的标题" }),
            }),
          ),
        );
        expect(patchRes.status).toBe(200);
        const patchedBody = (yield* Effect.promise(() => patchRes.json())) as {
          readonly task: { readonly priority: string; readonly title: string };
        };
        expect(patchedBody.task).toMatchObject({ priority: "high", title: "更新后的标题" });

        // POST /api/personal/tasks/:id/trigger
        const triggerRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(`http://127.0.0.1:3773/api/personal/tasks/${createdTask.id}/trigger`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ reason: "manual click" }),
            }),
          ),
        );
        expect(triggerRes.status).toBe(200);
        expect(yield* Effect.promise(() => triggerRes.json())).toMatchObject({
          result: {
            taskId: createdTask.id,
            triggered: true,
            status: "ready",
          },
        });

        // POST /api/personal/heartbeat/run
        const runRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/heartbeat/run", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ force: true }),
            }),
          ),
        );
        expect(runRes.status).toBe(200);
        expect(yield* Effect.promise(() => runRes.json())).toMatchObject({
          result: {
            outcome: "triage",
          },
        });

        // GET & PATCH /api/personal/heartbeat/config
        const cfgGet = yield* Effect.promise(() =>
          webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/heartbeat/config")),
        );
        expect(cfgGet.status).toBe(200);
        expect(yield* Effect.promise(() => cfgGet.json())).toMatchObject({
          enabled: true,
          config: { autoTriageMode: "auto", dailyAnalyzeLimit: 10 },
        });

        const cfgPatch = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/heartbeat/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                autoTriageMode: "suggest",
                dailyAnalyzeLimit: 5,
                analysisTimeoutMs: 240_000,
              }),
            }),
          ),
        );
        expect(cfgPatch.status).toBe(200);
        expect(yield* Effect.promise(() => cfgPatch.json())).toMatchObject({
          config: { autoTriageMode: "suggest", dailyAnalyzeLimit: 5, analysisTimeoutMs: 240_000 },
        });

        const cfgInvalidTimeout = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://127.0.0.1:3773/api/personal/heartbeat/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ analysisTimeoutMs: 10_000 }),
            }),
          ),
        );
        expect(cfgInvalidTimeout.status).toBe(400);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live(
    "supports /activity, /overview, /model, /reflect/run, and /notes routes across enabled and disabled states",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-tracking-",
          });

          const configState: PersonalHeartbeatService.HeartbeatConfig = {
            autoTriageMode: "auto",
            intervalMs: 300_000,
            dailyAnalyzeLimit: 10,
            analysisTimeoutMs: 480_000,
            feedbackEnabled: false,
          };
          const fakeHeartbeat: PersonalHeartbeatService.PersonalHeartbeatServiceShape = {
            runHeartbeatNow: () =>
              Effect.succeed({
                skipped: false,
                outcome: "noop",
                inboxAvailable: true,
                inboxDeltaCount: 0,
                dueTasksCount: 0,
                reopenFeedbackCount: 0,
                syncedAgentTasks: 0,
                driftCheckDue: false,
                autoClosedCount: 0,
                blockedAutoCloseCount: 0,
                digestCount: 0,
                upsertedTasksCount: 0,
                completedTasksCount: 0,
                snoozedTasksCount: 0,
                pushedInboxCount: 0,
                driftNudgesPushed: 0,
                driftNudgesSuppressed: 0,
                analyzedTasksCount: 0,
                inputTokens: 0,
                outputTokens: 0,
                durationMs: 1,
              }),
            triggerTaskAnalysis: (input) =>
              Effect.succeed({
                taskId: input.taskId,
                triggered: true,
                status: "ready" as const,
                analysisThreadId: null,
                message: "ok",
              }),
            getConfig: () => Effect.succeed(configState),
            updateConfig: () => Effect.succeed(configState),
          };

          const reflectCalls: Array<{
            readonly mode?: "incremental" | "daily_compact";
            readonly lookbackDays?: number;
          }> = [];
          const fakeReflection: PersonalReflectionService.PersonalReflectionServiceShape = {
            reflectNow: (opts) =>
              Effect.sync(() => {
                reflectCalls.push({
                  ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
                  ...(opts?.lookbackDays !== undefined ? { lookbackDays: opts.lookbackDays } : {}),
                });
                return {
                  mode: opts?.mode ?? "incremental",
                  skipped: false,
                  scannedThreads: 2,
                  reflectedThreads: 1,
                  updatedFiles: ["global.md"],
                  redactedCount: 0,
                };
              }),
          };

          const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
            heartbeatService: fakeHeartbeat,
            reflectionService: fakeReflection,
          });

          // 1. POST /api/personal/notes (default target=lesson, scope=global + custom reason)
          const badNote = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/notes", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ content: "   " }),
              }),
            ),
          );
          expect(badNote.status).toBe(400);

          const noteRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/notes", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  content: "遇到并发改动先确认锁粒度",
                  reason: "追踪页一键纠偏",
                }),
              }),
            ),
          );
          expect(noteRes.status).toBe(200);
          expect(yield* Effect.promise(() => noteRes.json())).toMatchObject({
            result: { target: "lesson", scope: "global" },
          });

          // Seed another activity row (noop heartbeat) so we can verify filters + pagination
          yield* PersonalMemoryService.PersonalMemoryService.use((memory) =>
            memory.recordActivity({
              kind: "heartbeat",
              outcome: "noop",
              title: "心跳巡检无变化",
              summary: "无新增动态",
              reason: "定期巡检",
              scope: "global",
            }),
          ).pipe(Effect.provide(memoryLayer));

          // 2. GET /api/personal/activity with filters
          const actAll = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/activity?includeNoop=true&limit=1"),
            ),
          );
          expect(actAll.status).toBe(200);
          const actAllBody = (yield* Effect.promise(() => actAll.json())) as {
            readonly enabled: boolean;
            readonly items: ReadonlyArray<PersonalActivityRecord>;
            readonly total: number;
            readonly nextBeforeId: number | null;
          };
          expect(actAllBody.enabled).toBe(true);
          expect(actAllBody.total).toBe(2);
          expect(actAllBody.items).toHaveLength(1);
          expect(actAllBody.nextBeforeId).not.toBeNull();

          const actMem = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                "http://127.0.0.1:3773/api/personal/activity?kind=memory&outcome=acted&includeNoop=false",
              ),
            ),
          );
          expect(actMem.status).toBe(200);
          const actMemBody = (yield* Effect.promise(() => actMem.json())) as {
            readonly items: ReadonlyArray<PersonalActivityRecord>;
          };
          expect(actMemBody.items).toHaveLength(1);
          expect(actMemBody.items[0]?.reason).toBe("追踪页一键纠偏");

          const actBadQuery = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/activity?kind=bogus"),
            ),
          );
          expect(actBadQuery.status).toBe(400);

          // 3. GET & PATCH /api/personal/model
          const validModel = {
            instanceId: "claudeAgent",
            model: "claude-sonnet-4-6",
          };
          const patchModel = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/model", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ modelSelection: validModel }),
              }),
            ),
          );
          expect(patchModel.status).toBe(200);
          expect(yield* Effect.promise(() => patchModel.json())).toEqual({
            modelSelection: validModel,
          });

          const getModel = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/model")),
          );
          expect(getModel.status).toBe(200);
          expect(yield* Effect.promise(() => getModel.json())).toEqual({
            enabled: true,
            modelSelection: validModel,
          });

          const badModel = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/model", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ modelSelection: { provider: "unknown", model: "" } }),
              }),
            ),
          );
          expect(badModel.status).toBe(400);

          // 4. GET /api/personal/overview (enabled)
          const overviewRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/overview")),
          );
          expect(overviewRes.status).toBe(200);
          const overviewBody = (yield* Effect.promise(() => overviewRes.json())) as {
            readonly enabled: boolean;
            readonly config: PersonalHeartbeatService.HeartbeatConfig | null;
            readonly reflectionModelSelection: unknown;
            readonly stats: unknown;
            readonly memory: {
              readonly guardrails: string;
              readonly profile: string;
              readonly lessons: ReadonlyArray<{ readonly scope: string; readonly content: string }>;
              readonly optOutThreadCount: number;
            } | null;
          };
          expect(overviewBody.enabled).toBe(true);
          expect(overviewBody.config).toEqual(configState);
          expect(overviewBody.reflectionModelSelection).toEqual(validModel);
          expect(overviewBody.stats).not.toBeNull();
          expect(overviewBody.memory?.lessons.some((l) => l.scope === "global")).toBe(true);
          expect(overviewBody.memory?.optOutThreadCount).toBe(0);

          // 5. POST /api/personal/reflect/run
          const reflectRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reflect/run", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ mode: "daily_compact", lookbackDays: 3 }),
              }),
            ),
          );
          expect(reflectRes.status).toBe(200);
          expect(reflectCalls).toEqual([{ mode: "daily_compact", lookbackDays: 3 }]);
          expect(yield* Effect.promise(() => reflectRes.json())).toMatchObject({
            result: { mode: "daily_compact", skipped: false, updatedFiles: ["global.md"] },
          });

          // 6. 503 when PersonalReflectionService is not provided
          const noReflect = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
            heartbeatService: fakeHeartbeat,
          });
          const reflect503 = yield* Effect.promise(() =>
            noReflect.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reflect/run", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            ),
          );
          expect(reflect503.status).toBe(503);

          // 7. Disabled-state behavior: /activity returns empty list; /overview keeps saved
          // config + reflectionModelSelection with null stats/memory; PATCH /model stays
          // allowed (including resetting to null); POST /reflect/run & POST /notes return 409.
          const disabled = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: false,
            heartbeatService: fakeHeartbeat,
            reflectionService: fakeReflection,
          });
          const disAct = yield* Effect.promise(() =>
            disabled.webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/activity")),
          );
          expect(disAct.status).toBe(200);
          expect(yield* Effect.promise(() => disAct.json())).toEqual({
            enabled: false,
            items: [],
            total: 0,
            nextBeforeId: null,
          });

          const disOverview = yield* Effect.promise(() =>
            disabled.webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/overview")),
          );
          expect(disOverview.status).toBe(200);
          expect(yield* Effect.promise(() => disOverview.json())).toEqual({
            enabled: false,
            config: configState,
            reflectionModelSelection: validModel,
            stats: null,
            lessonStats: null,
            feedbackStats: null,
            memory: null,
          });

          const disPatchModel = yield* Effect.promise(() =>
            disabled.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/model", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ modelSelection: null }),
              }),
            ),
          );
          expect(disPatchModel.status).toBe(200);
          expect(yield* Effect.promise(() => disPatchModel.json())).toEqual({
            modelSelection: null,
          });

          const disReflect = yield* Effect.promise(() =>
            disabled.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/reflect/run", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            ),
          );
          expect(disReflect.status).toBe(409);

          const disNote = yield* Effect.promise(() =>
            disabled.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/notes", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ content: "测试禁用拦截" }),
              }),
            ),
          );
          expect(disNote.status).toBe(409);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "supports GET/POST/PATCH/DELETE /api/personal/lessons and includes lessonItems in /overview",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-lessons-",
          });

          const { webHandler } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
          });

          // POST /api/personal/lessons
          const createRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  scope: "t3code",
                  title: "SQLite WAL",
                  body: "Close SQLite handles before temp dir removal.",
                  keywords: ["sqlite", "wal"],
                }),
              }),
            ),
          );
          expect(createRes.status).toBe(200);
          const createdJson = (yield* Effect.promise(() => createRes.json())) as {
            readonly lesson: {
              readonly id: string;
              readonly scope: string;
              readonly title: string;
              readonly keywords: ReadonlyArray<string>;
              readonly status: string;
            };
          };
          const lessonId = createdJson.lesson.id;
          expect(createdJson.lesson.scope).toBe("t3code");
          expect(createdJson.lesson.title).toBe("SQLite WAL");
          expect(createdJson.lesson.keywords).toEqual(["sqlite", "wal"]);

          // GET /api/personal/lessons?scope=t3code&status=active
          const listRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons?scope=t3code&status=active"),
            ),
          );
          expect(listRes.status).toBe(200);
          const listed = (yield* Effect.promise(() => listRes.json())) as {
            readonly lessons: ReadonlyArray<{ readonly id: string }>;
          };
          expect(listed.lessons.map((i) => i.id)).toEqual([lessonId]);

          // GET /api/personal/overview includes memory.lessonItems
          const overviewRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/overview")),
          );
          expect(overviewRes.status).toBe(200);
          const overviewJson = (yield* Effect.promise(() => overviewRes.json())) as {
            readonly memory: { readonly lessonItems: ReadonlyArray<{ readonly id: string }> };
          };
          expect(overviewJson.memory.lessonItems.some((i) => i.id === lessonId)).toBe(true);

          // PATCH /api/personal/lessons/:id (update + archive)
          const patchRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  title: "SQLite WAL updated",
                  status: "archived",
                }),
              }),
            ),
          );
          expect(patchRes.status).toBe(200);
          const patched = (yield* Effect.promise(() => patchRes.json())) as {
            readonly lesson: { readonly title: string; readonly status: string };
            readonly updatedFiles: ReadonlyArray<string>;
          };
          expect(patched.lesson.title).toBe("SQLite WAL updated");
          expect(patched.lesson.status).toBe("archived");
          expect(patched.updatedFiles).toHaveLength(1);
          expect(patched.updatedFiles[0]).toMatch(/lessons[\\/]t3code\.md$/);

          // GET active returns empty, GET archived returns it
          const activeList = (yield* Effect.promise(async () =>
            (
              await webHandler.handler(
                new Request("http://127.0.0.1:3773/api/personal/lessons?status=active"),
              )
            ).json(),
          )) as { readonly lessons: ReadonlyArray<{ readonly id: string }> };
          expect(activeList.lessons).toHaveLength(0);

          const archivedList = (yield* Effect.promise(async () =>
            (
              await webHandler.handler(
                new Request("http://127.0.0.1:3773/api/personal/lessons?status=archived"),
              )
            ).json(),
          )) as { readonly lessons: ReadonlyArray<{ readonly id: string }> };
          expect(archivedList.lessons.map((i) => i.id)).toEqual([lessonId]);

          // DELETE /api/personal/lessons/:id
          const delRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "DELETE",
              }),
            ),
          );
          expect(delRes.status).toBe(200);
          const delJson = (yield* Effect.promise(() => delRes.json())) as {
            readonly deleted: boolean;
            readonly id: string;
            readonly updatedFiles: ReadonlyArray<string>;
          };
          expect(delJson.deleted).toBe(true);
          expect(delJson.id).toBe(lessonId);
          expect(delJson.updatedFiles).toHaveLength(1);
          expect(delJson.updatedFiles[0]).toMatch(/lessons[\\/]t3code\.md$/);

          // 404 on second DELETE
          const del404 = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "DELETE",
              }),
            ),
          );
          expect(del404.status).toBe(404);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "returns 409 personal_agent_disabled on lesson write routes when personal agent is disabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-lessons-disabled-",
          });
          const { webHandler } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: false,
          });

          const postRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ scope: "global", body: "Rule" }),
              }),
            ),
          );
          expect(postRes.status).toBe(409);
          expect(yield* Effect.promise(() => postRes.json())).toMatchObject({
            code: "personal_agent_disabled",
          });

          const patchRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons/l-1", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "archived" }),
              }),
            ),
          );
          expect(patchRes.status).toBe(409);
          expect(yield* Effect.promise(() => patchRes.json())).toMatchObject({
            code: "personal_agent_disabled",
          });

          const delRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons/l-1", {
                method: "DELETE",
              }),
            ),
          );
          expect(delRes.status).toBe(409);
          expect(yield* Effect.promise(() => delRes.json())).toMatchObject({
            code: "personal_agent_disabled",
          });
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "PersonalMemoryService.buildTurnContext records hitCount for matched lessons and skips hit recording on unrelated prompts or opt-out threads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-memory-hits-",
          });
          const { memoryLayer } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
          });

          yield* Effect.gen(function* () {
            const memory = yield* PersonalMemoryService.PersonalMemoryService;
            const created = yield* memory.upsertLesson({
              scope: "t3code",
              title: "SQLite WAL",
              body: "Close SQLite handles before cleaning temporary directories.",
              keywords: ["sqlite", "wal"],
            });

            // Relevant prompt matches lesson and increments hitCount
            const matchedCtx = yield* memory.buildTurnContext({
              threadId: "t-hit-1",
              projectSlug: "t3code",
              userPrompt: "SQLite WAL temp directory EBUSY error",
              nowIso: "2026-11-26T10:00:00.000Z",
            });
            expect(matchedCtx).toContain(created.lesson.id);
            expect((yield* memory.getLesson(created.lesson.id))?.hitCount).toBe(1);

            // Unrelated prompt injects 0 lessons and leaves hitCount at 1
            const unrelatedCtx = yield* memory.buildTurnContext({
              threadId: "t-hit-2",
              projectSlug: "t3code",
              userPrompt: "Kafka consumer rebalance protocol in Go",
              nowIso: "2026-11-26T10:05:00.000Z",
            });
            expect(unrelatedCtx).not.toContain(created.lesson.id);
            expect((yield* memory.getLesson(created.lesson.id))?.hitCount).toBe(1);

            // Opt-out (incognito) thread injects empty context and does NOT increment hitCount
            yield* memory.setThreadOptOut("t-incognito", true);
            const incognitoCtx = yield* memory.buildTurnContext({
              threadId: "t-incognito",
              projectSlug: "t3code",
              userPrompt: "SQLite WAL temp directory EBUSY error",
              nowIso: "2026-11-26T10:10:00.000Z",
            });
            expect(incognitoCtx).toBe("");
            expect((yield* memory.getLesson(created.lesson.id))?.hitCount).toBe(1);
          }).pipe(Effect.provide(memoryLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "tracks recall evaluations via buildTurnContext, exposes /overview lessonStats and /lessons/recalls, and logs CRUD memory activities without double-logging /notes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-recalls-audit-",
          });
          const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
          });

          const secretToken = "ghp_abcdef1234567890abcdef1234567890abcd";

          // 1. Create, update, archive, restore, and delete via /api/personal/lessons -> each logs a memory activity
          const createRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  scope: "t3code",
                  title: "SQLite WAL rule",
                  body: "Close SQLite handles before temp cleanup.",
                  keywords: ["sqlite", "wal"],
                }),
              }),
            ),
          );
          expect(createRes.status).toBe(200);
          const created = (yield* Effect.promise(() => createRes.json())) as {
            readonly lesson: { readonly id: string };
          };
          const lessonId = created.lesson.id;

          const patchUpdateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ title: "SQLite WAL cleanup" }),
              }),
            ),
          );
          expect(patchUpdateRes.status).toBe(200);

          const patchArchiveRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "archived" }),
              }),
            ),
          );
          expect(patchArchiveRes.status).toBe(200);

          const patchRestoreRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${lessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "active" }),
              }),
            ),
          );
          expect(patchRestoreRes.status).toBe(200);

          // Also create a second lesson to delete so lessonId remains active for recall tests
          const tempCreateRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  scope: "global",
                  title: "Temp rule to delete",
                  body: "Will be deleted shortly.",
                }),
              }),
            ),
          );
          const tempCreated = (yield* Effect.promise(() => tempCreateRes.json())) as {
            readonly lesson: { readonly id: string };
          };
          const delRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${tempCreated.lesson.id}`, {
                method: "DELETE",
              }),
            ),
          );
          expect(delRes.status).toBe(200);

          // POST /api/personal/notes (target: "lesson") should log exactly ONE memory activity (no double-logging)
          const noteRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/notes", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  target: "lesson",
                  scope: "global",
                  content: "Prefer narrow diffs when refactoring.",
                }),
              }),
            ),
          );
          expect(noteRes.status).toBe(200);

          const activityRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/activity?kind=memory&limit=50"),
            ),
          );
          expect(activityRes.status).toBe(200);
          const activities = (yield* Effect.promise(() => activityRes.json())) as {
            readonly items: ReadonlyArray<PersonalActivityRecord>;
          };
          // 6 structured CRUD ops (create, update, archive, restore, create temp, delete temp) + 1 addNote = 7
          expect(activities.items).toHaveLength(7);
          const titles = activities.items.map((item) => item.title);
          expect(titles).toContain("新增经验（t3code）");
          expect(titles).toContain("更新经验（t3code）");
          expect(titles).toContain("归档经验（t3code）");
          expect(titles).toContain("恢复经验（t3code）");
          expect(titles).toContain("删除经验（global）");

          // 2. Drive buildTurnContext with matched, unmatched, secret-bearing, empty, and incognito prompts
          yield* Effect.gen(function* () {
            const memory = yield* PersonalMemoryService.PersonalMemoryService;
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            yield* memory.buildTurnContext({
              threadId: "t-match",
              projectSlug: "t3code",
              userPrompt: `Fix SQLite WAL teardown error with token ${secretToken}`,
              nowIso,
            });
            yield* memory.buildTurnContext({
              threadId: "t-miss",
              projectSlug: "t3code",
              userPrompt: "Explain Rust borrow checker lifetimes",
              nowIso,
            });
            // Empty prompt -> MUST NOT record recall row
            yield* memory.buildTurnContext({
              threadId: "t-empty",
              projectSlug: "t3code",
              userPrompt: "   ",
              nowIso,
            });
            // Incognito thread -> MUST NOT record recall row
            yield* memory.setThreadOptOut("t-secret", true);
            yield* memory.buildTurnContext({
              threadId: "t-secret",
              projectSlug: "t3code",
              userPrompt: "SQLite WAL secret incognito prompt",
              nowIso,
            });
          }).pipe(Effect.provide(memoryLayer));

          // 3. GET /api/personal/overview includes accurate lessonStats
          const overviewRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/overview")),
          );
          expect(overviewRes.status).toBe(200);
          const overview = (yield* Effect.promise(() => overviewRes.json())) as {
            readonly lessonStats: {
              readonly windowDays: number;
              readonly totalTurns: number;
              readonly matchedTurns: number;
              readonly hitRate: number;
              readonly activeLessons: number;
              readonly zeroHitActiveLessons: number;
              readonly recentRecalls: ReadonlyArray<{
                readonly threadId: string;
                readonly promptSnippet: string;
                readonly matchedLessonIds: ReadonlyArray<string>;
              }>;
            };
          };
          expect(overview.lessonStats.windowDays).toBe(7);
          expect(overview.lessonStats.totalTurns).toBe(2);
          expect(overview.lessonStats.matchedTurns).toBe(1);
          expect(overview.lessonStats.hitRate).toBe(0.5);
          expect(overview.lessonStats.activeLessons).toBe(2);
          expect(overview.lessonStats.zeroHitActiveLessons).toBe(1);
          expect(overview.lessonStats.recentRecalls).toHaveLength(1);
          expect(overview.lessonStats.recentRecalls[0]?.threadId).toBe("t-match");
          expect(overview.lessonStats.recentRecalls[0]?.matchedLessonIds).toEqual([lessonId]);
          expect(overview.lessonStats.recentRecalls[0]?.promptSnippet).not.toContain(secretToken);

          // 4. GET /api/personal/lessons/recalls supports matchedOnly, scope, days, limit & rejects bad params
          const allRecallsRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                "http://127.0.0.1:3773/api/personal/lessons/recalls?days=14&limit=10&scope=t3code&matchedOnly=false",
              ),
            ),
          );
          expect(allRecallsRes.status).toBe(200);
          const allRecalls = (yield* Effect.promise(() => allRecallsRes.json())) as {
            readonly enabled: boolean;
            readonly summary: { readonly windowDays: number; readonly totalTurns: number };
            readonly recalls: ReadonlyArray<{ readonly threadId: string }>;
          };
          expect(allRecalls.enabled).toBe(true);
          expect(allRecalls.summary.windowDays).toBe(14);
          expect(allRecalls.summary.totalTurns).toBe(2);
          expect(allRecalls.recalls.map((r) => r.threadId).sort()).toEqual(["t-match", "t-miss"]);

          const badDaysRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons/recalls?days=99"),
            ),
          );
          expect(badDaysRes.status).toBe(400);

          // Disabled Personal Agent returns empty summary/recalls matching GET /api/personal/lessons
          const disabled = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: false,
          });
          const disRecalls = yield* Effect.promise(() =>
            disabled.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons/recalls"),
            ),
          );
          expect(disRecalls.status).toBe(200);
          expect(yield* Effect.promise(() => disRecalls.json())).toEqual({
            enabled: false,
            summary: null,
            recalls: [],
          });
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "skips recall row when scope has 0 eligible candidates, skips spurious update activity on no-op status PATCH, and scopes recall summary",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3code-personal-recall-fixes-",
          });
          const { webHandler, memoryLayer } = yield* acquireTestWebHandler({ baseDir });

          // Seed a lesson ONLY in "other-proj" (global stays empty)
          const createOtherRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  scope: "other-proj",
                  title: "Other project rule",
                  body: "Always check Kafka consumer lag before scaling.",
                  keywords: ["kafka", "lag"],
                }),
              }),
            ),
          );
          expect(createOtherRes.status).toBe(200);
          const createdOther = (yield* Effect.promise(() => createOtherRes.json())) as {
            readonly lesson: { readonly id: string };
          };
          const otherLessonId = createdOther.lesson.id;

          // Turn in "empty-proj" has 0 eligible candidates (global empty, only other-proj has lessons) -> MUST NOT insert recall row
          yield* Effect.gen(function* () {
            const memory = yield* PersonalMemoryService.PersonalMemoryService;
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            yield* memory.buildTurnContext({
              threadId: "t-zero-candidates",
              projectSlug: "empty-proj",
              userPrompt: "Investigate Kafka consumer lag",
              nowIso,
            });
          }).pipe(Effect.provide(memoryLayer));

          const emptyRecallsRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons/recalls?matchedOnly=false"),
            ),
          );
          expect(emptyRecallsRes.status).toBe(200);
          const emptyRecallsBody = (yield* Effect.promise(() => emptyRecallsRes.json())) as {
            readonly summary: { readonly totalTurns: number };
            readonly recalls: ReadonlyArray<unknown>;
          };
          expect(emptyRecallsBody.summary.totalTurns).toBe(0);
          expect(emptyRecallsBody.recalls).toHaveLength(0);

          // Seed a second lesson in "t3code" and run turns in both scopes to test scoped GET /api/personal/lessons/recalls?scope=...
          const createT3Res = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/notes", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  target: "lesson",
                  scope: "t3code",
                  title: "Vitest browser cleanup",
                  content: "Close dialogs before unmounting.",
                  keywords: ["vitest", "dialog"],
                }),
              }),
            ),
          );
          expect(createT3Res.status).toBe(200);

          yield* Effect.gen(function* () {
            const memory = yield* PersonalMemoryService.PersonalMemoryService;
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            yield* memory.buildTurnContext({
              threadId: "t-other-hit",
              projectSlug: "other-proj",
              userPrompt: "Debug kafka lag spikes",
              nowIso,
            });
            yield* memory.buildTurnContext({
              threadId: "t-t3-miss",
              projectSlug: "t3code",
              userPrompt: "Unrelated CSS spacing question",
              nowIso,
            });
          }).pipe(Effect.provide(memoryLayer));

          const scopedRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                "http://127.0.0.1:3773/api/personal/lessons/recalls?scope=other-proj&matchedOnly=false",
              ),
            ),
          );
          expect(scopedRes.status).toBe(200);
          const scopedBody = (yield* Effect.promise(() => scopedRes.json())) as {
            readonly summary: {
              readonly totalTurns: number;
              readonly matchedTurns: number;
              readonly activeLessons: number;
              readonly topLessons: ReadonlyArray<{ readonly scope: string }>;
            };
            readonly recalls: ReadonlyArray<{ readonly scope: string; readonly threadId: string }>;
          };
          expect(scopedBody.summary.totalTurns).toBe(1);
          expect(scopedBody.summary.matchedTurns).toBe(1);
          expect(scopedBody.summary.activeLessons).toBe(1);
          expect(scopedBody.summary.topLessons.every((l) => l.scope === "other-proj")).toBe(true);
          expect(scopedBody.recalls.map((r) => r.threadId)).toEqual(["t-other-hit"]);

          // Idempotent re-archiving via PATCH /api/personal/lessons/:id MUST NOT record a spurious "更新经验" activity
          const archiveFirst = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${otherLessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "archived" }),
              }),
            ),
          );
          expect(archiveFirst.status).toBe(200);

          const activitiesBefore = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/activity?kind=memory&limit=50"),
            ),
          );
          const beforeItems = (
            (yield* Effect.promise(() => activitiesBefore.json())) as {
              readonly items: ReadonlyArray<{ readonly title: string }>;
            }
          ).items;

          const archiveAgain = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773/api/personal/lessons/${otherLessonId}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ status: "archived" }),
              }),
            ),
          );
          expect(archiveAgain.status).toBe(200);

          const activitiesAfter = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/activity?kind=memory&limit=50"),
            ),
          );
          const afterItems = (
            (yield* Effect.promise(() => activitiesAfter.json())) as {
              readonly items: ReadonlyArray<{ readonly title: string }>;
            }
          ).items;

          expect(afterItems).toHaveLength(beforeItems.length);
          expect(afterItems.some((item) => item.title.includes("更新经验"))).toBe(false);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "supports GET/POST /api/personal/feedback, PATCH /api/personal/config feedbackEnabled, and overview feedbackStats",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "personal-http-feedback-",
          });

          // Without heartbeat service: PATCH /api/personal/config returns 503 consistently
          const noHeartbeat = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
          });
          const unavailablePatch = yield* Effect.promise(() =>
            noHeartbeat.webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/config", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ feedbackEnabled: true }),
              }),
            ),
          );
          expect(unavailablePatch.status).toBe(503);

          const heartbeatLayer = Layer.effect(
            PersonalHeartbeatService.PersonalHeartbeatService,
            Effect.gen(function* () {
              const memory = yield* PersonalMemoryService.PersonalMemoryService;
              let configState: PersonalHeartbeatService.HeartbeatConfig = {
                autoTriageMode: "auto",
                intervalMs: 300_000,
                dailyAnalyzeLimit: 10,
                analysisTimeoutMs: 480_000,
                feedbackEnabled: false,
              };
              return {
                runHeartbeatNow: () => Effect.die("unused"),
                triggerTaskAnalysis: () => Effect.die("unused"),
                getConfig: () => Effect.succeed(configState),
                updateConfig: (patch) =>
                  Effect.gen(function* () {
                    if (patch.feedbackEnabled !== undefined) {
                      yield* memory.setFeedbackEnabled(patch.feedbackEnabled).pipe(Effect.orDie);
                    }
                    configState = {
                      ...configState,
                      ...(patch.autoTriageMode !== undefined
                        ? { autoTriageMode: patch.autoTriageMode }
                        : {}),
                      ...(patch.intervalMs !== undefined ? { intervalMs: patch.intervalMs } : {}),
                      ...(patch.dailyAnalyzeLimit !== undefined
                        ? { dailyAnalyzeLimit: patch.dailyAnalyzeLimit }
                        : {}),
                      ...(patch.analysisTimeoutMs !== undefined
                        ? { analysisTimeoutMs: patch.analysisTimeoutMs }
                        : {}),
                      ...(patch.feedbackEnabled !== undefined
                        ? { feedbackEnabled: patch.feedbackEnabled }
                        : {}),
                    };
                    return configState;
                  }),
              };
            }),
          );

          const { webHandler, memoryLayer } = yield* acquireTestWebHandler({
            baseDir,
            enablePersonalAgent: true,
            heartbeatLayer,
          });

          // Default off: POST returns 200 recorded:false feedback_disabled
          const postOff = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/feedback", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  dimension: "recall",
                  rating: "helpful",
                  summary: "Should not persist when disabled",
                }),
              }),
            ),
          );
          expect(postOff.status).toBe(200);
          expect(yield* Effect.promise(() => postOff.json())).toEqual({
            ok: true,
            recorded: false,
            reason: "feedback_disabled",
          });

          // Invalid PATCH /api/personal/config -> 400
          const badPatch = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/config", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ feedbackEnabled: "yes" }),
              }),
            ),
          );
          expect(badPatch.status).toBe(400);

          // Enable feedbackEnabled via PATCH /api/personal/config -> returns full HeartbeatConfig
          const enablePatch = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/config", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ feedbackEnabled: true }),
              }),
            ),
          );
          expect(enablePatch.status).toBe(200);
          expect(yield* Effect.promise(() => enablePatch.json())).toEqual({
            config: {
              autoTriageMode: "auto",
              intervalMs: 300_000,
              dailyAnalyzeLimit: 10,
              analysisTimeoutMs: 480_000,
              feedbackEnabled: true,
            },
          });

          // POST /api/personal/feedback records entry
          const postOn = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/feedback", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  dimension: "triage",
                  rating: "helpful",
                  inboxItemId: 77,
                  summary: "Accurate digest",
                }),
              }),
            ),
          );
          expect(postOn.status).toBe(200);
          const postOnBody = (yield* Effect.promise(() => postOn.json())) as {
            readonly ok: boolean;
            readonly recorded: boolean;
            readonly feedback: { readonly dimension: string; readonly rating: string };
          };
          expect(postOnBody.ok).toBe(true);
          expect(postOnBody.recorded).toBe(true);
          expect(postOnBody.feedback.dimension).toBe("triage");

          // Invalid POST -> 400
          const badPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/feedback", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ dimension: "", rating: "helpful" }),
              }),
            ),
          );
          expect(badPost.status).toBe(400);

          // GET /api/personal/feedback returns summary & items
          const getRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                "http://127.0.0.1:3773/api/personal/feedback?days=14&dimension=triage&rating=helpful&limit=20",
              ),
            ),
          );
          expect(getRes.status).toBe(200);
          const getBody = (yield* Effect.promise(() => getRes.json())) as {
            readonly enabled: boolean;
            readonly feedbackEnabled: boolean;
            readonly summary: { readonly total: number; readonly helpful: number };
            readonly items: ReadonlyArray<{ readonly inboxItemId: number | null }>;
          };
          expect(getBody.enabled).toBe(true);
          expect(getBody.feedbackEnabled).toBe(true);
          expect(getBody.summary.total).toBe(1);
          expect(getBody.summary.helpful).toBe(1);
          expect(getBody.items).toHaveLength(1);
          expect(getBody.items[0]?.inboxItemId).toBe(77);

          // Invalid query params -> 400
          const badQuery = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/feedback?days=999")),
          );
          expect(badQuery.status).toBe(400);

          // GET /api/personal/overview exposes feedbackStats
          const overviewRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://127.0.0.1:3773/api/personal/overview")),
          );
          expect(overviewRes.status).toBe(200);
          const overviewBody = (yield* Effect.promise(() => overviewRes.json())) as {
            readonly feedbackStats: { readonly total: number; readonly helpful: number } | null;
          };
          expect(overviewBody.feedbackStats?.total).toBe(1);
          expect(overviewBody.feedbackStats?.helpful).toBe(1);

          // Verify kv persisted in PersonalMemoryService
          const persisted = yield* PersonalMemoryService.PersonalMemoryService.use((m) =>
            m.isFeedbackEnabled(),
          ).pipe(Effect.provide(memoryLayer));
          expect(persisted).toBe(true);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "accepts desktop cross-origin POST mutations across heartbeat config, model, tasks, and lessons",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let configState: PersonalHeartbeatService.HeartbeatConfig = {
            autoTriageMode: "auto",
            intervalMs: 300_000,
            dailyAnalyzeLimit: 10,
            analysisTimeoutMs: 480_000,
            feedbackEnabled: false,
          };
          const heartbeatService: PersonalHeartbeatService.PersonalHeartbeatServiceShape = {
            runHeartbeatNow: () => Effect.die("unused"),
            triggerTaskAnalysis: () => Effect.die("unused"),
            getConfig: () => Effect.succeed(configState),
            updateConfig: (patch) =>
              Effect.sync(() => {
                configState = {
                  ...configState,
                  ...(patch.autoTriageMode !== undefined
                    ? { autoTriageMode: patch.autoTriageMode }
                    : {}),
                  ...(patch.intervalMs !== undefined ? { intervalMs: patch.intervalMs } : {}),
                  ...(patch.dailyAnalyzeLimit !== undefined
                    ? { dailyAnalyzeLimit: patch.dailyAnalyzeLimit }
                    : {}),
                  ...(patch.analysisTimeoutMs !== undefined
                    ? { analysisTimeoutMs: patch.analysisTimeoutMs }
                    : {}),
                  ...(patch.feedbackEnabled !== undefined
                    ? { feedbackEnabled: patch.feedbackEnabled }
                    : {}),
                };
                return configState;
              }),
          };

          const { webHandler } = yield* acquireTestWebHandler({
            enablePersonalAgent: true,
            heartbeatService,
          });

          const desktopOrigin = "t3code://app";
          const assertDesktopPostPreflight = (path: string) =>
            Effect.gen(function* () {
              const preflight = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://127.0.0.1:3773${path}`, {
                    method: "OPTIONS",
                    headers: {
                      origin: desktopOrigin,
                      "access-control-request-method": "POST",
                      "access-control-request-headers": "authorization,content-type",
                    },
                  }),
                ),
              );
              expect(preflight.status).toBe(204);
              const allowedMethods = (preflight.headers.get("access-control-allow-methods") ?? "")
                .split(",")
                .map((method) => method.trim().toUpperCase());
              expect(allowedMethods).toContain("POST");
            });

          // 1. POST /api/personal/heartbeat/config & /api/personal/config
          yield* assertDesktopPostPreflight("/api/personal/heartbeat/config");
          const heartbeatPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/heartbeat/config", {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ feedbackEnabled: true, autoTriageMode: "suggest" }),
              }),
            ),
          );
          expect(heartbeatPost.status).toBe(200);
          expect(heartbeatPost.headers.get("access-control-allow-origin")).toBe("*");
          expect(yield* Effect.promise(() => heartbeatPost.json())).toMatchObject({
            config: { feedbackEnabled: true, autoTriageMode: "suggest" },
          });

          yield* assertDesktopPostPreflight("/api/personal/config");
          const configPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/config", {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ dailyAnalyzeLimit: 4 }),
              }),
            ),
          );
          expect(configPost.status).toBe(200);
          expect(yield* Effect.promise(() => configPost.json())).toMatchObject({
            config: { feedbackEnabled: true, dailyAnalyzeLimit: 4 },
          });

          // 2. POST /api/personal/model
          yield* assertDesktopPostPreflight("/api/personal/model");
          const modelPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/model", {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ modelSelection: null }),
              }),
            ),
          );
          expect(modelPost.status).toBe(200);
          expect(yield* Effect.promise(() => modelPost.json())).toEqual({ modelSelection: null });

          // 3. POST /api/personal/tasks/:id
          const createdTaskRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/tasks", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ title: "CORS task", scope: "t3code" }),
              }),
            ),
          );
          expect(createdTaskRes.status).toBe(200);
          const createdTaskBody = (yield* Effect.promise(() => createdTaskRes.json())) as {
            readonly task: { readonly id: string };
          };
          const taskPath = `/api/personal/tasks/${encodeURIComponent(createdTaskBody.task.id)}`;
          yield* assertDesktopPostPreflight(taskPath);
          const taskPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773${taskPath}`, {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ status: "done" }),
              }),
            ),
          );
          expect(taskPost.status).toBe(200);
          expect(yield* Effect.promise(() => taskPost.json())).toMatchObject({
            task: { id: createdTaskBody.task.id, status: "done" },
          });

          // 4. POST /api/personal/lessons/:id & POST /api/personal/lessons/:id/delete
          const createdLessonRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://127.0.0.1:3773/api/personal/lessons", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  scope: "t3code",
                  title: "Desktop CORS",
                  body: "Use POST for desktop mutations.",
                  keywords: ["cors"],
                }),
              }),
            ),
          );
          expect(createdLessonRes.status).toBe(200);
          const createdLessonBody = (yield* Effect.promise(() => createdLessonRes.json())) as {
            readonly lesson: { readonly id: string };
          };
          const lessonPath = `/api/personal/lessons/${encodeURIComponent(createdLessonBody.lesson.id)}`;
          yield* assertDesktopPostPreflight(lessonPath);
          const lessonPatchPost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773${lessonPath}`, {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ status: "archived" }),
              }),
            ),
          );
          expect(lessonPatchPost.status).toBe(200);
          expect(yield* Effect.promise(() => lessonPatchPost.json())).toMatchObject({
            lesson: { id: createdLessonBody.lesson.id, status: "archived" },
          });

          const lessonDeletePath = `${lessonPath}/delete`;
          yield* assertDesktopPostPreflight(lessonDeletePath);
          const lessonDeletePost = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://127.0.0.1:3773${lessonDeletePath}`, {
                method: "POST",
                headers: {
                  origin: desktopOrigin,
                  authorization: "Bearer desktop-token",
                },
              }),
            ),
          );
          expect(lessonDeletePost.status).toBe(200);
          expect(yield* Effect.promise(() => lessonDeletePost.json())).toMatchObject({
            deleted: true,
            id: createdLessonBody.lesson.id,
          });
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
