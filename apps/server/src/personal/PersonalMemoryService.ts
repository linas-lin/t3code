import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildPersonalContextBlock, buildReadOnlyPreferencesBlock } from "./personalContext.ts";
import { GLOBAL_MEMORY_SCOPE, derivePersonalPaths, toProjectSlug } from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import { createPersonalStore } from "./personalStore.ts";
import type {
  AddNoteInput,
  AddNoteResult,
  MemorySearchInput,
  MemorySearchMatch,
  PersonalContextBuildInput,
  PersonalState,
  PersonalStoreError,
  ReflectionSnapshot,
  ReflectionUpdatesInput,
  ReflectionUpdatesResult,
  WorkingItem,
  WorkingUpdateAction,
} from "./personalTypes.ts";

export interface PersonalMemoryServiceShape {
  /** Returns whether Personal Agent is enabled in server settings (defaults to false). */
  readonly isEnabled: () => Effect.Effect<boolean>;
  /** Builds the bounded `<personal_context>` prompt block. Degrades to `""` on any failure. */
  readonly buildTurnContext: (input: PersonalContextBuildInput) => Effect.Effect<string>;
  /** Reads a sanitized read-only Guardrails + Profile summary for host plugins. */
  readonly readReadOnlyPreferences: (input?: {
    readonly nowIso?: string | undefined;
    readonly maxBytes?: number | undefined;
  }) => Effect.Effect<{ readonly enabled: boolean; readonly preferences: string }>;
  readonly searchMemory: (
    input: MemorySearchInput,
  ) => Effect.Effect<ReadonlyArray<MemorySearchMatch>, PersonalStoreError>;
  readonly addNote: (input: AddNoteInput) => Effect.Effect<AddNoteResult, PersonalStoreError>;
  readonly updateWorkingItem: (
    id: string,
    action: WorkingUpdateAction,
  ) => Effect.Effect<WorkingItem | null, PersonalStoreError>;
  readonly snoozeWorkingItem: (
    id: string,
    remindAt: string,
  ) => Effect.Effect<WorkingItem | null, PersonalStoreError>;
  readonly listDueReminders: (
    nowIso?: string,
  ) => Effect.Effect<ReadonlyArray<WorkingItem>, PersonalStoreError>;
  readonly setThreadOptOut: (
    threadId: string,
    optOut: boolean,
  ) => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly isThreadOptOut: (threadId: string) => Effect.Effect<boolean, PersonalStoreError>;
  readonly readState: () => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly updateState: (
    updater: (current: PersonalState) => PersonalState,
    reason?: string,
  ) => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly readSnapshotForReflection: () => Effect.Effect<ReflectionSnapshot, PersonalStoreError>;
  /** Atomically applies reflection updates (profile/guardrails/lessons/working/state) in one git snapshot. */
  readonly applyReflectionUpdates: (
    input: ReflectionUpdatesInput,
  ) => Effect.Effect<ReflectionUpdatesResult, PersonalStoreError>;
}

export class PersonalMemoryService extends Context.Service<
  PersonalMemoryService,
  PersonalMemoryServiceShape
>()("t3/personal/PersonalMemoryService") {}

const make = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const writeLock = yield* Semaphore.make(1);

  const paths = derivePersonalPaths(baseDir, path);
  const store = createPersonalStore({ paths, fs, path, spawner });
  let initialized = false;

  const isEnabled = Effect.fn("PersonalMemoryService.isEnabled")(function* () {
    if (Option.isNone(serverSettings)) {
      return true;
    }
    return yield* serverSettings.value.getSettings.pipe(
      Effect.map((settings) => settings.enablePersonalAgent),
      Effect.orElseSucceed(() => false),
    );
  });

  const ensureReady = Effect.fn("PersonalMemoryService.ensureReady")(function* () {
    if (initialized) {
      return;
    }
    yield* writeLock.withPermit(
      Effect.gen(function* () {
        if (initialized) {
          return;
        }
        yield* store.ensureInitialized();
        initialized = true;
      }),
    );
  });

  const buildTurnContext = Effect.fn("PersonalMemoryService.buildTurnContext")(function* (
    input: PersonalContextBuildInput,
  ) {
    return yield* Effect.gen(function* () {
      if (!(yield* isEnabled())) {
        return "";
      }
      yield* ensureReady();
      const state = yield* store.readState();
      if (state.optOutThreadIds.includes(input.threadId)) {
        return "";
      }
      const normalizedProjectSlug =
        input.projectSlug !== undefined &&
        input.projectSlug !== null &&
        input.projectSlug.trim().length > 0
          ? toProjectSlug(input.projectSlug)
          : null;
      const shouldReadProjectLesson =
        normalizedProjectSlug !== null && normalizedProjectSlug !== GLOBAL_MEMORY_SCOPE;

      const [guardrails, profile, workingItems, globalLesson, projectLesson] = yield* Effect.all(
        [
          store.readGuardrails(),
          store.readProfile(),
          store.readWorkingItems(),
          store.readLesson(GLOBAL_MEMORY_SCOPE),
          shouldReadProjectLesson ? store.readLesson(normalizedProjectSlug) : Effect.succeed(""),
        ],
        { concurrency: "unbounded" },
      );

      const lessons: Record<string, string> = {};
      if (globalLesson.trim().length > 0) {
        lessons[GLOBAL_MEMORY_SCOPE] = globalLesson;
      }
      if (shouldReadProjectLesson && projectLesson.trim().length > 0) {
        lessons[normalizedProjectSlug] = projectLesson;
      }

      return buildPersonalContextBlock({
        input,
        isOptOut: false,
        guardrails,
        profile,
        workingItems,
        ...(Object.keys(lessons).length > 0 ? { lessons } : {}),
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to build personal turn context; degrading to empty block.", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as("")),
      ),
    );
  });

  const readReadOnlyPreferences = Effect.fn("PersonalMemoryService.readReadOnlyPreferences")(
    function* (input?: {
      readonly nowIso?: string | undefined;
      readonly maxBytes?: number | undefined;
    }) {
      if (!(yield* isEnabled())) {
        return { enabled: false, preferences: "" };
      }
      return yield* Effect.gen(function* () {
        yield* ensureReady();
        const nowIso = input?.nowIso ?? DateTime.formatIso(yield* DateTime.now);
        const [guardrails, profile] = yield* Effect.all(
          [store.readGuardrails(), store.readProfile()],
          { concurrency: "unbounded" },
        );
        const preferences = buildReadOnlyPreferencesBlock({
          guardrails: sanitizePersonalText(guardrails).text,
          profile: sanitizePersonalText(profile).text,
          nowIso,
          ...(input?.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
        });
        return { enabled: true, preferences };
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "Failed to read read-only personal preferences; degrading to empty summary.",
            { cause },
          ).pipe(Effect.as({ enabled: true, preferences: "" })),
        ),
      );
    },
  );

  const searchMemory = Effect.fn("PersonalMemoryService.searchMemory")(function* (
    input: MemorySearchInput,
  ) {
    yield* ensureReady();
    return yield* store.searchMemory(input);
  });

  const addNote = Effect.fn("PersonalMemoryService.addNote")(function* (input: AddNoteInput) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.addNote(input);
        initialized = true;
        return result;
      }),
    );
  });

  const updateWorkingItem = Effect.fn("PersonalMemoryService.updateWorkingItem")(function* (
    id: string,
    action: WorkingUpdateAction,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.updateWorkingItemStatus(id, action);
        initialized = true;
        return result;
      }),
    );
  });

  const snoozeWorkingItem = Effect.fn("PersonalMemoryService.snoozeWorkingItem")(function* (
    id: string,
    remindAt: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.snoozeWorkingItem(id, remindAt);
        initialized = true;
        return result;
      }),
    );
  });

  const listDueReminders = Effect.fn("PersonalMemoryService.listDueReminders")(function* (
    nowIso?: string,
  ) {
    if (!(yield* isEnabled())) {
      return [] as ReadonlyArray<WorkingItem>;
    }
    return yield* store.listDueReminders(nowIso);
  });

  const setThreadOptOut = Effect.fn("PersonalMemoryService.setThreadOptOut")(function* (
    threadId: string,
    optOut: boolean,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.setThreadOptOut(threadId, optOut);
        initialized = true;
        return result;
      }),
    );
  });

  const isThreadOptOut = Effect.fn("PersonalMemoryService.isThreadOptOut")(function* (
    threadId: string,
  ) {
    yield* ensureReady();
    const state = yield* store.readState();
    return state.optOutThreadIds.includes(threadId);
  });

  const readState = Effect.fn("PersonalMemoryService.readState")(function* () {
    yield* ensureReady();
    return yield* store.readState();
  });

  const updateState = Effect.fn("PersonalMemoryService.updateState")(function* (
    updater: (current: PersonalState) => PersonalState,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.updateState(updater, reason);
        initialized = true;
        return result;
      }),
    );
  });

  const readSnapshotForReflection = Effect.fn("PersonalMemoryService.readSnapshotForReflection")(
    function* () {
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          const snapshot = yield* store.readSnapshotForReflection();
          initialized = true;
          return snapshot;
        }),
      );
    },
  );

  const applyReflectionUpdates = Effect.fn("PersonalMemoryService.applyReflectionUpdates")(
    function* (input: ReflectionUpdatesInput) {
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          const result = yield* store.applyReflectionUpdates(input);
          initialized = true;
          return result;
        }),
      );
    },
  );

  return PersonalMemoryService.of({
    isEnabled,
    buildTurnContext,
    readReadOnlyPreferences,
    searchMemory,
    addNote,
    updateWorkingItem,
    snoozeWorkingItem,
    listDueReminders,
    setThreadOptOut,
    isThreadOptOut,
    readState,
    updateState,
    readSnapshotForReflection,
    applyReflectionUpdates,
  });
});

export const layer: Layer.Layer<
  PersonalMemoryService,
  never,
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(PersonalMemoryService, make);
