import { getLocale, getMessages, mSource, onLocaleChange, type M } from "gt-react";

let activeMessages: M = mSource;

function refreshActiveMessages(): void {
  let locale: string;
  try {
    locale = getLocale();
  } catch {
    return;
  }
  void getMessages()
    .then((resolved) => {
      try {
        if (locale === getLocale()) {
          activeMessages = resolved;
        }
      } catch {
        activeMessages = resolved;
      }
    })
    .catch(() => {
      // Keep the last resolved catalog or mSource on transient chunk failures.
    });
}

try {
  onLocaleChange(() => {
    refreshActiveMessages();
  });
  refreshActiveMessages();
} catch {
  // Unit tests without initializeGT fall back to mSource.
}

export const m: M = ((message, values) => activeMessages(message, values)) as M;
