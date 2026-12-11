import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import {
  deterministicCtThreadGroupId,
  hasProjectFolderGroupedThreads,
  normalizeCtThreadGroupName,
  partitionProjectFolderThreads,
  resolveNativeThreadGroup,
} from "./projectFolderGrouping.logic";

function mockThread(
  id: string,
  group: { id: string; name: string } | null = null,
  archivedAt: string | null = null,
): EnvironmentThreadShell {
  return {
    id,
    group,
    archivedAt,
  } as unknown as EnvironmentThreadShell;
}

describe("projectFolderGrouping.logic", () => {
  it("normalizes group names and produces deterministic valid ThreadGroup IDs", () => {
    expect(normalizeCtThreadGroupName("  Slack  ")).toBe("Slack");
    expect(normalizeCtThreadGroupName("group:定时任务")).toBe("定时任务");
    expect(normalizeCtThreadGroupName("   ")).toBeNull();

    const idA = deterministicCtThreadGroupId("定时任务");
    const idB = deterministicCtThreadGroupId("定时任务");
    expect(idA).toBe(idB);
    expect(idA).toMatch(/^ct-group-[0-9a-f]{16}$/);
  });

  it("reuses existing unarchived native groups by case-insensitive name or id", () => {
    const deterministicInbox = deterministicCtThreadGroupId("Inbox");
    const threads = [
      mockThread("t1", { id: "grp_user_slack", name: "Slack" }),
      mockThread("t2", { id: deterministicInbox, name: "My Inbox" }),
      mockThread("t3", { id: "grp_archived", name: "Archived" }, "2026-01-01T00:00:00.000Z"),
    ];

    expect(resolveNativeThreadGroup("slack", threads)).toEqual({
      id: "grp_user_slack",
      name: "Slack",
    });
    expect(resolveNativeThreadGroup("Inbox", threads)).toEqual({
      id: deterministicInbox,
      name: "My Inbox",
    });
    expect(resolveNativeThreadGroup("Archived", threads)).toEqual({
      id: deterministicCtThreadGroupId("Archived"),
      name: "Archived",
    });
  });

  it("partitions folder threads by native ThreadGroup while preserving first-seen group order", () => {
    const t1 = mockThread("t1", { id: "g-slack", name: "Slack" });
    const t2 = mockThread("t2", null);
    const t3 = mockThread("t3", { id: "g-inbox", name: "Inbox" });
    const t4 = mockThread("t4", { id: "g-slack", name: "Slack" });

    expect(hasProjectFolderGroupedThreads([t2])).toBe(false);
    expect(hasProjectFolderGroupedThreads([t1, t2])).toBe(true);

    const result = partitionProjectFolderThreads([t1, t2, t3, t4]);
    expect(
      result.groups.map((bucket) => ({
        id: bucket.group.id,
        name: bucket.group.name,
        ids: bucket.threads.map((thread) => thread.id),
      })),
    ).toEqual([
      { id: "g-slack", name: "Slack", ids: ["t1", "t4"] },
      { id: "g-inbox", name: "Inbox", ids: ["t3"] },
    ]);
    expect(result.ungrouped.map((thread) => thread.id)).toEqual(["t2"]);
  });
});
