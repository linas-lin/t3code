import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import type { WorkingItem } from "./personalTypes.ts";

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
  const heartbeatLayer = options?.heartbeatService
    ? Layer.succeed(PersonalHeartbeatService.PersonalHeartbeatService, options.heartbeatService)
    : Layer.empty;

  const appLayer = Layer.mergeAll(
    PersonalHttp.layer.pipe(Layer.provide(heartbeatLayer)),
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
                ...(patch.dailyAnalyzeLimit !== undefined
                  ? { dailyAnalyzeLimit: patch.dailyAnalyzeLimit }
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
              body: JSON.stringify({ autoTriageMode: "suggest", dailyAnalyzeLimit: 5 }),
            }),
          ),
        );
        expect(cfgPatch.status).toBe(200);
        expect(yield* Effect.promise(() => cfgPatch.json())).toMatchObject({
          config: { autoTriageMode: "suggest", dailyAnalyzeLimit: 5 },
        });
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
