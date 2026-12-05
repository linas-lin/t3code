import type { PersonalActivityRecord, PersonalActivityRefs } from "./personalApiClient";

export interface PersonalActivityNoopGroupEntry {
  readonly kind: "noop_group";
  readonly id: string;
  readonly count: number;
  readonly newestAt: string;
  readonly oldestAt: string;
  readonly totalTokens: number;
  readonly items: ReadonlyArray<PersonalActivityRecord>;
}

export interface PersonalActivitySingleEntry {
  readonly kind: "item";
  readonly item: PersonalActivityRecord;
}

export type PersonalActivityDisplayEntry =
  | PersonalActivitySingleEntry
  | PersonalActivityNoopGroupEntry;

function isSilentHeartbeatActivity(item: PersonalActivityRecord): boolean {
  return item.kind === "heartbeat" && item.outcome === "noop";
}

function resolveTimeBounds(items: ReadonlyArray<PersonalActivityRecord>): {
  readonly newestAt: string;
  readonly oldestAt: string;
} {
  const first = items[0]!;
  let newestAt = first.createdAt;
  let oldestAt = first.createdAt;
  let newestMs = Date.parse(newestAt);
  let oldestMs = newestMs;

  for (let index = 1; index < items.length; index += 1) {
    const candidate = items[index]!;
    const ms = Date.parse(candidate.createdAt);
    if (Number.isNaN(ms)) {
      continue;
    }
    if (Number.isNaN(newestMs) || ms > newestMs) {
      newestMs = ms;
      newestAt = candidate.createdAt;
    }
    if (Number.isNaN(oldestMs) || ms < oldestMs) {
      oldestMs = ms;
      oldestAt = candidate.createdAt;
    }
  }

  return { newestAt, oldestAt };
}

export function collapseSilentHeartbeats(
  items: ReadonlyArray<PersonalActivityRecord>,
  collapseEnabled: boolean,
): ReadonlyArray<PersonalActivityDisplayEntry> {
  if (!collapseEnabled) {
    return items.map((item) => ({ kind: "item", item }));
  }

  const entries: PersonalActivityDisplayEntry[] = [];
  let pendingNoops: PersonalActivityRecord[] = [];

  const flushNoops = () => {
    if (pendingNoops.length === 0) {
      return;
    }
    const first = pendingNoops[0]!;
    const last = pendingNoops[pendingNoops.length - 1]!;
    const { newestAt, oldestAt } = resolveTimeBounds(pendingNoops);
    const totalTokens = pendingNoops.reduce(
      (sum, record) => sum + Math.max(0, record.inputTokens) + Math.max(0, record.outputTokens),
      0,
    );
    entries.push({
      kind: "noop_group",
      id: `noop-group-${first.id}-${last.id}`,
      count: pendingNoops.length,
      newestAt,
      oldestAt,
      totalTokens,
      items: pendingNoops,
    });
    pendingNoops = [];
  };

  for (const item of items) {
    if (isSilentHeartbeatActivity(item)) {
      pendingNoops.push(item);
    } else {
      flushNoops();
      entries.push({ kind: "item", item });
    }
  }
  flushNoops();

  return entries;
}

export function safeParseJson(raw: string | null | undefined): unknown | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

export function parseActivityContext(raw: string | null | undefined): unknown | null {
  return safeParseJson(raw);
}

export function parseActivityRefs(raw: string | null | undefined): PersonalActivityRefs | null {
  const parsed = safeParseJson(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const taskId =
    typeof record.taskId === "string" && record.taskId.trim().length > 0
      ? record.taskId.trim()
      : undefined;
  const threadId =
    typeof record.threadId === "string" && record.threadId.trim().length > 0
      ? record.threadId.trim()
      : undefined;
  const detailPath =
    typeof record.detailPath === "string" && record.detailPath.trim().length > 0
      ? record.detailPath.trim()
      : undefined;
  const heartbeatRunId =
    typeof record.heartbeatRunId === "number" && Number.isFinite(record.heartbeatRunId)
      ? record.heartbeatRunId
      : undefined;
  const inboxItemIds = Array.isArray(record.inboxItemIds)
    ? record.inboxItemIds.filter(
        (value): value is number => typeof value === "number" && Number.isFinite(value),
      )
    : undefined;

  if (
    taskId === undefined &&
    threadId === undefined &&
    detailPath === undefined &&
    heartbeatRunId === undefined &&
    (inboxItemIds === undefined || inboxItemIds.length === 0)
  ) {
    return null;
  }

  return {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(detailPath !== undefined ? { detailPath } : {}),
    ...(heartbeatRunId !== undefined ? { heartbeatRunId } : {}),
    ...(inboxItemIds !== undefined && inboxItemIds.length > 0 ? { inboxItemIds } : {}),
  };
}

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "0ms";
  }
  const ms = Math.round(durationMs);
  if (ms < 1_000) {
    return `${ms}ms`;
  }
  if (ms < 60_000) {
    const seconds = ms / 1_000;
    return seconds >= 10 || Number.isInteger(seconds)
      ? `${Math.round(seconds)}s`
      : `${seconds.toFixed(1)}s`;
  }
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "0";
  }
  const value = Math.round(tokens);
  if (value < 1_000) {
    return String(value);
  }
  if (value < 1_000_000) {
    const scaled = value / 1_000;
    const formatted = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1);
    return `${formatted.replace(/\.0$/, "")}k`;
  }
  const scaled = value / 1_000_000;
  const formatted = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1);
  return `${formatted.replace(/\.0$/, "")}M`;
}

export function formatRelativeTimeCompact(
  isoDate: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!isoDate) {
    return "";
  }
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) {
    return "";
  }
  const diffMs = Math.max(0, nowMs - parsed);
  const seconds = Math.floor(diffMs / 1_000);
  if (seconds < 60) {
    return "just now";
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
