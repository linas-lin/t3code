import { minuteTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type MouseEvent as ReactMouseEvent, useState, useSyncExternalStore } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useUiStateStore } from "../../uiStateStore";
import { isSidebarNestedLinkClick, resolveThreadLastVisitedAt } from "../Sidebar.logic";

const SIDEBAR_FOCUS_TOP_STORAGE_KEY = "t3code:ct-studio:sidebar-focus-top";
const SIDEBAR_FOCUS_EXPANDED_STORAGE_KEY = "t3code:ct-studio:sidebar-focus-expanded";
const SIDEBAR_FOCUS_RECENT_MINUTES_STORAGE_KEY = "t3code:ct-studio:sidebar-focus-recent-minutes";

export const SIDEBAR_FOCUS_RECENT_WINDOW_OPTIONS = [0, 30, 60, 120] as const;
export type SidebarFocusRecentWindowMinutes = (typeof SIDEBAR_FOCUS_RECENT_WINDOW_OPTIONS)[number];
export const DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES: SidebarFocusRecentWindowMinutes = 60;
export const SIDEBAR_FOCUS_RECENT_PREVIEW_LIMIT = 5;

export type SidebarFocusBucket = "attention" | "unread" | "draft" | "working" | "recent";

const BUCKET_PRIORITY: Record<SidebarFocusBucket, number> = {
  attention: 0,
  unread: 1,
  draft: 2,
  working: 3,
  recent: 4,
};

const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
const noopSubscribe = () => () => {};
const getUndefinedSnapshot = () => undefined;

const focusTopListeners = new Set<() => void>();
const focusRecentMinutesListeners = new Set<() => void>();

function notifyFocusTopListeners() {
  for (const listener of focusTopListeners) listener();
}

function notifyFocusRecentMinutesListeners() {
  for (const listener of focusRecentMinutesListeners) listener();
}

export function readSidebarFocusTopEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_FOCUS_TOP_STORAGE_KEY);
    if (raw === null) return false;
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

export function writeSidebarFocusTopEnabled(enabled: boolean): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SIDEBAR_FOCUS_TOP_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
  notifyFocusTopListeners();
}

function subscribeFocusTopEnabled(listener: () => void): () => void {
  focusTopListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SIDEBAR_FOCUS_TOP_STORAGE_KEY) {
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    focusTopListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export function useSidebarFocusTopEnabled(): boolean {
  return useSyncExternalStore(subscribeFocusTopEnabled, readSidebarFocusTopEnabled, () => false);
}

function parseRecentWindowMinutes(raw: string | null): SidebarFocusRecentWindowMinutes {
  if (raw === null) return DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES;
  const parsed = Number(raw);
  if (SIDEBAR_FOCUS_RECENT_WINDOW_OPTIONS.includes(parsed as SidebarFocusRecentWindowMinutes)) {
    return parsed as SidebarFocusRecentWindowMinutes;
  }
  return DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES;
}

export function readSidebarFocusRecentMinutes(): SidebarFocusRecentWindowMinutes {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES;
  try {
    return parseRecentWindowMinutes(
      window.localStorage.getItem(SIDEBAR_FOCUS_RECENT_MINUTES_STORAGE_KEY),
    );
  } catch {
    return DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES;
  }
}

export function writeSidebarFocusRecentMinutes(minutes: SidebarFocusRecentWindowMinutes): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SIDEBAR_FOCUS_RECENT_MINUTES_STORAGE_KEY, String(minutes));
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
  notifyFocusRecentMinutesListeners();
}

function subscribeFocusRecentMinutes(listener: () => void): () => void {
  focusRecentMinutesListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SIDEBAR_FOCUS_RECENT_MINUTES_STORAGE_KEY) {
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    focusRecentMinutesListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export function useSidebarFocusRecentMinutes(): SidebarFocusRecentWindowMinutes {
  return useSyncExternalStore(
    subscribeFocusRecentMinutes,
    readSidebarFocusRecentMinutes,
    () => DEFAULT_SIDEBAR_FOCUS_RECENT_MINUTES,
  );
}

function readSidebarFocusExpanded(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_FOCUS_EXPANDED_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

export function useSidebarFocusExpanded(): readonly [boolean, () => void] {
  const [expanded, setExpanded] = useState(readSidebarFocusExpanded);
  const toggle = () => {
    setExpanded((current) => {
      const next = !current;
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(SIDEBAR_FOCUS_EXPANDED_STORAGE_KEY, next ? "true" : "false");
        } catch {
          // Ignore storage failures in restricted contexts.
        }
      }
      return next;
    });
  };
  return [expanded, toggle] as const;
}

function focusBucketForStatus(status: ThreadListStatus): "attention" | "working" | null {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "failed":
    case "limited":
      return "attention";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    case "connecting":
    case "reconnecting":
    case "offline":
    case "ready":
      return null;
  }
}

function hasActionableProposedPlan(thread: EnvironmentThreadShell): boolean {
  return thread.interactionMode === "plan" && thread.hasActionableProposedPlan === true;
}

function recentActivityTimestamp(thread: EnvironmentThreadShell): number | null {
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
  const userMessageAt = toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined);
  const max = Math.max(completedAt ?? 0, userMessageAt ?? 0);
  return max > 0 ? max : null;
}

export function parseNowMinuteMs(nowMinute?: string): number {
  if (nowMinute) {
    // minuteTick emits UTC timestamps truncated to the minute (`YYYY-MM-DDTHH:mm`).
    const normalized = nowMinute.length === 16 ? `${nowMinute}:00.000Z` : nowMinute;
    const parsed = Date.parse(normalized);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

export interface ClassifySidebarFocusOptions {
  readonly localLastVisitedAt?: string | undefined;
  readonly hasUnsentDraft?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly recentWindowMinutes?: number | undefined;
}

export function classifySidebarFocusBucket(
  thread: EnvironmentThreadShell,
  options?: string | ClassifySidebarFocusOptions,
): SidebarFocusBucket | null {
  const resolved: ClassifySidebarFocusOptions =
    typeof options === "string" ? { localLastVisitedAt: options } : (options ?? {});
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    resolved.localLastVisitedAt,
  );
  const threadWithVisit = { ...thread, lastVisitedAt };
  const status = resolveThreadListRowStatus(threadWithVisit);
  const statusBucket = focusBucketForStatus(status);
  if (statusBucket === "attention") return "attention";
  if (statusBucket !== "working" && hasActionableProposedPlan(thread)) return "attention";
  if (statusBucket !== "working" && hasUnseenCompletion(threadWithVisit)) return "unread";
  if (resolved.hasUnsentDraft === true) return "draft";
  if (statusBucket === "working") return "working";

  const recentWindowMinutes = resolved.recentWindowMinutes ?? 0;
  if (recentWindowMinutes > 0 && resolved.nowMs !== undefined) {
    const recentTs = recentActivityTimestamp(thread);
    if (recentTs !== null && resolved.nowMs - recentTs <= recentWindowMinutes * 60_000) {
      return "recent";
    }
  }
  return null;
}

function focusActivityTimestamp(thread: EnvironmentThreadShell): number {
  return Math.max(
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.updatedAt) ?? 0,
    toSortableTimestamp(thread.createdAt) ?? 0,
  );
}

export interface StickySidebarFocus {
  readonly key: string;
  readonly bucket: SidebarFocusBucket;
}

export interface SidebarFocusPartitionResult {
  readonly focusThreads: readonly EnvironmentThreadShell[];
  readonly remainingPinnedThreads: readonly EnvironmentThreadShell[];
  readonly remainingActiveThreads: readonly EnvironmentThreadShell[];
  readonly naturalBucketByKey: ReadonlyMap<string, SidebarFocusBucket>;
  readonly effectiveBucketByKey: ReadonlyMap<string, SidebarFocusBucket>;
}

export function partitionSidebarFocusThreads(input: {
  readonly enabled: boolean;
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly unsentDraftThreadKeys?: ReadonlySet<string> | undefined;
  readonly routeRowThreadKey?: string | null | undefined;
  readonly nowMs?: number | undefined;
  readonly recentWindowMinutes?: number | undefined;
  readonly stickyFocus?: StickySidebarFocus | null | undefined;
}): SidebarFocusPartitionResult {
  const {
    enabled,
    pinnedThreads,
    activeThreads,
    localLastVisitedAtById,
    unsentDraftThreadKeys,
    routeRowThreadKey,
    nowMs,
    recentWindowMinutes,
    stickyFocus,
  } = input;
  const naturalBucketByKey = new Map<string, SidebarFocusBucket>();
  const effectiveBucketByKey = new Map<string, SidebarFocusBucket>();
  if (!enabled) {
    return {
      focusThreads: EMPTY_THREADS,
      remainingPinnedThreads: pinnedThreads,
      remainingActiveThreads: activeThreads,
      naturalBucketByKey,
      effectiveBucketByKey,
    };
  }

  const focusEntries: Array<{
    readonly thread: EnvironmentThreadShell;
    readonly bucket: SidebarFocusBucket;
    readonly timestamp: number;
  }> = [];
  const seenKeys = new Set<string>();

  const collect = (list: readonly EnvironmentThreadShell[]) => {
    for (const thread of list) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      // Only treat a thread's unsent draft as focus-worthy after the user navigates away,
      // so typing inside an idle thread does not jump it into the top section mid-keystroke.
      const hasUnsentDraft =
        unsentDraftThreadKeys !== undefined &&
        unsentDraftThreadKeys.has(key) &&
        key !== routeRowThreadKey;
      const naturalBucket = classifySidebarFocusBucket(thread, {
        localLastVisitedAt: localLastVisitedAtById[key],
        hasUnsentDraft,
        nowMs,
        recentWindowMinutes,
      });
      if (naturalBucket !== null) {
        naturalBucketByKey.set(key, naturalBucket);
      }
      const effectiveBucket =
        naturalBucket ?? (stickyFocus?.key === key ? stickyFocus.bucket : null);
      if (effectiveBucket !== null) {
        effectiveBucketByKey.set(key, effectiveBucket);
        focusEntries.push({
          thread,
          bucket: effectiveBucket,
          timestamp: focusActivityTimestamp(thread),
        });
      }
    }
  };

  collect(pinnedThreads);
  collect(activeThreads);

  focusEntries.sort(
    (left, right) =>
      BUCKET_PRIORITY[left.bucket] - BUCKET_PRIORITY[right.bucket] ||
      right.timestamp - left.timestamp ||
      left.thread.id.localeCompare(right.thread.id) ||
      left.thread.environmentId.localeCompare(right.thread.environmentId),
  );

  return {
    focusThreads: focusEntries.map((entry) => entry.thread),
    remainingPinnedThreads: pinnedThreads,
    remainingActiveThreads: activeThreads,
    naturalBucketByKey,
    effectiveBucketByKey,
  };
}

export interface SidebarFocusVisibleSlice {
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly hiddenRecentCount: number;
  readonly totalRecentCount: number;
  readonly canShowLess: boolean;
}

export function sliceSidebarFocusVisibleThreads(input: {
  readonly focusThreads: readonly EnvironmentThreadShell[];
  readonly bucketByKey: ReadonlyMap<string, SidebarFocusBucket>;
  readonly expandedAll: boolean;
  readonly routeRowThreadKey?: string | null | undefined;
  readonly recentLimit?: number | undefined;
}): SidebarFocusVisibleSlice {
  const {
    focusThreads,
    bucketByKey,
    expandedAll,
    routeRowThreadKey = null,
    recentLimit = SIDEBAR_FOCUS_RECENT_PREVIEW_LIMIT,
  } = input;

  let totalRecentCount = 0;
  for (const thread of focusThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (bucketByKey.get(key) === "recent") totalRecentCount += 1;
  }

  if (expandedAll || totalRecentCount <= recentLimit) {
    return {
      visibleThreads: focusThreads,
      hiddenRecentCount: 0,
      totalRecentCount,
      canShowLess: expandedAll && totalRecentCount > recentLimit,
    };
  }

  const visibleThreads: EnvironmentThreadShell[] = [];
  let shownRecentCount = 0;
  for (const thread of focusThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (bucketByKey.get(key) !== "recent") {
      visibleThreads.push(thread);
      continue;
    }
    if (shownRecentCount < recentLimit || key === routeRowThreadKey) {
      visibleThreads.push(thread);
      shownRecentCount += 1;
    }
  }

  return {
    visibleThreads,
    hiddenRecentCount: Math.max(0, totalRecentCount - shownRecentCount),
    totalRecentCount,
    canShowLess: false,
  };
}

function useUnsentDraftThreadKeys(enabled: boolean): ReadonlySet<string> {
  const serialized = useComposerDraftStore((state) => {
    if (!enabled) return "";
    const keys: string[] = [];
    for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
      if (!composerDraftHasUserContent(draft)) continue;
      const draftSession = state.draftThreadsByThreadKey[key];
      if (draftSession) {
        keys.push(
          scopedThreadKey(scopeThreadRef(draftSession.environmentId, draftSession.threadId)),
        );
      } else {
        keys.push(key);
      }
    }
    if (keys.length === 0) return "";
    keys.sort();
    return keys.join("\n");
  });

  return serialized === "" ? EMPTY_KEY_SET : new Set(serialized.split("\n"));
}

export interface MirrorRouteRevealIntent {
  readonly fromKey: string | null;
  readonly targetKey: string;
}

export function isMirrorRouteRevealInPlace(
  intent: MirrorRouteRevealIntent | null,
  routeRowThreadKey: string | null,
): boolean {
  return intent !== null && routeRowThreadKey !== null && intent.targetKey === routeRowThreadKey;
}

export function shouldClearMirrorRouteRevealIntent(
  intent: MirrorRouteRevealIntent | null,
  routeRowThreadKey: string | null,
): boolean {
  return intent !== null && routeRowThreadKey !== intent.fromKey;
}

export interface MirrorRouteRevealGuard {
  readonly isInPlace: boolean;
  readonly consume: () => void;
  readonly arm: (
    threadRef: ScopedThreadRef,
  ) => { readonly targetKey: string; readonly listedTargetKey: string } | null;
  readonly disarmIfUnlanded: (
    armed: { readonly targetKey: string; readonly listedTargetKey: string } | null,
  ) => void;
}

export function useMirrorRouteRevealGuard(input: {
  readonly routeRowThreadKey: string | null;
  readonly resolveListedThreadKey: (threadRef: ScopedThreadRef) => string;
  readonly readLandedRouteKey: () => string | null;
}): MirrorRouteRevealGuard {
  const [intent, setIntent] = useState<MirrorRouteRevealIntent | null>(null);
  const isInPlace = isMirrorRouteRevealInPlace(intent, input.routeRowThreadKey);

  const consume = () => {
    if (shouldClearMirrorRouteRevealIntent(intent, input.routeRowThreadKey)) {
      setIntent(null);
    }
  };

  const arm = useStableCallback((threadRef: ScopedThreadRef) => {
    const listedTargetKey = input.resolveListedThreadKey(threadRef);
    if (listedTargetKey === input.routeRowThreadKey) return null;
    setIntent({
      fromKey: input.routeRowThreadKey,
      targetKey: listedTargetKey,
    });
    return { targetKey: scopedThreadKey(threadRef), listedTargetKey };
  });

  const disarmIfUnlanded = useStableCallback(
    (armed: { readonly targetKey: string; readonly listedTargetKey: string } | null) => {
      if (armed === null) return;
      const landedKey = input.readLandedRouteKey();
      if (landedKey !== armed.targetKey && landedKey !== armed.listedTargetKey) {
        setIntent((current) => (current?.targetKey === armed.listedTargetKey ? null : current));
      }
    },
  );

  return { isInPlace, consume, arm, disarmIfUnlanded };
}

export function useMirrorThreadHandlers(
  guard: MirrorRouteRevealGuard,
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void,
  onThreadActivate: (threadRef: ScopedThreadRef) => Promise<void> | void,
) {
  const onMirrorThreadClick = useStableCallback(
    (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
      if (
        !isSidebarNestedLinkClick(event.target) &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey
      ) {
        guard.arm(threadRef);
      }
      onThreadClick(event, threadRef);
    },
  );

  const onMirrorThreadActivate = useStableCallback((threadRef: ScopedThreadRef) => {
    const armed = guard.arm(threadRef);
    const navigation = onThreadActivate(threadRef);
    if (armed !== null) {
      void Promise.resolve(navigation).finally(() => guard.disarmIfUnlanded(armed));
    }
    return navigation;
  });

  return { onMirrorThreadClick, onMirrorThreadActivate };
}

/**
 * Mirrors attention/plan/unread/draft/working/recent threads into a top focus section
 * without removing them from their original pinned/active/grouped lists, while keeping
 * the currently viewed thread anchored until the user navigates away so clicking an
 * unread or draft thread does not make it jump out from under the pointer.
 */
export function useSidebarFocusPartition(input: {
  readonly enabled: boolean;
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly routeRowThreadKey: string | null;
  readonly nowMinute?: string | undefined;
}) {
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const unsentDraftThreadKeys = useUnsentDraftThreadKeys(input.enabled);
  const recentWindowMinutes = useSidebarFocusRecentMinutes();
  const [showAllRecent, setShowAllRecent] = useState(false);
  const [stickyState, setStickyState] = useState<{
    readonly routeKey: string | null;
    readonly sticky: StickySidebarFocus | null;
  }>({ routeKey: input.routeRowThreadKey, sticky: null });

  const subscribeTick =
    input.nowMinute === undefined && input.enabled && recentWindowMinutes > 0
      ? minuteTick.subscribe
      : noopSubscribe;
  const getTickSnapshot =
    input.nowMinute === undefined && input.enabled && recentWindowMinutes > 0
      ? minuteTick.getSnapshot
      : getUndefinedSnapshot;
  const liveNowMinute = useSyncExternalStore(subscribeTick, getTickSnapshot, getTickSnapshot);
  const nowMs = parseNowMinuteMs(input.nowMinute ?? liveNowMinute);

  // If the user just navigated into a thread that already had an unsent draft, anchor it
  // in the draft bucket immediately so clicking it in the focus shelf doesn't drop it out.
  const navigatedIntoDraftSticky: StickySidebarFocus | null =
    input.enabled &&
    input.routeRowThreadKey !== null &&
    stickyState.routeKey !== input.routeRowThreadKey &&
    unsentDraftThreadKeys.has(input.routeRowThreadKey)
      ? { key: input.routeRowThreadKey, bucket: "draft" }
      : null;

  const activeSticky =
    navigatedIntoDraftSticky ??
    (input.enabled && stickyState.routeKey === input.routeRowThreadKey ? stickyState.sticky : null);

  const partitioned = partitionSidebarFocusThreads({
    enabled: input.enabled,
    pinnedThreads: input.pinnedThreads,
    activeThreads: input.activeThreads,
    localLastVisitedAtById,
    unsentDraftThreadKeys,
    routeRowThreadKey: input.routeRowThreadKey,
    nowMs,
    recentWindowMinutes,
    stickyFocus: activeSticky,
  });

  const routeNaturalBucket =
    input.enabled && input.routeRowThreadKey !== null
      ? (partitioned.naturalBucketByKey.get(input.routeRowThreadKey) ?? null)
      : null;

  const nextSticky: StickySidebarFocus | null = !input.enabled
    ? null
    : input.routeRowThreadKey === null
      ? null
      : routeNaturalBucket !== null
        ? { key: input.routeRowThreadKey, bucket: routeNaturalBucket }
        : navigatedIntoDraftSticky !== null
          ? navigatedIntoDraftSticky
          : stickyState.routeKey === input.routeRowThreadKey
            ? stickyState.sticky
            : null;

  if (
    stickyState.routeKey !== input.routeRowThreadKey ||
    stickyState.sticky?.key !== nextSticky?.key ||
    stickyState.sticky?.bucket !== nextSticky?.bucket
  ) {
    setStickyState({ routeKey: input.routeRowThreadKey, sticky: nextSticky });
  }

  const sliced = sliceSidebarFocusVisibleThreads({
    focusThreads: partitioned.focusThreads,
    bucketByKey: partitioned.effectiveBucketByKey,
    expandedAll: showAllRecent,
    routeRowThreadKey: input.routeRowThreadKey,
  });

  if (showAllRecent && sliced.totalRecentCount <= SIDEBAR_FOCUS_RECENT_PREVIEW_LIMIT) {
    setShowAllRecent(false);
  }

  return {
    ...partitioned,
    visibleFocusThreads: sliced.visibleThreads,
    hiddenRecentFocusCount: sliced.hiddenRecentCount,
    canShowLessFocusRecent: sliced.canShowLess,
    focusShowAllRecent: showAllRecent && sliced.canShowLess,
    toggleFocusShowAllRecent: () => setShowAllRecent((current) => !current),
  };
}
