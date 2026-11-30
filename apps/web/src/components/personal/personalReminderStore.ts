import { create } from "zustand";

import {
  actOnPersonalReminder,
  fetchDuePersonalReminders,
  type PersonalReminderActionInput,
  type PersonalReminderItem,
  type PersonalRemindersResponse,
} from "./personalReminderClient";

interface PersonalReminderStoreDeps {
  readonly fetchDuePersonalReminders: () => Promise<PersonalRemindersResponse>;
  readonly actOnPersonalReminder: (
    id: string,
    input: PersonalReminderActionInput,
  ) => Promise<{ readonly item: PersonalReminderItem }>;
}

const defaultDeps: PersonalReminderStoreDeps = {
  fetchDuePersonalReminders,
  actOnPersonalReminder,
};

let activeDeps: PersonalReminderStoreDeps = defaultDeps;
let inFlightRefresh: Promise<void> | null = null;
let refreshGeneration = 0;

export function __setPersonalReminderStoreDepsForTests(
  overrides: Partial<PersonalReminderStoreDeps> | null,
): void {
  activeDeps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

interface PersonalReminderState {
  readonly reminders: ReadonlyArray<PersonalReminderItem>;
  readonly pendingIds: Readonly<Record<string, boolean>>;
  readonly selectedId: string | null;
  readonly refreshReminders: () => Promise<void>;
  readonly selectNextReminder: () => void;
  readonly actOnReminder: (id: string, input: PersonalReminderActionInput) => Promise<void>;
  readonly resetForTests: () => void;
}

export const usePersonalReminderStore = create<PersonalReminderState>((set, get) => ({
  reminders: [],
  pendingIds: {},
  selectedId: null,

  refreshReminders: () => {
    if (inFlightRefresh !== null) {
      return inFlightRefresh;
    }
    const generation = refreshGeneration;
    const task = activeDeps
      .fetchDuePersonalReminders()
      .then((response) => {
        if (generation !== refreshGeneration) {
          return;
        }
        const pendingIds = get().pendingIds;
        const nextReminders = response.enabled
          ? response.reminders.filter((item) => !pendingIds[item.id])
          : [];
        const currentSelectedId = get().selectedId;
        const nextSelectedId =
          currentSelectedId !== null && nextReminders.some((item) => item.id === currentSelectedId)
            ? currentSelectedId
            : null;
        set({
          reminders: nextReminders,
          selectedId: nextSelectedId,
        });
      })
      .catch(() => {
        // Keep current banner state on transient polling failures.
      })
      .finally(() => {
        if (inFlightRefresh === task) {
          inFlightRefresh = null;
        }
      });
    inFlightRefresh = task;
    return task;
  },

  selectNextReminder: () => {
    const { reminders, selectedId } = get();
    if (reminders.length <= 1) {
      return;
    }
    const currentIndex =
      selectedId === null
        ? 0
        : Math.max(
            0,
            reminders.findIndex((item) => item.id === selectedId),
          );
    const nextItem = reminders[(currentIndex + 1) % reminders.length];
    if (nextItem !== undefined) {
      set({ selectedId: nextItem.id });
    }
  },

  actOnReminder: async (id, input) => {
    const state = get();
    if (state.pendingIds[id]) {
      return;
    }
    const previousReminders = state.reminders;
    const previousSelectedId = state.selectedId;
    const nextReminders = previousReminders.filter((item) => item.id !== id);
    const nextSelectedId =
      previousSelectedId === id ||
      (previousSelectedId !== null && !nextReminders.some((item) => item.id === previousSelectedId))
        ? null
        : previousSelectedId;

    refreshGeneration += 1;
    set({
      reminders: nextReminders,
      selectedId: nextSelectedId,
      pendingIds: { ...state.pendingIds, [id]: true },
    });

    try {
      await activeDeps.actOnPersonalReminder(id, input);
    } catch {
      set((current) => ({
        reminders: previousReminders,
        selectedId: previousSelectedId,
        pendingIds: Object.fromEntries(
          Object.entries(current.pendingIds).filter(([entryId]) => entryId !== id),
        ),
      }));
      return;
    }

    set((current) => ({
      pendingIds: Object.fromEntries(
        Object.entries(current.pendingIds).filter(([entryId]) => entryId !== id),
      ),
    }));
  },

  resetForTests: () => {
    inFlightRefresh = null;
    refreshGeneration += 1;
    set({
      reminders: [],
      pendingIds: {},
      selectedId: null,
    });
  },
}));
