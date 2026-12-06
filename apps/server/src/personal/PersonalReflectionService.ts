import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type ModelSelection,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";
import { pruneExpiredPauseLines } from "./personalGuardrails.ts";
import { toProjectSlug } from "./personalPaths.ts";
import {
  PersonalReflectionError,
  STALE_ZERO_HIT_LESSON_DAYS,
  buildDailyCompactPrompt,
  buildIncrementalReflectionPrompt,
  buildScopeLessonCompactPrompt,
  diagnoseMalformedReflectionOutput,
  extractNewMessagesForReflection,
  formatMessageForReflection,
  hasSubstantiveMemoryForCompact,
  isReflectableThreadMessages,
  parseReflectionOutput,
  planScopeLessonCompaction,
  pruneExpiredWorkingItems,
  shouldRunLayer1Compaction,
  toIsoTimestamp,
  type MalformedReflectionDiagnostics,
  type ParsedReflectionOutput,
  type ReflectNowInput,
  type ReflectionFormattedMessage,
  type ReflectionMode,
  type ReflectionRunResult,
  type ScopeLessonCompactionPlan,
  type ThreadMessageSlice,
} from "./personalReflector.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import { computeLayer1CompactionHashes } from "./personalStore.ts";
import type {
  LessonScopeCompactionWatermark,
  PersonalActivityOutcome,
  PersonalLesson,
  PersonalState,
  ReflectionLessonAddInput,
  ReflectionLessonArchiveInput,
  ReflectionLessonUpdateInput,
  ReflectionSnapshot,
  ReflectionUpdatesInput,
  ThreadReflectionCursor,
} from "./personalTypes.ts";

export interface PersonalReflectionServiceShape {
  readonly reflectNow: (
    input?: ReflectNowInput,
  ) => Effect.Effect<ReflectionRunResult, PersonalReflectionError>;
}

export class PersonalReflectionService extends Context.Service<
  PersonalReflectionService,
  PersonalReflectionServiceShape
>()("t3/personal/PersonalReflectionService") {}

export interface PersonalReflectionServiceOptions {
  readonly enableScheduler?: boolean | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly incrementalIntervalMs?: number | undefined;
  readonly dailyCompactIntervalMs?: number | undefined;
}

const MAX_CANDIDATE_THREADS = 12;
const DEFAULT_INITIAL_DELAY_MS = 2 * 60 * 1000;
const DEFAULT_INCREMENTAL_INTERVAL_MS = 3 * 60 * 60 * 1000;
const DEFAULT_DAILY_COMPACT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LESSON_RECALL_PRUNE_DAYS = 30;

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

function selectLatestNonOptOutReflectedThreadId(state: PersonalState): string | undefined {
  const optOutSet = new Set(state.optOutThreadIds);
  let bestThreadId: string | undefined;
  let bestTimestampMs = -Infinity;
  for (const [threadId, cursor] of Object.entries(state.threadCursors)) {
    if (optOutSet.has(threadId)) {
      continue;
    }
    const ts = Date.parse(cursor.lastReflectedAt);
    const effectiveTs = Number.isFinite(ts) ? ts : 0;
    if (
      bestThreadId === undefined ||
      effectiveTs > bestTimestampMs ||
      (effectiveTs === bestTimestampMs && threadId.localeCompare(bestThreadId) > 0)
    ) {
      bestThreadId = threadId;
      bestTimestampMs = effectiveTs;
    }
  }
  return bestThreadId;
}
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function formatLessonDeltaSummary(counts: {
  readonly added: number;
  readonly updated: number;
  readonly archived: number;
}): string | null {
  const parts: Array<string> = [];
  if (counts.added > 0) parts.push(`新增 ${counts.added} 条经验`);
  if (counts.updated > 0) parts.push(`更新 ${counts.updated} 条经验`);
  if (counts.archived > 0) parts.push(`归档 ${counts.archived} 条经验`);
  return parts.length > 0 ? parts.join("、") : null;
}

function estimateTokens(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 1.5 + otherCount / 4);
}

function formatModelUsed(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

export function isDailyCompactDue(
  snapshot: ReflectionSnapshot,
  nowMs: number,
  nowIso: string,
  intervalMs: number,
): boolean {
  const hasContent =
    hasSubstantiveMemoryForCompact(snapshot) ||
    pruneExpiredWorkingItems(snapshot.workingItems, nowIso).changed ||
    pruneExpiredPauseLines(snapshot.guardrails, nowIso).changed;
  if (!hasContent) {
    return false;
  }

  const lastCompact = snapshot.state.lastDailyCompactAt;
  if (lastCompact === null) {
    return true;
  }
  const parsed = DateTime.make(lastCompact);
  if (Option.isNone(parsed)) {
    return true;
  }
  return nowMs - DateTime.toEpochMillis(parsed.value) >= intervalMs;
}

const filterTruncatedReplacements = Effect.fn(
  "PersonalReflectionService.filterTruncatedReplacements",
)(function* (params: {
  readonly mode: ReflectionMode;
  readonly parsed: ParsedReflectionOutput;
  readonly truncatedProfile: boolean;
  readonly truncatedGuardrailsCustom?: boolean;
}) {
  const { mode, parsed, truncatedProfile, truncatedGuardrailsCustom = false } = params;

  let profile = parsed.profile;
  let rejectedProfile = false;
  if (profile !== undefined && truncatedProfile) {
    yield* Effect.logWarning(
      "Rejecting profile_replace from reflection output because profile.md was truncated in prompt.",
      { mode },
    );
    profile = undefined;
    rejectedProfile = true;
  }

  let guardrailsCustomReplace = parsed.guardrailsCustomReplace;
  let rejectedGuardrailsCustom = false;
  if (guardrailsCustomReplace !== undefined && (truncatedGuardrailsCustom || rejectedProfile)) {
    yield* Effect.logWarning(
      rejectedProfile
        ? "Rejecting guardrails_custom_replace alongside truncated profile_replace to prevent losing migrated rules."
        : "Rejecting guardrails_custom_replace from reflection output because custom guardrails were truncated in prompt.",
      { mode },
    );
    guardrailsCustomReplace = undefined;
    rejectedGuardrailsCustom = true;
  }

  return { profile, guardrailsCustomReplace, rejectedProfile, rejectedGuardrailsCustom };
});

const isPersonalReflectionError = Schema.is(PersonalReflectionError);

function reflectionError(
  operation: string,
  detail: string,
): (cause: unknown) => PersonalReflectionError {
  return (cause) =>
    isPersonalReflectionError(cause)
      ? cause
      : new PersonalReflectionError({ operation, detail, cause });
}

function buildMalformedRetryPrompt(
  originalPrompt: string,
  diagnostics: MalformedReflectionDiagnostics,
): string {
  const tagsPart =
    diagnostics.detectedTags.length > 0 ? diagnostics.detectedTags.join(", ") : "(unknown)";
  return `${originalPrompt}

## 格式纠错重试（重要）
你上一次输出触发了 XML 标签格式校验失败（原因：${diagnostics.reason}，检测到标签：${tagsPart}）。
请重新生成并严格满足：
1. 只输出一个合法的 JSON 对象 \`{"transcription": "..."}\`，不要输出 JSON 以外的说明文字或 Markdown 代码块，并正确转义字符串内的双引号与换行。
2. 每个开启的 XML 标签（尤其是 \`<profile_replace>\`、\`<guardrails_custom_replace>\`、\`<lesson_add>\`、\`<lesson_update>\`、\`<working_upsert>\`）都必须有完整对应的闭合标签，保持精简避免输出被截断。
3. 若本次无需任何记忆改动，请直接输出 \`{"transcription": ""}\`。`;
}

const make = Effect.fn("PersonalReflectionService.make")(function* (
  options: PersonalReflectionServiceOptions = {},
) {
  const memory = yield* PersonalMemoryService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runLock = yield* Semaphore.make(1);
  const inFlightCountRef = yield* Ref.make(0);

  const resolveReflectionModelSelection = Effect.fn(
    "PersonalReflectionService.resolveReflectionModelSelection",
  )(function* (state: PersonalState) {
    if (state.reflectionModelSelection != null) {
      return state.reflectionModelSelection;
    }
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        reflectionError("resolveModelSelection", "Could not read ServerSettings for reflection."),
      ),
    );
    return settings.defaultModelSelection ?? settings.textGenerationModelSelection;
  });

  const invokeReflectionModel = Effect.fn("PersonalReflectionService.invokeReflectionModel")(
    function* (operation: string, prompt: string, modelSelection: ModelSelection) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-reflect-" });
          return yield* textGeneration.generateTranscriptionPostProcessing({
            cwd,
            prompt,
            modelSelection,
          });
        }),
      ).pipe(
        Effect.mapError(
          reflectionError(
            operation,
            `TextGeneration failed while running ${operation} with ${formatModelUsed(modelSelection)}.`,
          ),
        ),
      );
    },
  );

  const invokeAndParseReflection = Effect.fn("PersonalReflectionService.invokeAndParseReflection")(
    function* (params: {
      readonly operation: string;
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
      readonly nowIso: string;
    }) {
      const modelUsed = formatModelUsed(params.modelSelection);
      let inputTokens = estimateTokens(params.prompt);
      const firstGenerated = yield* invokeReflectionModel(
        params.operation,
        params.prompt,
        params.modelSelection,
      );
      let outputTokens = estimateTokens(firstGenerated.transcription);
      const firstParsed = parseReflectionOutput(firstGenerated.transcription, params.nowIso);
      const firstDiagnostics = diagnoseMalformedReflectionOutput(
        firstGenerated.transcription,
        firstParsed,
      );
      if (firstDiagnostics === null) {
        return {
          parsed: firstParsed,
          diagnostics: null as MalformedReflectionDiagnostics | null,
          retried: false,
          inputTokens,
          outputTokens,
        };
      }

      yield* Effect.logWarning(
        "Personal reflection returned malformed XML tags; attempting one corrective retry.",
        {
          operation: params.operation,
          modelUsed,
          reason: firstDiagnostics.reason,
          detectedTags: firstDiagnostics.detectedTags,
          rawLength: firstDiagnostics.rawLength,
        },
      );

      const retryPrompt = buildMalformedRetryPrompt(params.prompt, firstDiagnostics);
      inputTokens += estimateTokens(retryPrompt);
      const retryGenerated = yield* invokeReflectionModel(
        `${params.operation}Retry`,
        retryPrompt,
        params.modelSelection,
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Personal reflection corrective retry failed; keeping fail-closed.", {
            operation: params.operation,
            modelUsed,
            error: error instanceof Error ? error.message : String(error),
          }).pipe(Effect.as(null)),
        ),
      );

      if (retryGenerated === null) {
        return {
          parsed: firstParsed,
          diagnostics: firstDiagnostics,
          retried: true,
          inputTokens,
          outputTokens,
        };
      }

      outputTokens += estimateTokens(retryGenerated.transcription);
      const retryParsed = parseReflectionOutput(retryGenerated.transcription, params.nowIso);
      const retryDiagnostics = diagnoseMalformedReflectionOutput(
        retryGenerated.transcription,
        retryParsed,
      );
      if (retryDiagnostics === null) {
        yield* Effect.logInfo("Personal reflection recovered after corrective retry.", {
          operation: params.operation,
          modelUsed,
          previousReason: firstDiagnostics.reason,
        });
      }
      return {
        parsed: retryParsed,
        diagnostics: retryDiagnostics,
        retried: true,
        inputTokens,
        outputTokens,
      };
    },
  );

  const resolveProjectMeta = Effect.fn("PersonalReflectionService.resolveProjectMeta")(function* (
    projectId: ProjectId,
    cache: Map<ProjectId, { readonly slug: string; readonly title?: string | undefined }>,
  ) {
    const cached = cache.get(projectId);
    if (cached !== undefined) {
      return cached;
    }
    const projectOpt = yield* projectService.getById(projectId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to resolve project metadata during personal reflection.", {
          projectId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    let meta: { readonly slug: string; readonly title?: string | undefined };
    if (Option.isSome(projectOpt)) {
      const project = projectOpt.value;
      const title = project.title.trim();
      const rootBase = path.basename(project.workspaceRoot);
      const slugSource = title.length > 0 ? title : rootBase.length > 0 ? rootBase : projectId;
      meta = {
        slug: toProjectSlug(slugSource),
        ...(title.length > 0 ? { title } : {}),
      };
    } else {
      meta = { slug: toProjectSlug(projectId) };
    }
    cache.set(projectId, meta);
    return meta;
  });

  const runIncremental = Effect.fn("PersonalReflectionService.runIncremental")(function* (
    snapshot: ReflectionSnapshot,
    now: DateTime.Utc,
    nowIso: string,
    startedMs: number,
    lookbackDays?: number,
  ): Effect.fn.Return<ReflectionRunResult, PersonalReflectionError> {
    const hasLookback =
      lookbackDays !== undefined && Number.isFinite(lookbackDays) && lookbackDays > 0;
    const sinceMs = hasLookback
      ? DateTime.toEpochMillis(now) - Math.floor(lookbackDays * DAY_MS)
      : null;
    const sinceIso =
      sinceMs !== null ? DateTime.formatIso(DateTime.makeUnsafe(sinceMs)) : undefined;

    const listedThreads = yield* threadManagement
      .listProjectThreads({ includeSubagents: false })
      .pipe(
        Effect.mapError(
          reflectionError("listThreads", "Could not list project threads for reflection."),
        ),
      );

    const optOutSet = new Set(snapshot.state.optOutThreadIds);
    const sortedThreads = listedThreads.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );

    const candidates = sortedThreads
      .filter((entry) => {
        if (optOutSet.has(entry.id)) {
          return false;
        }
        if (!isListedThreadLineage(entry.lineage) || isDelegatedAppThread(entry)) {
          return false;
        }
        if (sinceMs !== null) {
          return DateTime.toEpochMillis(entry.updatedAt) >= sinceMs;
        }
        const existingCursor = snapshot.state.threadCursors[entry.id];
        const updatedAtIso = DateTime.formatIso(entry.updatedAt);
        return existingCursor === undefined || existingCursor.lastUpdatedAt !== updatedAtIso;
      })
      .slice(0, MAX_CANDIDATE_THREADS);

    const projectCache = new Map<
      ProjectId,
      { readonly slug: string; readonly title?: string | undefined }
    >();
    const skippedCursors: Record<string, ThreadReflectionCursor> = {};
    const sliceMetaByThread = new Map<
      string,
      {
        readonly entryUpdatedAtIso: string;
        readonly existingCursor: ThreadReflectionCursor | undefined;
        readonly safeCount: number;
        readonly hasStreaming: boolean;
        readonly isRollback: boolean;
      }
    >();
    const slices: Array<ThreadMessageSlice> = [];
    let scannedThreads = 0;

    for (const entry of candidates) {
      const records = yield* threadManagement.getThreadRecords(entry.id, ["messages"]).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read thread records during personal reflection; skipping.", {
            threadId: entry.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (records === null) {
        continue;
      }

      scannedThreads += 1;
      const entryUpdatedAtIso = DateTime.formatIso(entry.updatedAt);
      const existingCursor = snapshot.state.threadCursors[entry.id];
      const firstStreamingIdx = records.messages.findIndex((msg) => msg.streaming === true);
      const hasStreaming = firstStreamingIdx !== -1;
      const safeCount = hasStreaming ? firstStreamingIdx : records.messages.length;
      const isRollback =
        existingCursor !== undefined && records.messages.length < existingCursor.lastMessageCount;
      const startIndex = isRollback
        ? 0
        : Math.max(0, Math.floor(existingCursor?.lastMessageCount ?? 0));
      const preservedLastUpdatedAt =
        existingCursor !== undefined && existingCursor.lastUpdatedAt !== entryUpdatedAtIso
          ? existingCursor.lastUpdatedAt
          : "";

      const makeSkippedCursor = (): ThreadReflectionCursor =>
        hasStreaming
          ? {
              lastMessageCount: safeCount,
              lastUpdatedAt: preservedLastUpdatedAt,
              lastReflectedAt: nowIso,
            }
          : {
              lastMessageCount:
                hasLookback && !isRollback
                  ? Math.max(existingCursor?.lastMessageCount ?? 0, safeCount)
                  : safeCount,
              lastUpdatedAt: entryUpdatedAtIso,
              lastReflectedAt: nowIso,
            };

      if (!isReflectableThreadMessages(records.thread, records.messages)) {
        skippedCursors[entry.id] = makeSkippedCursor();
        continue;
      }

      const extracted = extractNewMessagesForReflection(
        records.messages,
        sinceIso !== undefined
          ? { sinceIso, endIndex: safeCount }
          : { cursorLastCount: startIndex, endIndex: safeCount },
      );
      if (extracted.length === 0) {
        skippedCursors[entry.id] = makeSkippedCursor();
        continue;
      }

      const projectMeta = yield* resolveProjectMeta(entry.projectId, projectCache);
      const formattedMessages: Array<ReflectionFormattedMessage> = [];
      let threadRedacted = 0;

      for (const msg of extracted) {
        const formatted = formatMessageForReflection(msg.text, msg.role);
        threadRedacted += formatted.redactedCount;
        if (formatted.text.length > 0) {
          formattedMessages.push({
            role: msg.role,
            createdAt: toIsoTimestamp(msg.createdAt),
            text: formatted.text,
            redactedCount: formatted.redactedCount,
            originalIndex: msg.originalIndex,
          });
        }
      }

      if (formattedMessages.length === 0) {
        skippedCursors[entry.id] = makeSkippedCursor();
        continue;
      }

      sliceMetaByThread.set(entry.id, {
        entryUpdatedAtIso,
        existingCursor,
        safeCount,
        hasStreaming,
        isRollback,
      });
      slices.push({
        threadId: entry.id,
        title: records.thread.title,
        projectSlug: projectMeta.slug,
        ...(projectMeta.title !== undefined ? { projectTitle: projectMeta.title } : {}),
        updatedAt: entryUpdatedAtIso,
        totalMessageCount: safeCount,
        messages: formattedMessages,
        redactedCount: threadRedacted,
      });
    }

    if (slices.length === 0) {
      let updatedFiles: ReadonlyArray<string> = [];
      if (Object.keys(skippedCursors).length > 0) {
        const cursorResult = yield* memory
          .applyReflectionUpdates({
            reason: "reflection cursor advance",
            statePatch: {
              threadCursors: skippedCursors,
              lastIncrementalAt: nowIso,
            },
          })
          .pipe(
            Effect.mapError(
              reflectionError("applyCursorUpdate", "Failed to persist reflection cursors."),
            ),
          );
        updatedFiles = cursorResult.updatedFiles;
      }
      return {
        mode: "incremental",
        skipped: true,
        reason: "no_new_conversations",
        scannedThreads,
        reflectedThreads: 0,
        updatedFiles,
        redactedCount: 0,
      };
    }

    const modelSelection = yield* resolveReflectionModelSelection(snapshot.state);
    const promptResult = buildIncrementalReflectionPrompt({ snapshot, slices, nowIso });
    const finalPromptSanitized = sanitizePersonalText(promptResult.prompt);
    const promptRedactedCount = promptResult.redactedCount + finalPromptSanitized.redactedCount;

    const cursorsToPersist: Record<string, ThreadReflectionCursor> = { ...skippedCursors };
    const reflectedThreadIds: Array<string> = [];
    let includedSliceRedactedCount = 0;

    for (const slice of slices) {
      const meta = sliceMetaByThread.get(slice.threadId);
      if (meta === undefined) {
        continue;
      }
      const includedEndIndex = promptResult.includedEndIndexByThread.get(slice.threadId);
      if (includedEndIndex === undefined) {
        // Thread did not fit in the bounded prompt; never advance its cursor.
        continue;
      }
      reflectedThreadIds.push(slice.threadId);
      includedSliceRedactedCount += slice.redactedCount;

      const preservedLastUpdatedAt =
        meta.existingCursor !== undefined &&
        meta.existingCursor.lastUpdatedAt !== meta.entryUpdatedAtIso
          ? meta.existingCursor.lastUpdatedAt
          : "";

      if (promptResult.fullyIncludedThreadIds.has(slice.threadId)) {
        if (meta.hasStreaming) {
          cursorsToPersist[slice.threadId] = {
            lastMessageCount: meta.safeCount,
            lastUpdatedAt: preservedLastUpdatedAt,
            lastReflectedAt: nowIso,
          };
        } else {
          const nextCount =
            hasLookback && !meta.isRollback
              ? Math.max(meta.existingCursor?.lastMessageCount ?? 0, meta.safeCount)
              : meta.safeCount;
          cursorsToPersist[slice.threadId] = {
            lastMessageCount: nextCount,
            lastUpdatedAt: meta.entryUpdatedAtIso,
            lastReflectedAt: nowIso,
          };
        }
      } else {
        const nextCount =
          hasLookback && !meta.isRollback
            ? Math.min(
                meta.safeCount,
                Math.max(meta.existingCursor?.lastMessageCount ?? 0, includedEndIndex),
              )
            : Math.min(meta.safeCount, includedEndIndex);
        cursorsToPersist[slice.threadId] = {
          lastMessageCount: nextCount,
          lastUpdatedAt: preservedLastUpdatedAt,
          lastReflectedAt: nowIso,
        };
      }
    }

    if (reflectedThreadIds.length === 0) {
      return {
        mode: "incremental",
        skipped: true,
        reason: "no_new_conversations",
        scannedThreads,
        reflectedThreads: 0,
        updatedFiles: [],
        redactedCount: promptRedactedCount,
      };
    }

    const modelUsed = formatModelUsed(modelSelection);
    const invoked = yield* invokeAndParseReflection({
      operation: "generateIncrementalReflection",
      prompt: finalPromptSanitized.text,
      modelSelection,
      nowIso,
    });
    const inputTokens = invoked.inputTokens;
    const outputTokens = invoked.outputTokens;
    const parsed = invoked.parsed;

    if (invoked.diagnostics !== null) {
      const diagnostics = invoked.diagnostics;
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
      const errMsg = `Malformed XML tags in incremental reflection output (${diagnostics.reason}).`;
      yield* Effect.logWarning(
        "Personal incremental reflection returned malformed XML tags; skipping persistence and cursor advance.",
        {
          modelUsed,
          reflectedThreads: reflectedThreadIds.length,
          retried: invoked.retried,
          ...diagnostics,
        },
      );
      yield* memory
        .recordActivity({
          kind: "reflection",
          outcome: "error",
          title: "增量记忆反思失败：输出格式异常",
          summary: `模型 ${modelUsed} 返回的反思标签格式异常（${diagnostics.reason}），未写入记忆文件且未推进游标。`,
          reason: `增量反思审查 ${reflectedThreadIds.length} 个会话`,
          scope: "global",
          contextJson: encodeUnknownJson({
            mode: "incremental",
            scannedThreads,
            reflectedThreads: reflectedThreadIds.length,
            updatedFiles: [],
            lessonsAdded: 0,
            lessonsUpdated: 0,
            lessonsArchived: 0,
            malformedDiagnostics: {
              ...diagnostics,
              retried: invoked.retried,
            },
          }),
          refsJson:
            reflectedThreadIds.length === 1
              ? encodeUnknownJson({ threadId: reflectedThreadIds[0] })
              : null,
          model: modelUsed,
          inputTokens,
          outputTokens,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        mode: "incremental",
        skipped: true,
        reason: "malformed_reflection_output",
        scannedThreads,
        reflectedThreads: 0,
        updatedFiles: [],
        redactedCount: includedSliceRedactedCount + promptRedactedCount,
        modelUsed,
      };
    }

    const safeReplacements = yield* filterTruncatedReplacements({
      mode: "incremental",
      parsed,
      truncatedProfile: promptResult.truncatedProfile,
    });

    const updates: ReflectionUpdatesInput = {
      reason: hasLookback
        ? `incremental reflection (lookback ${lookbackDays}d, ${reflectedThreadIds.length} threads)`
        : `incremental reflection (${reflectedThreadIds.length} threads)`,
      ...(safeReplacements.profile !== undefined ? { profile: safeReplacements.profile } : {}),
      ...(parsed.lessonAdds !== undefined ? { lessonAdds: parsed.lessonAdds } : {}),
      ...(parsed.lessonUpdates !== undefined ? { lessonUpdates: parsed.lessonUpdates } : {}),
      ...(parsed.lessonArchives !== undefined ? { lessonArchives: parsed.lessonArchives } : {}),
      ...(parsed.lessonsAppend !== undefined ? { lessonsAppend: parsed.lessonsAppend } : {}),
      ...(parsed.workingClosures.length > 0 ? { workingClosures: parsed.workingClosures } : {}),
      ...(parsed.workingItemsUpsert !== undefined
        ? { workingItemsUpsert: parsed.workingItemsUpsert }
        : {}),
      ...(snapshot.contentHashes !== undefined
        ? {
            expectedBaseHashes: {
              profile: snapshot.contentHashes.profile,
              lessons: snapshot.contentHashes.lessons,
            },
          }
        : {}),
      reflectedThreadIds,
      statePatch: {
        threadCursors: cursorsToPersist,
        lastIncrementalAt: nowIso,
      },
    };

    const applied = yield* memory
      .applyReflectionUpdates(updates)
      .pipe(
        Effect.mapError(
          reflectionError(
            "applyIncrementalUpdates",
            "Failed to persist incremental reflection updates.",
          ),
        ),
      );

    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
    const changedFiles = applied.updatedFiles
      .filter((filePath) => path.basename(filePath) !== "state.json")
      .map((filePath) => path.basename(filePath));
    const {
      added: lessonsAdded,
      updated: lessonsUpdated,
      archived: lessonsArchived,
    } = applied.lessonCounts;
    const lessonDeltaText = formatLessonDeltaSummary(applied.lessonCounts);
    const activityOutcome: PersonalActivityOutcome =
      changedFiles.length > 0 || lessonsAdded > 0 || lessonsUpdated > 0 || lessonsArchived > 0
        ? "acted"
        : "noop";
    const fallbackIncrementalSummary =
      activityOutcome === "acted"
        ? [
            `已反思 ${reflectedThreadIds.length} 个会话`,
            lessonDeltaText,
            changedFiles.length > 0 ? `更新 ${changedFiles.join("、")}` : null,
          ]
            .filter((part): part is string => part !== null)
            .join("，") + "。"
        : `已反思 ${reflectedThreadIds.length} 个会话，未发现需要长期记下来的新信息或待办。`;
    yield* memory
      .recordActivity({
        kind: "reflection",
        outcome: activityOutcome,
        title:
          activityOutcome === "acted"
            ? `增量记忆反思：更新 ${changedFiles.length} 个文件`
            : "增量记忆反思：审查后无需更新",
        summary: parsed.summary ?? fallbackIncrementalSummary,
        reason:
          parsed.reason ??
          (hasLookback
            ? `执行回溯 ${lookbackDays} 天的增量记忆反思`
            : `检测到 ${reflectedThreadIds.length} 个会话存在新增对话`),
        scope: "global",
        contextJson: encodeUnknownJson({
          mode: "incremental",
          scannedThreads,
          reflectedThreads: reflectedThreadIds.length,
          updatedFiles: changedFiles,
          lessonsAdded,
          lessonsUpdated,
          lessonsArchived,
        }),
        refsJson:
          reflectedThreadIds.length === 1
            ? encodeUnknownJson({ threadId: reflectedThreadIds[0] })
            : null,
        model: modelUsed,
        inputTokens,
        outputTokens,
        durationMs,
      })
      .pipe(Effect.ignore);

    if (activityOutcome === "acted") {
      const latestOptOutSet = new Set(applied.state.optOutThreadIds);
      const targetThreadId = reflectedThreadIds.find((id) => !latestOptOutSet.has(id));
      if (targetThreadId !== undefined) {
        yield* memory
          .enqueueFeedbackSampleCard({
            dimension: "reflection",
            externalId: `personal-feedback:reflection:incremental:${DateTime.toEpochMillis(now)}`,
            title: "增量记忆反思结果是否准确？",
            summary: parsed.summary ?? fallbackIncrementalSummary,
            targetType: "incremental",
            targetId: `incremental:${nowIso}`,
            threadId: targetThreadId,
            scope: "global",
            meta: {
              mode: "incremental",
              updatedFiles: changedFiles,
              lessonsAdded,
              lessonsUpdated,
              lessonsArchived,
            },
            nowIso,
          })
          .pipe(Effect.ignore);
      }
    }

    return {
      mode: "incremental",
      skipped: false,
      scannedThreads,
      reflectedThreads: reflectedThreadIds.length,
      updatedFiles: applied.updatedFiles,
      redactedCount: includedSliceRedactedCount + promptRedactedCount + applied.redactedCount,
      modelUsed,
    };
  });

  const runDailyCompact = Effect.fn("PersonalReflectionService.runDailyCompact")(function* (
    initialSnapshot: ReflectionSnapshot,
    now: DateTime.Utc,
    nowIso: string,
    startedMs: number,
  ): Effect.fn.Return<ReflectionRunResult, PersonalReflectionError> {
    // Step 1 (deterministic, 0 tokens): prune old recall telemetry (> 30d), old feedback (> 90d), and auto-archive stale zero-hit active lessons (> 45d).
    const recallCutoffMs = DateTime.toEpochMillis(now) - LESSON_RECALL_PRUNE_DAYS * DAY_MS;
    const recallCutoffIso = DateTime.formatIso(DateTime.makeUnsafe(recallCutoffMs));
    yield* memory.pruneLessonRecalls(recallCutoffIso).pipe(Effect.ignore);
    yield* memory.pruneFeedback(nowIso).pipe(Effect.ignore);

    const staleCutoffMs = DateTime.toEpochMillis(now) - STALE_ZERO_HIT_LESSON_DAYS * DAY_MS;
    const staleCutoffIso = DateTime.formatIso(DateTime.makeUnsafe(staleCutoffMs));
    const staleArchivedIds = yield* memory
      .archiveStaleZeroHitLessons(staleCutoffIso, nowIso)
      .pipe(
        Effect.mapError(
          reflectionError(
            "archiveStaleZeroHitLessons",
            "Failed to archive stale zero-hit lessons during daily compact.",
          ),
        ),
      );
    const staleArchivedIdSet = new Set(staleArchivedIds);
    const staleUpdatedFiles = [
      ...new Set(
        (initialSnapshot.lessonItems ?? [])
          .filter((lesson) => staleArchivedIdSet.has(lesson.id))
          .map((lesson) => `lessons/${lesson.scope}.md`),
      ),
    ];

    const snapshot =
      staleArchivedIds.length > 0
        ? yield* memory
            .readSnapshotForReflection()
            .pipe(
              Effect.mapError(
                reflectionError(
                  "readSnapshotAfterStaleArchive",
                  "Failed to refresh memory snapshot after stale lesson archival.",
                ),
              ),
            )
        : initialSnapshot;

    const prunedWorking = pruneExpiredWorkingItems(snapshot.workingItems, nowIso);
    const prunedGuardrails = pruneExpiredPauseLines(snapshot.guardrails, nowIso);
    const effectiveSnapshot: ReflectionSnapshot =
      prunedWorking.changed || prunedGuardrails.changed
        ? {
            ...snapshot,
            ...(prunedGuardrails.changed ? { guardrails: prunedGuardrails.markdown } : {}),
            ...(prunedWorking.changed ? { workingItems: prunedWorking.items } : {}),
          }
        : snapshot;

    // Layer 1 gate: custom guardrails + profile + open working dirty/budget check.
    const layer1Decision = shouldRunLayer1Compaction(effectiveSnapshot, nowIso);

    // Layer 2 gate: per-scope dirty incremental reconciliation or weekly full audit.
    const activeLessonsByScope = new Map<string, Array<PersonalLesson>>();
    for (const lesson of effectiveSnapshot.lessonItems ?? []) {
      if (lesson.status !== "active") {
        continue;
      }
      const list = activeLessonsByScope.get(lesson.scope) ?? [];
      list.push(lesson);
      activeLessonsByScope.set(lesson.scope, list);
    }
    const sortedLessonScopes = [...activeLessonsByScope.keys()].toSorted((a, b) => {
      if (a === "global") return -1;
      if (b === "global") return 1;
      return a.localeCompare(b);
    });
    const eligibleLessonScopes: Array<{
      readonly scope: string;
      readonly plan: ScopeLessonCompactionPlan;
    }> = [];
    for (const scope of sortedLessonScopes) {
      const scopeLessons = activeLessonsByScope.get(scope) ?? [];
      const scopeWatermark = effectiveSnapshot.state.compactionWatermarks?.lessonScopes?.[scope];
      const plan = planScopeLessonCompaction(scopeLessons, scopeWatermark, nowIso);
      if (plan.mode !== "skip") {
        eligibleLessonScopes.push({ scope, plan });
      }
    }

    const layer0Mutated = prunedWorking.changed || prunedGuardrails.changed;

    if (!hasSubstantiveMemoryForCompact(effectiveSnapshot) && staleArchivedIds.length === 0) {
      let updatedFiles: ReadonlyArray<string> = [];
      let redactedCount = 0;
      if (layer0Mutated) {
        const appliedPrune = yield* memory
          .applyReflectionUpdates({
            reason: "daily compact deterministic prune",
            pruneExpiredNowIso: nowIso,
            refreshLayer1Watermarks: true,
            statePatch: { lastDailyCompactAt: nowIso },
          })
          .pipe(
            Effect.mapError(
              reflectionError(
                "applyDailyCompactPrune",
                "Failed to persist pruned items during daily compact.",
              ),
            ),
          );
        updatedFiles = appliedPrune.updatedFiles;
        redactedCount = appliedPrune.redactedCount;
        const changedFiles = updatedFiles
          .filter((filePath) => path.basename(filePath) !== "state.json")
          .map((filePath) => path.basename(filePath));
        if (changedFiles.length > 0) {
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
          yield* memory
            .recordActivity({
              kind: "reflection",
              outcome: "acted",
              title: "每日记忆整理：清理过期条目",
              summary: `已清理过期工作项或静音指令并更新 ${changedFiles.join("、")}，其余长期记忆暂无可压缩内容。`,
              reason: "每日例行记忆整理",
              scope: "global",
              contextJson: encodeUnknownJson({
                mode: "daily_compact",
                scannedThreads: 0,
                reflectedThreads: 0,
                updatedFiles: changedFiles,
                lessonsAdded: 0,
                lessonsUpdated: 0,
                lessonsArchived: 0,
                staleArchivedCount: 0,
                compactedScopes: [],
              }),
              refsJson: null,
              model: null,
              inputTokens: 0,
              outputTokens: 0,
              durationMs,
            })
            .pipe(Effect.ignore);
          const dailyTargetThreadId = selectLatestNonOptOutReflectedThreadId(appliedPrune.state);
          if (dailyTargetThreadId !== undefined) {
            yield* memory
              .enqueueFeedbackSampleCard({
                dimension: "reflection",
                externalId: `personal-feedback:reflection:daily_compact:${DateTime.toEpochMillis(now)}`,
                title: "每日记忆整理结果是否准确？",
                summary: `已清理过期工作项或静音指令并更新 ${changedFiles.join("、")}。`,
                targetType: "daily_compact",
                targetId: `daily_compact:${nowIso}`,
                threadId: dailyTargetThreadId,
                scope: "global",
                meta: {
                  mode: "daily_compact",
                  updatedFiles: changedFiles,
                  lessonsAdded: 0,
                  lessonsUpdated: 0,
                  lessonsArchived: 0,
                  staleArchivedCount: 0,
                },
                nowIso,
              })
              .pipe(Effect.ignore);
          }
        }
      }
      return {
        mode: "daily_compact",
        skipped: true,
        reason: "empty_memory",
        scannedThreads: 0,
        reflectedThreads: 0,
        updatedFiles,
        redactedCount,
      };
    }

    // If neither Layer 1 nor any Layer 2 lesson scope needs LLM compaction, finish deterministically (0 tokens).
    if (!layer1Decision.run && eligibleLessonScopes.length === 0) {
      const appliedState = yield* memory
        .applyReflectionUpdates({
          reason:
            staleArchivedIds.length > 0
              ? `daily compact deterministic archival (${staleArchivedIds.length} stale lessons)`
              : "daily compact noop check",
          ...(layer0Mutated ? { pruneExpiredNowIso: nowIso } : {}),
          refreshLayer1Watermarks: layer0Mutated,
          statePatch: { lastDailyCompactAt: nowIso },
        })
        .pipe(
          Effect.mapError(
            reflectionError(
              "applyDailyCompactDeterministic",
              "Failed to persist daily compact state after deterministic maintenance.",
            ),
          ),
        );
      const allUpdatedFiles = [...new Set([...staleUpdatedFiles, ...appliedState.updatedFiles])];
      const changedFiles = allUpdatedFiles
        .filter((filePath) => path.basename(filePath) !== "state.json")
        .map((filePath) => path.basename(filePath));
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
      const activityOutcome: PersonalActivityOutcome =
        staleArchivedIds.length > 0 || changedFiles.length > 0 ? "acted" : "noop";
      yield* memory
        .recordActivity({
          kind: "reflection",
          outcome: activityOutcome,
          title:
            staleArchivedIds.length > 0
              ? `每日记忆整理：自动归档 ${staleArchivedIds.length} 条长期未命中经验`
              : activityOutcome === "acted"
                ? `每日记忆整理：清理 ${changedFiles.length} 个文件`
                : "每日记忆整理：当前记忆已精炼",
          summary:
            staleArchivedIds.length > 0
              ? `已自动归档 ${staleArchivedIds.length} 条超过 ${STALE_ZERO_HIT_LESSON_DAYS} 天零命中的经验，其余内容无新增变更。`
              : "已检查长期记忆与待办，无脏变更且未超预算，跳过模型调用。",
          reason: "执行每日记忆去重与衰减归档",
          scope: "global",
          contextJson: encodeUnknownJson({
            mode: "daily_compact",
            scannedThreads: 0,
            reflectedThreads: 0,
            updatedFiles: changedFiles,
            lessonsAdded: 0,
            lessonsUpdated: 0,
            lessonsArchived: 0,
            staleArchivedCount: staleArchivedIds.length,
            compactedScopes: [],
          }),
          refsJson: null,
          model: null,
          inputTokens: 0,
          outputTokens: 0,
          durationMs,
        })
        .pipe(Effect.ignore);

      if (activityOutcome === "acted") {
        const dailyTargetThreadId = selectLatestNonOptOutReflectedThreadId(appliedState.state);
        if (dailyTargetThreadId !== undefined) {
          yield* memory
            .enqueueFeedbackSampleCard({
              dimension: "reflection",
              externalId: `personal-feedback:reflection:daily_compact:${DateTime.toEpochMillis(now)}`,
              title: "每日记忆整理结果是否准确？",
              summary:
                staleArchivedIds.length > 0
                  ? `已自动归档 ${staleArchivedIds.length} 条长期未命中经验。`
                  : `已更新 ${changedFiles.join("、")}。`,
              targetType: "daily_compact",
              targetId: `daily_compact:${nowIso}`,
              threadId: dailyTargetThreadId,
              scope: "global",
              meta: {
                mode: "daily_compact",
                updatedFiles: changedFiles,
                lessonsAdded: 0,
                lessonsUpdated: 0,
                lessonsArchived: 0,
                staleArchivedCount: staleArchivedIds.length,
              },
              nowIso,
            })
            .pipe(Effect.ignore);
        }
      }

      return {
        mode: "daily_compact",
        skipped: false,
        scannedThreads: 0,
        reflectedThreads: 0,
        updatedFiles: allUpdatedFiles,
        redactedCount: appliedState.redactedCount,
      };
    }

    const modelSelection = yield* resolveReflectionModelSelection(snapshot.state);
    const modelUsed = formatModelUsed(modelSelection);
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalPromptRedactedCount = 0;
    let attemptedLlmCalls = 0;
    let malformedLlmCalls = 0;
    let failedLlmCalls = 0;
    let lastLlmError: PersonalReflectionError | null = null;
    let layer1Succeeded = false;

    let mergedProfile: string | undefined;
    let mergedGuardrailsCustomReplace: string | undefined;
    const mergedLessonAdds: Array<ReflectionLessonAddInput> = [];
    const mergedLessonUpdatesById = new Map<string, ReflectionLessonUpdateInput>();
    const mergedLessonArchivesById = new Map<string, ReflectionLessonArchiveInput>();
    const mergedLessonsAppendMap = new Map<string, Array<string>>();
    const mergedWorkingClosuresById = new Map<string, "done" | "dismissed">();
    const mergedWorkingUpserts: Array<
      NonNullable<ReflectionUpdatesInput["workingItemsUpsert"]>[number]
    > = [];
    const summaries: Array<string> = [];
    const reasons: Array<string> = [];
    const compactedScopes: Array<string> = [];
    const nextLessonScopeWatermarks: Record<string, LessonScopeCompactionWatermark> = {};

    const mergeParsedDirectives = (parsed: ParsedReflectionOutput) => {
      if (parsed.summary) summaries.push(parsed.summary);
      if (parsed.reason) reasons.push(parsed.reason);
      if (parsed.lessonAdds) {
        for (const item of parsed.lessonAdds) {
          mergedLessonAdds.push(item);
        }
      }
      if (parsed.lessonUpdates) {
        for (const item of parsed.lessonUpdates) {
          mergedLessonUpdatesById.set(item.id, item);
        }
      }
      if (parsed.lessonArchives) {
        for (const item of parsed.lessonArchives) {
          mergedLessonArchivesById.set(item.id, item);
        }
      }
      if (parsed.lessonsAppend) {
        for (const [scope, bullets] of Object.entries(parsed.lessonsAppend)) {
          const existing = mergedLessonsAppendMap.get(scope) ?? [];
          for (const bullet of bullets) {
            if (!existing.includes(bullet)) {
              existing.push(bullet);
            }
          }
          mergedLessonsAppendMap.set(scope, existing);
        }
      }
      for (const closure of parsed.workingClosures) {
        mergedWorkingClosuresById.set(closure.id, closure.status);
      }
      if (parsed.workingItemsUpsert) {
        for (const item of parsed.workingItemsUpsert) {
          mergedWorkingUpserts.push(item);
        }
      }
    };

    let layer1RejectedProfile = false;
    let layer1RejectedGuardrails = false;
    const malformedDiagnosticsList: Array<
      MalformedReflectionDiagnostics & {
        readonly stage: string;
        readonly scope?: string | undefined;
        readonly retried: boolean;
      }
    > = [];

    // Layer 1: Joint review of Custom Guardrails + Profile + Open Working items.
    if (layer1Decision.run) {
      attemptedLlmCalls += 1;
      const promptResult = buildDailyCompactPrompt({ snapshot: effectiveSnapshot, nowIso });
      const finalPromptSanitized = sanitizePersonalText(promptResult.prompt);
      totalPromptRedactedCount += promptResult.redactedCount + finalPromptSanitized.redactedCount;

      const invoked = yield* invokeAndParseReflection({
        operation: "generateDailyCompact",
        prompt: finalPromptSanitized.text,
        modelSelection,
        nowIso,
      });
      totalInputTokens += invoked.inputTokens;
      totalOutputTokens += invoked.outputTokens;

      if (invoked.diagnostics !== null) {
        malformedLlmCalls += 1;
        malformedDiagnosticsList.push({
          ...invoked.diagnostics,
          stage: "layer1",
          retried: invoked.retried,
        });
        yield* Effect.logWarning(
          "Personal daily compact (Layer 1) returned malformed XML tags; skipping that pass.",
          { modelUsed, retried: invoked.retried, ...invoked.diagnostics },
        );
      } else {
        layer1Succeeded = true;
        const safeReplacements = yield* filterTruncatedReplacements({
          mode: "daily_compact",
          parsed: invoked.parsed,
          truncatedProfile: promptResult.truncatedProfile,
          truncatedGuardrailsCustom: promptResult.truncatedGuardrailsCustom,
        });
        layer1RejectedProfile = safeReplacements.rejectedProfile;
        layer1RejectedGuardrails = safeReplacements.rejectedGuardrailsCustom;
        if (safeReplacements.profile !== undefined) {
          mergedProfile = safeReplacements.profile;
        }
        if (safeReplacements.guardrailsCustomReplace !== undefined) {
          mergedGuardrailsCustomReplace = safeReplacements.guardrailsCustomReplace;
        }
        mergeParsedDirectives(invoked.parsed);
      }
    }

    // Layer 2: Per-scope lesson compaction (incremental dirty reconciliation or weekly full audit).
    for (const { scope, plan } of eligibleLessonScopes) {
      compactedScopes.push(scope);
      let scopeSucceeded = true;
      for (let batchIndex = 0; batchIndex < plan.batches.length; batchIndex += 1) {
        const batch = plan.batches[batchIndex];
        if (!batch || batch.length === 0) {
          continue;
        }
        attemptedLlmCalls += 1;
        const scopePrompt = buildScopeLessonCompactPrompt({
          scope,
          lessons: batch,
          nowIso,
          batchIndex,
          batchTotal: plan.batches.length,
          compactMode: plan.mode === "full" ? "full" : "incremental",
          ...(plan.mode === "incremental" ? { dirtyLessonIds: plan.dirtyLessonIds } : {}),
        });
        const sanitizedPrompt = sanitizePersonalText(scopePrompt.prompt);
        totalPromptRedactedCount += scopePrompt.redactedCount + sanitizedPrompt.redactedCount;

        const invoked = yield* invokeAndParseReflection({
          operation: "generateDailyCompactScopeLessons",
          prompt: sanitizedPrompt.text,
          modelSelection,
          nowIso,
        }).pipe(
          Effect.catch((error) => {
            totalInputTokens += estimateTokens(sanitizedPrompt.text);
            failedLlmCalls += 1;
            scopeSucceeded = false;
            lastLlmError = error;
            return Effect.logWarning(
              "Personal daily compact (scope lessons) LLM call failed; continuing with remaining batches.",
              {
                modelUsed,
                scope,
                batchIndex,
                totalBatches: plan.batches.length,
                error: error instanceof Error ? error.message : String(error),
              },
            ).pipe(Effect.as(null));
          }),
        );
        if (invoked === null) {
          continue;
        }
        totalInputTokens += invoked.inputTokens;
        totalOutputTokens += invoked.outputTokens;

        if (invoked.diagnostics !== null) {
          malformedLlmCalls += 1;
          scopeSucceeded = false;
          malformedDiagnosticsList.push({
            ...invoked.diagnostics,
            stage: "scope_lessons",
            scope,
            retried: invoked.retried,
          });
          yield* Effect.logWarning(
            "Personal daily compact (scope lessons) returned malformed XML tags; skipping batch safely.",
            {
              modelUsed,
              scope,
              batchIndex,
              totalBatches: plan.batches.length,
              retried: invoked.retried,
              ...invoked.diagnostics,
            },
          );
          continue;
        }
        mergeParsedDirectives(invoked.parsed);
      }

      if (scopeSucceeded) {
        const prevScopeWm = effectiveSnapshot.state.compactionWatermarks?.lessonScopes?.[scope];
        nextLessonScopeWatermarks[scope] =
          plan.mode === "full"
            ? {
                lastFullCompactAt: nowIso,
                lastIncrementalCompactAt: nowIso,
              }
            : {
                lastFullCompactAt: prevScopeWm?.lastFullCompactAt ?? null,
                lastIncrementalCompactAt: nowIso,
              };
      }
    }

    if (
      attemptedLlmCalls > 0 &&
      failedLlmCalls === attemptedLlmCalls &&
      staleArchivedIds.length === 0 &&
      !layer0Mutated &&
      lastLlmError !== null
    ) {
      return yield* Effect.fail(lastLlmError);
    }

    if (
      attemptedLlmCalls > 0 &&
      malformedLlmCalls > 0 &&
      malformedLlmCalls + failedLlmCalls === attemptedLlmCalls &&
      staleArchivedIds.length === 0 &&
      !layer0Mutated
    ) {
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
      const errMsg = "Malformed XML tags in daily compact reflection output.";
      yield* memory
        .recordActivity({
          kind: "reflection",
          outcome: "error",
          title: "每日记忆整理失败：输出格式异常",
          summary: `模型 ${modelUsed} 返回的整理标签格式异常，未写入任何改动。`,
          reason: "执行每日记忆去重与压缩",
          scope: "global",
          contextJson: encodeUnknownJson({
            mode: "daily_compact",
            scannedThreads: 0,
            reflectedThreads: 0,
            updatedFiles: [],
            lessonsAdded: 0,
            lessonsUpdated: 0,
            lessonsArchived: 0,
            staleArchivedCount: 0,
            compactedScopes,
            ...(malformedDiagnosticsList.length > 0
              ? { malformedDiagnostics: malformedDiagnosticsList }
              : {}),
          }),
          refsJson: null,
          model: modelUsed,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        mode: "daily_compact",
        skipped: true,
        reason: "malformed_reflection_output",
        scannedThreads: 0,
        reflectedThreads: 0,
        updatedFiles: [],
        redactedCount: totalPromptRedactedCount,
        modelUsed,
      };
    }

    const mergedLessonUpdates = [...mergedLessonUpdatesById.values()];
    const mergedLessonArchives = [...mergedLessonArchivesById.values()];
    const mergedLessonsAppend =
      mergedLessonsAppendMap.size > 0
        ? Object.fromEntries(mergedLessonsAppendMap.entries())
        : undefined;
    const mergedWorkingClosures = [...mergedWorkingClosuresById.entries()].map(([id, status]) => ({
      id,
      status,
    }));

    const expectedWorkingSignature = computeLayer1CompactionHashes({
      profile: snapshot.profile,
      guardrails: snapshot.guardrails,
      workingItems: snapshot.workingItems,
    }).workingSignatureHash;
    const refreshLayer1Watermarks = layer1Succeeded
      ? {
          profile: !layer1RejectedProfile,
          guardrails: !layer1RejectedGuardrails,
          working: true,
        }
      : !layer1Decision.run && layer0Mutated
        ? true
        : undefined;

    const updates: ReflectionUpdatesInput = {
      reason: "daily compact",
      ...(mergedProfile !== undefined ? { profile: mergedProfile } : {}),
      ...(mergedGuardrailsCustomReplace !== undefined
        ? { guardrailsCustomReplace: mergedGuardrailsCustomReplace }
        : {}),
      ...(mergedLessonAdds.length > 0 ? { lessonAdds: mergedLessonAdds } : {}),
      ...(mergedLessonUpdates.length > 0 ? { lessonUpdates: mergedLessonUpdates } : {}),
      ...(mergedLessonArchives.length > 0 ? { lessonArchives: mergedLessonArchives } : {}),
      ...(mergedLessonsAppend !== undefined ? { lessonsAppend: mergedLessonsAppend } : {}),
      pruneExpiredNowIso: nowIso,
      ...(mergedWorkingClosures.length > 0 ? { workingClosures: mergedWorkingClosures } : {}),
      ...(mergedWorkingUpserts.length > 0 ? { workingItemsUpsert: mergedWorkingUpserts } : {}),
      expectedBaseHashes: {
        ...(snapshot.contentHashes !== undefined
          ? {
              profile: snapshot.contentHashes.profile,
              ...(snapshot.contentHashes.guardrails !== undefined
                ? { guardrails: snapshot.contentHashes.guardrails }
                : {}),
              lessons: snapshot.contentHashes.lessons,
            }
          : {}),
        workingSignature: expectedWorkingSignature,
      },
      ...(refreshLayer1Watermarks !== undefined ? { refreshLayer1Watermarks } : {}),
      statePatch: {
        lastDailyCompactAt: nowIso,
        ...(Object.keys(nextLessonScopeWatermarks).length > 0
          ? { compactionWatermarks: { lessonScopes: nextLessonScopeWatermarks } }
          : {}),
      },
    };

    const applied = yield* memory
      .applyReflectionUpdates(updates)
      .pipe(
        Effect.mapError(
          reflectionError(
            "applyDailyCompactUpdates",
            "Failed to persist daily compact reflection updates.",
          ),
        ),
      );

    const allUpdatedFiles = [...new Set([...staleUpdatedFiles, ...applied.updatedFiles])];
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
    const changedFiles = allUpdatedFiles
      .filter((filePath) => path.basename(filePath) !== "state.json")
      .map((filePath) => path.basename(filePath));
    const {
      added: lessonsAdded,
      updated: lessonsUpdated,
      archived: lessonsArchived,
    } = applied.lessonCounts;
    const lessonDeltaText = formatLessonDeltaSummary(applied.lessonCounts);
    const activityOutcome: PersonalActivityOutcome =
      changedFiles.length > 0 ||
      staleArchivedIds.length > 0 ||
      lessonsAdded > 0 ||
      lessonsUpdated > 0 ||
      lessonsArchived > 0
        ? "acted"
        : "noop";
    const summaryText =
      summaries.length > 0
        ? summaries.join("；")
        : activityOutcome === "acted"
          ? [
              staleArchivedIds.length > 0
                ? `自动归档 ${staleArchivedIds.length} 条长期未命中经验`
                : null,
              lessonDeltaText,
              changedFiles.length > 0 ? `更新了 ${changedFiles.join("、")}` : null,
            ]
              .filter((part): part is string => part !== null)
              .join("，") + "。"
          : "已审查当前长期记忆与待办，结构清晰无需调整。";

    yield* memory
      .recordActivity({
        kind: "reflection",
        outcome: activityOutcome,
        title:
          activityOutcome === "acted"
            ? `每日记忆整理：优化 ${Math.max(changedFiles.length, staleArchivedIds.length > 0 ? 1 : 0)} 项记忆`
            : "每日记忆整理：当前记忆已精炼",
        summary: summaryText,
        reason: reasons[0] ?? "执行每日记忆去重与瘦身",
        scope: "global",
        contextJson: encodeUnknownJson({
          mode: "daily_compact",
          scannedThreads: 0,
          reflectedThreads: 0,
          updatedFiles: changedFiles,
          lessonsAdded,
          lessonsUpdated,
          lessonsArchived,
          staleArchivedCount: staleArchivedIds.length,
          compactedScopes,
        }),
        refsJson: null,
        model: modelUsed,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        durationMs,
      })
      .pipe(Effect.ignore);

    if (activityOutcome === "acted") {
      const dailyTargetThreadId = selectLatestNonOptOutReflectedThreadId(applied.state);
      if (dailyTargetThreadId !== undefined) {
        yield* memory
          .enqueueFeedbackSampleCard({
            dimension: "reflection",
            externalId: `personal-feedback:reflection:daily_compact:${DateTime.toEpochMillis(now)}`,
            title: "每日记忆整理结果是否准确？",
            summary: summaryText,
            targetType: "daily_compact",
            targetId: `daily_compact:${nowIso}`,
            threadId: dailyTargetThreadId,
            scope: "global",
            meta: {
              mode: "daily_compact",
              updatedFiles: changedFiles,
              lessonsAdded,
              lessonsUpdated,
              lessonsArchived,
              staleArchivedCount: staleArchivedIds.length,
            },
            nowIso,
          })
          .pipe(Effect.ignore);
      }
    }

    return {
      mode: "daily_compact",
      skipped: false,
      scannedThreads: 0,
      reflectedThreads: 0,
      updatedFiles: allUpdatedFiles,
      redactedCount: totalPromptRedactedCount + applied.redactedCount,
      modelUsed,
    };
  });

  const isPersonalAgentEnabled = Effect.fn("PersonalReflectionService.isPersonalAgentEnabled")(
    function* () {
      return yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.enablePersonalAgent),
        Effect.orElseSucceed(() => false),
      );
    },
  );

  const executeReflection = Effect.fn("PersonalReflectionService.executeReflection")(function* (
    input?: ReflectNowInput,
  ): Effect.fn.Return<ReflectionRunResult, PersonalReflectionError> {
    const mode: ReflectionMode = input?.mode ?? "incremental";
    if (!(yield* isPersonalAgentEnabled())) {
      return {
        mode,
        skipped: true,
        reason: "disabled",
        scannedThreads: 0,
        reflectedThreads: 0,
        updatedFiles: [],
        redactedCount: 0,
      };
    }
    const startedMs = yield* Clock.currentTimeMillis;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);

    const runEffect = Effect.gen(function* () {
      const snapshot = yield* memory
        .readSnapshotForReflection()
        .pipe(
          Effect.mapError(
            reflectionError("readSnapshot", "Failed to read personal memory snapshot."),
          ),
        );

      if (mode === "daily_compact") {
        return yield* runDailyCompact(snapshot, now, nowIso, startedMs);
      }
      return yield* runIncremental(snapshot, now, nowIso, startedMs, input?.lookbackDays);
    });

    return yield* runEffect.pipe(
      Effect.tapError((err) =>
        Effect.gen(function* () {
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
          yield* memory
            .recordActivity({
              kind: "reflection",
              outcome: "error",
              title: mode === "daily_compact" ? "每日记忆整理失败" : "增量记忆反思失败",
              summary: `执行记忆反思时发生错误：${err.message}`,
              reason: mode === "daily_compact" ? "执行每日记忆去重与压缩" : "执行增量记忆反思",
              scope: "global",
              contextJson: encodeUnknownJson({
                mode,
                scannedThreads: 0,
                reflectedThreads: 0,
                updatedFiles: [],
              }),
              refsJson: null,
              model: null,
              inputTokens: 0,
              outputTokens: 0,
              durationMs,
              error: err.message,
            })
            .pipe(Effect.ignore);
        }),
      ),
    );
  });

  const reflectNow: PersonalReflectionServiceShape["reflectNow"] = Effect.fn(
    "PersonalReflectionService.reflectNow",
  )(function* (input?: ReflectNowInput) {
    return yield* Effect.acquireUseRelease(
      Ref.update(inFlightCountRef, (count) => count + 1),
      () => runLock.withPermit(executeReflection(input)),
      () => Ref.update(inFlightCountRef, (count) => Math.max(0, count - 1)),
    );
  });

  const reflectIfIdle = Effect.fn("PersonalReflectionService.reflectIfIdle")(function* (
    input: ReflectNowInput,
  ): Effect.fn.Return<ReflectionRunResult, PersonalReflectionError> {
    const mode: ReflectionMode = input.mode ?? "incremental";
    return yield* Effect.acquireUseRelease(
      Ref.modify(inFlightCountRef, (count) =>
        count > 0 ? ([false, count] as const) : ([true, count + 1] as const),
      ),
      (acquired) =>
        acquired
          ? runLock.withPermit(executeReflection(input))
          : Effect.succeed({
              mode,
              skipped: true,
              reason: "already_running",
              scannedThreads: 0,
              reflectedThreads: 0,
              updatedFiles: [],
              redactedCount: 0,
            } satisfies ReflectionRunResult),
      (acquired) =>
        acquired ? Ref.update(inFlightCountRef, (count) => Math.max(0, count - 1)) : Effect.void,
    );
  });

  const enableScheduler = options.enableScheduler ?? true;
  if (enableScheduler) {
    const initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    const incrementalIntervalMs = Math.max(
      10,
      options.incrementalIntervalMs ?? DEFAULT_INCREMENTAL_INTERVAL_MS,
    );
    const dailyCompactIntervalMs = Math.max(
      10,
      options.dailyCompactIntervalMs ?? DEFAULT_DAILY_COMPACT_INTERVAL_MS,
    );

    const runScheduledTick = Effect.fn("PersonalReflectionService.scheduledTick")(function* () {
      if (!(yield* isPersonalAgentEnabled())) {
        return;
      }
      const incrementalResult = yield* reflectIfIdle({ mode: "incremental" }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Scheduled incremental personal reflection failed.", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (incrementalResult !== null && incrementalResult.reason === "already_running") {
        return;
      }

      const snapshot = yield* memory.readSnapshotForReflection().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read snapshot for scheduled daily compact.", {
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (snapshot === null) {
        return;
      }

      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = DateTime.formatIso(now);
      if (isDailyCompactDue(snapshot, nowMs, nowIso, dailyCompactIntervalMs)) {
        yield* reflectIfIdle({ mode: "daily_compact" }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Scheduled daily personal compact failed.", { cause }).pipe(
              Effect.asVoid,
            ),
          ),
        );
      }
    });

    const schedulerLoop = Effect.gen(function* () {
      if (initialDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(initialDelayMs));
      }
      while (true) {
        const exit = yield* Effect.exit(runScheduledTick());
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterrupts(exit.cause)) {
            return yield* Effect.failCause(exit.cause);
          }
          yield* Effect.logWarning("Unexpected personal reflection scheduler failure.", {
            cause: exit.cause,
          });
        }
        yield* Effect.sleep(Duration.millis(incrementalIntervalMs));
      }
    });

    yield* Effect.forkScoped(schedulerLoop);
  }

  return PersonalReflectionService.of({
    reflectNow,
  });
});

export const makeLayer = (
  options: PersonalReflectionServiceOptions = {},
): Layer.Layer<
  PersonalReflectionService,
  never,
  | PersonalMemoryService
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | TextGeneration.TextGeneration
  | ServerSettings.ServerSettingsService
  | FileSystem.FileSystem
  | Path.Path
> => Layer.effect(PersonalReflectionService, make(options));

export const layer = makeLayer({ enableScheduler: true });
