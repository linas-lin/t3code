import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const PERSONAL_REMINDERS_ROUTE = "/api/personal/reminders";

export type PersonalReminderPriority = "high" | "medium" | "low";

export interface PersonalReminderItem {
  readonly id: string;
  readonly priority: PersonalReminderPriority;
  readonly scope: string;
  readonly reminded: boolean;
  readonly status: "open" | "done" | "dismissed";
  readonly expiresAt: string | null;
  readonly remindAt: string | null;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly summary: string;
}

export interface PersonalRemindersResponse {
  readonly enabled: boolean;
  readonly reminders: ReadonlyArray<PersonalReminderItem>;
}

export type PersonalReminderActionInput =
  | { readonly action: "done" | "dismiss" }
  | {
      readonly action: "snooze";
      readonly snoozeMinutes?: number;
      readonly remindAt?: string;
    };

interface PersonalReminderActionResponse {
  readonly item: PersonalReminderItem;
}

function isSameOriginBrowserPrimary(): boolean {
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !window.location.origin.startsWith("http")
  ) {
    return false;
  }
  return new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
}

async function resolvePersonalRequestAuth(): Promise<{
  readonly credentials: RequestCredentials;
  readonly bearerToken: string | null;
}> {
  if (isSameOriginBrowserPrimary()) {
    return { credentials: "include", bearerToken: null };
  }
  const bearerToken = await readDesktopPrimaryBearerToken();
  return { credentials: "omit", bearerToken };
}

async function requestPersonalJson<T>(
  path: string,
  init: { readonly method?: "GET" | "POST"; readonly body?: unknown } = {},
): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(`${PERSONAL_REMINDERS_ROUTE}${path}`);
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const auth = await resolvePersonalRequestAuth();
  if (auth.bearerToken) {
    headers.Authorization = `Bearer ${auth.bearerToken}`;
  }

  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers,
    credentials: auth.credentials,
    cache: "no-store",
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });

  const payload = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(payload.error || `Personal reminder request failed (${response.status})`);
  }
  return payload;
}

export function fetchDuePersonalReminders(): Promise<PersonalRemindersResponse> {
  return requestPersonalJson<PersonalRemindersResponse>("");
}

export function actOnPersonalReminder(
  id: string,
  input: PersonalReminderActionInput,
): Promise<PersonalReminderActionResponse> {
  return requestPersonalJson<PersonalReminderActionResponse>(`/${encodeURIComponent(id)}`, {
    method: "POST",
    body: input,
  });
}
