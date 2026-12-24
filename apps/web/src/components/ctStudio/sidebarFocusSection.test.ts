import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  classifySidebarFocusBucket,
  isMirrorRouteRevealInPlace,
  parseNowMinuteMs,
  partitionSidebarFocusThreads,
  readSidebarFocusRecentMinutes,
  readSidebarFocusTopEnabled,
  shouldClearMirrorRouteRevealIntent,
  sliceSidebarFocusVisibleThreads,
  writeSidebarFocusRecentMinutes,
  writeSidebarFocusTopEnabled,
} from "./sidebarFocusSection";
import { resolveSidebarRouteReveal, type SidebarRouteReveal } from "../sidebar/routeReveal";

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: `Thread ${id}`,
    modelSelection: { provider: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-11-26T08:00:00.000Z",
    updatedAt: "2026-11-26T08:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    settledAt: null,
    unsettledAt: null,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    lastVisitedAt: "2026-11-26T08:00:00.000Z",
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    hasActionableProposedPlan: false,
    blockedOnThreadWait: false,
    providerInstanceId: null,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("sidebarFocusSection", () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults sidebar focus top preference to disabled and persists toggles", () => {
    expect(readSidebarFocusTopEnabled()).toBe(false);
    writeSidebarFocusTopEnabled(true);
    expect(readSidebarFocusTopEnabled()).toBe(true);
    writeSidebarFocusTopEnabled(false);
    expect(readSidebarFocusTopEnabled()).toBe(false);
  });

  it("defaults recent threads window to 60 min and persists valid options", () => {
    expect(readSidebarFocusRecentMinutes()).toBe(60);
    writeSidebarFocusRecentMinutes(0);
    expect(readSidebarFocusRecentMinutes()).toBe(0);
    writeSidebarFocusRecentMinutes(30);
    expect(readSidebarFocusRecentMinutes()).toBe(30);
    writeSidebarFocusRecentMinutes(120);
    expect(readSidebarFocusRecentMinutes()).toBe(120);
    storage.set("t3code:ct-studio:sidebar-focus-recent-minutes", "999");
    expect(readSidebarFocusRecentMinutes()).toBe(60);
  });

  it("parses 16-character UTC minuteTick strings as UTC timestamps", () => {
    expect(parseNowMinuteMs("2026-11-26T09:00")).toBe(Date.parse("2026-11-26T09:00:00.000Z"));
    expect(parseNowMinuteMs("2026-11-26T09:00:30.000Z")).toBe(
      Date.parse("2026-11-26T09:00:30.000Z"),
    );
  });

  it("classifies attention (including actionable plans), unread, draft, working, and recent threads", () => {
    const nowMs = Date.parse("2026-11-26T09:00:00.000Z");
    const approval = makeThread("approval", { hasPendingApprovals: true });
    const input = makeThread("input", { hasPendingUserInput: true });
    const actionablePlan = makeThread("plan-ready", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
    });
    const nonPlanProposed = makeThread("non-plan", {
      interactionMode: "default",
      hasActionableProposedPlan: true,
    });
    const runningPlan = makeThread("plan-running", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      runtime: {
        status: "running",
        activeRunId: "r-plan",
        updatedAt: "2026-11-26T08:59:00.000Z",
      } as any,
    });
    const failedUnread = makeThread("failed-unread", {
      lastVisitedAt: "2026-11-26T08:00:00.000Z",
      runtime: {
        status: "failed",
        activeRunId: null,
        updatedAt: "2026-11-26T08:05:00.000Z",
      } as any,
      latestRun: {
        runId: "r1",
        status: "failed",
        requestedAt: "2026-11-26T08:04:00.000Z",
        completedAt: "2026-11-26T08:05:00.000Z",
      } as any,
    });
    const failedReadOld = makeThread("failed-read-old", {
      lastVisitedAt: "2026-11-26T08:10:00.000Z",
      runtime: {
        status: "failed",
        activeRunId: null,
        updatedAt: "2026-11-26T07:05:00.000Z",
      } as any,
      latestRun: {
        runId: "r2",
        status: "failed",
        requestedAt: "2026-11-26T07:04:00.000Z",
        completedAt: "2026-11-26T07:05:00.000Z",
      } as any,
    });
    const unread = makeThread("unread", {
      lastVisitedAt: "2026-11-26T08:00:00.000Z",
      latestRun: {
        runId: "r3",
        status: "completed",
        requestedAt: "2026-11-26T08:01:00.000Z",
        completedAt: "2026-11-26T08:03:00.000Z",
      } as any,
    });
    const interruptedOld = makeThread("interrupted-old", {
      lastVisitedAt: "2026-11-26T07:00:00.000Z",
      latestRun: {
        runId: "r4",
        status: "interrupted",
        requestedAt: "2026-11-26T07:01:00.000Z",
        completedAt: "2026-11-26T07:03:00.000Z",
      } as any,
    });
    const working = makeThread("working", {
      runtime: {
        status: "running",
        activeRunId: "r5",
        updatedAt: "2026-11-26T08:06:00.000Z",
      } as any,
    });
    const recentCompleted = makeThread("recent-completed", {
      lastVisitedAt: "2026-11-26T08:50:00.000Z",
      latestRun: {
        runId: "r6",
        status: "completed",
        requestedAt: "2026-11-26T08:30:00.000Z",
        completedAt: "2026-11-26T08:40:00.000Z",
      } as any,
    });
    const staleVisitedOnly = makeThread("stale-visited-only", {
      lastVisitedAt: "2026-11-26T08:59:00.000Z",
      latestRun: {
        runId: "r7",
        status: "completed",
        requestedAt: "2026-11-26T07:00:00.000Z",
        completedAt: "2026-11-26T07:10:00.000Z",
      } as any,
    });
    const draftThread = makeThread("draft-thread", {
      lastVisitedAt: "2026-11-26T07:10:00.000Z",
    });

    const opts = { nowMs, recentWindowMinutes: 60 as const };
    expect(classifySidebarFocusBucket(approval, opts)).toBe("attention");
    expect(classifySidebarFocusBucket(input, opts)).toBe("attention");
    expect(classifySidebarFocusBucket(actionablePlan, opts)).toBe("attention");
    expect(classifySidebarFocusBucket(nonPlanProposed, opts)).toBeNull();
    expect(classifySidebarFocusBucket(runningPlan, opts)).toBe("working");
    expect(classifySidebarFocusBucket(failedUnread, opts)).toBe("attention");
    expect(classifySidebarFocusBucket(failedReadOld, opts)).toBeNull();
    expect(classifySidebarFocusBucket(unread, opts)).toBe("unread");
    expect(classifySidebarFocusBucket(interruptedOld, opts)).toBeNull();
    expect(classifySidebarFocusBucket(working, opts)).toBe("working");
    expect(classifySidebarFocusBucket(recentCompleted, opts)).toBe("recent");
    expect(
      classifySidebarFocusBucket(recentCompleted, { nowMs, recentWindowMinutes: 0 }),
    ).toBeNull();
    expect(classifySidebarFocusBucket(staleVisitedOnly, opts)).toBeNull();
    expect(classifySidebarFocusBucket(draftThread, { ...opts, hasUnsentDraft: true })).toBe(
      "draft",
    );
  });

  it("mirrors focus threads in attention > unread > draft > working > recent order and excludes active-route draft", () => {
    const nowMs = Date.parse("2026-11-26T09:00:00.000Z");
    const workingOlder = makeThread("working-older", {
      updatedAt: "2026-11-26T08:01:00.000Z",
      runtime: {
        status: "running",
        activeRunId: "r1",
        updatedAt: "2026-11-26T08:01:00.000Z",
      } as any,
    });
    const workingNewer = makeThread("working-newer", {
      pinnedAt: "2026-11-26T07:00:00.000Z",
      updatedAt: "2026-11-26T08:09:00.000Z",
      runtime: {
        status: "running",
        activeRunId: "r2",
        updatedAt: "2026-11-26T08:09:00.000Z",
      } as any,
    });
    const unread = makeThread("unread", {
      lastVisitedAt: "2026-11-26T08:00:00.000Z",
      latestRun: {
        runId: "r3",
        status: "completed",
        requestedAt: "2026-11-26T08:02:00.000Z",
        completedAt: "2026-11-26T08:04:00.000Z",
      } as any,
    });
    const attention = makeThread("attention", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      updatedAt: "2026-11-26T08:02:00.000Z",
    });
    const draftNavigatedAway = makeThread("draft-away", {
      updatedAt: "2026-11-26T07:30:00.000Z",
    });
    const draftCurrentRoute = makeThread("draft-current", {
      updatedAt: "2026-11-26T07:40:00.000Z",
    });
    const recentThread = makeThread("recent-1", {
      lastVisitedAt: "2026-11-26T08:55:00.000Z",
      latestRun: {
        runId: "r-recent",
        status: "completed",
        requestedAt: "2026-11-26T08:40:00.000Z",
        completedAt: "2026-11-26T08:50:00.000Z",
      } as any,
    });
    const pinnedIdle = makeThread("pinned-idle", {
      pinnedAt: "2026-11-26T07:00:00.000Z",
    });
    const activeIdle = makeThread("active-idle");

    const pinnedThreads = [workingNewer, pinnedIdle];
    const activeThreads = [
      workingOlder,
      activeIdle,
      unread,
      attention,
      draftNavigatedAway,
      draftCurrentRoute,
      recentThread,
    ];

    const result = partitionSidebarFocusThreads({
      enabled: true,
      pinnedThreads,
      activeThreads,
      localLastVisitedAtById: {},
      unsentDraftThreadKeys: new Set(["env-1:draft-away", "env-1:draft-current"]),
      routeRowThreadKey: "env-1:draft-current",
      nowMs,
      recentWindowMinutes: 60,
    });

    expect(result.focusThreads.map((t) => t.id)).toEqual([
      "attention",
      "unread",
      "draft-away",
      "working-newer",
      "working-older",
      "recent-1",
    ]);
    expect(result.remainingPinnedThreads).toBe(pinnedThreads);
    expect(result.remainingActiveThreads).toBe(activeThreads);
  });

  it("caps recent threads to 5 before expanding while preserving non-recent and active-route recent threads", () => {
    const nowMs = Date.parse("2026-11-26T09:00:00.000Z");
    const working = makeThread("working-1", {
      runtime: {
        status: "running",
        activeRunId: "r-w",
        updatedAt: "2026-11-26T08:59:00.000Z",
      } as any,
    });
    const recentThreads = Array.from({ length: 7 }, (_, index) => {
      const minute = String(55 - index).padStart(2, "0");
      return makeThread(`recent-${index + 1}`, {
        lastVisitedAt: `2026-11-26T08:59:00.000Z`,
        latestRun: {
          runId: `r-${index}`,
          status: "completed",
          requestedAt: `2026-11-26T08:${minute}:00.000Z`,
          completedAt: `2026-11-26T08:${minute}:00.000Z`,
        } as any,
      });
    });

    const partitioned = partitionSidebarFocusThreads({
      enabled: true,
      pinnedThreads: [],
      activeThreads: [working, ...recentThreads],
      localLastVisitedAtById: {},
      nowMs,
      recentWindowMinutes: 60,
    });

    const collapsed = sliceSidebarFocusVisibleThreads({
      focusThreads: partitioned.focusThreads,
      bucketByKey: partitioned.effectiveBucketByKey,
      expandedAll: false,
      routeRowThreadKey: null,
    });
    expect(collapsed.visibleThreads.map((t) => t.id)).toEqual([
      "working-1",
      "recent-1",
      "recent-2",
      "recent-3",
      "recent-4",
      "recent-5",
    ]);
    expect(collapsed.hiddenRecentCount).toBe(2);
    expect(collapsed.canShowLess).toBe(false);

    const collapsedWithActiveRoute = sliceSidebarFocusVisibleThreads({
      focusThreads: partitioned.focusThreads,
      bucketByKey: partitioned.effectiveBucketByKey,
      expandedAll: false,
      routeRowThreadKey: "env-1:recent-7",
    });
    expect(collapsedWithActiveRoute.visibleThreads.map((t) => t.id)).toEqual([
      "working-1",
      "recent-1",
      "recent-2",
      "recent-3",
      "recent-4",
      "recent-5",
      "recent-7",
    ]);
    expect(collapsedWithActiveRoute.hiddenRecentCount).toBe(1);

    const expanded = sliceSidebarFocusVisibleThreads({
      focusThreads: partitioned.focusThreads,
      bucketByKey: partitioned.effectiveBucketByKey,
      expandedAll: true,
      routeRowThreadKey: null,
    });
    expect(expanded.visibleThreads.map((t) => t.id)).toEqual([
      "working-1",
      "recent-1",
      "recent-2",
      "recent-3",
      "recent-4",
      "recent-5",
      "recent-6",
      "recent-7",
    ]);
    expect(expanded.hiddenRecentCount).toBe(0);
    expect(expanded.canShowLess).toBe(true);
  });

  it("deduplicates mirrored focus threads if the same thread appears in both pinned and active", () => {
    const sharedWorking = makeThread("shared-working", {
      runtime: {
        status: "running",
        activeRunId: "r1",
        updatedAt: "2026-11-26T08:06:00.000Z",
      } as any,
    });

    const result = partitionSidebarFocusThreads({
      enabled: true,
      pinnedThreads: [sharedWorking],
      activeThreads: [sharedWorking],
      localLastVisitedAtById: {},
    });

    expect(result.focusThreads.map((t) => t.id)).toEqual(["shared-working"]);
  });

  it("keeps a sticky viewed thread in the focus mirror after it becomes read without removing it from active", () => {
    const justRead = makeThread("just-read", {
      lastVisitedAt: "2026-11-26T08:10:00.000Z",
      latestRun: {
        runId: "r1",
        status: "completed",
        requestedAt: "2026-11-26T08:01:00.000Z",
        completedAt: "2026-11-26T08:05:00.000Z",
      } as any,
    });
    const otherIdle = makeThread("other-idle");
    const activeThreads = [justRead, otherIdle];

    const anchored = partitionSidebarFocusThreads({
      enabled: true,
      pinnedThreads: [],
      activeThreads,
      localLastVisitedAtById: {},
      stickyFocus: { key: "env-1:just-read", bucket: "unread" },
    });
    expect(anchored.focusThreads.map((t) => t.id)).toEqual(["just-read"]);
    expect(anchored.remainingActiveThreads).toBe(activeThreads);
    expect(anchored.remainingActiveThreads.map((t) => t.id)).toEqual(["just-read", "other-idle"]);

    const released = partitionSidebarFocusThreads({
      enabled: true,
      pinnedThreads: [],
      activeThreads,
      localLastVisitedAtById: {},
      stickyFocus: null,
    });
    expect(released.focusThreads).toEqual([]);
    expect(released.remainingActiveThreads).toBe(activeThreads);
    expect(released.remainingActiveThreads.map((t) => t.id)).toEqual(["just-read", "other-idle"]);
  });

  it("returns original lists untouched when disabled", () => {
    const working = makeThread("working", {
      runtime: {
        status: "running",
        activeRunId: "r1",
        updatedAt: "2026-11-26T08:01:00.000Z",
      } as any,
    });
    const pinned = makeThread("pinned", { pinnedAt: "2026-11-26T07:00:00.000Z" });
    const pinnedThreads = [pinned];
    const activeThreads = [working];

    const result = partitionSidebarFocusThreads({
      enabled: false,
      pinnedThreads,
      activeThreads,
      localLastVisitedAtById: {},
    });
    expect(result.focusThreads).toEqual([]);
    expect(result.remainingPinnedThreads).toBe(pinnedThreads);
    expect(result.remainingActiveThreads).toBe(activeThreads);
    expect(result.remainingPinnedThreads.map((t) => t.id)).toEqual(["pinned"]);
    expect(result.remainingActiveThreads.map((t) => t.id)).toEqual(["working"]);
  });

  it("marks only the clicked focus-mirror target as in-place and clears once route leaves origin", () => {
    const intent = { fromKey: "env-1:thread-a", targetKey: "env-1:thread-b" };

    // Before the router commits the navigation, route stays on origin.
    expect(isMirrorRouteRevealInPlace(intent, "env-1:thread-a")).toBe(false);
    expect(shouldClearMirrorRouteRevealIntent(intent, "env-1:thread-a")).toBe(false);

    // Once the route lands on the mirror target, reveal stays in place and clears the intent.
    expect(isMirrorRouteRevealInPlace(intent, "env-1:thread-b")).toBe(true);
    expect(shouldClearMirrorRouteRevealIntent(intent, "env-1:thread-b")).toBe(true);

    // Navigating elsewhere never suppresses reveal for the unrelated target and still clears intent.
    expect(isMirrorRouteRevealInPlace(intent, "env-1:thread-c")).toBe(false);
    expect(shouldClearMirrorRouteRevealIntent(intent, "env-1:thread-c")).toBe(true);

    // Works when navigating from a non-thread route (fromKey: null).
    const fromNullIntent = { fromKey: null, targetKey: "env-1:thread-b" };
    expect(isMirrorRouteRevealInPlace(fromNullIntent, null)).toBe(false);
    expect(shouldClearMirrorRouteRevealIntent(fromNullIntent, null)).toBe(false);
    expect(isMirrorRouteRevealInPlace(fromNullIntent, "env-1:thread-b")).toBe(true);
    expect(shouldClearMirrorRouteRevealIntent(fromNullIntent, "env-1:thread-b")).toBe(true);

    expect(isMirrorRouteRevealInPlace(null, "env-1:thread-b")).toBe(false);
    expect(shouldClearMirrorRouteRevealIntent(null, "env-1:thread-b")).toBe(false);
  });

  it("propagates in-place reveal to SidebarRouteReveal for focus-mirror clicks and restores normal reveal afterwards", () => {
    const reveal: SidebarRouteReveal = { observedKey: "env-1:thread-a", pendingKey: null };
    const threadB = makeThread("thread-b");
    const intent = { fromKey: "env-1:thread-a", targetKey: "env-1:thread-b" };

    // Clicking a mirror row lands on thread-b with pendingInPlace=true so the lower row won't scrollIntoView.
    resolveSidebarRouteReveal({
      reveal,
      routeKey: "env-1:thread-b",
      routeKeyInPlace: isMirrorRouteRevealInPlace(intent, "env-1:thread-b"),
      isSearching: false,
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      findThread: (key) => (key === "env-1:thread-b" ? threadB : undefined),
    });
    expect(reveal.pendingKey).toBe("env-1:thread-b");
    expect(reveal.pendingInPlace).toBe(true);
    expect(shouldClearMirrorRouteRevealIntent(intent, "env-1:thread-b")).toBe(true);

    // After the intent is cleared, external navigation back to thread-a and then thread-b reveals normally.
    reveal.pendingKey = null;
    resolveSidebarRouteReveal({
      reveal,
      routeKey: "env-1:thread-a",
      routeKeyInPlace: isMirrorRouteRevealInPlace(null, "env-1:thread-a"),
      isSearching: false,
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      findThread: () => undefined,
    });
    expect(reveal.pendingKey).toBe("env-1:thread-a");
    expect(reveal.pendingInPlace).toBe(false);

    reveal.pendingKey = null;
    resolveSidebarRouteReveal({
      reveal,
      routeKey: "env-1:thread-b",
      routeKeyInPlace: isMirrorRouteRevealInPlace(null, "env-1:thread-b"),
      isSearching: false,
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      findThread: (key) => (key === "env-1:thread-b" ? threadB : undefined),
    });
    expect(reveal.pendingKey).toBe("env-1:thread-b");
    expect(reveal.pendingInPlace).toBe(false);
  });
});
