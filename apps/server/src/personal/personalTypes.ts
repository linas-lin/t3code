import { ModelSelection } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const WorkingPriority = Schema.Literals(["high", "medium", "low"]);
export type WorkingPriority = typeof WorkingPriority.Type;

export const WorkingStatus = Schema.Literals(["open", "done", "dismissed"]);
export type WorkingStatus = typeof WorkingStatus.Type;

export const WorkingUpdateAction = Schema.Literals(["reminded", "done", "dismiss"]);
export type WorkingUpdateAction = typeof WorkingUpdateAction.Type;

export const WorkingItem = Schema.Struct({
  id: Schema.String,
  priority: WorkingPriority,
  scope: Schema.String,
  reminded: Schema.Boolean,
  status: WorkingStatus,
  expiresAt: Schema.NullOr(Schema.String),
  remindAt: Schema.NullOr(Schema.String),
  sourceThreadIds: Schema.Array(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  summary: Schema.String,
});
export type WorkingItem = typeof WorkingItem.Type;

export const PersonalTaskSource = Schema.Literals([
  "inbox",
  "reflection",
  "user",
  "migrated_working",
]);
export type PersonalTaskSource = typeof PersonalTaskSource.Type;

export const PersonalTaskTriggerMode = Schema.Literals(["auto", "on_chat"]);
export type PersonalTaskTriggerMode = typeof PersonalTaskTriggerMode.Type;

export const PersonalTaskActionKind = Schema.Literals(["remind", "analyze"]);
export type PersonalTaskActionKind = typeof PersonalTaskActionKind.Type;

export const PersonalTaskStatus = Schema.Literals([
  "pending",
  "running",
  "ready",
  "snoozed",
  "done",
  "dismissed",
]);
export type PersonalTaskStatus = typeof PersonalTaskStatus.Type;

export const PersonalTask = Schema.Struct({
  id: Schema.String,
  source: PersonalTaskSource,
  sourceRef: Schema.NullOr(Schema.String),
  title: Schema.String,
  detail: Schema.String,
  scope: Schema.String,
  keywords: Schema.Array(Schema.String),
  triggerMode: PersonalTaskTriggerMode,
  actionKind: PersonalTaskActionKind,
  priority: WorkingPriority,
  status: PersonalTaskStatus,
  reminded: Schema.Boolean,
  remindAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  nextRunAt: Schema.NullOr(Schema.String),
  cooldownMinutes: Schema.Number,
  runCount: Schema.Number,
  lastRunAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  preparedBrief: Schema.NullOr(Schema.String),
  detailPath: Schema.NullOr(Schema.String),
  sourceThreadIds: Schema.Array(Schema.String),
  analysisThreadId: Schema.NullOr(Schema.String),
  inboxSource: Schema.NullOr(Schema.String),
  inboxExternalId: Schema.NullOr(Schema.String),
  inboxItemId: Schema.NullOr(Schema.Number),
  deliveredInboxExternalId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PersonalTask = typeof PersonalTask.Type;

export const HeartbeatOutcome = Schema.Literals(["noop", "triage", "analyzed", "error"]);
export type HeartbeatOutcome = typeof HeartbeatOutcome.Type;

export const HeartbeatRunRecord = Schema.Struct({
  id: Schema.Number,
  ranAt: Schema.String,
  outcome: HeartbeatOutcome,
  inboxDelta: Schema.Number,
  tasksDue: Schema.Number,
  triageActionsJson: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  tokensEstimated: Schema.Boolean,
  durationMs: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type HeartbeatRunRecord = typeof HeartbeatRunRecord.Type;

export const HeartbeatWindowStats = Schema.Struct({
  totalRuns: Schema.Number,
  noopRuns: Schema.Number,
  triageRuns: Schema.Number,
  analyzedRuns: Schema.Number,
  failedAnalyzeRuns: Schema.Number,
  errorRuns: Schema.Number,
  totalInputTokens: Schema.Number,
  totalOutputTokens: Schema.Number,
  autoClosedCount: Schema.Number,
  pushedInboxCount: Schema.Number,
});
export type HeartbeatWindowStats = typeof HeartbeatWindowStats.Type;

export const HeartbeatStatsSummary = Schema.Struct({
  last24h: HeartbeatWindowStats,
  last7d: HeartbeatWindowStats,
  recentRuns: Schema.Array(HeartbeatRunRecord),
});
export type HeartbeatStatsSummary = typeof HeartbeatStatsSummary.Type;

export const PersonalActivityKind = Schema.Literals([
  "heartbeat",
  "analyze",
  "reflection",
  "memory",
]);
export type PersonalActivityKind = typeof PersonalActivityKind.Type;

export const PersonalActivityOutcome = Schema.Literals(["acted", "noop", "suppressed", "error"]);
export type PersonalActivityOutcome = typeof PersonalActivityOutcome.Type;

export interface PersonalActivityRefs {
  readonly taskId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly inboxItemIds?: ReadonlyArray<number> | undefined;
  readonly detailPath?: string | undefined;
  readonly heartbeatRunId?: number | undefined;
}

export const PersonalActivityRecord = Schema.Struct({
  id: Schema.Number,
  createdAt: Schema.String,
  kind: PersonalActivityKind,
  outcome: PersonalActivityOutcome,
  title: Schema.String,
  summary: Schema.String,
  reason: Schema.String,
  scope: Schema.String,
  contextJson: Schema.NullOr(Schema.String),
  refsJson: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  durationMs: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
export type PersonalActivityRecord = typeof PersonalActivityRecord.Type;

export interface PersonalActivityInput {
  readonly createdAt?: string | undefined;
  readonly kind: PersonalActivityKind;
  readonly outcome: PersonalActivityOutcome;
  readonly title: string;
  readonly summary: string;
  readonly reason: string;
  readonly scope?: string | null | undefined;
  readonly contextJson?: string | null | undefined;
  readonly refsJson?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly error?: string | null | undefined;
}

export interface PersonalActivityListFilter {
  readonly kind?: ReadonlyArray<PersonalActivityKind> | undefined;
  readonly outcome?: ReadonlyArray<PersonalActivityOutcome> | undefined;
  readonly includeNoop?: boolean | undefined;
  readonly scope?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly beforeId?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface PersonalActivityListResult {
  readonly items: ReadonlyArray<PersonalActivityRecord>;
  readonly total: number;
  readonly nextBeforeId: number | null;
}

export const PersonalLessonStatus = Schema.Literals(["active", "archived"]);
export type PersonalLessonStatus = typeof PersonalLessonStatus.Type;

export const PersonalLessonSource = Schema.Literals(["user", "agent", "reflection", "migrated_md"]);
export type PersonalLessonSource = typeof PersonalLessonSource.Type;

export const PersonalLesson = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  title: Schema.String,
  body: Schema.String,
  keywords: Schema.Array(Schema.String),
  source: PersonalLessonSource,
  status: PersonalLessonStatus,
  hitCount: Schema.Number,
  lastHitAt: Schema.NullOr(Schema.String),
  sourceThreadIds: Schema.Array(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PersonalLesson = typeof PersonalLesson.Type;

export interface PersonalLessonListFilter {
  readonly scope?: string | null | undefined;
  readonly status?: PersonalLessonStatus | "all" | ReadonlyArray<PersonalLessonStatus> | undefined;
  readonly limit?: number | undefined;
}

export interface PersonalLessonUpsertInput {
  readonly id?: string | undefined;
  readonly scope?: string | null | undefined;
  readonly title?: string | undefined;
  readonly body: string;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly source?: PersonalLessonSource | undefined;
  readonly status?: PersonalLessonStatus | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface PersonalLessonPatchInput {
  readonly scope?: string | null | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly source?: PersonalLessonSource | undefined;
  readonly status?: PersonalLessonStatus | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
}

export interface PersonalMemoryOverview {
  readonly guardrails: string;
  readonly profile: string;
  readonly lessons: ReadonlyArray<{ readonly scope: string; readonly content: string }>;
  readonly lessonItems: ReadonlyArray<PersonalLesson>;
  readonly state: PersonalState;
}

export const ThreadReflectionCursor = Schema.Struct({
  lastMessageCount: Schema.Number,
  lastUpdatedAt: Schema.String,
  lastReflectedAt: Schema.String,
});
export type ThreadReflectionCursor = typeof ThreadReflectionCursor.Type;

export const LessonScopeCompactionWatermark = Schema.Struct({
  lastIncrementalCompactAt: Schema.NullOr(Schema.String),
  lastFullCompactAt: Schema.NullOr(Schema.String),
});
export type LessonScopeCompactionWatermark = typeof LessonScopeCompactionWatermark.Type;

export const CompactionWatermarks = Schema.Struct({
  profileHash: Schema.optional(Schema.NullOr(Schema.String)),
  guardrailsCustomHash: Schema.optional(Schema.NullOr(Schema.String)),
  workingSignatureHash: Schema.optional(Schema.NullOr(Schema.String)),
  lessonScopes: Schema.optional(Schema.Record(Schema.String, LessonScopeCompactionWatermark)),
});
export type CompactionWatermarks = typeof CompactionWatermarks.Type;

export const PersonalState = Schema.Struct({
  version: Schema.Literal(1),
  reflectionModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  threadCursors: Schema.Record(Schema.String, ThreadReflectionCursor),
  optOutThreadIds: Schema.Array(Schema.String),
  lastIncrementalAt: Schema.NullOr(Schema.String),
  lastDailyCompactAt: Schema.NullOr(Schema.String),
  compactionWatermarks: Schema.optional(CompactionWatermarks),
});
export type PersonalState = typeof PersonalState.Type;

export const DEFAULT_PERSONAL_STATE: PersonalState = {
  version: 1,
  reflectionModelSelection: null,
  threadCursors: {},
  optOutThreadIds: [],
  lastIncrementalAt: null,
  lastDailyCompactAt: null,
};

export const PersonalNoteTarget = Schema.Literals(["profile", "guardrails", "lesson", "working"]);
export type PersonalNoteTarget = typeof PersonalNoteTarget.Type;

export const MemorySearchMatch = Schema.Struct({
  source: Schema.String,
  scope: Schema.String,
  line: Schema.Number,
  snippet: Schema.String,
  score: Schema.Number,
});
export type MemorySearchMatch = typeof MemorySearchMatch.Type;

export const PersonalContextBuildInput = Schema.Struct({
  threadId: Schema.String,
  projectSlug: Schema.optional(Schema.NullOr(Schema.String)),
  projectTitle: Schema.optional(Schema.NullOr(Schema.String)),
  userPrompt: Schema.optional(Schema.NullOr(Schema.String)),
  nowIso: Schema.String,
  maxBytes: Schema.optional(Schema.Number),
});
export type PersonalContextBuildInput = typeof PersonalContextBuildInput.Type;

export class PersonalStoreError extends Schema.TaggedError<
  PersonalStoreError,
  { readonly brand: unique symbol }
>()("PersonalStoreError", {
  operation: Schema.String,
  targetPath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const suffix = this.targetPath === undefined ? "" : ` (${this.targetPath})`;
    return `Personal memory store operation "${this.operation}" failed${suffix}.`;
  }
}

export interface MemorySearchInput {
  readonly query: string;
  readonly scope?: string | null | undefined;
  readonly limit?: number | undefined;
}

export interface AddNoteInput {
  readonly target: PersonalNoteTarget;
  readonly content: string;
  readonly scope?: string | null | undefined;
  readonly title?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly source?: PersonalLessonSource | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly remindAt?: string | null | undefined;
  readonly sourceThreadId?: string | null | undefined;
  readonly reason?: string | undefined;
}

export interface AddNoteResult {
  readonly target: PersonalNoteTarget;
  readonly path: string;
  readonly scope: string;
  readonly redactedCount: number;
  readonly workingItem?: WorkingItem | undefined;
  readonly lessonId?: string | undefined;
}

export interface WorkingItemUpsertInput {
  readonly id?: string | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly scope?: string | null | undefined;
  readonly reminded?: boolean | undefined;
  readonly status?: WorkingStatus | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly remindAt?: string | null | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
  readonly summary: string;
}

export interface WorkingClosureInput {
  readonly id: string;
  readonly status: "done" | "dismissed";
}

export interface ReflectionContentHashes {
  readonly profile: string;
  readonly guardrails?: string | undefined;
  readonly lessons: Readonly<Record<string, string>>;
}

export interface ReflectionExpectedBaseHashes {
  readonly profile?: string | undefined;
  readonly guardrails?: string | undefined;
  readonly workingSignature?: string | undefined;
  readonly lessons?: Readonly<Record<string, string>> | undefined;
}

export interface ReflectionLessonAddInput {
  readonly scope?: string | null | undefined;
  readonly title?: string | undefined;
  readonly body: string;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
}

export interface ReflectionLessonUpdateInput {
  readonly id: string;
  readonly scope?: string | null | undefined;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
}

export interface ReflectionLessonArchiveInput {
  readonly id: string;
  readonly reason?: string | undefined;
}

export interface ReflectionSnapshot {
  readonly guardrails: string;
  readonly profile: string;
  readonly workingItems: ReadonlyArray<WorkingItem>;
  readonly lessons: Readonly<Record<string, string>>;
  readonly lessonItems?: ReadonlyArray<PersonalLesson> | undefined;
  readonly state: PersonalState;
  readonly contentHashes?: ReflectionContentHashes | undefined;
}

export interface Layer1WatermarkRefreshRegions {
  readonly profile?: boolean | undefined;
  readonly guardrails?: boolean | undefined;
  readonly working?: boolean | undefined;
}

export interface ReflectionUpdatesInput {
  readonly reason?: string | undefined;
  readonly profile?: string | undefined;
  readonly guardrailsAppend?: ReadonlyArray<string> | undefined;
  readonly guardrailsCustomReplace?: string | undefined;
  readonly lessonsReplace?: Readonly<Record<string, string>> | undefined;
  readonly lessonsAppend?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  readonly lessonAdds?: ReadonlyArray<ReflectionLessonAddInput> | undefined;
  readonly lessonUpdates?: ReadonlyArray<ReflectionLessonUpdateInput> | undefined;
  readonly lessonArchives?: ReadonlyArray<ReflectionLessonArchiveInput> | undefined;
  readonly workingItemsReplace?: ReadonlyArray<WorkingItem> | undefined;
  readonly workingItemsUpsert?: ReadonlyArray<WorkingItemUpsertInput> | undefined;
  readonly workingClosures?: ReadonlyArray<WorkingClosureInput> | undefined;
  readonly pruneExpiredNowIso?: string | undefined;
  readonly expectedBaseHashes?: ReflectionExpectedBaseHashes | undefined;
  readonly reflectedThreadIds?: ReadonlyArray<string> | undefined;
  readonly refreshLayer1Watermarks?: boolean | Layer1WatermarkRefreshRegions | undefined;
  readonly statePatch?: Partial<Omit<PersonalState, "version">> | undefined;
}

export interface ReflectionLessonCounts {
  readonly added: number;
  readonly updated: number;
  readonly archived: number;
}

export interface ReflectionUpdatesResult {
  readonly updatedFiles: ReadonlyArray<string>;
  readonly redactedCount: number;
  readonly state: PersonalState;
  readonly lessonCounts: ReflectionLessonCounts;
}

export interface PersonalLessonRecallRecord {
  readonly id: number;
  readonly threadId: string;
  readonly scope: string;
  readonly promptSnippet: string;
  readonly matchedLessonIds: ReadonlyArray<string>;
  readonly matchedCount: number;
  readonly activeCandidateCount: number;
  readonly createdAt: string;
}

export interface PersonalLessonRecallInput {
  readonly threadId: string;
  readonly scope?: string | null | undefined;
  readonly promptSnippet?: string | null | undefined;
  readonly matchedLessonIds: ReadonlyArray<string>;
  readonly activeCandidateCount: number;
}

export interface PersonalLessonRecallListFilter {
  readonly scope?: string | null | undefined;
  readonly matchedOnly?: boolean | undefined;
  readonly sinceIso?: string | undefined;
  readonly limit?: number | undefined;
}

export interface PersonalLessonRecallTopLesson {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly hitCount: number;
  readonly windowHits: number;
  readonly status: PersonalLessonStatus;
}

export interface PersonalLessonRecallSummary {
  readonly windowDays: number;
  readonly totalTurns: number;
  readonly matchedTurns: number;
  readonly hitRate: number;
  readonly totalMatches: number;
  readonly activeLessons: number;
  readonly archivedLessons: number;
  readonly zeroHitActiveLessons: number;
  readonly topLessons: ReadonlyArray<PersonalLessonRecallTopLesson>;
  readonly recentRecalls: ReadonlyArray<PersonalLessonRecallRecord>;
}

export interface PersonalTaskUpsertInput {
  readonly id?: string | undefined;
  readonly source?: PersonalTaskSource | undefined;
  readonly sourceRef?: string | null | undefined;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly scope?: string | null | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly triggerMode?: PersonalTaskTriggerMode | undefined;
  readonly actionKind?: PersonalTaskActionKind | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly status?: PersonalTaskStatus | undefined;
  readonly reminded?: boolean | undefined;
  readonly remindAt?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly nextRunAt?: string | null | undefined;
  readonly cooldownMinutes?: number | undefined;
  readonly runCount?: number | undefined;
  readonly lastRunAt?: string | null | undefined;
  readonly lastError?: string | null | undefined;
  readonly preparedBrief?: string | null | undefined;
  readonly detailPath?: string | null | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
  readonly analysisThreadId?: string | null | undefined;
  readonly inboxSource?: string | null | undefined;
  readonly inboxExternalId?: string | null | undefined;
  readonly inboxItemId?: number | null | undefined;
  readonly deliveredInboxExternalId?: string | null | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface PersonalTaskPatchInput {
  readonly source?: PersonalTaskSource | undefined;
  readonly sourceRef?: string | null | undefined;
  readonly title?: string | undefined;
  readonly detail?: string | undefined;
  readonly scope?: string | null | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly triggerMode?: PersonalTaskTriggerMode | undefined;
  readonly actionKind?: PersonalTaskActionKind | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly status?: PersonalTaskStatus | undefined;
  readonly reminded?: boolean | undefined;
  readonly remindAt?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly nextRunAt?: string | null | undefined;
  readonly cooldownMinutes?: number | undefined;
  readonly runCount?: number | undefined;
  readonly lastRunAt?: string | null | undefined;
  readonly lastError?: string | null | undefined;
  readonly preparedBrief?: string | null | undefined;
  readonly detailPath?: string | null | undefined;
  readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
  readonly analysisThreadId?: string | null | undefined;
  readonly inboxSource?: string | null | undefined;
  readonly inboxExternalId?: string | null | undefined;
  readonly inboxItemId?: number | null | undefined;
  readonly deliveredInboxExternalId?: string | null | undefined;
}

export interface PersonalTaskListFilter {
  readonly status?: PersonalTaskStatus | ReadonlyArray<PersonalTaskStatus> | undefined;
  readonly scope?: string | null | undefined;
  readonly source?: PersonalTaskSource | ReadonlyArray<PersonalTaskSource> | undefined;
  readonly triggerMode?: PersonalTaskTriggerMode | undefined;
  readonly actionKind?: PersonalTaskActionKind | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly includeClosed?: boolean | undefined;
  readonly includeGlobal?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface HeartbeatRunInput {
  readonly ranAt: string;
  readonly outcome: HeartbeatOutcome;
  readonly inboxDelta?: number | undefined;
  readonly tasksDue?: number | undefined;
  readonly triageActionsJson?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly tokensEstimated?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly error?: string | null | undefined;
}

export const PersonalFeedbackRating = Schema.Literals(["helpful", "neutral", "unhelpful"]);
export type PersonalFeedbackRating = typeof PersonalFeedbackRating.Type;

export const PersonalFeedbackDimension = Schema.Literals([
  "recall",
  "analyze",
  "triage",
  "reflection",
  "reminder",
  "drift_nudge",
  "other",
]);
export type PersonalFeedbackDimension = typeof PersonalFeedbackDimension.Type;

const VALID_FEEDBACK_DIMENSIONS = new Set<PersonalFeedbackDimension>([
  "recall",
  "analyze",
  "triage",
  "reflection",
  "reminder",
  "drift_nudge",
  "other",
]);

const VALID_FEEDBACK_RATINGS = new Set<PersonalFeedbackRating>(["helpful", "neutral", "unhelpful"]);

export function normalizePersonalFeedbackDimension(raw: string): PersonalFeedbackDimension {
  const normalized = raw.trim().toLowerCase();
  return VALID_FEEDBACK_DIMENSIONS.has(normalized as PersonalFeedbackDimension)
    ? (normalized as PersonalFeedbackDimension)
    : "other";
}

export function parsePersonalFeedbackRequestBody(
  body: unknown,
):
  | { readonly ok: true; readonly value: PersonalFeedbackInput }
  | { readonly ok: false; readonly error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.dimension !== "string" || record.dimension.trim().length === 0) {
    return { ok: false, error: 'Field "dimension" must be a non-empty string.' };
  }
  if (
    typeof record.rating !== "string" ||
    !VALID_FEEDBACK_RATINGS.has(record.rating as PersonalFeedbackRating)
  ) {
    return { ok: false, error: 'Field "rating" must be "helpful", "neutral", or "unhelpful".' };
  }
  const optionalStringFields = [
    "targetType",
    "targetId",
    "threadId",
    "scope",
    "summary",
    "inboxExternalId",
  ] as const;
  for (const field of optionalStringFields) {
    const val = record[field];
    if (val !== undefined && val !== null && typeof val !== "string") {
      return { ok: false, error: `Field "${field}" must be a string or null.` };
    }
  }
  if (
    record.inboxItemId !== undefined &&
    record.inboxItemId !== null &&
    (typeof record.inboxItemId !== "number" || !Number.isInteger(record.inboxItemId))
  ) {
    return { ok: false, error: 'Field "inboxItemId" must be an integer or null.' };
  }
  if (
    record.meta !== undefined &&
    record.meta !== null &&
    (typeof record.meta !== "object" || Array.isArray(record.meta))
  ) {
    return { ok: false, error: 'Field "meta" must be a JSON object or null.' };
  }

  return {
    ok: true,
    value: {
      dimension: record.dimension.trim(),
      rating: record.rating as PersonalFeedbackRating,
      ...(record.targetType !== undefined
        ? { targetType: record.targetType as string | null }
        : {}),
      ...(record.targetId !== undefined ? { targetId: record.targetId as string | null } : {}),
      ...(record.threadId !== undefined ? { threadId: record.threadId as string | null } : {}),
      ...(record.scope !== undefined ? { scope: record.scope as string | null } : {}),
      ...(record.summary !== undefined ? { summary: record.summary as string | null } : {}),
      ...(record.inboxItemId !== undefined
        ? { inboxItemId: record.inboxItemId as number | null }
        : {}),
      ...(record.inboxExternalId !== undefined
        ? { inboxExternalId: record.inboxExternalId as string | null }
        : {}),
      ...(record.meta !== undefined
        ? { meta: record.meta as Readonly<Record<string, unknown>> | null }
        : {}),
    },
  };
}

export const PersonalFeedbackRecord = Schema.Struct({
  id: Schema.Number,
  dimension: PersonalFeedbackDimension,
  rating: PersonalFeedbackRating,
  targetType: Schema.NullOr(Schema.String),
  targetId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  scope: Schema.String,
  inboxItemId: Schema.NullOr(Schema.Number),
  inboxExternalId: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  metaJson: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type PersonalFeedbackRecord = typeof PersonalFeedbackRecord.Type;

export interface PersonalFeedbackInput {
  readonly dimension: string;
  readonly rating: PersonalFeedbackRating;
  readonly targetType?: string | null | undefined;
  readonly targetId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly scope?: string | null | undefined;
  readonly inboxItemId?: number | null | undefined;
  readonly inboxExternalId?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly meta?: Readonly<Record<string, unknown>> | null | undefined;
  readonly metaJson?: string | null | undefined;
}

export interface PersonalFeedbackRecordResult {
  readonly recorded: boolean;
  readonly reason?: string | undefined;
  readonly feedback?: PersonalFeedbackRecord | undefined;
}

export interface PersonalFeedbackListFilter {
  readonly days?: number | undefined;
  readonly dimension?: PersonalFeedbackDimension | undefined;
  readonly rating?: PersonalFeedbackRating | undefined;
  readonly limit?: number | undefined;
  readonly nowIso?: string | undefined;
}

export const PersonalFeedbackDimensionStats = Schema.Struct({
  dimension: PersonalFeedbackDimension,
  total: Schema.Number,
  helpful: Schema.Number,
  neutral: Schema.Number,
  unhelpful: Schema.Number,
  helpfulRate: Schema.Number,
});
export type PersonalFeedbackDimensionStats = typeof PersonalFeedbackDimensionStats.Type;

export const PersonalFeedbackStatsSummary = Schema.Struct({
  windowDays: Schema.Number,
  total: Schema.Number,
  helpful: Schema.Number,
  neutral: Schema.Number,
  unhelpful: Schema.Number,
  helpfulRate: Schema.Number,
  byDimension: Schema.Array(PersonalFeedbackDimensionStats),
});
export type PersonalFeedbackStatsSummary = typeof PersonalFeedbackStatsSummary.Type;
