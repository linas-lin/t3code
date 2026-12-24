import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

const LEGACY_THREAD_GROUP_TAG_PREFIX = "group:";
const MAX_THREAD_GROUP_NAME_LENGTH = 80;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const MASK_64_BIT = 0xffffffffffffffffn;

function truncateUtf16Safe(input: string, maxLength: number): string {
  if (input.length <= maxLength) {
    return input;
  }
  let end = maxLength;
  const lastCodeUnit = input.charCodeAt(end - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, end).trimEnd();
}

export function normalizeCtThreadGroupName(raw: string): string | null {
  let cleaned = raw.replace(CONTROL_CHARS_RE, " ").trim();
  if (cleaned.toLowerCase().startsWith(LEGACY_THREAD_GROUP_TAG_PREFIX)) {
    cleaned = cleaned.slice(LEGACY_THREAD_GROUP_TAG_PREFIX.length).trim();
  }
  if (cleaned.length === 0) {
    return null;
  }
  const truncated = truncateUtf16Safe(cleaned, MAX_THREAD_GROUP_NAME_LENGTH);
  return truncated.length > 0 ? truncated : null;
}

export function deterministicCtThreadGroupId(normalizedName: string): string {
  const bytes = new TextEncoder().encode(normalizedName.toLowerCase());
  let hash = FNV1A_64_OFFSET_BASIS;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV1A_64_PRIME) & MASK_64_BIT;
  }
  return `ct-group-${hash.toString(16).padStart(16, "0")}`;
}

export function resolveNativeThreadGroup(
  rawName: string,
  existingThreads: ReadonlyArray<Pick<EnvironmentThreadShell, "archivedAt" | "group">>,
): ThreadGroup | null {
  const name = normalizeCtThreadGroupName(rawName);
  if (name === null) {
    return null;
  }
  const lowerName = name.toLowerCase();
  const deterministicId = deterministicCtThreadGroupId(name);
  let idMatch: ThreadGroup | null = null;
  for (const thread of existingThreads) {
    if (thread.archivedAt !== null || !thread.group) {
      continue;
    }
    if (thread.group.name.trim().toLowerCase() === lowerName) {
      return { id: thread.group.id, name: thread.group.name };
    }
    if (idMatch === null && thread.group.id === deterministicId) {
      idMatch = { id: thread.group.id, name: thread.group.name };
    }
  }
  return idMatch ?? { id: deterministicId, name };
}

export interface ProjectFolderThreadGroupBucket {
  readonly group: ThreadGroup;
  readonly threads: readonly EnvironmentThreadShell[];
}

export interface ProjectFolderThreadPartition {
  readonly groups: readonly ProjectFolderThreadGroupBucket[];
  readonly ungrouped: readonly EnvironmentThreadShell[];
}

export function hasProjectFolderGroupedThreads(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "group">>,
): boolean {
  return threads.some((thread) => thread.group != null);
}

export function partitionProjectFolderThreads(
  threads: readonly EnvironmentThreadShell[],
): ProjectFolderThreadPartition {
  const buckets = new Map<string, { group: ThreadGroup; threads: EnvironmentThreadShell[] }>();
  const ungrouped: EnvironmentThreadShell[] = [];

  for (const thread of threads) {
    const group = thread.group;
    if (!group) {
      ungrouped.push(thread);
      continue;
    }
    const existing = buckets.get(group.id);
    if (existing) {
      existing.threads.push(thread);
    } else {
      buckets.set(group.id, { group, threads: [thread] });
    }
  }

  return {
    groups: [...buckets.values()],
    ungrouped,
  };
}
