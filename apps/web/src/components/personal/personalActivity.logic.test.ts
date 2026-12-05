import { describe, expect, it } from "vite-plus/test";

import type { PersonalActivityRecord } from "./personalApiClient";
import {
  collapseSilentHeartbeats,
  formatDurationMs,
  formatRelativeTimeCompact,
  formatTokenCount,
  parseActivityContext,
  parseActivityRefs,
  safeParseJson,
} from "./personalActivity.logic";

function makeActivity(overrides: Partial<PersonalActivityRecord> = {}): PersonalActivityRecord {
  return {
    id: 1,
    createdAt: "2026-04-20T10:00:00.000Z",
    kind: "heartbeat",
    outcome: "noop",
    title: "Silent heartbeat",
    summary: "No new items or due tasks.",
    reason: "Inbox unchanged and no tasks due.",
    scope: "global",
    contextJson: null,
    refsJson: null,
    model: null,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 12,
    error: null,
    ...overrides,
  };
}

describe("collapseSilentHeartbeats", () => {
  it("groups consecutive heartbeat noop entries and keeps time bounds accurate", () => {
    const items: PersonalActivityRecord[] = [
      makeActivity({ id: 5, createdAt: "2026-04-20T10:20:00.000Z" }),
      makeActivity({ id: 4, createdAt: "2026-04-20T10:15:00.000Z" }),
      makeActivity({ id: 3, createdAt: "2026-04-20T10:10:00.000Z" }),
    ];

    const entries = collapseSilentHeartbeats(items, true);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "noop_group",
      id: "noop-group-5-3",
      count: 3,
      newestAt: "2026-04-20T10:20:00.000Z",
      oldestAt: "2026-04-20T10:10:00.000Z",
      totalTokens: 0,
    });
    if (entries[0]?.kind === "noop_group") {
      expect(entries[0].items.map((item) => item.id)).toEqual([5, 4, 3]);
    }
  });

  it("separates non-consecutive silent heartbeat runs around acted, error, and reflection items", () => {
    const items: PersonalActivityRecord[] = [
      makeActivity({ id: 10, createdAt: "2026-04-20T11:00:00.000Z" }),
      makeActivity({ id: 9, createdAt: "2026-04-20T10:55:00.000Z" }),
      makeActivity({
        id: 8,
        createdAt: "2026-04-20T10:50:00.000Z",
        kind: "heartbeat",
        outcome: "acted",
        title: "Triaged 2 inbox items",
      }),
      makeActivity({
        id: 7,
        createdAt: "2026-04-20T10:45:00.000Z",
        kind: "reflection",
        outcome: "noop",
        title: "Incremental reflection skipped",
      }),
      makeActivity({
        id: 6,
        createdAt: "2026-04-20T10:40:00.000Z",
        kind: "heartbeat",
        outcome: "error",
        title: "Heartbeat failed",
        error: "timeout",
      }),
      makeActivity({ id: 5, createdAt: "2026-04-20T10:35:00.000Z" }),
    ];

    const entries = collapseSilentHeartbeats(items, true);
    expect(entries.map((entry) => entry.kind)).toEqual([
      "noop_group",
      "item",
      "item",
      "item",
      "noop_group",
    ]);
    expect(entries[0]).toMatchObject({ kind: "noop_group", count: 2 });
    expect(entries[1]).toMatchObject({ kind: "item", item: { id: 8 } });
    expect(entries[2]).toMatchObject({ kind: "item", item: { id: 7 } });
    expect(entries[3]).toMatchObject({ kind: "item", item: { id: 6 } });
    expect(entries[4]).toMatchObject({ kind: "noop_group", count: 1 });
  });

  it("returns every item unwrapped when collapse is disabled", () => {
    const items: PersonalActivityRecord[] = [makeActivity({ id: 2 }), makeActivity({ id: 1 })];

    const entries = collapseSilentHeartbeats(items, false);
    expect(entries).toEqual([
      { kind: "item", item: items[0] },
      { kind: "item", item: items[1] },
    ]);
  });
});

describe("safe JSON & refs parsing", () => {
  it("handles null, empty, and malformed JSON safely", () => {
    expect(safeParseJson(null)).toBeNull();
    expect(safeParseJson(undefined)).toBeNull();
    expect(safeParseJson("   ")).toBeNull();
    expect(safeParseJson("{bad json")).toBeNull();
    expect(parseActivityContext("{not-json")).toBeNull();
    expect(parseActivityRefs("{not-json")).toBeNull();
    expect(parseActivityRefs("[]")).toBeNull();
    expect(parseActivityRefs("{}")).toBeNull();
  });

  it("parses valid context JSON and extracts typed refs fields", () => {
    expect(parseActivityContext('{"inboxDelta":3,"dueTasks":1}')).toEqual({
      inboxDelta: 3,
      dueTasks: 1,
    });
    expect(
      parseActivityRefs(
        JSON.stringify({
          taskId: "task-123",
          threadId: "thread-abc",
          inboxItemIds: [11, "ignored", 22],
          detailPath: "/tmp/brief.md",
          heartbeatRunId: 42,
        }),
      ),
    ).toEqual({
      taskId: "task-123",
      threadId: "thread-abc",
      inboxItemIds: [11, 22],
      detailPath: "/tmp/brief.md",
      heartbeatRunId: 42,
    });
  });
});

describe("formatting helpers", () => {
  it("formats durations cleanly", () => {
    expect(formatDurationMs(0)).toBe("0ms");
    expect(formatDurationMs(420)).toBe("420ms");
    expect(formatDurationMs(1_500)).toBe("1.5s");
    expect(formatDurationMs(12_400)).toBe("12s");
    expect(formatDurationMs(125_000)).toBe("2m 5s");
    expect(formatDurationMs(300_000)).toBe("5m");
  });

  it("formats token counts cleanly", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(1_250)).toBe("1.3k");
    expect(formatTokenCount(2_000)).toBe("2k");
    expect(formatTokenCount(1_500_000)).toBe("1.5M");
  });

  it("formats compact relative timestamps", () => {
    const now = Date.parse("2026-04-20T12:00:00.000Z");
    expect(formatRelativeTimeCompact(null, now)).toBe("");
    expect(formatRelativeTimeCompact("invalid", now)).toBe("");
    expect(formatRelativeTimeCompact("2026-04-20T11:59:30.000Z", now)).toBe("just now");
    expect(formatRelativeTimeCompact("2026-04-20T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelativeTimeCompact("2026-04-20T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeTimeCompact("2026-04-18T12:00:00.000Z", now)).toBe("2d ago");
  });
});
