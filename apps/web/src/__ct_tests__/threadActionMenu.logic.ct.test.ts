import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "../components/threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems (CT)", () => {
  it("builds group submenu with existing groups, suggested ticket, create, and clear actions", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      threadGroup: {
        currentGroup: "BLUE-123",
        availableGroups: ["BLUE-123", "inbox"],
        suggestedGroup: "BLUE-456",
      },
    });
    const groupItem = items.find((item) => item.id === "group");
    expect(groupItem?.children?.map((child) => child.id)).toEqual([
      "group:set:BLUE-123",
      "group:set:inbox",
      "group:set:BLUE-456",
      "group:new",
      "group:clear",
    ]);
    expect(groupItem?.children?.find((child) => child.id === "group:set:BLUE-123")?.checked).toBe(
      true,
    );

    const readOnlyItems = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      threadGroup: {
        currentGroup: null,
        availableGroups: ["inbox"],
        suggestedGroup: null,
      },
    });
    const readOnlyGroup = readOnlyItems.find((item) => item.id === "group");
    expect(readOnlyGroup?.disabled).toBe(true);
    expect(readOnlyGroup?.children?.every((child) => child.disabled)).toBe(true);
  });
});
