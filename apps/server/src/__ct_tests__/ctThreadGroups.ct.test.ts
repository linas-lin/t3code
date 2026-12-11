import { assert, describe, it } from "@effect/vitest";
import { ThreadId, ThreadTag, type ThreadGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  deterministicCtThreadGroupId,
  migrateLegacyGroupTagsToNativeGroups,
  normalizeCtThreadGroupName,
  resolveNativeThreadGroup,
} from "../ctThreadGroups.ts";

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
      }),
  );
});
