import { ThreadTag } from "./threadTags.ts";

/**
 * Reserved system tag marking plugin-launched background automation threads
 * (Host Protocol v1 `visibility: "background"`). Clients hide these threads and
 * their children from the main sidebar, search, archive list, and desktop
 * notifications while keeping them directly reachable by URL for inspection.
 */
export const CT_BACKGROUND_THREAD_TAG: ThreadTag = ThreadTag.make("ct:background");

export function isCtBackgroundThread(thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
}): boolean {
  return thread.tags?.includes(CT_BACKGROUND_THREAD_TAG) === true;
}
