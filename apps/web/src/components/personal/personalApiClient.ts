import type { ModelSelection } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const PERSONAL_API_ROUTE = "/api/personal";

export const MIN_HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MIN_ANALYSIS_TIMEOUT_MS = 30_000;
export const MAX_ANALYSIS_TIMEOUT_MS = 900_000;
export const MAX_DAILY_ANALYZE_LIMIT = 100;

export type HeartbeatAutoTriageMode = "auto" | "suggest" | "off";

export interface HeartbeatConfig {
  readonly autoTriageMode: HeartbeatAutoTriageMode;
  readonly intervalMs: number;
  readonly dailyAnalyzeLimit: number;
  readonly analysisTimeoutMs: number;
  readonly feedbackEnabled: boolean;
}

export interface HeartbeatConfigPatch {
  readonly autoTriageMode?: HeartbeatAutoTriageMode;
  readonly intervalMs?: number;
  readonly dailyAnalyzeLimit?: number;
  readonly analysisTimeoutMs?: number;
  readonly feedbackEnabled?: boolean;
}

export type PersonalFeedbackRating = "helpful" | "neutral" | "unhelpful";

export type PersonalFeedbackDimension =
  | "recall"
  | "analyze"
  | "triage"
  | "reflection"
  | "reminder"
  | "drift_nudge"
  | "other";

export interface PersonalFeedbackDimensionStats {
  readonly dimension: PersonalFeedbackDimension;
  readonly total: number;
  readonly helpful: number;
  readonly neutral: number;
  readonly unhelpful: number;
  readonly helpfulRate: number;
}

export interface PersonalFeedbackStatsSummary {
  readonly windowDays: number;
  readonly total: number;
  readonly helpful: number;
  readonly neutral: number;
  readonly unhelpful: number;
  readonly helpfulRate: number;
  readonly byDimension: ReadonlyArray<PersonalFeedbackDimensionStats>;
}

export type HeartbeatOutcome = "noop" | "triage" | "analyzed" | "error";

export interface HeartbeatRunRecord {
  readonly id: number;
  readonly ranAt: string;
  readonly outcome: HeartbeatOutcome;
  readonly inboxDelta: number;
  readonly tasksDue: number;
  readonly triageActionsJson: string | null;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly tokensEstimated: boolean;
  readonly durationMs: number;
  readonly error: string | null;
}

export interface HeartbeatWindowStats {
  readonly totalRuns: number;
  readonly noopRuns: number;
  readonly triageRuns: number;
  readonly analyzedRuns: number;
  readonly failedAnalyzeRuns?: number;
  readonly errorRuns: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly autoClosedCount: number;
  readonly pushedInboxCount: number;
}

export interface HeartbeatStatsSummary {
  readonly last24h: HeartbeatWindowStats;
  readonly last7d: HeartbeatWindowStats;
  readonly recentRuns: ReadonlyArray<HeartbeatRunRecord>;
}

export interface PersonalMemoryLesson {
  readonly scope: string;
  readonly content: string;
}

export type PersonalLessonStatus = "active" | "archived";
export type PersonalLessonSource = "user" | "agent" | "reflection" | "migrated_md";

export interface PersonalLesson {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly body: string;
  readonly keywords: ReadonlyArray<string>;
  readonly source: PersonalLessonSource;
  readonly status: PersonalLessonStatus;
  readonly hitCount: number;
  readonly lastHitAt: string | null;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalLessonListFilter {
  readonly scope?: string;
  readonly status?: PersonalLessonStatus | "all";
}

export interface PersonalLessonListResponse {
  readonly enabled: boolean;
  readonly lessons: ReadonlyArray<PersonalLesson>;
}

export interface CreatePersonalLessonInput {
  readonly scope?: string;
  readonly title?: string;
  readonly body: string;
  readonly keywords?: ReadonlyArray<string>;
}

export interface CreatePersonalLessonResponse {
  readonly lesson: PersonalLesson;
  readonly path: string;
  readonly redactedCount: number;
}

export interface PersonalLessonPatchInput {
  readonly title?: string;
  readonly body?: string;
  readonly scope?: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly status?: PersonalLessonStatus;
}

export interface UpdatePersonalLessonResponse {
  readonly lesson: PersonalLesson;
  readonly updatedFiles: ReadonlyArray<string>;
  readonly redactedCount: number;
}

export interface DeletePersonalLessonResponse {
  readonly deleted: boolean;
  readonly id: string;
  readonly updatedFiles: ReadonlyArray<string>;
}

export interface PersonalOverviewMemory {
  readonly guardrails: string;
  readonly profile: string;
  readonly lessons: ReadonlyArray<PersonalMemoryLesson>;
  readonly lessonItems?: ReadonlyArray<PersonalLesson>;
  readonly lastIncrementalAt: string | null;
  readonly lastDailyCompactAt: string | null;
  readonly optOutThreadCount: number;
}

export interface PersonalLessonRecallTopLesson {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly hitCount: number;
  readonly windowHits: number;
  readonly status: PersonalLessonStatus;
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

export interface PersonalLessonRecallsFilter {
  readonly days?: number;
  readonly limit?: number;
  readonly scope?: string;
  readonly matchedOnly?: boolean;
}

export interface PersonalLessonRecallsResponse {
  readonly enabled: boolean;
  readonly summary: PersonalLessonRecallSummary | null;
  readonly recalls: ReadonlyArray<PersonalLessonRecallRecord>;
}

export interface PersonalOverviewResponse {
  readonly enabled: boolean;
  readonly config: HeartbeatConfig | null;
  readonly reflectionModelSelection: ModelSelection | null;
  readonly stats: HeartbeatStatsSummary | null;
  readonly lessonStats?: PersonalLessonRecallSummary | null;
  readonly feedbackStats?: PersonalFeedbackStatsSummary | null;
  readonly memory: PersonalOverviewMemory | null;
}

export type PersonalActivityKind = "heartbeat" | "analyze" | "reflection" | "memory";
export type PersonalActivityOutcome = "acted" | "noop" | "suppressed" | "error";

export interface PersonalActivityRefs {
  readonly taskId?: string;
  readonly threadId?: string;
  readonly inboxItemIds?: ReadonlyArray<number>;
  readonly detailPath?: string;
  readonly heartbeatRunId?: number;
}

export interface PersonalActivityRecord {
  readonly id: number;
  readonly createdAt: string;
  readonly kind: PersonalActivityKind;
  readonly outcome: PersonalActivityOutcome;
  readonly title: string;
  readonly summary: string;
  readonly reason: string;
  readonly scope: string;
  readonly contextJson: string | null;
  readonly refsJson: string | null;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly error: string | null;
}

export interface PersonalActivityListFilter {
  readonly kind?: ReadonlyArray<PersonalActivityKind>;
  readonly outcome?: ReadonlyArray<PersonalActivityOutcome>;
  readonly includeNoop?: boolean;
  readonly scope?: string;
  readonly limit?: number;
  readonly beforeId?: number;
}

export interface PersonalActivityListResponse {
  readonly enabled: boolean;
  readonly items: ReadonlyArray<PersonalActivityRecord>;
  readonly total: number;
  readonly nextBeforeId: number | null;
}

export interface PersonalHeartbeatConfigResponse {
  readonly config: HeartbeatConfig;
}

export interface PersonalModelPatchResponse {
  readonly modelSelection: ModelSelection | null;
}

export interface HeartbeatTickResult {
  readonly skipped: boolean;
  readonly skipReason?: string;
  readonly outcome: HeartbeatOutcome | "skipped";
  readonly inboxAvailable: boolean;
  readonly inboxDeltaCount: number;
  readonly dueTasksCount: number;
  readonly reopenFeedbackCount: number;
  readonly syncedAgentTasks: number;
  readonly driftCheckDue: boolean;
  readonly autoClosedCount: number;
  readonly blockedAutoCloseCount: number;
  readonly digestCount: number;
  readonly upsertedTasksCount: number;
  readonly completedTasksCount: number;
  readonly snoozedTasksCount: number;
  readonly pushedInboxCount: number;
  readonly driftNudgesPushed: number;
  readonly driftNudgesSuppressed: number;
  readonly analyzedTasksCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly error?: string | null;
}

export interface HeartbeatRunResponse {
  readonly result: HeartbeatTickResult;
}

export type ReflectionMode = "incremental" | "daily_compact";

export interface ReflectionRunInput {
  readonly mode?: ReflectionMode;
  readonly lookbackDays?: number;
}

export interface ReflectionRunResult {
  readonly mode: ReflectionMode;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly scannedThreads: number;
  readonly reflectedThreads: number;
  readonly updatedFiles: ReadonlyArray<string>;
  readonly redactedCount: number;
  readonly modelUsed?: string;
}

export interface ReflectionRunResponse {
  readonly result: ReflectionRunResult;
}

export type PersonalNoteTarget = "lesson" | "guardrails" | "profile" | "working";

export interface AddPersonalNoteInput {
  readonly target?: PersonalNoteTarget;
  readonly scope?: string;
  readonly title?: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly content: string;
  readonly reason?: string;
}

export interface AddPersonalNoteResult {
  readonly target: PersonalNoteTarget;
  readonly scope: string;
  readonly filePath?: string;
  readonly path?: string;
  readonly redactedCount: number;
  readonly workingItemId?: string;
  readonly lessonId?: string;
}

export interface AddPersonalNoteResponse {
  readonly result: AddPersonalNoteResult;
}

export type PersonalTaskSource = "inbox" | "reflection" | "user" | "migrated_working";
export type PersonalTaskTriggerMode = "auto" | "on_chat";
export type PersonalTaskActionKind = "remind" | "analyze";
export type PersonalTaskPriority = "high" | "medium" | "low";
export type PersonalTaskStatus = "pending" | "running" | "ready" | "snoozed" | "done" | "dismissed";

export interface PersonalTask {
  readonly id: string;
  readonly source: PersonalTaskSource;
  readonly sourceRef: string | null;
  readonly title: string;
  readonly detail: string;
  readonly scope: string;
  readonly keywords: ReadonlyArray<string>;
  readonly triggerMode: PersonalTaskTriggerMode;
  readonly actionKind: PersonalTaskActionKind;
  readonly priority: PersonalTaskPriority;
  readonly status: PersonalTaskStatus;
  readonly reminded: boolean;
  readonly remindAt: string | null;
  readonly expiresAt: string | null;
  readonly nextRunAt: string | null;
  readonly cooldownMinutes: number;
  readonly runCount: number;
  readonly lastRunAt: string | null;
  readonly lastError: string | null;
  readonly preparedBrief: string | null;
  readonly detailPath: string | null;
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly analysisThreadId: string | null;
  readonly inboxSource: string | null;
  readonly inboxExternalId: string | null;
  readonly inboxItemId: number | null;
  readonly deliveredInboxExternalId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersonalTaskListFilter {
  readonly status?: ReadonlyArray<PersonalTaskStatus>;
  readonly scope?: string;
  readonly triggerMode?: PersonalTaskTriggerMode;
  readonly actionKind?: PersonalTaskActionKind;
  readonly source?: PersonalTaskSource;
  readonly limit?: number;
}

export interface PersonalTaskListResponse {
  readonly enabled: boolean;
  readonly tasks: ReadonlyArray<PersonalTask>;
}

export interface PersonalTaskPatchInput {
  readonly status?: PersonalTaskStatus;
  readonly priority?: PersonalTaskPriority;
  readonly triggerMode?: PersonalTaskTriggerMode;
  readonly actionKind?: PersonalTaskActionKind;
  readonly remindAt?: string | null;
  readonly nextRunAt?: string | null;
}

export interface PersonalTaskPatchResponse {
  readonly task: PersonalTask;
}

export interface PersonalTaskTriggerInput {
  readonly reason?: string;
  readonly force?: boolean;
}

export interface PersonalTaskTriggerResult {
  readonly taskId: string;
  readonly triggered: boolean;
  readonly status: PersonalTaskStatus;
  readonly analysisThreadId: string | null;
  readonly message: string;
}

export interface PersonalTaskTriggerResponse {
  readonly result: PersonalTaskTriggerResult;
}

export class PersonalApiError extends Schema.TaggedError<PersonalApiError>()("PersonalApiError", {
  detail: Schema.String,
  status: Schema.Number,
  code: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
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

export async function requestPersonalApiJson<T>(
  path: string,
  init: {
    // Desktop renderer sends cross-origin requests; server CORS only permits GET, POST, and OPTIONS.
    readonly method?: "GET" | "POST";
    readonly body?: unknown;
    readonly searchParams?: Record<string, string>;
    readonly errorPrefix?: string;
  } = {},
): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(`${PERSONAL_API_ROUTE}${path}`, init.searchParams);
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

  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  } & T;
  if (!response.ok) {
    const prefix = init.errorPrefix ?? "Personal Agent request failed";
    throw new PersonalApiError({
      detail: payload.error || `${prefix} (${response.status})`,
      status: response.status,
      ...(payload.code !== undefined ? { code: payload.code } : {}),
    });
  }
  return payload;
}

export function fetchPersonalOverview(): Promise<PersonalOverviewResponse> {
  return requestPersonalApiJson<PersonalOverviewResponse>("/overview");
}

export function fetchPersonalActivities(
  filter: PersonalActivityListFilter = {},
): Promise<PersonalActivityListResponse> {
  const searchParams: Record<string, string> = {};
  if (filter.kind && filter.kind.length > 0) {
    searchParams.kind = filter.kind.join(",");
  }
  if (filter.outcome && filter.outcome.length > 0) {
    searchParams.outcome = filter.outcome.join(",");
  }
  if (filter.includeNoop !== undefined) {
    searchParams.includeNoop = filter.includeNoop ? "true" : "false";
  }
  if (filter.scope && filter.scope.trim().length > 0) {
    searchParams.scope = filter.scope.trim();
  }
  if (filter.limit !== undefined) {
    searchParams.limit = String(filter.limit);
  }
  if (filter.beforeId !== undefined) {
    searchParams.beforeId = String(filter.beforeId);
  }
  return requestPersonalApiJson<PersonalActivityListResponse>(
    "/activity",
    Object.keys(searchParams).length > 0 ? { searchParams } : {},
  );
}

export function updatePersonalHeartbeatConfig(
  patch: HeartbeatConfigPatch,
): Promise<PersonalHeartbeatConfigResponse> {
  return requestPersonalApiJson<PersonalHeartbeatConfigResponse>("/heartbeat/config", {
    method: "POST",
    body: patch,
  });
}

export function updatePersonalModel(
  modelSelection: ModelSelection | null,
): Promise<PersonalModelPatchResponse> {
  return requestPersonalApiJson<PersonalModelPatchResponse>("/model", {
    method: "POST",
    body: { modelSelection },
  });
}

export function runPersonalHeartbeatNow(
  input: { readonly force?: boolean } = {},
): Promise<HeartbeatRunResponse> {
  return requestPersonalApiJson<HeartbeatRunResponse>("/heartbeat/run", {
    method: "POST",
    body: input,
  });
}

export function runPersonalReflectionNow(
  input: ReflectionRunInput = {},
): Promise<ReflectionRunResponse> {
  return requestPersonalApiJson<ReflectionRunResponse>("/reflect/run", {
    method: "POST",
    body: input,
  });
}

export function addPersonalNote(input: AddPersonalNoteInput): Promise<AddPersonalNoteResponse> {
  return requestPersonalApiJson<AddPersonalNoteResponse>("/notes", {
    method: "POST",
    body: input,
  });
}

export function fetchPersonalLessons(
  filter: PersonalLessonListFilter = {},
): Promise<PersonalLessonListResponse> {
  const searchParams: Record<string, string> = {};
  if (filter.scope && filter.scope.trim().length > 0) {
    searchParams.scope = filter.scope.trim();
  }
  if (filter.status !== undefined) {
    searchParams.status = filter.status;
  }
  return requestPersonalApiJson<PersonalLessonListResponse>(
    "/lessons",
    Object.keys(searchParams).length > 0 ? { searchParams } : {},
  );
}

export function fetchPersonalLessonRecalls(
  filter: PersonalLessonRecallsFilter = {},
): Promise<PersonalLessonRecallsResponse> {
  const searchParams: Record<string, string> = {};
  if (filter.days !== undefined) {
    searchParams.days = String(filter.days);
  }
  if (filter.limit !== undefined) {
    searchParams.limit = String(filter.limit);
  }
  if (filter.scope && filter.scope.trim().length > 0) {
    searchParams.scope = filter.scope.trim();
  }
  if (filter.matchedOnly !== undefined) {
    searchParams.matchedOnly = String(filter.matchedOnly);
  }
  return requestPersonalApiJson<PersonalLessonRecallsResponse>(
    "/lessons/recalls",
    Object.keys(searchParams).length > 0 ? { searchParams } : {},
  );
}

export function createPersonalLesson(
  input: CreatePersonalLessonInput,
): Promise<CreatePersonalLessonResponse> {
  return requestPersonalApiJson<CreatePersonalLessonResponse>("/lessons", {
    method: "POST",
    body: input,
  });
}

export function updatePersonalLesson(
  id: string,
  patch: PersonalLessonPatchInput,
): Promise<UpdatePersonalLessonResponse> {
  return requestPersonalApiJson<UpdatePersonalLessonResponse>(
    `/lessons/${encodeURIComponent(id)}`,
    {
      method: "POST",
      body: patch,
    },
  );
}

export function deletePersonalLesson(id: string): Promise<DeletePersonalLessonResponse> {
  return requestPersonalApiJson<DeletePersonalLessonResponse>(
    `/lessons/${encodeURIComponent(id)}/delete`,
    {
      method: "POST",
    },
  );
}

export function fetchPersonalTasks(
  filter: PersonalTaskListFilter = {},
): Promise<PersonalTaskListResponse> {
  const searchParams: Record<string, string> = {};
  if (filter.status && filter.status.length > 0) {
    searchParams.status = filter.status.join(",");
  }
  if (filter.scope && filter.scope.trim().length > 0) {
    searchParams.scope = filter.scope.trim();
  }
  if (filter.triggerMode !== undefined) {
    searchParams.triggerMode = filter.triggerMode;
  }
  if (filter.actionKind !== undefined) {
    searchParams.actionKind = filter.actionKind;
  }
  if (filter.source !== undefined) {
    searchParams.source = filter.source;
  }
  if (filter.limit !== undefined) {
    searchParams.limit = String(filter.limit);
  }
  return requestPersonalApiJson<PersonalTaskListResponse>(
    "/tasks",
    Object.keys(searchParams).length > 0 ? { searchParams } : {},
  );
}

export function patchPersonalTask(
  id: string,
  patch: PersonalTaskPatchInput,
): Promise<PersonalTaskPatchResponse> {
  return requestPersonalApiJson<PersonalTaskPatchResponse>(`/tasks/${encodeURIComponent(id)}`, {
    method: "POST",
    body: patch,
  });
}

export function triggerPersonalTask(
  id: string,
  input: PersonalTaskTriggerInput = {},
): Promise<PersonalTaskTriggerResponse> {
  return requestPersonalApiJson<PersonalTaskTriggerResponse>(
    `/tasks/${encodeURIComponent(id)}/trigger`,
    {
      method: "POST",
      body: input,
    },
  );
}
