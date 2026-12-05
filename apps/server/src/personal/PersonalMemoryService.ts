import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildPersonalContextBlockDetailed,
  buildReadOnlyPreferencesBlock,
} from "./personalContext.ts";
import { GLOBAL_MEMORY_SCOPE, derivePersonalPaths, normalizeMemoryScope } from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import { createPersonalStore } from "./personalStore.ts";
import type {
  AddNoteInput,
  AddNoteResult,
  HeartbeatRunInput,
  HeartbeatRunRecord,
  HeartbeatStatsSummary,
  MemorySearchInput,
  MemorySearchMatch,
  PersonalActivityInput,
  PersonalActivityListFilter,
  PersonalActivityListResult,
  PersonalActivityRecord,
  PersonalActivityRefs,
  PersonalContextBuildInput,
  PersonalLesson,
  PersonalLessonListFilter,
  PersonalLessonPatchInput,
  PersonalLessonRecallInput,
  PersonalLessonRecallListFilter,
  PersonalLessonRecallRecord,
  PersonalLessonRecallSummary,
  PersonalLessonUpsertInput,
  PersonalMemoryOverview,
  PersonalState,
  PersonalStoreError,
  PersonalTask,
  PersonalTaskListFilter,
  PersonalTaskPatchInput,
  PersonalTaskUpsertInput,
  ReflectionSnapshot,
  ReflectionUpdatesInput,
  ReflectionUpdatesResult,
  WorkingItem,
  WorkingUpdateAction,
} from "./personalTypes.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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
  readonly listLessons: (
    filter?: PersonalLessonListFilter,
  ) => Effect.Effect<ReadonlyArray<PersonalLesson>, PersonalStoreError>;
  readonly getLesson: (id: string) => Effect.Effect<PersonalLesson | null, PersonalStoreError>;
  readonly upsertLesson: (
    input: PersonalLessonUpsertInput,
    reason?: string,
  ) => Effect.Effect<
    {
      readonly lesson: PersonalLesson;
      readonly path: string;
      readonly redactedCount: number;
      readonly created: boolean;
      readonly deduplicated: boolean;
    },
    PersonalStoreError
  >;
  readonly updateLesson: (
    id: string,
    patch: PersonalLessonPatchInput,
    reason?: string,
  ) => Effect.Effect<
    {
      readonly lesson: PersonalLesson;
      readonly path: string;
      readonly updatedFiles: ReadonlyArray<string>;
      readonly redactedCount: number;
    } | null,
    PersonalStoreError
  >;
  readonly archiveLesson: (
    id: string,
    reason?: string,
  ) => Effect.Effect<PersonalLesson | null, PersonalStoreError>;
  readonly restoreLesson: (
    id: string,
    reason?: string,
  ) => Effect.Effect<PersonalLesson | null, PersonalStoreError>;
  readonly deleteLesson: (
    id: string,
    reason?: string,
  ) => Effect.Effect<
    {
      readonly deleted: boolean;
      readonly updatedFiles: ReadonlyArray<string>;
    },
    PersonalStoreError
  >;
  readonly recordLessonHits: (
    ids: ReadonlyArray<string>,
    nowIso?: string,
  ) => Effect.Effect<number, PersonalStoreError>;
  readonly recordLessonRecall: (
    input: PersonalLessonRecallInput,
    nowIso?: string,
  ) => Effect.Effect<PersonalLessonRecallRecord, PersonalStoreError>;
  readonly listLessonRecalls: (
    filter?: PersonalLessonRecallListFilter,
  ) => Effect.Effect<ReadonlyArray<PersonalLessonRecallRecord>, PersonalStoreError>;
  readonly getLessonRecallStats: (
    windowDays?: number,
    nowIso?: string,
    recentLimit?: number,
    scope?: string | null,
  ) => Effect.Effect<PersonalLessonRecallSummary, PersonalStoreError>;
  readonly pruneLessonRecalls: (cutoffIso: string) => Effect.Effect<number, PersonalStoreError>;
  readonly archiveStaleZeroHitLessons: (
    cutoffIso: string,
    nowIso?: string,
  ) => Effect.Effect<ReadonlyArray<string>, PersonalStoreError>;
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
  readonly listTasks: (
    filter?: PersonalTaskListFilter,
  ) => Effect.Effect<ReadonlyArray<PersonalTask>, PersonalStoreError>;
  readonly getTask: (id: string) => Effect.Effect<PersonalTask | null, PersonalStoreError>;
  readonly upsertTask: (
    input: PersonalTaskUpsertInput,
  ) => Effect.Effect<PersonalTask, PersonalStoreError>;
  readonly updateTask: (
    id: string,
    patch: PersonalTaskPatchInput,
  ) => Effect.Effect<PersonalTask | null, PersonalStoreError>;
  readonly getTaskBySourceRef: (
    sourceRef: string,
  ) => Effect.Effect<PersonalTask | null, PersonalStoreError>;
  readonly getTaskByDeliveredInboxExternalId: (
    externalId: string,
  ) => Effect.Effect<PersonalTask | null, PersonalStoreError>;
  readonly listDueAutoTasks: (
    nowIso: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<PersonalTask>, PersonalStoreError>;
  readonly recordHeartbeatRun: (
    run: HeartbeatRunInput,
  ) => Effect.Effect<HeartbeatRunRecord, PersonalStoreError>;
  readonly getHeartbeatStats: (
    nowIso?: string,
    recentLimit?: number,
  ) => Effect.Effect<HeartbeatStatsSummary, PersonalStoreError>;
  readonly recordActivity: (
    input: PersonalActivityInput,
  ) => Effect.Effect<PersonalActivityRecord, PersonalStoreError>;
  readonly listActivities: (
    filter?: PersonalActivityListFilter,
  ) => Effect.Effect<PersonalActivityListResult, PersonalStoreError>;
  readonly readMemoryOverview: () => Effect.Effect<PersonalMemoryOverview, PersonalStoreError>;
  readonly getKv: (key: string) => Effect.Effect<string | null, PersonalStoreError>;
  readonly setKv: (key: string, value: string) => Effect.Effect<void, PersonalStoreError>;
  readonly writeTaskBriefFile: (
    taskId: string,
    markdownContent: string,
  ) => Effect.Effect<string, PersonalStoreError>;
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
  yield* Effect.addFinalizer(() => Effect.sync(() => store.close()));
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

      const [guardrails, profile, personalTasks, activeLessons] = yield* Effect.all(
        [
          store.readGuardrails(),
          store.readProfile(),
          store.listTasks(),
          store.listLessons({ status: "active" }),
        ],
        { concurrency: "unbounded" },
      );

      const built = buildPersonalContextBlockDetailed({
        input,
        isOptOut: false,
        guardrails,
        profile,
        personalTasks,
        lessonItems: activeLessons,
      });

      const trimmedPrompt = input.userPrompt?.trim() ?? "";
      if (trimmedPrompt.length > 0) {
        if (built.selectedLessonIds.length > 0) {
          yield* store.recordLessonHits(built.selectedLessonIds, input.nowIso).pipe(Effect.ignore);
        }

        if (activeLessons.length > 0) {
          const normalizedScope = normalizeMemoryScope(input.projectSlug);
          const activeCandidateCount = activeLessons.filter((lesson) => {
            const lessonScope = normalizeMemoryScope(lesson.scope);
            return lessonScope === GLOBAL_MEMORY_SCOPE || lessonScope === normalizedScope;
          }).length;
          if (activeCandidateCount > 0) {
            const sanitizedPrompt = sanitizePersonalText(trimmedPrompt)
              .text.replace(/\s+/g, " ")
              .trim();
            const promptSnippet =
              sanitizedPrompt.length <= 160
                ? sanitizedPrompt
                : `${sanitizedPrompt.slice(0, 159).trimEnd()}…`;

            yield* store
              .recordLessonRecall(
                {
                  threadId: input.threadId,
                  scope: normalizedScope,
                  promptSnippet,
                  matchedLessonIds: built.selectedLessonIds,
                  activeCandidateCount,
                },
                input.nowIso,
              )
              .pipe(Effect.ignore);
          }
        }
      }

      return built.text;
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
        const targetLabel =
          input.target === "guardrails"
            ? "规则红线"
            : input.target === "profile"
              ? "个人画像"
              : input.target === "lesson"
                ? "经验教训"
                : "待办事项";
        const snippet = input.content.trim().replace(/\s+/g, " ");
        const summaryText = snippet.length > 160 ? `${snippet.slice(0, 159)}…` : snippet;
        const refs: PersonalActivityRefs = {
          ...(result.workingItem !== undefined ? { taskId: result.workingItem.id } : {}),
          ...(input.sourceThreadId ? { threadId: input.sourceThreadId } : {}),
        };
        const hasRefs = Object.keys(refs).length > 0;
        yield* store
          .recordActivity({
            kind: "memory",
            outcome: "acted",
            title: `记录${targetLabel}（${result.scope}）`,
            summary: summaryText || `已写入${targetLabel}`,
            reason: input.reason?.trim() || `写入 ${input.target} 记忆`,
            scope: result.scope,
            contextJson: encodeUnknownJson({
              target: input.target,
              scope: result.scope,
              path: result.path,
              redactedCount: result.redactedCount,
              ...(result.lessonId !== undefined ? { lessonId: result.lessonId } : {}),
            }),
            refsJson: hasRefs ? encodeUnknownJson(refs) : null,
          })
          .pipe(Effect.ignore);
        return result;
      }),
    );
  });

  const listLessons = Effect.fn("PersonalMemoryService.listLessons")(function* (
    filter?: PersonalLessonListFilter,
  ) {
    yield* ensureReady();
    return yield* store.listLessons(filter);
  });

  const getLesson = Effect.fn("PersonalMemoryService.getLesson")(function* (id: string) {
    yield* ensureReady();
    return yield* store.getLesson(id);
  });

  const recordLessonMutationActivity = Effect.fn(
    "PersonalMemoryService.recordLessonMutationActivity",
  )(function* (input: {
    readonly action: "create" | "update" | "archive" | "restore" | "delete";
    readonly lesson: PersonalLesson;
    readonly reason?: string | undefined;
    readonly redactedCount?: number | undefined;
  }) {
    const titlePrefix =
      input.action === "create"
        ? "新增经验"
        : input.action === "update"
          ? "更新经验"
          : input.action === "archive"
            ? "归档经验"
            : input.action === "restore"
              ? "恢复经验"
              : "删除经验";
    const defaultReason =
      input.action === "create"
        ? "新增经验条目"
        : input.action === "update"
          ? "更新经验条目"
          : input.action === "archive"
            ? "归档经验条目"
            : input.action === "restore"
              ? "恢复经验条目"
              : "删除经验条目";
    const summaryRaw = (input.lesson.title || input.lesson.body).trim().replace(/\s+/g, " ");
    const summaryText = summaryRaw.length > 160 ? `${summaryRaw.slice(0, 159)}…` : summaryRaw;
    const refsJson =
      input.lesson.sourceThreadIds.length === 1
        ? encodeUnknownJson({ threadId: input.lesson.sourceThreadIds[0] })
        : null;

    yield* store
      .recordActivity({
        kind: "memory",
        outcome: "acted",
        title: `${titlePrefix}（${input.lesson.scope}）`,
        summary: summaryText || titlePrefix,
        reason: input.reason?.trim() || defaultReason,
        scope: input.lesson.scope,
        contextJson: encodeUnknownJson({
          lessonId: input.lesson.id,
          action: input.action,
          scope: input.lesson.scope,
          title: input.lesson.title,
          ...(input.redactedCount !== undefined ? { redactedCount: input.redactedCount } : {}),
        }),
        refsJson,
      })
      .pipe(Effect.ignore);
  });

  const upsertLesson = Effect.fn("PersonalMemoryService.upsertLesson")(function* (
    input: PersonalLessonUpsertInput,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.upsertLesson(input, reason);
        initialized = true;
        yield* recordLessonMutationActivity({
          action: result.created ? "create" : "update",
          lesson: result.lesson,
          reason,
          redactedCount: result.redactedCount,
        });
        return result;
      }),
    );
  });

  const updateLesson = Effect.fn("PersonalMemoryService.updateLesson")(function* (
    id: string,
    patch: PersonalLessonPatchInput,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const existing = yield* store.getLesson(id);
        const result = yield* store.updateLesson(id, patch, reason);
        initialized = true;
        if (result !== null) {
          const statusChanged = existing !== null && existing.status !== result.lesson.status;
          const contentChanged =
            existing === null ||
            existing.title !== result.lesson.title ||
            existing.body !== result.lesson.body ||
            existing.scope !== result.lesson.scope ||
            existing.keywords.length !== result.lesson.keywords.length ||
            existing.keywords.some((kw, idx) => kw !== result.lesson.keywords[idx]) ||
            existing.source !== result.lesson.source ||
            existing.sourceThreadIds.length !== result.lesson.sourceThreadIds.length ||
            existing.sourceThreadIds.some(
              (threadId, idx) => threadId !== result.lesson.sourceThreadIds[idx],
            );

          if (statusChanged || contentChanged) {
            const action: "update" | "archive" | "restore" = statusChanged
              ? result.lesson.status === "archived"
                ? "archive"
                : "restore"
              : "update";
            yield* recordLessonMutationActivity({
              action,
              lesson: result.lesson,
              reason,
              redactedCount: result.redactedCount,
            });
          }
        }
        return result;
      }),
    );
  });

  const archiveLesson = Effect.fn("PersonalMemoryService.archiveLesson")(function* (
    id: string,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const existing = yield* store.getLesson(id);
        const result = yield* store.archiveLesson(id, reason);
        initialized = true;
        if (result !== null && existing?.status !== "archived") {
          yield* recordLessonMutationActivity({
            action: "archive",
            lesson: result,
            reason,
          });
        }
        return result;
      }),
    );
  });

  const restoreLesson = Effect.fn("PersonalMemoryService.restoreLesson")(function* (
    id: string,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const existing = yield* store.getLesson(id);
        const result = yield* store.restoreLesson(id, reason);
        initialized = true;
        if (result !== null && existing?.status !== "active") {
          yield* recordLessonMutationActivity({
            action: "restore",
            lesson: result,
            reason,
          });
        }
        return result;
      }),
    );
  });

  const deleteLesson = Effect.fn("PersonalMemoryService.deleteLesson")(function* (
    id: string,
    reason?: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const existing = yield* store.getLesson(id);
        const result = yield* store.deleteLesson(id, reason);
        initialized = true;
        if (result.deleted && existing !== null) {
          yield* recordLessonMutationActivity({
            action: "delete",
            lesson: existing,
            reason,
          });
        }
        return result;
      }),
    );
  });

  const recordLessonHits = Effect.fn("PersonalMemoryService.recordLessonHits")(function* (
    ids: ReadonlyArray<string>,
    nowIso?: string,
  ) {
    yield* ensureReady();
    return yield* store.recordLessonHits(ids, nowIso);
  });

  const recordLessonRecall = Effect.fn("PersonalMemoryService.recordLessonRecall")(function* (
    input: PersonalLessonRecallInput,
    nowIso?: string,
  ) {
    yield* ensureReady();
    return yield* store.recordLessonRecall(input, nowIso);
  });

  const listLessonRecalls = Effect.fn("PersonalMemoryService.listLessonRecalls")(function* (
    filter?: PersonalLessonRecallListFilter,
  ) {
    yield* ensureReady();
    return yield* store.listLessonRecalls(filter);
  });

  const getLessonRecallStats = Effect.fn("PersonalMemoryService.getLessonRecallStats")(function* (
    windowDays?: number,
    nowIso?: string,
    recentLimit?: number,
    scope?: string | null,
  ) {
    yield* ensureReady();
    return yield* store.getLessonRecallStats(windowDays, nowIso, recentLimit, scope);
  });

  const pruneLessonRecalls = Effect.fn("PersonalMemoryService.pruneLessonRecalls")(function* (
    cutoffIso: string,
  ) {
    yield* ensureReady();
    return yield* store.pruneLessonRecalls(cutoffIso);
  });

  const archiveStaleZeroHitLessons = Effect.fn("PersonalMemoryService.archiveStaleZeroHitLessons")(
    function* (cutoffIso: string, nowIso?: string) {
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          const result = yield* store.archiveStaleZeroHitLessons(cutoffIso, nowIso);
          initialized = true;
          return result;
        }),
      );
    },
  );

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

  const listTasks = Effect.fn("PersonalMemoryService.listTasks")(function* (
    filter?: PersonalTaskListFilter,
  ) {
    yield* ensureReady();
    return yield* store.listTasks(filter);
  });

  const getTask = Effect.fn("PersonalMemoryService.getTask")(function* (id: string) {
    yield* ensureReady();
    return yield* store.getTask(id);
  });

  const upsertTask = Effect.fn("PersonalMemoryService.upsertTask")(function* (
    input: PersonalTaskUpsertInput,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.upsertTask(input);
        initialized = true;
        return result;
      }),
    );
  });

  const updateTask = Effect.fn("PersonalMemoryService.updateTask")(function* (
    id: string,
    patch: PersonalTaskPatchInput,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.updateTask(id, patch);
        initialized = true;
        return result;
      }),
    );
  });

  const getTaskBySourceRef = Effect.fn("PersonalMemoryService.getTaskBySourceRef")(function* (
    sourceRef: string,
  ) {
    yield* ensureReady();
    return yield* store.getTaskBySourceRef(sourceRef);
  });

  const getTaskByDeliveredInboxExternalId = Effect.fn(
    "PersonalMemoryService.getTaskByDeliveredInboxExternalId",
  )(function* (externalId: string) {
    yield* ensureReady();
    return yield* store.getTaskByDeliveredInboxExternalId(externalId);
  });

  const listDueAutoTasks = Effect.fn("PersonalMemoryService.listDueAutoTasks")(function* (
    nowIso: string,
    limit?: number,
  ) {
    yield* ensureReady();
    return yield* store.listDueAutoTasks(nowIso, limit);
  });

  const recordHeartbeatRun = Effect.fn("PersonalMemoryService.recordHeartbeatRun")(function* (
    run: HeartbeatRunInput,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.recordHeartbeatRun(run);
        initialized = true;
        return result;
      }),
    );
  });

  const getHeartbeatStats = Effect.fn("PersonalMemoryService.getHeartbeatStats")(function* (
    nowIso?: string,
    recentLimit?: number,
  ) {
    yield* ensureReady();
    return yield* store.getHeartbeatStats(nowIso, recentLimit);
  });

  const recordActivity = Effect.fn("PersonalMemoryService.recordActivity")(function* (
    input: PersonalActivityInput,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const result = yield* store.recordActivity(input);
        initialized = true;
        return result;
      }),
    );
  });

  const listActivities = Effect.fn("PersonalMemoryService.listActivities")(function* (
    filter?: PersonalActivityListFilter,
  ) {
    yield* ensureReady();
    return yield* store.listActivities(filter);
  });

  const readMemoryOverview = Effect.fn("PersonalMemoryService.readMemoryOverview")(function* () {
    yield* ensureReady();
    return yield* store.readMemoryOverview();
  });

  const getKv = Effect.fn("PersonalMemoryService.getKv")(function* (key: string) {
    yield* ensureReady();
    return yield* store.getKv(key);
  });

  const setKv = Effect.fn("PersonalMemoryService.setKv")(function* (key: string, value: string) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        yield* store.setKv(key, value);
        initialized = true;
      }),
    );
  });

  const writeTaskBriefFile = Effect.fn("PersonalMemoryService.writeTaskBriefFile")(function* (
    taskId: string,
    markdownContent: string,
  ) {
    return yield* writeLock.withPermit(
      Effect.gen(function* () {
        const filePath = yield* store.writeTaskBriefFile(taskId, markdownContent);
        initialized = true;
        return filePath;
      }),
    );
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
    listLessons,
    getLesson,
    upsertLesson,
    updateLesson,
    archiveLesson,
    restoreLesson,
    deleteLesson,
    recordLessonHits,
    recordLessonRecall,
    listLessonRecalls,
    getLessonRecallStats,
    pruneLessonRecalls,
    archiveStaleZeroHitLessons,
    updateWorkingItem,
    snoozeWorkingItem,
    listDueReminders,
    listTasks,
    getTask,
    upsertTask,
    updateTask,
    getTaskBySourceRef,
    getTaskByDeliveredInboxExternalId,
    listDueAutoTasks,
    recordHeartbeatRun,
    getHeartbeatStats,
    recordActivity,
    listActivities,
    readMemoryOverview,
    getKv,
    setKv,
    writeTaskBriefFile,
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
