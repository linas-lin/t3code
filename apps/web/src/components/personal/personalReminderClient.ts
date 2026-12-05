import { requestPersonalApiJson } from "./personalApiClient";

const PERSONAL_REMINDERS_SUBPATH = "/reminders";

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

export function fetchDuePersonalReminders(): Promise<PersonalRemindersResponse> {
  return requestPersonalApiJson<PersonalRemindersResponse>(PERSONAL_REMINDERS_SUBPATH, {
    errorPrefix: "Personal reminder request failed",
  });
}

export function actOnPersonalReminder(
  id: string,
  input: PersonalReminderActionInput,
): Promise<PersonalReminderActionResponse> {
  return requestPersonalApiJson<PersonalReminderActionResponse>(
    `${PERSONAL_REMINDERS_SUBPATH}/${encodeURIComponent(id)}`,
    {
      method: "POST",
      body: input,
      errorPrefix: "Personal reminder request failed",
    },
  );
}
