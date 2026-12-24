import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadTag } from "@t3tools/contracts/threadTags";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  deterministicCtThreadGroupId,
  initializeCtThreadGroupsOnStartup,
  migrateLegacyGroupTagsToNativeGroups,
  normalizeCtThreadGroupName,
  resolveNativeThreadGroup,
} from "../ctThreadGroups.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom);

describe("ctThreadGroups", () => {
  it("normalizes group names, strips legacy prefix, and truncates safely at 80 chars", () => {
    assert.equal(normalizeCtThreadGroupName("  Slack  "), "Slack");
    assert.equal(normalizeCtThreadGroupName("group:定时任务"), "定时任务");
    assert.equal(normalizeCtThreadGroupName("GROUP:  Inbox\nAlerts "), "Inbox Alerts");
    assert.equal(normalizeCtThreadGroupName("group:   "), null);

    const longWithEmoji = `${"a".repeat(79)}🚀`;
    const truncated = normalizeCtThreadGroupName(longWithEmoji);
    assert.equal(truncated, "a".repeat(79));
  });

  it("produces deterministic valid ThreadGroup IDs and reuses existing groups by name or id", () => {
    const id1 = deterministicCtThreadGroupId("定时任务");
    const id2 = deterministicCtThreadGroupId("定时任务");
    assert.equal(id1, id2);
    assert.match(id1, /^ct-group-[0-9a-f]{16}$/);

    const existing: ReadonlyArray<ThreadGroup> = [
      { id: "grp_manual_1", name: "Slack" },
      { id: id1, name: "Daily Cron" },
    ];
    assert.deepEqual(resolveNativeThreadGroup("slack", existing), {
      id: "grp_manual_1",
      name: "Slack",
    });
    assert.deepEqual(resolveNativeThreadGroup("定时任务", existing), {
      id: id1,
      name: "Daily Cron",
    });
    assert.deepEqual(resolveNativeThreadGroup("Inbox", existing), {
      id: deterministicCtThreadGroupId("Inbox"),
      name: "Inbox",
    });
  });

  it.effect(
    "migrates legacy group:* tags to native ThreadGroup once, reusing existing native groups and clearing old tags",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<Record<string, unknown>> = [];
        const snapshot = {
          threads: [
            {
              id: ThreadId.make("thread:existing-native"),
              group: { id: "grp_user_slack", name: "Slack" },
              tags: [],
            },
            {
              id: ThreadId.make("thread:legacy-slack"),
              group: null,
              tags: [ThreadTag.make("group:slack"), ThreadTag.make("keep-me")],
            },
            {
              id: ThreadId.make("thread:legacy-inbox-1"),
              group: null,
              tags: [ThreadTag.make("group:Inbox")],
            },
            {
              id: ThreadId.make("thread:legacy-inbox-2"),
              group: null,
              tags: [ThreadTag.make("group:inbox")],
            },
            {
              id: ThreadId.make("thread:already-grouped-with-stale-tag"),
              group: { id: "grp_keep", name: "Keep" },
              tags: [ThreadTag.make("group:Old")],
            },
          ],
          archivedThreads: [],
        };

        const summary = yield* migrateLegacyGroupTagsToNativeGroups({
          readShellSnapshot: () => Effect.succeed(Effect.succeed(snapshot as never)),
          dispatch: (command) => {
            dispatched.push(command as unknown as Record<string, unknown>);
            return Effect.succeed({} as never);
          },
        });

        assert.deepEqual(summary, {
          migratedThreadCount: 3,
          clearedTagCount: 4,
          failedCommandCount: 0,
        });

        const inboxId = deterministicCtThreadGroupId("Inbox");
        assert.deepEqual(
          dispatched.map((cmd) =>
            cmd.type === "thread.group.set"
              ? { type: cmd.type, threadId: cmd.threadId, group: cmd.group }
              : { type: cmd.type, threadId: cmd.threadId, tag: cmd.tag, tagged: cmd.tagged },
          ),
          [
            {
              type: "thread.group.set",
              threadId: "thread:legacy-slack",
              group: { id: "grp_user_slack", name: "Slack" },
            },
            {
              type: "thread.tag.set",
              threadId: "thread:legacy-slack",
              tag: "group:slack",
              tagged: false,
            },
            {
              type: "thread.group.set",
              threadId: "thread:legacy-inbox-1",
              group: { id: inboxId, name: "Inbox" },
            },
            {
              type: "thread.tag.set",
              threadId: "thread:legacy-inbox-1",
              tag: "group:Inbox",
              tagged: false,
            },
            {
              type: "thread.group.set",
              threadId: "thread:legacy-inbox-2",
              group: { id: inboxId, name: "Inbox" },
            },
            {
              type: "thread.tag.set",
              threadId: "thread:legacy-inbox-2",
              tag: "group:inbox",
              tagged: false,
            },
            {
              type: "thread.tag.set",
              threadId: "thread:already-grouped-with-stale-tag",
              tag: "group:Old",
              tagged: false,
            },
          ],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "auto-enables threadGroupsEnabled once on first startup and respects later manual disable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "ct-thread-groups-test-" });
        let threadGroupsEnabled = false;
        let updateCalls = 0;
        const dispatched: Array<Record<string, unknown>> = [];

        const orchestrator = {
          readShellSnapshot: () =>
            Effect.succeed(
              Effect.succeed({
                threads: [
                  {
                    id: ThreadId.make("thread:legacy-1"),
                    group: null,
                    tags: [ThreadTag.make("group:Inbox")],
                  },
                ],
                archivedThreads: [],
              } as never),
            ),
          dispatch: (command: unknown) => {
            dispatched.push(command as Record<string, unknown>);
            return Effect.succeed({} as never);
          },
        };

        const serverSettings = {
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            threadGroupsEnabled,
          })),
          updateSettings: (patch: { readonly threadGroupsEnabled?: boolean }) =>
            Effect.sync(() => {
              updateCalls += 1;
              if (patch.threadGroupsEnabled !== undefined) {
                threadGroupsEnabled = patch.threadGroupsEnabled;
              }
              return {
                ...DEFAULT_SERVER_SETTINGS,
                threadGroupsEnabled,
              };
            }),
        };

        const firstBoot = yield* initializeCtThreadGroupsOnStartup({
          orchestrator,
          serverSettings,
          stateDir: tempDir,
        });
        assert.deepEqual(firstBoot, {
          autoEnabledThreadGroups: true,
          skippedBecauseDisabled: false,
          migratedThreadCount: 1,
          clearedTagCount: 1,
          failedCommandCount: 0,
        });
        assert.equal(updateCalls, 1);
        assert.equal(threadGroupsEnabled, true);
        assert.equal(dispatched.length, 2);

        // User explicitly disables Thread groups in Settings -> Labs.
        threadGroupsEnabled = false;
        dispatched.length = 0;

        const secondBoot = yield* initializeCtThreadGroupsOnStartup({
          orchestrator,
          serverSettings,
          stateDir: tempDir,
        });
        assert.deepEqual(secondBoot, {
          autoEnabledThreadGroups: false,
          skippedBecauseDisabled: true,
          migratedThreadCount: 0,
          clearedTagCount: 0,
          failedCommandCount: 0,
        });
        assert.equal(updateCalls, 1);
        assert.equal(threadGroupsEnabled, false);
        assert.equal(dispatched.length, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses fresh commandIds across retries so rejected receipts do not block recovery", () =>
    Effect.gen(function* () {
      const seenCommandIds = new Set<string>();
      let allowGroupSet = false;

      const orchestrator = {
        readShellSnapshot: () =>
          Effect.succeed(
            Effect.succeed({
              threads: [
                {
                  id: ThreadId.make("thread:retry-1"),
                  group: null,
                  tags: [ThreadTag.make("group:Inbox")],
                },
              ],
              archivedThreads: [],
            } as never),
          ),
        dispatch: (command: { readonly commandId: string; readonly type: string }) => {
          if (seenCommandIds.has(command.commandId)) {
            return Effect.fail(new Error(`Replayed commandId: ${command.commandId}`) as never);
          }
          seenCommandIds.add(command.commandId);
          if (command.type === "thread.group.set" && !allowGroupSet) {
            return Effect.fail(new Error("Thread groups is off") as never);
          }
          return Effect.succeed({} as never);
        },
      };

      const failedAttempt = yield* migrateLegacyGroupTagsToNativeGroups(orchestrator);
      assert.deepEqual(failedAttempt, {
        migratedThreadCount: 0,
        clearedTagCount: 0,
        failedCommandCount: 1,
      });

      allowGroupSet = true;
      const recoveredAttempt = yield* migrateLegacyGroupTagsToNativeGroups(orchestrator);
      assert.deepEqual(recoveredAttempt, {
        migratedThreadCount: 1,
        clearedTagCount: 1,
        failedCommandCount: 0,
      });
      assert.equal(seenCommandIds.size, 3);
    }).pipe(Effect.provide(testLayer)),
  );
});
