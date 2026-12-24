import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isCtBackgroundThread } from "@t3tools/contracts/ctBackgroundThread";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

import { threadKey } from "./entities.ts";
import { NO_HIDDEN_THREADS, visibilityParentKey } from "./threadTagFilter.ts";

type BackgroundFilterableThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "tags" | "delegatedFrom"
>;

export interface BackgroundFilteredEnvironment {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<BackgroundFilterableThread>;
}

/**
 * Keys of CT background automation threads (`ct:background`), plus any loaded
 * subagent, side-chat, or delegated children whose parent is a background thread.
 *
 * Unlike user privacy tag filtering (`hiddenThreadKeys`), this never hides
 * unrelated threads whose parent happens to be unloaded.
 */
export function ctBackgroundThreadKeys(
  environments: ReadonlyArray<BackgroundFilteredEnvironment>,
  alreadyBackground: ReadonlySet<string> = NO_HIDDEN_THREADS,
): ReadonlySet<string> {
  let hasExplicitBackground = alreadyBackground.size > 0;
  if (!hasExplicitBackground) {
    outer: for (const environment of environments) {
      for (const thread of environment.threads) {
        if (isCtBackgroundThread(thread)) {
          hasExplicitBackground = true;
          break outer;
        }
      }
    }
  }
  if (!hasExplicitBackground) return NO_HIDDEN_THREADS;

  const byKey = new Map<
    string,
    { thread: BackgroundFilterableThread; environmentId: EnvironmentId }
  >();
  for (const environment of environments) {
    for (const thread of environment.threads) {
      byKey.set(threadKey({ environmentId: environment.environmentId, threadId: thread.id }), {
        thread,
        environmentId: environment.environmentId,
      });
    }
  }

  const backgroundByKey = new Map<string, boolean>();
  const isBackground = (key: string): boolean => {
    if (alreadyBackground.has(key)) return true;
    const known = backgroundByKey.get(key);
    if (known !== undefined) return known;
    const entry = byKey.get(key);
    if (entry === undefined) return false;
    if (isCtBackgroundThread(entry.thread)) {
      backgroundByKey.set(key, true);
      return true;
    }
    const parentKey = visibilityParentKey(entry.environmentId, entry.thread);
    if (parentKey === null || (!byKey.has(parentKey) && !alreadyBackground.has(parentKey))) {
      backgroundByKey.set(key, false);
      return false;
    }
    // Seed before following the parent so a malformed cycle resolves to visible.
    backgroundByKey.set(key, false);
    const parentIsBackground = isBackground(parentKey);
    backgroundByKey.set(key, parentIsBackground);
    return parentIsBackground;
  };

  const result = new Set<string>();
  for (const key of byKey.keys()) {
    if (isBackground(key)) result.add(key);
  }
  return result.size === 0 ? NO_HIDDEN_THREADS : result;
}
