import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

it.effect(
  "scheduled tasks tag newly created threads with the default scheduled group across thread modes",
  () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<
        Array<{
          readonly type: string;
          readonly threadId?: string;
          readonly tag?: string;
          readonly tagged?: boolean;
        }>
      >([]);
      const launchCount = yield* Ref.make(0);
      const projectId = ProjectId.make("project:test");
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Ref.updateAndGet(launchCount, (count) => count + 1).pipe(
                  Effect.map(
                    (count) =>
                      ({
                        threadId: ThreadId.make(`thread:scheduled-new-${count}`),
                        resumed: false,
                      }) as never,
                  ),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
              sendToThread: () => Effect.succeed({} as never),
              dispatch: (command) =>
                Ref.update(dispatched, (all) => [
                  ...all,
                  command.type === "thread.tag.set"
                    ? {
                        type: command.type,
                        threadId: command.threadId,
                        tag: command.tag,
                        tagged: command.tagged,
                      }
                    : { type: command.type },
                ]).pipe(Effect.as({} as never)),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const modes = ["new_thread", "fresh_session", "continue"] as const;
        const expectedDispatches: Array<{
          readonly type: string;
          readonly threadId: string;
          readonly tag: string;
          readonly tagged: boolean;
        }> = [];

        for (const [index, threadMode] of modes.entries()) {
          const id = ScheduledTaskId.make(`task:tag:${threadMode}`);
          yield* service.upsert({
            id,
            title: `Daily Digest (${threadMode})`,
            prompt: "Summarize logs",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId,
            threadMode,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });

          const expectedThreadId = ThreadId.make(`thread:scheduled-new-${index + 1}`);
          const firstRun = yield* service.runNow({ id });
          assert.equal(firstRun.threadId, expectedThreadId);
          assert.equal(
            firstRun.task.threadId,
            threadMode === "new_thread" ? null : expectedThreadId,
          );
          expectedDispatches.push({
            type: "thread.tag.set",
            threadId: expectedThreadId,
            tag: "group:定时任务",
            tagged: true,
          });

          // Subsequent runs on a bound thread reuse it without re-dispatching the group tag.
          if (threadMode !== "new_thread") {
            const secondRun = yield* service.runNow({ id });
            assert.equal(secondRun.threadId, expectedThreadId);
          }
        }

        assert.deepEqual(yield* Ref.get(dispatched), expectedDispatches);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
