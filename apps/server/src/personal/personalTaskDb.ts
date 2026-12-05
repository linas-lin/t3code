// @effect-diagnostics nodeBuiltinImport:off -- personal.db uses synchronous node:sqlite with deterministic local paths.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { DateTime } from "effect";

import { GLOBAL_MEMORY_SCOPE, normalizeMemoryScope } from "./personalPaths.ts";
import { REDACTED_VALUE, sanitizePersonalText } from "./personalSanitizer.ts";
import {
  normalizePersonalFeedbackDimension,
  type HeartbeatOutcome,
  type HeartbeatRunInput,
  type HeartbeatRunRecord,
  type HeartbeatStatsSummary,
  type HeartbeatWindowStats,
  type PersonalActivityInput,
  type PersonalActivityKind,
  type PersonalActivityListFilter,
  type PersonalActivityListResult,
  type PersonalActivityOutcome,
  type PersonalActivityRecord,
  type PersonalFeedbackDimension,
  type PersonalFeedbackDimensionStats,
  type PersonalFeedbackInput,
  type PersonalFeedbackListFilter,
  type PersonalFeedbackRating,
  type PersonalFeedbackRecord,
  type PersonalFeedbackStatsSummary,
  type PersonalLesson,
  type PersonalLessonListFilter,
  type PersonalLessonPatchInput,
  type PersonalLessonRecallInput,
  type PersonalLessonRecallListFilter,
  type PersonalLessonRecallRecord,
  type PersonalLessonRecallSummary,
  type PersonalLessonRecallTopLesson,
  type PersonalLessonSource,
  type PersonalLessonStatus,
  type PersonalLessonUpsertInput,
  type PersonalTask,
  type PersonalTaskActionKind,
  type PersonalTaskListFilter,
  type PersonalTaskPatchInput,
  type PersonalTaskSource,
  type PersonalTaskStatus,
  type PersonalTaskTriggerMode,
  type PersonalTaskUpsertInput,
  type WorkingItem,
  type WorkingPriority,
  type WorkingStatus,
} from "./personalTypes.ts";

export const MAX_PREPARED_BRIEF_CHARS = 1500;
const DEFAULT_COOLDOWN_MINUTES = 60;
const DEFAULT_RECENT_HEARTBEAT_LIMIT = 20;
const MAX_FALLBACK_KEYWORDS = 8;
const ACTIVITY_RETENTION_DAYS = 14;
const ACTIVITY_MAX_ROWS = 2000;
const DEFAULT_ACTIVITY_LIST_LIMIT = 50;
const MAX_ACTIVITY_LIST_LIMIT = 200;
const LESSON_RECALL_RETENTION_DAYS = 30;
const LESSON_RECALL_PRUNE_INTERVAL = 50;
const MAX_LESSON_RECALL_ROWS = 5000;
const MAX_LESSON_RECALL_PROMPT_CHARS = 160;
const DEFAULT_LESSON_RECALL_WINDOW_DAYS = 7;
const DEFAULT_LESSON_RECALL_LIMIT = 20;
const MAX_LESSON_RECALL_LIST_LIMIT = 500;
const TOP_RECALLED_LESSONS_LIMIT = 5;
const FEEDBACK_RETENTION_DAYS = 90;
const FEEDBACK_MAX_ROWS = 5000;
const DEFAULT_FEEDBACK_WINDOW_DAYS = 14;
const MAX_FEEDBACK_WINDOW_DAYS = 90;
const DEFAULT_FEEDBACK_LIST_LIMIT = 50;
const MAX_FEEDBACK_LIST_LIMIT = 200;
const MAX_FEEDBACK_SUMMARY_CHARS = 240;
const MAX_FEEDBACK_META_JSON_CHARS = 4000;
const MAX_FEEDBACK_META_DEPTH = 6;
const MAX_FEEDBACK_SHORT_TEXT_CHARS = 200;
const SENSITIVE_META_KEY_EXACT_RE =
  /^(?:password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|authorization|cookie|set-cookie|x-api-key|x-ct-plugin-token|bearer)$/i;
const SENSITIVE_META_KEY_SUBSTRING_RE = /(?:secret|token|password|private[_-]?key|api[_-]?key)/i;
const ALREADY_REDACTED_META_VALUE_RE = /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i;

const ENGLISH_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "for",
  "with",
  "from",
  "this",
  "that",
  "these",
  "those",
  "into",
  "onto",
  "about",
  "after",
  "before",
  "check",
  "todo",
  "task",
  "remind",
  "reminder",
  "please",
  "need",
  "needs",
  "have",
  "has",
  "had",
  "will",
  "should",
  "must",
  "can",
  "not",
  "are",
  "was",
  "were",
  "been",
]);

const CJK_STOP_PHRASES = new Set([
  "提醒",
  "一下",
  "帮我",
  "需要",
  "处理",
  "跟进",
  "检查",
  "看看",
  "明天",
  "今天",
  "稍后",
  "记得",
  "不要",
  "一个",
  "这个",
  "那个",
  "如果",
  "以及",
  "或者",
  "因为",
  "所以",
  "已经",
  "没有",
  "可以",
  "应该",
  "现在",
  "时候",
  "问题",
  "方式",
  "什么",
  "怎么",
  "如何",
  "只是",
  "还是",
  "虽然",
  "但是",
  "关于",
  "我们",
  "他们",
  "你们",
]);

const ZH_WORD_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

const PRIORITY_RANK: Record<WorkingPriority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

interface PersonalTaskRow {
  id: string;
  source: string;
  source_ref: string | null;
  title: string;
  detail: string;
  scope: string;
  keywords_json: string;
  trigger_mode: string;
  action_kind: string;
  priority: string;
  status: string;
  reminded: number;
  remind_at: string | null;
  expires_at: string | null;
  next_run_at: string | null;
  cooldown_minutes: number;
  run_count: number;
  last_run_at: string | null;
  last_error: string | null;
  prepared_brief: string | null;
  detail_path: string | null;
  source_thread_ids_json: string;
  analysis_thread_id: string | null;
  inbox_source: string | null;
  inbox_external_id: string | null;
  inbox_item_id: number | null;
  delivered_inbox_external_id: string | null;
  created_at: string;
  updated_at: string;
}

interface HeartbeatRunRow {
  id: number;
  ran_at: string;
  outcome: string;
  inbox_delta: number;
  tasks_due: number;
  triage_actions_json: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  tokens_estimated: number;
  duration_ms: number;
  error: string | null;
}

interface KvRow {
  value: string;
}

interface PersonalActivityRow {
  id: number;
  created_at: string;
  kind: string;
  outcome: string;
  title: string;
  summary: string;
  reason: string;
  scope: string;
  context_json: string | null;
  refs_json: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  duration_ms: number;
  error: string | null;
}

interface CountRow {
  count: number;
}

interface PersonalLessonRow {
  id: string;
  scope: string;
  title: string;
  body: string;
  keywords_json: string;
  source: string;
  status: string;
  hit_count: number;
  last_hit_at: string | null;
  source_thread_ids_json: string;
  created_at: string;
  updated_at: string;
}

interface PersonalLessonRecallRow {
  id: number;
  thread_id: string;
  scope: string;
  prompt_snippet: string;
  matched_lesson_ids_json: string;
  matched_count: number;
  active_candidate_count: number;
  created_at: string;
}

interface PersonalFeedbackRow {
  id: number;
  dimension: string;
  rating: string;
  target_type: string | null;
  target_id: string | null;
  thread_id: string | null;
  scope: string;
  inbox_item_id: number | null;
  inbox_external_id: string | null;
  summary: string | null;
  meta_json: string | null;
  created_at: string;
}

export interface UpsertPersonalLessonDetailedResult {
  readonly lesson: PersonalLesson;
  readonly redactedCount: number;
  readonly created: boolean;
  readonly deduplicated: boolean;
}

export interface UpdatePersonalLessonDetailedResult {
  readonly lesson: PersonalLesson;
  readonly previousScope: string;
  readonly redactedCount: number;
}

export interface PersonalTaskStatusUpdateOptions {
  readonly reminded?: boolean | undefined;
  readonly remindAt?: string | null | undefined;
  readonly nextRunAt?: string | null | undefined;
  readonly deliveredInboxExternalId?: string | null | undefined;
  readonly lastRunAt?: string | null | undefined;
  readonly lastError?: string | null | undefined;
  readonly preparedBrief?: string | null | undefined;
  readonly detailPath?: string | null | undefined;
  readonly analysisThreadId?: string | null | undefined;
  readonly incrementRunCount?: boolean | undefined;
  readonly nowIso?: string | undefined;
}

export interface UpsertPersonalTaskDetailedResult {
  readonly task: PersonalTask;
  readonly redactedCount: number;
  readonly created: boolean;
}

export interface PersonalTaskDb {
  readonly dbPath: string;
  readonly listTasks: (filter?: PersonalTaskListFilter) => ReadonlyArray<PersonalTask>;
  readonly listTasksInInsertionOrder: () => ReadonlyArray<PersonalTask>;
  readonly getTask: (id: string) => PersonalTask | null;
  readonly getTaskBySourceRef: (sourceRef: string) => PersonalTask | null;
  readonly getTaskByDeliveredInboxExternalId: (externalId: string) => PersonalTask | null;
  readonly upsertTask: (input: PersonalTaskUpsertInput, nowIso: string) => PersonalTask;
  readonly upsertTaskDetailed: (
    input: PersonalTaskUpsertInput,
    nowIso: string,
  ) => UpsertPersonalTaskDetailedResult;
  readonly updateTaskFields: (
    id: string,
    patch: PersonalTaskPatchInput,
    nowIso: string,
  ) => PersonalTask | null;
  readonly updateTaskStatus: (
    id: string,
    status: PersonalTaskStatus,
    opts?: PersonalTaskStatusUpdateOptions,
  ) => PersonalTask | null;
  readonly deleteTask: (id: string) => boolean;
  readonly replaceAllTasks: (tasks: ReadonlyArray<PersonalTask>) => void;
  readonly listDueAutoTasks: (nowIso: string, limit?: number) => ReadonlyArray<PersonalTask>;
  readonly listDueBannerTasks: (nowIso: string) => ReadonlyArray<PersonalTask>;
  readonly recordHeartbeatRun: (run: HeartbeatRunInput) => HeartbeatRunRecord;
  readonly getHeartbeatStats: (nowIso: string, recentLimit?: number) => HeartbeatStatsSummary;
  readonly recordActivity: (input: PersonalActivityInput, nowIso: string) => PersonalActivityRecord;
  readonly listActivities: (filter?: PersonalActivityListFilter) => PersonalActivityListResult;
  readonly listLessons: (filter?: PersonalLessonListFilter) => ReadonlyArray<PersonalLesson>;
  readonly getLesson: (id: string) => PersonalLesson | null;
  readonly upsertLesson: (input: PersonalLessonUpsertInput, nowIso: string) => PersonalLesson;
  readonly upsertLessonDetailed: (
    input: PersonalLessonUpsertInput,
    nowIso: string,
  ) => UpsertPersonalLessonDetailedResult;
  readonly updateLesson: (
    id: string,
    patch: PersonalLessonPatchInput,
    nowIso: string,
  ) => PersonalLesson | null;
  readonly updateLessonDetailed: (
    id: string,
    patch: PersonalLessonPatchInput,
    nowIso: string,
  ) => UpdatePersonalLessonDetailedResult | null;
  readonly deleteLesson: (id: string) => boolean;
  readonly repairLessonRowsPreservingTimestamps: (lessons: ReadonlyArray<PersonalLesson>) => void;
  readonly recordLessonHits: (ids: ReadonlyArray<string>, nowIso: string) => number;
  readonly archiveStaleZeroHitLessons: (cutoffIso: string, nowIso: string) => ReadonlyArray<string>;
  readonly recordLessonRecall: (
    input: PersonalLessonRecallInput,
    nowIso: string,
  ) => PersonalLessonRecallRecord;
  readonly listLessonRecalls: (
    filter?: PersonalLessonRecallListFilter,
  ) => ReadonlyArray<PersonalLessonRecallRecord>;
  readonly getLessonRecallStats: (
    windowDays?: number,
    nowIso?: string,
    recentLimit?: number,
    scope?: string | null,
  ) => PersonalLessonRecallSummary;
  readonly pruneLessonRecalls: (cutoffIso: string, maxRows?: number) => number;
  readonly recordFeedback: (input: PersonalFeedbackInput, nowIso: string) => PersonalFeedbackRecord;
  readonly listFeedback: (
    filter?: PersonalFeedbackListFilter,
  ) => ReadonlyArray<PersonalFeedbackRecord>;
  readonly getFeedbackStats: (options?: {
    readonly days?: number | undefined;
    readonly nowIso?: string | undefined;
  }) => PersonalFeedbackStatsSummary;
  readonly pruneFeedback: (nowIso: string, maxRows?: number) => number;
  readonly runInTransaction: <T>(fn: () => T) => T;
  readonly getKv: (key: string) => string | null;
  readonly setKv: (key: string, value: string, nowIso: string) => void;
  readonly close: () => void;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeUtcIso(value: string): string {
  const ms = parseTimestampMs(value);
  return ms !== null ? DateTime.formatIso(DateTime.makeUnsafe(ms)) : value.trim();
}

function isExpiredAt(expiresAt: string | null, nowMs: number | null): boolean {
  if (!expiresAt || nowMs === null) {
    return false;
  }
  const expMs = parseTimestampMs(expiresAt);
  return expMs !== null && expMs <= nowMs;
}

function isTimestampAfter(value: string | null | undefined, referenceIso: string): boolean {
  const valueMs = parseTimestampMs(value);
  const referenceMs = parseTimestampMs(referenceIso);
  return valueMs !== null && referenceMs !== null && valueMs > referenceMs;
}

function parseJsonStringArray(raw: string | null | undefined): ReadonlyArray<string> {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  } catch {
    return [];
  }
}

function dedupeStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function sanitizeOptionalString(value: string | null | undefined): {
  readonly text: string | null;
  readonly redactedCount: number;
} {
  if (value === null || value === undefined) {
    return { text: null, redactedCount: 0 };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { text: null, redactedCount: 0 };
  }
  const sanitized = sanitizePersonalText(trimmed);
  return { text: sanitized.text, redactedCount: sanitized.redactedCount };
}

function clampPreparedBrief(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_PREPARED_BRIEF_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_PREPARED_BRIEF_CHARS - 1).trimEnd()}…`;
}

function isTruncatedBeforeEllipsis(text: string, endIndex: number): boolean {
  return endIndex >= 0 && endIndex < text.length && text[endIndex] === "…";
}

function extractFallbackKeywords(title: string, detail = ""): ReadonlyArray<string> {
  const combined = `${title}\n${detail}`.trim();
  if (!combined) {
    return [];
  }
  const candidates: Array<string> = [];

  // Preserve issue keys and numeric ticket references first.
  for (const match of combined.matchAll(/\b[A-Z]{2,12}-\d{1,8}\b/g)) {
    candidates.push(match[0]);
  }
  for (const match of combined.matchAll(/#\d{2,8}\b/g)) {
    candidates.push(match[0]);
  }

  // Extract ASCII identifiers / words of length >= 2, skipping ellipsis-truncated fragments.
  for (const match of combined.matchAll(/[A-Za-z][A-Za-z0-9_./:-]{1,40}/g)) {
    const matchEnd = (match.index ?? 0) + match[0].length;
    if (isTruncatedBeforeEllipsis(combined, matchEnd)) {
      continue;
    }
    const token = match[0].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (token.length < 2) continue;
    if (ENGLISH_STOP_WORDS.has(token.toLowerCase())) continue;
    candidates.push(token);
  }

  // Extract CJK contiguous segments (<= 8 chars whole; > 8 chars segmented on word boundaries).
  for (const match of combined.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const segment = match[0];
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + segment.length;
    if (CJK_STOP_PHRASES.has(segment)) continue;
    if (segment.length <= 8) {
      if (!isTruncatedBeforeEllipsis(combined, matchEnd)) {
        candidates.push(segment);
      }
      continue;
    }
    for (const part of ZH_WORD_SEGMENTER.segment(segment)) {
      if (!part.isWordLike) continue;
      const word = part.segment.trim();
      if (word.length < 2 || word.length > 6) continue;
      if (CJK_STOP_PHRASES.has(word)) continue;
      if (isTruncatedBeforeEllipsis(combined, matchStart + part.index + part.segment.length)) {
        continue;
      }
      candidates.push(word);
    }
  }

  return dedupeStrings(candidates).slice(0, MAX_FALLBACK_KEYWORDS);
}

function normalizeSource(value: string | undefined): PersonalTaskSource {
  switch (value) {
    case "inbox":
    case "reflection":
    case "user":
    case "migrated_working":
      return value;
    default:
      return "user";
  }
}

function normalizeTriggerMode(value: string | undefined): PersonalTaskTriggerMode {
  return value === "auto" ? "auto" : "on_chat";
}

function normalizeActionKind(value: string | undefined): PersonalTaskActionKind {
  return value === "analyze" ? "analyze" : "remind";
}

function normalizePriority(value: string | undefined): WorkingPriority {
  if (value === "high" || value === "medium" || value === "low") {
    return value;
  }
  return "medium";
}

function normalizeTaskStatus(value: string | undefined): PersonalTaskStatus {
  switch (value) {
    case "pending":
    case "running":
    case "ready":
    case "snoozed":
    case "done":
    case "dismissed":
      return value;
    default:
      return "pending";
  }
}

function normalizeOutcome(value: string): HeartbeatOutcome {
  switch (value) {
    case "noop":
    case "triage":
    case "analyzed":
    case "error":
      return value;
    default:
      return "error";
  }
}

function normalizeActivityKind(value: string): PersonalActivityKind {
  switch (value) {
    case "heartbeat":
    case "analyze":
    case "reflection":
    case "memory":
      return value;
    default:
      return "heartbeat";
  }
}

function normalizeActivityOutcome(value: string): PersonalActivityOutcome {
  switch (value) {
    case "acted":
    case "noop":
    case "suppressed":
    case "error":
      return value;
    default:
      return "error";
  }
}

function rowToActivityRecord(row: PersonalActivityRow): PersonalActivityRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    kind: normalizeActivityKind(row.kind),
    outcome: normalizeActivityOutcome(row.outcome),
    title: row.title,
    summary: row.summary ?? "",
    reason: row.reason ?? "",
    scope: normalizeMemoryScope(row.scope),
    contextJson: row.context_json ?? null,
    refsJson: row.refs_json ?? null,
    model: row.model ?? null,
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    durationMs: row.duration_ms ?? 0,
    error: row.error ?? null,
  };
}

function normalizeLessonStatus(value: string | undefined): PersonalLessonStatus {
  return value === "archived" ? "archived" : "active";
}

function normalizeLessonSource(value: string | undefined): PersonalLessonSource {
  switch (value) {
    case "user":
    case "agent":
    case "reflection":
    case "migrated_md":
      return value;
    default:
      return "user";
  }
}

function rowToPersonalLesson(row: PersonalLessonRow): PersonalLesson {
  return {
    id: row.id,
    scope: normalizeMemoryScope(row.scope),
    title: row.title,
    body: row.body,
    keywords: [...parseJsonStringArray(row.keywords_json)],
    source: normalizeLessonSource(row.source),
    status: normalizeLessonStatus(row.status),
    hitCount: Math.max(0, Math.trunc(row.hit_count ?? 0)),
    lastHitAt: row.last_hit_at ?? null,
    sourceThreadIds: [...parseJsonStringArray(row.source_thread_ids_json)],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeRecallPromptSnippet(raw: string | null | undefined): string {
  if (!raw) {
    return "";
  }
  const collapsed = sanitizePersonalText(raw).text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_LESSON_RECALL_PROMPT_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_LESSON_RECALL_PROMPT_CHARS - 1).trimEnd()}…`;
}

function rowToPersonalLessonRecall(row: PersonalLessonRecallRow): PersonalLessonRecallRecord {
  const matchedLessonIds = [...parseJsonStringArray(row.matched_lesson_ids_json)];
  return {
    id: Number(row.id),
    threadId: row.thread_id,
    scope: normalizeMemoryScope(row.scope),
    promptSnippet: row.prompt_snippet ?? "",
    matchedLessonIds,
    matchedCount: Math.max(0, Math.trunc(row.matched_count ?? matchedLessonIds.length)),
    activeCandidateCount: Math.max(0, Math.trunc(row.active_candidate_count ?? 0)),
    createdAt: row.created_at,
  };
}

const MAX_LESSON_TITLE_CHARS = 120;
const DERIVED_TITLE_MAX_CHARS = 56;
const LESSON_BOLD_PREFIX_RE =
  /^\*\*([^*\n]{1,120})\*\*(?:\s*(?:\[\d{4}-\d{2}-\d{2}\])?\s*[:：\-—]\s*|\s+)([\s\S]*)$/;
const LESSON_COLON_PREFIX_RE = /^([^:：\n]{2,56})(?:：\s*|:\s+)([\s\S]+)$/;
const LESSON_TRAILING_DATE_RE = /\s*\[(\d{4}-\d{2}-\d{2})\]\s*$/;
const LESSON_EXPLICIT_PREFIX_RE = /^(?:\s*\[\d{4}-\d{2}-\d{2}\])?\s*(?:：\s*|:\s+)([\s\S]+)$/;
const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9_./-]/;

export function extractLessonKeywords(title: string, body = ""): ReadonlyArray<string> {
  return extractFallbackKeywords(title, body);
}

function clampLessonTitle(title: string): string {
  return title.length <= MAX_LESSON_TITLE_CHARS
    ? title
    : `${title.slice(0, MAX_LESSON_TITLE_CHARS - 1).trimEnd()}…`;
}

function stripExplicitTitlePrefix(rawBody: string, explicitTitle: string): string {
  const candidates = [explicitTitle, `**${explicitTitle}**`];
  for (const prefix of candidates) {
    if (!rawBody.startsWith(prefix)) {
      continue;
    }
    const remainder = rawBody.slice(prefix.length);
    const match = LESSON_EXPLICIT_PREFIX_RE.exec(remainder);
    const stripped = match?.[1]?.trim() ?? "";
    if (stripped.length > 0) {
      return stripped;
    }
  }
  return rawBody;
}

function truncateFallbackTitle(source: string, maxChars: number): string {
  if (source.length <= maxChars) {
    return source;
  }
  const limit = Math.max(1, maxChars - 1);
  const minWindowStart = Math.floor(limit * 0.45);
  let cutIndex = -1;

  for (let i = limit; i >= minWindowStart; i -= 1) {
    const ch = source[i - 1] ?? "";
    if (ch === ")" || ch === "）") {
      cutIndex = i;
      break;
    }
    if (
      ch === "，" ||
      ch === "," ||
      ch === "、" ||
      ch === "：" ||
      (ch === ":" && source.slice(i - 1, i + 2) !== "://") ||
      ch.codePointAt(0) === 0x2014
    ) {
      cutIndex = i - 1;
      break;
    }
  }

  if (cutIndex < minWindowStart) {
    cutIndex = limit;
    // Avoid slicing in the middle of an ASCII word or identifier (e.g. `full-access`).
    const leftChar = source[cutIndex - 1] ?? "";
    const rightChar = source[cutIndex] ?? "";
    if (ASCII_TOKEN_CHAR_RE.test(leftChar) && ASCII_TOKEN_CHAR_RE.test(rightChar)) {
      let walked = cutIndex - 1;
      while (walked > 0 && ASCII_TOKEN_CHAR_RE.test(source[walked - 1] ?? "")) {
        walked -= 1;
      }
      if (walked >= 12) {
        cutIndex = walked;
      }
    }
  }

  const head = source
    .slice(0, cutIndex)
    .replace(/[\s,，、:：\-—]+$/, "")
    .trimEnd();
  return head.length > 0 ? `${head}…` : `${source.slice(0, limit).trimEnd()}…`;
}

export function deriveLessonTitleAndBody(input: {
  readonly title?: string | undefined;
  readonly body: string;
}): { readonly title: string; readonly body: string } {
  const rawBody = input.body.replace(/\r\n/g, "\n").trim();
  const explicitTitleRaw = input.title?.replace(/\s+/g, " ").trim() ?? "";

  if (explicitTitleRaw.length > 0) {
    const cleanedExplicitTitle =
      explicitTitleRaw.replace(LESSON_TRAILING_DATE_RE, "").trim() || explicitTitleRaw;
    const clampedTitle = clampLessonTitle(cleanedExplicitTitle);
    const bodyWithoutExplicit = stripExplicitTitlePrefix(rawBody, explicitTitleRaw);
    const finalBody =
      bodyWithoutExplicit !== rawBody
        ? bodyWithoutExplicit
        : stripExplicitTitlePrefix(rawBody, cleanedExplicitTitle);
    return {
      title: clampedTitle,
      body: finalBody || clampedTitle,
    };
  }

  const boldMatch = LESSON_BOLD_PREFIX_RE.exec(rawBody);
  if (boldMatch) {
    const rawCandidate = (boldMatch[1] ?? "").replace(/\s+/g, " ").trim();
    const candidateTitle = rawCandidate.replace(LESSON_TRAILING_DATE_RE, "").trim();
    const restBody = (boldMatch[2] ?? "").trim();
    if (candidateTitle.length > 0) {
      const clampedTitle = clampLessonTitle(candidateTitle);
      return {
        title: clampedTitle,
        body: restBody.length > 0 ? restBody : clampedTitle,
      };
    }
  }

  const colonMatch = LESSON_COLON_PREFIX_RE.exec(rawBody);
  if (colonMatch) {
    const rawCandidate = (colonMatch[1] ?? "").replace(/\s+/g, " ").trim();
    const candidateTitle = rawCandidate.replace(LESSON_TRAILING_DATE_RE, "").trim();
    const restBody = (colonMatch[2] ?? "").trim();
    const looksLikeUrl = /https?$/i.test(candidateTitle) || candidateTitle.includes("://");
    const hasSentenceBoundary = /[。！？；]/.test(candidateTitle);
    const evenBackticks = (candidateTitle.match(/`/g)?.length ?? 0) % 2 === 0;
    if (
      !looksLikeUrl &&
      !hasSentenceBoundary &&
      evenBackticks &&
      candidateTitle.length > 0 &&
      restBody.length > 0 &&
      !restBody.startsWith("//")
    ) {
      return {
        title: candidateTitle,
        body: restBody,
      };
    }
  }

  const strippedDate = rawBody.replace(LESSON_TRAILING_DATE_RE, "").trim();
  const withoutBackticks = strippedDate.replace(/`([^`\n]*)`/g, "$1").replace(/`/g, "");
  const firstLine = (withoutBackticks.split("\n")[0] ?? withoutBackticks)
    .replace(/\s+/g, " ")
    .trim();
  const clause = (firstLine.split(/(?:[。；]|(?:\.\s+|;\s+))/)[0] ?? firstLine).trim();
  const derivedSource = clause.length >= 4 ? clause : firstLine;
  const derivedTitle = truncateFallbackTitle(derivedSource, DERIVED_TITLE_MAX_CHARS);

  return {
    title: derivedTitle || "Lesson",
    body: rawBody || derivedTitle || "Lesson",
  };
}

function normalizeLessonCompareKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~#[\]()（）【】"'“”‘’]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lessonTokenSet(title: string, body: string): Set<string> {
  const combined = `${title} ${body}`.toLowerCase();
  const tokens = new Set<string>();
  for (const match of combined.matchAll(/[a-z0-9][a-z0-9_./:-]{1,40}/g)) {
    const token = match[0].replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (token.length >= 2 && !ENGLISH_STOP_WORDS.has(token)) {
      tokens.add(token);
    }
  }
  for (const match of combined.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!CJK_STOP_PHRASES.has(gram)) {
        tokens.add(gram);
      }
    }
  }
  return tokens;
}

function isNearDuplicateLesson(
  existing: PersonalLesson,
  candidateTitle: string,
  candidateBody: string,
): boolean {
  const existingBodyKey = normalizeLessonCompareKey(existing.body);
  const candidateBodyKey = normalizeLessonCompareKey(candidateBody);
  if (existingBodyKey.length > 0 && existingBodyKey === candidateBodyKey) {
    return true;
  }

  const existingTitleKey = normalizeLessonCompareKey(existing.title);
  const candidateTitleKey = normalizeLessonCompareKey(candidateTitle);
  if (
    existingTitleKey.length >= 4 &&
    existingTitleKey === candidateTitleKey &&
    (existingBodyKey.includes(candidateBodyKey) || candidateBodyKey.includes(existingBodyKey))
  ) {
    return true;
  }

  const aTokens = lessonTokenSet(existing.title, existing.body);
  const bTokens = lessonTokenSet(candidateTitle, candidateBody);
  if (aTokens.size < 3 || bTokens.size < 3) {
    return false;
  }
  let intersection = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) {
      intersection += 1;
    }
  }
  const union = aTokens.size + bTokens.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  if (jaccard >= 0.8) {
    return true;
  }
  if (existingTitleKey.length >= 4 && existingTitleKey === candidateTitleKey && jaccard >= 0.5) {
    return true;
  }
  return false;
}

function writeLessonRow(db: NodeSqlite.DatabaseSync, lesson: PersonalLesson): void {
  db.prepare(
    `
    INSERT INTO personal_lessons (
      id,
      scope,
      title,
      body,
      keywords_json,
      source,
      status,
      hit_count,
      last_hit_at,
      source_thread_ids_json,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      scope = excluded.scope,
      title = excluded.title,
      body = excluded.body,
      keywords_json = excluded.keywords_json,
      source = excluded.source,
      status = excluded.status,
      hit_count = excluded.hit_count,
      last_hit_at = excluded.last_hit_at,
      source_thread_ids_json = excluded.source_thread_ids_json,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `,
  ).run(
    lesson.id,
    lesson.scope,
    lesson.title,
    lesson.body,
    JSON.stringify(lesson.keywords),
    lesson.source,
    lesson.status,
    lesson.hitCount,
    lesson.lastHitAt,
    JSON.stringify(lesson.sourceThreadIds),
    lesson.createdAt,
    lesson.updatedAt,
  );
}

function rowToPersonalTask(row: PersonalTaskRow): PersonalTask {
  return {
    id: row.id,
    source: normalizeSource(row.source),
    sourceRef: row.source_ref ?? null,
    title: row.title,
    detail: row.detail ?? "",
    scope: normalizeMemoryScope(row.scope),
    keywords: parseJsonStringArray(row.keywords_json),
    triggerMode: normalizeTriggerMode(row.trigger_mode),
    actionKind: normalizeActionKind(row.action_kind),
    priority: normalizePriority(row.priority),
    status: normalizeTaskStatus(row.status),
    reminded: row.reminded !== 0,
    remindAt: row.remind_at ?? null,
    expiresAt: row.expires_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    cooldownMinutes: Number.isFinite(row.cooldown_minutes)
      ? Math.max(0, Math.trunc(row.cooldown_minutes))
      : DEFAULT_COOLDOWN_MINUTES,
    runCount: Number.isFinite(row.run_count) ? Math.max(0, Math.trunc(row.run_count)) : 0,
    lastRunAt: row.last_run_at ?? null,
    lastError: row.last_error ?? null,
    preparedBrief: row.prepared_brief ?? null,
    detailPath: row.detail_path ?? null,
    sourceThreadIds: parseJsonStringArray(row.source_thread_ids_json),
    analysisThreadId: row.analysis_thread_id ?? null,
    inboxSource: row.inbox_source ?? null,
    inboxExternalId: row.inbox_external_id ?? null,
    inboxItemId: row.inbox_item_id ?? null,
    deliveredInboxExternalId: row.delivered_inbox_external_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToHeartbeatRun(row: HeartbeatRunRow): HeartbeatRunRecord {
  return {
    id: row.id,
    ranAt: row.ran_at,
    outcome: normalizeOutcome(row.outcome),
    inboxDelta: row.inbox_delta ?? 0,
    tasksDue: row.tasks_due ?? 0,
    triageActionsJson: row.triage_actions_json ?? null,
    model: row.model ?? null,
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    tokensEstimated: row.tokens_estimated !== 0,
    durationMs: row.duration_ms ?? 0,
    error: row.error ?? null,
  };
}

function makeTaskId(): string {
  return `w-${NodeCrypto.randomBytes(6).toString("hex")}`;
}

function parseTriageActionCounts(raw: string | null): {
  readonly autoClosed: number;
  readonly pushedInbox: number;
} {
  if (!raw || raw.trim().length === 0) {
    return { autoClosed: 0, pushedInbox: 0 };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const countFromArray = (items: ReadonlyArray<unknown>) => {
      let autoClosed = 0;
      let pushedInbox = 0;
      for (const entry of items) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const kind = String(record.action ?? record.type ?? record.kind ?? "").toLowerCase();
        if (
          record.autoClosed === true ||
          kind === "auto_close" ||
          kind === "auto_closed" ||
          kind === "close" ||
          kind === "close_task" ||
          kind === "done" ||
          kind === "dismiss"
        ) {
          autoClosed += 1;
        }
        if (
          record.pushedInbox === true ||
          typeof record.deliveredInboxExternalId === "string" ||
          kind === "push_inbox" ||
          kind === "pushed_inbox" ||
          kind === "notify_inbox" ||
          kind === "inbox_push" ||
          kind === "deliver_inbox"
        ) {
          pushedInbox += 1;
        }
      }
      return { autoClosed, pushedInbox };
    };

    if (Array.isArray(parsed)) {
      return countFromArray(parsed);
    }

    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const explicitAutoClosed =
        typeof record.autoClosedCount === "number"
          ? record.autoClosedCount
          : typeof record.autoClosed === "number"
            ? record.autoClosed
            : null;
      const explicitPushedInbox =
        typeof record.pushedInboxCount === "number"
          ? record.pushedInboxCount
          : typeof record.pushedInbox === "number"
            ? record.pushedInbox
            : null;

      if (explicitAutoClosed !== null || explicitPushedInbox !== null) {
        return {
          autoClosed: Math.max(0, Math.trunc(explicitAutoClosed ?? 0)),
          pushedInbox: Math.max(0, Math.trunc(explicitPushedInbox ?? 0)),
        };
      }
      if (Array.isArray(record.actions)) {
        return countFromArray(record.actions);
      }
    }
  } catch {
    return { autoClosed: 0, pushedInbox: 0 };
  }
  return { autoClosed: 0, pushedInbox: 0 };
}

function isAnalyzeAttemptRun(triageActionsJson: string | null): boolean {
  if (!triageActionsJson || triageActionsJson.trim().length === 0) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(triageActionsJson);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).analyzeAttempt === true
    );
  } catch {
    return false;
  }
}

function emptyWindowStats(): HeartbeatWindowStats {
  return {
    totalRuns: 0,
    noopRuns: 0,
    triageRuns: 0,
    analyzedRuns: 0,
    failedAnalyzeRuns: 0,
    errorRuns: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    autoClosedCount: 0,
    pushedInboxCount: 0,
  };
}

function computeWindowStats(runs: ReadonlyArray<HeartbeatRunRecord>): HeartbeatWindowStats {
  let noopRuns = 0;
  let triageRuns = 0;
  let analyzedRuns = 0;
  let failedAnalyzeRuns = 0;
  let errorRuns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let autoClosedCount = 0;
  let pushedInboxCount = 0;

  for (const run of runs) {
    if (run.outcome === "noop") noopRuns += 1;
    else if (run.outcome === "triage") triageRuns += 1;
    else if (run.outcome === "analyzed") analyzedRuns += 1;
    else {
      errorRuns += 1;
      if (isAnalyzeAttemptRun(run.triageActionsJson)) {
        failedAnalyzeRuns += 1;
      }
    }

    totalInputTokens += run.inputTokens;
    totalOutputTokens += run.outputTokens;
    const actionCounts = parseTriageActionCounts(run.triageActionsJson);
    autoClosedCount += actionCounts.autoClosed;
    pushedInboxCount += actionCounts.pushedInbox;
  }

  return {
    totalRuns: runs.length,
    noopRuns,
    triageRuns,
    analyzedRuns,
    failedAnalyzeRuns,
    errorRuns,
    totalInputTokens,
    totalOutputTokens,
    autoClosedCount,
    pushedInboxCount,
  };
}

function personalTaskStatusToWorkingStatus(status: PersonalTaskStatus): WorkingStatus {
  if (status === "done") {
    return "done";
  }
  if (status === "dismissed") {
    return "dismissed";
  }
  return "open";
}

function workingStatusToPersonalTaskStatus(status: WorkingStatus): PersonalTaskStatus {
  if (status === "done") {
    return "done";
  }
  if (status === "dismissed") {
    return "dismissed";
  }
  return "pending";
}

export function personalTaskToWorkingItem(task: PersonalTask): WorkingItem {
  return {
    id: task.id,
    priority: task.priority,
    scope: task.scope,
    reminded: task.reminded,
    status: personalTaskStatusToWorkingStatus(task.status),
    expiresAt: task.expiresAt,
    remindAt: task.remindAt,
    sourceThreadIds: [...task.sourceThreadIds],
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    summary: task.title,
  };
}

export function workingItemToTaskUpsert(
  item: WorkingItem,
  options?: { readonly source?: PersonalTaskSource | undefined },
): PersonalTaskUpsertInput {
  const triggerMode: PersonalTaskTriggerMode =
    item.remindAt !== null || item.priority === "high" ? "auto" : "on_chat";
  return {
    id: item.id,
    source: options?.source ?? "user",
    title: item.summary,
    detail: "",
    scope: item.scope,
    triggerMode,
    actionKind: "remind",
    priority: item.priority,
    status: workingStatusToPersonalTaskStatus(item.status),
    reminded: item.reminded,
    remindAt: item.remindAt,
    expiresAt: item.expiresAt,
    nextRunAt: item.remindAt,
    sourceThreadIds: [...item.sourceThreadIds],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function initializeSchema(db: NodeSqlite.DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS personal_tasks (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      source_ref TEXT,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'global',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      trigger_mode TEXT NOT NULL DEFAULT 'on_chat',
      action_kind TEXT NOT NULL DEFAULT 'remind',
      priority TEXT NOT NULL DEFAULT 'medium',
      status TEXT NOT NULL DEFAULT 'pending',
      reminded INTEGER NOT NULL DEFAULT 0,
      remind_at TEXT,
      expires_at TEXT,
      next_run_at TEXT,
      cooldown_minutes INTEGER NOT NULL DEFAULT 60,
      run_count INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_error TEXT,
      prepared_brief TEXT,
      detail_path TEXT,
      source_thread_ids_json TEXT NOT NULL DEFAULT '[]',
      analysis_thread_id TEXT,
      inbox_source TEXT,
      inbox_external_id TEXT,
      inbox_item_id INTEGER,
      delivered_inbox_external_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_tasks_source_ref
      ON personal_tasks (source_ref)
      WHERE source_ref IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_personal_tasks_status_trigger_next_run
      ON personal_tasks (status, trigger_mode, next_run_at);

    CREATE INDEX IF NOT EXISTS idx_personal_tasks_scope_status
      ON personal_tasks (scope, status);

    CREATE INDEX IF NOT EXISTS idx_personal_tasks_delivered_inbox_external_id
      ON personal_tasks (delivered_inbox_external_id);

    CREATE TABLE IF NOT EXISTS heartbeat_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      inbox_delta INTEGER NOT NULL DEFAULT 0,
      tasks_due INTEGER NOT NULL DEFAULT 0,
      triage_actions_json TEXT,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      tokens_estimated INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_heartbeat_runs_ran_at
      ON heartbeat_runs (ran_at DESC);

    CREATE TABLE IF NOT EXISTS personal_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personal_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      kind TEXT NOT NULL,
      outcome TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'global',
      context_json TEXT,
      refs_json TEXT,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_personal_activity_log_created_at
      ON personal_activity_log (created_at DESC, id DESC);

    CREATE INDEX IF NOT EXISTS idx_personal_activity_log_kind
      ON personal_activity_log (kind, id DESC);

    CREATE TABLE IF NOT EXISTS personal_lessons (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      keywords_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at TEXT,
      source_thread_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_personal_lessons_scope_status_updated
      ON personal_lessons (scope, status, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_personal_lessons_status_hits_updated
      ON personal_lessons (status, hit_count, updated_at);

    CREATE TABLE IF NOT EXISTS personal_lesson_recalls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      prompt_snippet TEXT NOT NULL DEFAULT '',
      matched_lesson_ids_json TEXT NOT NULL DEFAULT '[]',
      matched_count INTEGER NOT NULL DEFAULT 0,
      active_candidate_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_personal_lesson_recalls_created_at
      ON personal_lesson_recalls (created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_personal_lesson_recalls_scope_created_at
      ON personal_lesson_recalls (scope, created_at DESC);

    CREATE TABLE IF NOT EXISTS personal_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dimension TEXT NOT NULL,
      rating TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      thread_id TEXT,
      scope TEXT NOT NULL DEFAULT 'global',
      inbox_item_id INTEGER,
      inbox_external_id TEXT,
      summary TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_personal_feedback_created_at
      ON personal_feedback (created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_personal_feedback_dimension_created_at
      ON personal_feedback (dimension, created_at DESC);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_personal_feedback_inbox_item_id
      ON personal_feedback (inbox_item_id)
      WHERE inbox_item_id IS NOT NULL;
  `);
}

function writeTaskRow(db: NodeSqlite.DatabaseSync, task: PersonalTask): void {
  const stmt = db.prepare(`
    INSERT INTO personal_tasks (
      id,
      source,
      source_ref,
      title,
      detail,
      scope,
      keywords_json,
      trigger_mode,
      action_kind,
      priority,
      status,
      reminded,
      remind_at,
      expires_at,
      next_run_at,
      cooldown_minutes,
      run_count,
      last_run_at,
      last_error,
      prepared_brief,
      detail_path,
      source_thread_ids_json,
      analysis_thread_id,
      inbox_source,
      inbox_external_id,
      inbox_item_id,
      delivered_inbox_external_id,
      created_at,
      updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      source_ref = excluded.source_ref,
      title = excluded.title,
      detail = excluded.detail,
      scope = excluded.scope,
      keywords_json = excluded.keywords_json,
      trigger_mode = excluded.trigger_mode,
      action_kind = excluded.action_kind,
      priority = excluded.priority,
      status = excluded.status,
      reminded = excluded.reminded,
      remind_at = excluded.remind_at,
      expires_at = excluded.expires_at,
      next_run_at = excluded.next_run_at,
      cooldown_minutes = excluded.cooldown_minutes,
      run_count = excluded.run_count,
      last_run_at = excluded.last_run_at,
      last_error = excluded.last_error,
      prepared_brief = excluded.prepared_brief,
      detail_path = excluded.detail_path,
      source_thread_ids_json = excluded.source_thread_ids_json,
      analysis_thread_id = excluded.analysis_thread_id,
      inbox_source = excluded.inbox_source,
      inbox_external_id = excluded.inbox_external_id,
      inbox_item_id = excluded.inbox_item_id,
      delivered_inbox_external_id = excluded.delivered_inbox_external_id,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    task.id,
    task.source,
    task.sourceRef,
    task.title,
    task.detail,
    task.scope,
    JSON.stringify(task.keywords),
    task.triggerMode,
    task.actionKind,
    task.priority,
    task.status,
    task.reminded ? 1 : 0,
    task.remindAt,
    task.expiresAt,
    task.nextRunAt,
    task.cooldownMinutes,
    task.runCount,
    task.lastRunAt,
    task.lastError,
    task.preparedBrief,
    task.detailPath,
    JSON.stringify(task.sourceThreadIds),
    task.analysisThreadId,
    task.inboxSource,
    task.inboxExternalId,
    task.inboxItemId,
    task.deliveredInboxExternalId,
    task.createdAt,
    task.updatedAt,
  );
}

export function createPersonalTaskDb(dbPath: string): PersonalTaskDb {
  let db: NodeSqlite.DatabaseSync | null = null;

  const ensureDb = (): NodeSqlite.DatabaseSync => {
    if (db !== null) {
      return db;
    }
    const dir = NodePath.dirname(dbPath);
    if (dir && dir !== ".") {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    const instance = new NodeSqlite.DatabaseSync(dbPath);
    initializeSchema(instance);
    db = instance;
    return instance;
  };

  // Initialize eagerly so direct callers get the schema created immediately.
  ensureDb();

  const getTask = (id: string): PersonalTask | null => {
    const trimmed = id.trim();
    if (!trimmed) return null;
    const row = ensureDb().prepare("SELECT * FROM personal_tasks WHERE id = ?").get(trimmed) as
      | PersonalTaskRow
      | undefined;
    return row ? rowToPersonalTask(row) : null;
  };

  const getTaskBySourceRef = (sourceRef: string): PersonalTask | null => {
    const trimmed = sourceRef.trim();
    if (!trimmed) return null;
    const row = ensureDb()
      .prepare("SELECT * FROM personal_tasks WHERE source_ref = ?")
      .get(trimmed) as PersonalTaskRow | undefined;
    return row ? rowToPersonalTask(row) : null;
  };

  const getTaskByDeliveredInboxExternalId = (externalId: string): PersonalTask | null => {
    const trimmed = externalId.trim();
    if (!trimmed) return null;
    const row = ensureDb()
      .prepare("SELECT * FROM personal_tasks WHERE delivered_inbox_external_id = ? LIMIT 1")
      .get(trimmed) as PersonalTaskRow | undefined;
    return row ? rowToPersonalTask(row) : null;
  };

  const listTasksInInsertionOrder = (): ReadonlyArray<PersonalTask> => {
    const rows = ensureDb()
      .prepare("SELECT * FROM personal_tasks ORDER BY rowid ASC")
      .all() as unknown as Array<PersonalTaskRow>;
    return rows.map(rowToPersonalTask);
  };

  const listTasks = (filter?: PersonalTaskListFilter): ReadonlyArray<PersonalTask> => {
    const where: Array<string> = [];
    const params: Array<string | number> = [];

    if (filter?.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) {
        return [];
      }
      where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    } else if (filter?.includeClosed !== true) {
      where.push("status NOT IN ('done', 'dismissed')");
    }

    if (filter?.scope !== undefined && filter.scope !== null && filter.scope.trim().length > 0) {
      const normalizedScope = normalizeMemoryScope(filter.scope);
      if (filter.includeGlobal && normalizedScope !== GLOBAL_MEMORY_SCOPE) {
        where.push("(scope = ? OR scope = ?)");
        params.push(normalizedScope, GLOBAL_MEMORY_SCOPE);
      } else {
        where.push("scope = ?");
        params.push(normalizedScope);
      }
    }

    if (filter?.source !== undefined) {
      const sources = Array.isArray(filter.source) ? filter.source : [filter.source];
      if (sources.length === 0) {
        return [];
      }
      where.push(`source IN (${sources.map(() => "?").join(", ")})`);
      params.push(...sources);
    }

    if (filter?.triggerMode !== undefined) {
      where.push("trigger_mode = ?");
      params.push(filter.triggerMode);
    }

    if (filter?.actionKind !== undefined) {
      where.push("action_kind = ?");
      params.push(filter.actionKind);
    }

    if (filter?.priority !== undefined) {
      where.push("priority = ?");
      params.push(filter.priority);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limitClause =
      filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0
        ? `LIMIT ${Math.trunc(filter.limit)}`
        : "";

    const sql = `
      SELECT * FROM personal_tasks
      ${whereClause}
      ORDER BY
        CASE status
          WHEN 'ready' THEN 0
          WHEN 'running' THEN 1
          WHEN 'pending' THEN 2
          WHEN 'snoozed' THEN 3
          WHEN 'done' THEN 4
          ELSE 5
        END ASC,
        CASE priority
          WHEN 'high' THEN 0
          WHEN 'medium' THEN 1
          ELSE 2
        END ASC,
        updated_at DESC,
        rowid ASC
      ${limitClause}
    `;

    const rows = ensureDb()
      .prepare(sql)
      .all(...params) as unknown as Array<PersonalTaskRow>;
    return rows.map(rowToPersonalTask);
  };

  const upsertTaskDetailed = (
    input: PersonalTaskUpsertInput,
    nowIso: string,
  ): UpsertPersonalTaskDetailedResult => {
    const requestedId = input.id?.trim() ? input.id.trim() : null;
    const requestedSourceRef =
      input.sourceRef !== undefined && input.sourceRef !== null && input.sourceRef.trim().length > 0
        ? input.sourceRef.trim()
        : null;

    let existing: PersonalTask | null = null;
    if (requestedId) {
      existing = getTask(requestedId);
    }
    if (!existing && requestedSourceRef) {
      existing = getTaskBySourceRef(requestedSourceRef);
    }

    let redactedCount = 0;

    const sanitizedTitle = sanitizePersonalText(input.title.trim());
    redactedCount += sanitizedTitle.redactedCount;
    const title = sanitizedTitle.text;

    const detailRaw = input.detail !== undefined ? input.detail : (existing?.detail ?? "");
    const sanitizedDetail = sanitizePersonalText(detailRaw.trim());
    redactedCount += sanitizedDetail.redactedCount;
    const detail = sanitizedDetail.text;

    let preparedBrief = existing?.preparedBrief ?? null;
    if (input.preparedBrief !== undefined) {
      const sanitizedBrief = sanitizeOptionalString(input.preparedBrief);
      redactedCount += sanitizedBrief.redactedCount;
      preparedBrief = clampPreparedBrief(sanitizedBrief.text);
    }

    let lastError = existing?.lastError ?? null;
    if (input.lastError !== undefined) {
      const sanitizedError = sanitizeOptionalString(input.lastError);
      redactedCount += sanitizedError.redactedCount;
      lastError = sanitizedError.text;
    }

    const scope =
      input.scope !== undefined
        ? normalizeMemoryScope(input.scope)
        : (existing?.scope ?? GLOBAL_MEMORY_SCOPE);

    let keywords: ReadonlyArray<string>;
    if (input.keywords !== undefined) {
      const cleaned: Array<string> = [];
      for (const kw of input.keywords) {
        const sanitizedKw = sanitizePersonalText(kw.trim());
        redactedCount += sanitizedKw.redactedCount;
        if (sanitizedKw.text.length > 0) {
          cleaned.push(sanitizedKw.text);
        }
      }
      keywords = dedupeStrings(cleaned);
    } else {
      keywords = existing?.keywords ?? [];
    }
    if (keywords.length === 0) {
      keywords = extractFallbackKeywords(title, detail);
    }

    const priority = input.priority ?? existing?.priority ?? "medium";
    const remindAt = input.remindAt !== undefined ? input.remindAt : (existing?.remindAt ?? null);
    const expiresAt =
      input.expiresAt !== undefined ? input.expiresAt : (existing?.expiresAt ?? null);

    let nextRunAt: string | null;
    if (input.nextRunAt !== undefined) {
      nextRunAt = input.nextRunAt;
    } else if (existing) {
      if (input.remindAt !== undefined && existing.nextRunAt === existing.remindAt) {
        nextRunAt = remindAt;
      } else {
        nextRunAt = existing.nextRunAt;
      }
    } else {
      nextRunAt = remindAt;
    }

    const triggerMode: PersonalTaskTriggerMode =
      input.triggerMode ??
      existing?.triggerMode ??
      (remindAt !== null || priority === "high" ? "auto" : "on_chat");
    const actionKind: PersonalTaskActionKind = input.actionKind ?? existing?.actionKind ?? "remind";
    const source: PersonalTaskSource = input.source ?? existing?.source ?? "user";
    const status: PersonalTaskStatus = input.status ?? existing?.status ?? "pending";

    let reminded: boolean;
    if (input.reminded !== undefined) {
      reminded = input.reminded;
    } else if (existing) {
      // A future remindAt reschedule resets the reminded flag on an existing item.
      const remindAtMovedFuture =
        input.remindAt !== undefined &&
        remindAt !== existing.remindAt &&
        isTimestampAfter(remindAt, nowIso);
      reminded = remindAtMovedFuture ? false : existing.reminded;
    } else {
      reminded = false;
    }

    const mergedThreads = dedupeStrings([
      ...(existing?.sourceThreadIds ?? []),
      ...(input.sourceThreadIds ?? []),
    ]);

    const task: PersonalTask = {
      id: existing?.id ?? requestedId ?? makeTaskId(),
      source,
      sourceRef: input.sourceRef !== undefined ? requestedSourceRef : (existing?.sourceRef ?? null),
      title,
      detail,
      scope,
      keywords,
      triggerMode,
      actionKind,
      priority,
      status,
      reminded,
      remindAt,
      expiresAt,
      nextRunAt,
      cooldownMinutes:
        input.cooldownMinutes !== undefined
          ? Math.max(0, Math.trunc(input.cooldownMinutes))
          : (existing?.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES),
      runCount:
        input.runCount !== undefined
          ? Math.max(0, Math.trunc(input.runCount))
          : (existing?.runCount ?? 0),
      lastRunAt: input.lastRunAt !== undefined ? input.lastRunAt : (existing?.lastRunAt ?? null),
      lastError,
      preparedBrief,
      detailPath:
        input.detailPath !== undefined ? input.detailPath : (existing?.detailPath ?? null),
      sourceThreadIds: mergedThreads,
      analysisThreadId:
        input.analysisThreadId !== undefined
          ? input.analysisThreadId
          : (existing?.analysisThreadId ?? null),
      inboxSource:
        input.inboxSource !== undefined ? input.inboxSource : (existing?.inboxSource ?? null),
      inboxExternalId:
        input.inboxExternalId !== undefined
          ? input.inboxExternalId
          : (existing?.inboxExternalId ?? null),
      inboxItemId:
        input.inboxItemId !== undefined ? input.inboxItemId : (existing?.inboxItemId ?? null),
      deliveredInboxExternalId:
        input.deliveredInboxExternalId !== undefined
          ? input.deliveredInboxExternalId
          : (existing?.deliveredInboxExternalId ?? null),
      createdAt: existing?.createdAt ?? input.createdAt ?? nowIso,
      updatedAt: input.updatedAt ?? nowIso,
    };

    writeTaskRow(ensureDb(), task);
    return {
      task,
      redactedCount,
      created: existing === null,
    };
  };

  const upsertTask = (input: PersonalTaskUpsertInput, nowIso: string): PersonalTask =>
    upsertTaskDetailed(input, nowIso).task;

  const updateTaskFields = (
    id: string,
    patch: PersonalTaskPatchInput,
    nowIso: string,
  ): PersonalTask | null => {
    const existing = getTask(id);
    if (!existing) {
      return null;
    }

    const title =
      patch.title !== undefined ? sanitizePersonalText(patch.title.trim()).text : existing.title;
    const detail =
      patch.detail !== undefined ? sanitizePersonalText(patch.detail.trim()).text : existing.detail;
    const preparedBrief =
      patch.preparedBrief !== undefined
        ? clampPreparedBrief(sanitizeOptionalString(patch.preparedBrief).text)
        : existing.preparedBrief;
    const lastError =
      patch.lastError !== undefined
        ? sanitizeOptionalString(patch.lastError).text
        : existing.lastError;
    const keywords =
      patch.keywords !== undefined
        ? dedupeStrings(patch.keywords.map((kw) => sanitizePersonalText(kw.trim()).text))
        : existing.keywords;
    const finalKeywords = keywords.length > 0 ? keywords : extractFallbackKeywords(title, detail);

    const updated: PersonalTask = {
      ...existing,
      source: patch.source ?? existing.source,
      sourceRef:
        patch.sourceRef !== undefined ? patch.sourceRef?.trim() || null : existing.sourceRef,
      title,
      detail,
      scope: patch.scope !== undefined ? normalizeMemoryScope(patch.scope) : existing.scope,
      keywords: finalKeywords,
      triggerMode: patch.triggerMode ?? existing.triggerMode,
      actionKind: patch.actionKind ?? existing.actionKind,
      priority: patch.priority ?? existing.priority,
      status: patch.status ?? existing.status,
      reminded: patch.reminded ?? existing.reminded,
      remindAt: patch.remindAt !== undefined ? patch.remindAt : existing.remindAt,
      expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
      nextRunAt: patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
      cooldownMinutes:
        patch.cooldownMinutes !== undefined
          ? Math.max(0, Math.trunc(patch.cooldownMinutes))
          : existing.cooldownMinutes,
      runCount:
        patch.runCount !== undefined ? Math.max(0, Math.trunc(patch.runCount)) : existing.runCount,
      lastRunAt: patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
      lastError,
      preparedBrief,
      detailPath: patch.detailPath !== undefined ? patch.detailPath : existing.detailPath,
      sourceThreadIds:
        patch.sourceThreadIds !== undefined
          ? dedupeStrings(patch.sourceThreadIds)
          : existing.sourceThreadIds,
      analysisThreadId:
        patch.analysisThreadId !== undefined ? patch.analysisThreadId : existing.analysisThreadId,
      inboxSource: patch.inboxSource !== undefined ? patch.inboxSource : existing.inboxSource,
      inboxExternalId:
        patch.inboxExternalId !== undefined ? patch.inboxExternalId : existing.inboxExternalId,
      inboxItemId: patch.inboxItemId !== undefined ? patch.inboxItemId : existing.inboxItemId,
      deliveredInboxExternalId:
        patch.deliveredInboxExternalId !== undefined
          ? patch.deliveredInboxExternalId
          : existing.deliveredInboxExternalId,
      updatedAt: nowIso,
    };

    writeTaskRow(ensureDb(), updated);
    return updated;
  };

  const updateTaskStatus = (
    id: string,
    status: PersonalTaskStatus,
    opts?: PersonalTaskStatusUpdateOptions,
  ): PersonalTask | null => {
    const existing = getTask(id);
    if (!existing) {
      return null;
    }
    const nowIso = opts?.nowIso ?? DateTime.formatIso(DateTime.nowUnsafe());
    const patch: PersonalTaskPatchInput = {
      status,
      ...(opts?.reminded !== undefined ? { reminded: opts.reminded } : {}),
      ...(opts?.remindAt !== undefined ? { remindAt: opts.remindAt } : {}),
      ...(opts?.nextRunAt !== undefined ? { nextRunAt: opts.nextRunAt } : {}),
      ...(opts?.deliveredInboxExternalId !== undefined
        ? { deliveredInboxExternalId: opts.deliveredInboxExternalId }
        : {}),
      ...(opts?.lastRunAt !== undefined ? { lastRunAt: opts.lastRunAt } : {}),
      ...(opts?.lastError !== undefined ? { lastError: opts.lastError } : {}),
      ...(opts?.preparedBrief !== undefined ? { preparedBrief: opts.preparedBrief } : {}),
      ...(opts?.detailPath !== undefined ? { detailPath: opts.detailPath } : {}),
      ...(opts?.analysisThreadId !== undefined ? { analysisThreadId: opts.analysisThreadId } : {}),
      ...(opts?.incrementRunCount ? { runCount: existing.runCount + 1 } : {}),
    };
    return updateTaskFields(id, patch, nowIso);
  };

  const deleteTask = (id: string): boolean => {
    const trimmed = id.trim();
    if (!trimmed) return false;
    const result = ensureDb().prepare("DELETE FROM personal_tasks WHERE id = ?").run(trimmed);
    return Number(result.changes ?? 0) > 0;
  };

  const replaceAllTasks = (tasks: ReadonlyArray<PersonalTask>): void => {
    const conn = ensureDb();
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn.exec("DELETE FROM personal_tasks");
      for (const task of tasks) {
        writeTaskRow(conn, task);
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
  };

  const listDueAutoTasks = (nowIso: string, limit?: number): ReadonlyArray<PersonalTask> => {
    const nowMs = parseTimestampMs(nowIso);
    if (nowMs === null) {
      return [];
    }
    const rows = ensureDb()
      .prepare(
        `
        SELECT * FROM personal_tasks
        WHERE trigger_mode = 'auto'
          AND status IN ('pending', 'snoozed')
        ORDER BY
          CASE priority
            WHEN 'high' THEN 0
            WHEN 'medium' THEN 1
            ELSE 2
          END ASC,
          COALESCE(next_run_at, remind_at, created_at) ASC,
          rowid ASC
      `,
      )
      .all() as unknown as Array<PersonalTaskRow>;

    const tasks = rows.map(rowToPersonalTask).filter((task) => {
      if (isExpiredAt(task.expiresAt, nowMs)) {
        return false;
      }
      if (task.reminded && task.actionKind === "remind") {
        return false;
      }
      if (task.status === "snoozed") {
        const nextMs = parseTimestampMs(task.nextRunAt);
        return nextMs !== null && nextMs <= nowMs;
      }
      if (task.nextRunAt !== null) {
        const nextMs = parseTimestampMs(task.nextRunAt);
        if (nextMs === null || nextMs > nowMs) {
          return false;
        }
      }
      return true;
    });

    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      return tasks.slice(0, Math.trunc(limit));
    }
    return tasks;
  };

  const listDueBannerTasks = (nowIso: string): ReadonlyArray<PersonalTask> => {
    const nowMs = parseTimestampMs(nowIso);
    if (nowMs === null) {
      return [];
    }

    const rows = ensureDb()
      .prepare(
        `
        SELECT * FROM personal_tasks
        WHERE status IN ('pending', 'ready', 'snoozed')
          AND reminded = 0
          AND delivered_inbox_external_id IS NULL
      `,
      )
      .all() as unknown as Array<PersonalTaskRow>;

    const due = rows.map(rowToPersonalTask).filter((task) => {
      if (isExpiredAt(task.expiresAt, nowMs)) {
        return false;
      }
      if (task.remindAt !== null) {
        const remindMs = parseTimestampMs(task.remindAt);
        return remindMs !== null && remindMs <= nowMs;
      }
      return task.priority === "high";
    });

    due.sort((a, b) => {
      const priorityDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      const aTime = parseTimestampMs(a.remindAt ?? a.createdAt) ?? 0;
      const bTime = parseTimestampMs(b.remindAt ?? b.createdAt) ?? 0;
      if (aTime !== bTime) {
        return aTime - bTime;
      }
      const aCreated = parseTimestampMs(a.createdAt) ?? 0;
      const bCreated = parseTimestampMs(b.createdAt) ?? 0;
      if (aCreated !== bCreated) {
        return aCreated - bCreated;
      }
      return a.id.localeCompare(b.id);
    });

    return due;
  };

  const recordHeartbeatRun = (run: HeartbeatRunInput): HeartbeatRunRecord => {
    const conn = ensureDb();
    const sanitizedError = sanitizeOptionalString(run.error).text;
    const stmt = conn.prepare(`
      INSERT INTO heartbeat_runs (
        ran_at,
        outcome,
        inbox_delta,
        tasks_due,
        triage_actions_json,
        model,
        input_tokens,
        output_tokens,
        tokens_estimated,
        duration_ms,
        error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      run.ranAt,
      run.outcome,
      Math.max(0, Math.trunc(run.inboxDelta ?? 0)),
      Math.max(0, Math.trunc(run.tasksDue ?? 0)),
      run.triageActionsJson ?? null,
      run.model ?? null,
      Math.max(0, Math.trunc(run.inputTokens ?? 0)),
      Math.max(0, Math.trunc(run.outputTokens ?? 0)),
      run.tokensEstimated ? 1 : 0,
      Math.max(0, Math.trunc(run.durationMs ?? 0)),
      sanitizedError,
    );
    const insertedId = Number(result.lastInsertRowid);
    const row = conn.prepare("SELECT * FROM heartbeat_runs WHERE id = ?").get(insertedId) as
      | HeartbeatRunRow
      | undefined;
    if (!row) {
      return {
        id: insertedId,
        ranAt: run.ranAt,
        outcome: run.outcome,
        inboxDelta: Math.max(0, Math.trunc(run.inboxDelta ?? 0)),
        tasksDue: Math.max(0, Math.trunc(run.tasksDue ?? 0)),
        triageActionsJson: run.triageActionsJson ?? null,
        model: run.model ?? null,
        inputTokens: Math.max(0, Math.trunc(run.inputTokens ?? 0)),
        outputTokens: Math.max(0, Math.trunc(run.outputTokens ?? 0)),
        tokensEstimated: Boolean(run.tokensEstimated),
        durationMs: Math.max(0, Math.trunc(run.durationMs ?? 0)),
        error: sanitizedError,
      };
    }
    return rowToHeartbeatRun(row);
  };

  const getHeartbeatStats = (
    nowIso: string,
    recentLimit = DEFAULT_RECENT_HEARTBEAT_LIMIT,
  ): HeartbeatStatsSummary => {
    const conn = ensureDb();
    const nowMs = parseTimestampMs(nowIso);
    const clampedRecentLimit = Math.max(
      1,
      Math.min(
        100,
        Math.trunc(Number.isFinite(recentLimit) ? recentLimit : DEFAULT_RECENT_HEARTBEAT_LIMIT),
      ),
    );

    const recentRows = conn
      .prepare("SELECT * FROM heartbeat_runs ORDER BY ran_at DESC, id DESC LIMIT ?")
      .all(clampedRecentLimit) as unknown as Array<HeartbeatRunRow>;
    const recentRuns = recentRows.map(rowToHeartbeatRun);

    if (nowMs === null) {
      return {
        last24h: emptyWindowStats(),
        last7d: emptyWindowStats(),
        recentRuns,
      };
    }

    const cutoff7dMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const cutoff24hMs = nowMs - 24 * 60 * 60 * 1000;
    const cutoff7dIso = DateTime.formatIso(DateTime.makeUnsafe(cutoff7dMs));

    const windowRows = conn
      .prepare("SELECT * FROM heartbeat_runs WHERE ran_at >= ? ORDER BY ran_at DESC, id DESC")
      .all(cutoff7dIso) as unknown as Array<HeartbeatRunRow>;

    const runs7d: Array<HeartbeatRunRecord> = [];
    const runs24h: Array<HeartbeatRunRecord> = [];
    for (const row of windowRows) {
      const record = rowToHeartbeatRun(row);
      const ranMs = parseTimestampMs(record.ranAt);
      if (ranMs === null || ranMs > nowMs) continue;
      if (ranMs >= cutoff7dMs) {
        runs7d.push(record);
      }
      if (ranMs >= cutoff24hMs) {
        runs24h.push(record);
      }
    }

    return {
      last24h: computeWindowStats(runs24h),
      last7d: computeWindowStats(runs7d),
      recentRuns,
    };
  };

  const recordActivity = (input: PersonalActivityInput, nowIso: string): PersonalActivityRecord => {
    const conn = ensureDb();
    const createdAt =
      input.createdAt !== undefined && input.createdAt.trim().length > 0
        ? input.createdAt.trim()
        : nowIso;
    const title = sanitizePersonalText(input.title.trim()).text;
    const summary = sanitizePersonalText(input.summary.trim()).text;
    const reason = sanitizePersonalText(input.reason.trim()).text;
    const scope = normalizeMemoryScope(input.scope);
    const contextJson = sanitizeOptionalString(input.contextJson).text;
    const refsJson =
      input.refsJson !== undefined && input.refsJson !== null && input.refsJson.trim().length > 0
        ? input.refsJson.trim()
        : null;
    const model =
      input.model !== undefined && input.model !== null && input.model.trim().length > 0
        ? input.model.trim()
        : null;
    const inputTokens = Math.max(0, Math.trunc(input.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.trunc(input.outputTokens ?? 0));
    const durationMs = Math.max(0, Math.trunc(input.durationMs ?? 0));
    const error = sanitizeOptionalString(input.error).text;

    const result = conn
      .prepare(
        `
        INSERT INTO personal_activity_log (
          created_at,
          kind,
          outcome,
          title,
          summary,
          reason,
          scope,
          context_json,
          refs_json,
          model,
          input_tokens,
          output_tokens,
          duration_ms,
          error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        createdAt,
        input.kind,
        input.outcome,
        title,
        summary,
        reason,
        scope,
        contextJson,
        refsJson,
        model,
        inputTokens,
        outputTokens,
        durationMs,
        error,
      );

    const insertedId = Number(result.lastInsertRowid);

    // Retention cleanup: prune rows older than 14 days relative to inserted createdAt and cap at 2000 rows.
    const createdMs = parseTimestampMs(createdAt);
    if (createdMs !== null) {
      const cutoffIso = DateTime.formatIso(
        DateTime.makeUnsafe(createdMs - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000),
      );
      conn.prepare("DELETE FROM personal_activity_log WHERE created_at < ?").run(cutoffIso);
    }
    conn
      .prepare(
        `
        DELETE FROM personal_activity_log
        WHERE id NOT IN (
          SELECT id FROM personal_activity_log
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        )
      `,
      )
      .run(ACTIVITY_MAX_ROWS);

    const row = conn.prepare("SELECT * FROM personal_activity_log WHERE id = ?").get(insertedId) as
      | PersonalActivityRow
      | undefined;
    if (row) {
      return rowToActivityRecord(row);
    }
    return {
      id: insertedId,
      createdAt,
      kind: input.kind,
      outcome: input.outcome,
      title,
      summary,
      reason,
      scope,
      contextJson,
      refsJson,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      error,
    };
  };

  const listActivities = (filter?: PersonalActivityListFilter): PersonalActivityListResult => {
    const conn = ensureDb();
    const referenceMs =
      parseTimestampMs(filter?.nowIso) ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(referenceMs - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000),
    );
    const baseWhere: Array<string> = ["created_at >= ?"];
    const baseParams: Array<string | number> = [cutoffIso];

    if (filter?.kind !== undefined) {
      if (filter.kind.length === 0) {
        return { items: [], total: 0, nextBeforeId: null };
      }
      baseWhere.push(`kind IN (${filter.kind.map(() => "?").join(", ")})`);
      baseParams.push(...filter.kind);
    }

    if (filter?.outcome !== undefined) {
      if (filter.outcome.length === 0) {
        return { items: [], total: 0, nextBeforeId: null };
      }
      baseWhere.push(`outcome IN (${filter.outcome.map(() => "?").join(", ")})`);
      baseParams.push(...filter.outcome);
    }

    if (filter?.includeNoop === false) {
      baseWhere.push("outcome != 'noop'");
    }

    if (filter?.scope !== undefined && filter.scope !== null && filter.scope.trim().length > 0) {
      baseWhere.push("scope = ?");
      baseParams.push(normalizeMemoryScope(filter.scope));
    }

    const baseWhereClause = baseWhere.length > 0 ? `WHERE ${baseWhere.join(" AND ")}` : "";
    const countRow = conn
      .prepare(`SELECT COUNT(*) AS count FROM personal_activity_log ${baseWhereClause}`)
      .get(...baseParams) as CountRow | undefined;
    const total = Number(countRow?.count ?? 0);

    const pageWhere = [...baseWhere];
    const pageParams = [...baseParams];
    if (
      filter?.beforeId !== undefined &&
      Number.isInteger(filter.beforeId) &&
      filter.beforeId > 0
    ) {
      pageWhere.push("id < ?");
      pageParams.push(filter.beforeId);
    }

    const clampedLimit = Math.max(
      1,
      Math.min(
        MAX_ACTIVITY_LIST_LIMIT,
        Math.trunc(
          filter?.limit !== undefined && Number.isFinite(filter.limit)
            ? filter.limit
            : DEFAULT_ACTIVITY_LIST_LIMIT,
        ),
      ),
    );

    const pageWhereClause = pageWhere.length > 0 ? `WHERE ${pageWhere.join(" AND ")}` : "";
    const rows = conn
      .prepare(
        `
        SELECT * FROM personal_activity_log
        ${pageWhereClause}
        ORDER BY id DESC
        LIMIT ?
      `,
      )
      .all(...pageParams, clampedLimit + 1) as unknown as Array<PersonalActivityRow>;

    const hasMore = rows.length > clampedLimit;
    const pageRows = hasMore ? rows.slice(0, clampedLimit) : rows;
    const items = pageRows.map(rowToActivityRecord);
    const nextBeforeId = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;

    return {
      items,
      total,
      nextBeforeId,
    };
  };

  let lessonIdSeq = 0;
  const generateLessonId = (nowIso: string): string => {
    const tsMs = parseTimestampMs(nowIso) ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
    const tsPart = Math.max(0, Math.trunc(tsMs)).toString(36);
    const conn = ensureDb();
    for (let attempt = 0; attempt < 16; attempt += 1) {
      lessonIdSeq += 1;
      const suffix =
        attempt === 0
          ? lessonIdSeq.toString(36)
          : `${lessonIdSeq.toString(36)}${NodeCrypto.randomBytes(2).toString("hex")}`;
      const candidate = `l-${tsPart}-${suffix}`;
      const exists = conn.prepare("SELECT 1 FROM personal_lessons WHERE id = ?").get(candidate);
      if (!exists) {
        return candidate;
      }
    }
    return `l-${tsPart}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  };

  const getLesson = (id: string): PersonalLesson | null => {
    const trimmed = id.trim();
    if (!trimmed) return null;
    const row = ensureDb().prepare("SELECT * FROM personal_lessons WHERE id = ?").get(trimmed) as
      | PersonalLessonRow
      | undefined;
    return row ? rowToPersonalLesson(row) : null;
  };

  const listLessons = (filter?: PersonalLessonListFilter): ReadonlyArray<PersonalLesson> => {
    const where: Array<string> = [];
    const params: Array<string | number> = [];

    if (filter?.scope !== undefined && filter.scope !== null && filter.scope.trim().length > 0) {
      where.push("scope = ?");
      params.push(normalizeMemoryScope(filter.scope));
    }

    if (filter?.status !== undefined && filter.status !== "all") {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) {
        return [];
      }
      where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const hasLimit =
      filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0;
    const limitClause = hasLimit ? "LIMIT ?" : "";
    if (hasLimit) {
      params.push(Math.max(1, Math.trunc(filter.limit!)));
    }

    const rows = ensureDb()
      .prepare(
        `
        SELECT * FROM personal_lessons
        ${whereClause}
        ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END ASC, updated_at DESC, id ASC
        ${limitClause}
      `,
      )
      .all(...params) as unknown as Array<PersonalLessonRow>;

    return rows.map(rowToPersonalLesson);
  };

  const upsertLessonDetailed = (
    input: PersonalLessonUpsertInput,
    nowIso: string,
  ): UpsertPersonalLessonDetailedResult => {
    const conn = ensureDb();
    let redactedCount = 0;

    const sanitizedBody = sanitizePersonalText(input.body.replace(/\r\n/g, "\n").trim());
    redactedCount += sanitizedBody.redactedCount;

    const sanitizedTitleInput =
      input.title !== undefined && input.title.trim().length > 0
        ? sanitizePersonalText(input.title.trim())
        : null;
    if (sanitizedTitleInput !== null) {
      redactedCount += sanitizedTitleInput.redactedCount;
    }

    const derived = deriveLessonTitleAndBody({
      title: sanitizedTitleInput?.text,
      body: sanitizedBody.text,
    });

    const scope = normalizeMemoryScope(input.scope);
    const sanitizedExplicitKeywords: Array<string> = [];
    for (const rawKeyword of input.keywords ?? []) {
      const trimmed = rawKeyword.trim();
      if (!trimmed) continue;
      const clean = sanitizePersonalText(trimmed);
      redactedCount += clean.redactedCount;
      if (clean.text.length > 0) {
        sanitizedExplicitKeywords.push(clean.text);
      }
    }

    const explicitId = input.id?.trim();
    let existing: PersonalLesson | null = explicitId ? getLesson(explicitId) : null;
    let deduplicated = false;

    if (existing === null && !explicitId) {
      const activeInScope = listLessons({ scope, status: "active" });
      const matched = activeInScope.find((candidate) =>
        isNearDuplicateLesson(candidate, derived.title, derived.body),
      );
      if (matched !== undefined) {
        existing = matched;
        deduplicated = true;
      }
    }

    const nextKeywords =
      sanitizedExplicitKeywords.length > 0
        ? dedupeStrings([
            ...sanitizedExplicitKeywords,
            ...(existing ? existing.keywords : []),
          ]).slice(0, 12)
        : existing && existing.keywords.length > 0
          ? dedupeStrings([
              ...existing.keywords,
              ...extractLessonKeywords(derived.title, derived.body),
            ]).slice(0, 12)
          : extractLessonKeywords(derived.title, derived.body);

    const nextThreadIds = dedupeStrings([
      ...(existing?.sourceThreadIds ?? []),
      ...(input.sourceThreadIds ?? []),
    ]);

    const lesson: PersonalLesson = {
      id:
        existing?.id ??
        (explicitId && explicitId.length > 0 ? explicitId : generateLessonId(nowIso)),
      scope: existing && !explicitId ? existing.scope : scope,
      title: derived.title,
      body: derived.body,
      keywords: [...nextKeywords],
      source: existing?.source ?? normalizeLessonSource(input.source),
      status:
        input.status !== undefined
          ? normalizeLessonStatus(input.status)
          : (existing?.status ?? "active"),
      hitCount: existing?.hitCount ?? 0,
      lastHitAt: existing?.lastHitAt ?? null,
      sourceThreadIds: [...nextThreadIds],
      createdAt:
        existing?.createdAt ??
        (input.createdAt !== undefined && input.createdAt.trim().length > 0
          ? input.createdAt.trim()
          : nowIso),
      updatedAt:
        input.updatedAt !== undefined && input.updatedAt.trim().length > 0
          ? input.updatedAt.trim()
          : nowIso,
    };

    writeLessonRow(conn, lesson);
    return {
      lesson,
      redactedCount,
      created: existing === null,
      deduplicated,
    };
  };

  const upsertLesson = (input: PersonalLessonUpsertInput, nowIso: string): PersonalLesson =>
    upsertLessonDetailed(input, nowIso).lesson;

  const updateLessonDetailed = (
    id: string,
    patch: PersonalLessonPatchInput,
    nowIso: string,
  ): UpdatePersonalLessonDetailedResult | null => {
    const existing = getLesson(id);
    if (existing === null) {
      return null;
    }

    let redactedCount = 0;
    let nextTitle = existing.title;
    if (patch.title !== undefined) {
      const sanitized = sanitizePersonalText(patch.title.replace(/\s+/g, " ").trim());
      redactedCount += sanitized.redactedCount;
      if (sanitized.text.length > 0) {
        nextTitle =
          sanitized.text.length <= MAX_LESSON_TITLE_CHARS
            ? sanitized.text
            : `${sanitized.text.slice(0, MAX_LESSON_TITLE_CHARS - 1).trimEnd()}…`;
      }
    }

    let nextBody = existing.body;
    if (patch.body !== undefined) {
      const sanitized = sanitizePersonalText(patch.body.replace(/\r\n/g, "\n").trim());
      redactedCount += sanitized.redactedCount;
      if (sanitized.text.length > 0) {
        nextBody = sanitized.text;
      }
    }

    let nextKeywords = existing.keywords;
    if (patch.keywords !== undefined) {
      const cleaned: Array<string> = [];
      for (const rawKeyword of patch.keywords) {
        const trimmed = rawKeyword.trim();
        if (!trimmed) continue;
        const clean = sanitizePersonalText(trimmed);
        redactedCount += clean.redactedCount;
        if (clean.text.length > 0) {
          cleaned.push(clean.text);
        }
      }
      nextKeywords = dedupeStrings(cleaned).slice(0, 12);
    } else if (patch.title !== undefined || patch.body !== undefined) {
      nextKeywords =
        existing.keywords.length > 0
          ? existing.keywords
          : extractLessonKeywords(nextTitle, nextBody);
    }

    const nextScope =
      patch.scope !== undefined && patch.scope !== null && patch.scope.trim().length > 0
        ? normalizeMemoryScope(patch.scope)
        : existing.scope;

    const nextSourceThreadIds =
      patch.sourceThreadIds !== undefined
        ? dedupeStrings([...existing.sourceThreadIds, ...patch.sourceThreadIds])
        : existing.sourceThreadIds;

    const updated: PersonalLesson = {
      ...existing,
      scope: nextScope,
      title: nextTitle,
      body: nextBody,
      keywords: [...nextKeywords],
      source: patch.source !== undefined ? normalizeLessonSource(patch.source) : existing.source,
      status: patch.status !== undefined ? normalizeLessonStatus(patch.status) : existing.status,
      sourceThreadIds: [...nextSourceThreadIds],
      updatedAt: nowIso,
    };

    writeLessonRow(ensureDb(), updated);
    return {
      lesson: updated,
      previousScope: existing.scope,
      redactedCount,
    };
  };

  const updateLesson = (
    id: string,
    patch: PersonalLessonPatchInput,
    nowIso: string,
  ): PersonalLesson | null => updateLessonDetailed(id, patch, nowIso)?.lesson ?? null;

  const deleteLesson = (id: string): boolean => {
    const trimmed = id.trim();
    if (!trimmed) return false;
    const res = ensureDb().prepare("DELETE FROM personal_lessons WHERE id = ?").run(trimmed);
    return Number(res.changes) > 0;
  };

  const repairLessonRowsPreservingTimestamps = (lessons: ReadonlyArray<PersonalLesson>): void => {
    if (lessons.length === 0) {
      return;
    }
    const conn = ensureDb();
    for (const lesson of lessons) {
      writeLessonRow(conn, lesson);
    }
  };

  const recordLessonHits = (ids: ReadonlyArray<string>, nowIso: string): number => {
    const uniqueIds = dedupeStrings(ids);
    if (uniqueIds.length === 0) {
      return 0;
    }
    const conn = ensureDb();
    const stmt = conn.prepare(
      `
      UPDATE personal_lessons
      SET hit_count = hit_count + 1,
          last_hit_at = ?
      WHERE id = ? AND status = 'active'
    `,
    );
    let updatedCount = 0;
    conn.exec("BEGIN IMMEDIATE");
    try {
      for (const id of uniqueIds) {
        const res = stmt.run(nowIso, id);
        updatedCount += Number(res.changes);
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return updatedCount;
  };

  const archiveStaleZeroHitLessons = (cutoffIso: string, nowIso: string): ReadonlyArray<string> => {
    const conn = ensureDb();
    const rows = conn
      .prepare(
        `
        SELECT id FROM personal_lessons
        WHERE status = 'active' AND hit_count = 0 AND updated_at < ?
        ORDER BY updated_at ASC, id ASC
      `,
      )
      .all(cutoffIso) as unknown as Array<{ readonly id: string }>;

    if (rows.length === 0) {
      return [];
    }

    const ids = rows.map((row) => row.id);
    const stmt = conn.prepare(
      `
      UPDATE personal_lessons
      SET status = 'archived',
          updated_at = ?
      WHERE id = ? AND status = 'active' AND hit_count = 0
    `,
    );
    conn.exec("BEGIN IMMEDIATE");
    try {
      for (const id of ids) {
        stmt.run(nowIso, id);
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return ids;
  };

  const pruneLessonRecalls = (cutoffIso: string, maxRows = MAX_LESSON_RECALL_ROWS): number => {
    const conn = ensureDb();
    const normalizedCutoffIso = normalizeUtcIso(cutoffIso);
    const ttlResult = conn
      .prepare("DELETE FROM personal_lesson_recalls WHERE created_at < ?")
      .run(normalizedCutoffIso);
    const normalizedMaxRows = Number.isFinite(maxRows)
      ? Math.max(0, Math.trunc(maxRows))
      : MAX_LESSON_RECALL_ROWS;
    const capResult = conn
      .prepare(
        `
        DELETE FROM personal_lesson_recalls
        WHERE id NOT IN (
          SELECT id FROM personal_lesson_recalls
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        )
      `,
      )
      .run(normalizedMaxRows);
    return Number(ttlResult.changes) + Number(capResult.changes);
  };

  const recordLessonRecall = (
    input: PersonalLessonRecallInput,
    nowIso: string,
  ): PersonalLessonRecallRecord => {
    const conn = ensureDb();
    const normalizedNowIso = normalizeUtcIso(nowIso);
    const threadId = input.threadId.trim();
    const scope = normalizeMemoryScope(input.scope);
    const promptSnippet = sanitizeRecallPromptSnippet(input.promptSnippet);
    const matchedLessonIds = dedupeStrings(input.matchedLessonIds);
    const matchedCount = matchedLessonIds.length;
    const activeCandidateCount = Math.max(0, Math.trunc(input.activeCandidateCount));

    const result = conn
      .prepare(
        `
        INSERT INTO personal_lesson_recalls (
          thread_id,
          scope,
          prompt_snippet,
          matched_lesson_ids_json,
          matched_count,
          active_candidate_count,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        threadId,
        scope,
        promptSnippet,
        JSON.stringify(matchedLessonIds),
        matchedCount,
        activeCandidateCount,
        normalizedNowIso,
      );

    const id = Number(result.lastInsertRowid);
    if (id % LESSON_RECALL_PRUNE_INTERVAL === 0) {
      const nowMs = parseTimestampMs(normalizedNowIso);
      if (nowMs !== null) {
        const cutoffIso = DateTime.formatIso(
          DateTime.makeUnsafe(nowMs - LESSON_RECALL_RETENTION_DAYS * 24 * 60 * 60 * 1000),
        );
        pruneLessonRecalls(cutoffIso);
      }
    }

    return {
      id,
      threadId,
      scope,
      promptSnippet,
      matchedLessonIds,
      matchedCount,
      activeCandidateCount,
      createdAt: normalizedNowIso,
    };
  };

  const listLessonRecalls = (
    filter?: PersonalLessonRecallListFilter,
  ): ReadonlyArray<PersonalLessonRecallRecord> => {
    const where: Array<string> = [];
    const params: Array<NodeSqlite.SQLInputValue> = [];

    const rawScope = filter?.scope?.trim() ?? "";
    if (rawScope.length > 0 && rawScope !== "*" && rawScope.toLowerCase() !== "all") {
      where.push("scope = ?");
      params.push(normalizeMemoryScope(rawScope));
    }

    if (filter?.matchedOnly === true) {
      where.push("matched_count > 0");
    }

    if (filter?.sinceIso !== undefined && filter.sinceIso.trim().length > 0) {
      where.push("created_at >= ?");
      params.push(normalizeUtcIso(filter.sinceIso));
    }

    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(MAX_LESSON_RECALL_LIST_LIMIT, Math.trunc(filter.limit)))
        : DEFAULT_LESSON_RECALL_LIMIT;
    params.push(limit);

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = ensureDb()
      .prepare(
        `
        SELECT * FROM personal_lesson_recalls
        ${whereClause}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .all(...params) as unknown as Array<PersonalLessonRecallRow>;

    return rows.map(rowToPersonalLessonRecall);
  };

  const getLessonRecallStats = (
    windowDays = DEFAULT_LESSON_RECALL_WINDOW_DAYS,
    nowIso?: string,
    recentLimit = DEFAULT_LESSON_RECALL_LIMIT,
    scope?: string | null,
  ): PersonalLessonRecallSummary => {
    const normalizedWindowDays = Number.isFinite(windowDays)
      ? Math.max(1, Math.min(LESSON_RECALL_RETENTION_DAYS, Math.trunc(windowDays)))
      : DEFAULT_LESSON_RECALL_WINDOW_DAYS;
    const normalizedRecentLimit = Number.isFinite(recentLimit)
      ? Math.max(1, Math.min(100, Math.trunc(recentLimit)))
      : DEFAULT_LESSON_RECALL_LIMIT;
    const parsedNowMs = parseTimestampMs(nowIso);
    const resolvedNowMs =
      parsedNowMs !== null ? parsedNowMs : DateTime.toEpochMillis(DateTime.nowUnsafe());
    const sinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(resolvedNowMs - normalizedWindowDays * 24 * 60 * 60 * 1000),
    );

    const rawScope = scope?.trim() ?? "";
    const normalizedScope =
      rawScope.length > 0 && rawScope !== "*" && rawScope.toLowerCase() !== "all"
        ? normalizeMemoryScope(rawScope)
        : null;

    const windowRows = (normalizedScope !== null
      ? ensureDb()
          .prepare(
            `
              SELECT matched_lesson_ids_json, matched_count
              FROM personal_lesson_recalls
              WHERE created_at >= ? AND scope = ?
            `,
          )
          .all(sinceIso, normalizedScope)
      : ensureDb()
          .prepare(
            `
              SELECT matched_lesson_ids_json, matched_count
              FROM personal_lesson_recalls
              WHERE created_at >= ?
            `,
          )
          .all(sinceIso)) as unknown as Array<{
      readonly matched_lesson_ids_json: string;
      readonly matched_count: number;
    }>;

    let totalTurns = 0;
    let matchedTurns = 0;
    let totalMatches = 0;
    const windowHitsByLessonId = new Map<string, number>();

    for (const row of windowRows) {
      totalTurns += 1;
      const dedupedIds = dedupeStrings(parseJsonStringArray(row.matched_lesson_ids_json));
      const count = Math.max(0, Math.trunc(row.matched_count ?? 0));
      if (count > 0 || dedupedIds.length > 0) {
        matchedTurns += 1;
        totalMatches += dedupedIds.length > 0 ? dedupedIds.length : count;
        for (const lessonId of dedupedIds) {
          windowHitsByLessonId.set(lessonId, (windowHitsByLessonId.get(lessonId) ?? 0) + 1);
        }
      }
    }

    const allLessons =
      normalizedScope !== null ? listLessons({ scope: normalizedScope }) : listLessons();
    let activeLessons = 0;
    let archivedLessons = 0;
    let zeroHitActiveLessons = 0;
    const activeTopCandidates: Array<{
      readonly lesson: PersonalLesson;
      readonly windowHits: number;
    }> = [];

    for (const lesson of allLessons) {
      if (lesson.status === "active") {
        activeLessons += 1;
        if (lesson.hitCount === 0) {
          zeroHitActiveLessons += 1;
        }
        const windowHits = windowHitsByLessonId.get(lesson.id) ?? 0;
        if (windowHits > 0) {
          activeTopCandidates.push({ lesson, windowHits });
        }
      } else {
        archivedLessons += 1;
      }
    }

    activeTopCandidates.sort((a, b) => {
      if (b.windowHits !== a.windowHits) return b.windowHits - a.windowHits;
      if (b.lesson.hitCount !== a.lesson.hitCount) return b.lesson.hitCount - a.lesson.hitCount;
      const updatedCmp = b.lesson.updatedAt.localeCompare(a.lesson.updatedAt);
      if (updatedCmp !== 0) return updatedCmp;
      return a.lesson.id.localeCompare(b.lesson.id);
    });

    const topLessons: ReadonlyArray<PersonalLessonRecallTopLesson> = activeTopCandidates
      .slice(0, TOP_RECALLED_LESSONS_LIMIT)
      .map(({ lesson, windowHits }) => ({
        id: lesson.id,
        scope: lesson.scope,
        title: lesson.title,
        hitCount: lesson.hitCount,
        windowHits,
        status: lesson.status,
      }));

    const recentRecalls = listLessonRecalls({
      ...(normalizedScope !== null ? { scope: normalizedScope } : {}),
      matchedOnly: true,
      sinceIso,
      limit: normalizedRecentLimit,
    });

    return {
      windowDays: normalizedWindowDays,
      totalTurns,
      matchedTurns,
      hitRate: totalTurns === 0 ? 0 : matchedTurns / totalTurns,
      totalMatches,
      activeLessons,
      archivedLessons,
      zeroHitActiveLessons,
      topLessons,
      recentRecalls,
    };
  };

  const getKv = (key: string): string | null => {
    const row = ensureDb().prepare("SELECT value FROM personal_kv WHERE key = ?").get(key) as
      | KvRow
      | undefined;
    return row ? row.value : null;
  };

  const sanitizeFeedbackShortText = (
    raw: string | null | undefined,
    maxChars = MAX_FEEDBACK_SHORT_TEXT_CHARS,
  ): string | null => {
    if (typeof raw !== "string") {
      return null;
    }
    const cleaned = sanitizePersonalText(raw).text.replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) {
      return null;
    }
    return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
  };

  const sanitizeFeedbackSummary = (raw: string | null | undefined): string | null =>
    sanitizeFeedbackShortText(raw, MAX_FEEDBACK_SUMMARY_CHARS);

  const isSensitiveFeedbackMetaKey = (key: string): boolean =>
    SENSITIVE_META_KEY_EXACT_RE.test(key) || SENSITIVE_META_KEY_SUBSTRING_RE.test(key);

  const isAlreadyRedactedMetaValue = (value: string): boolean =>
    ALREADY_REDACTED_META_VALUE_RE.test(value.trim());

  const sanitizeFeedbackMetaValue = (
    value: unknown,
    depth: number,
    ancestors: Set<object>,
  ): unknown => {
    if (value === null) {
      return null;
    }
    if (typeof value === "string") {
      return sanitizePersonalText(value).text;
    }
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "bigint") {
      return value.toString();
    }
    if (typeof value !== "object") {
      return undefined;
    }
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    }
    if (ancestors.has(value)) {
      return "[Circular]";
    }
    if (depth >= MAX_FEEDBACK_META_DEPTH) {
      return "[Truncated]";
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => {
          const sanitizedItem = sanitizeFeedbackMetaValue(item, depth + 1, ancestors);
          return sanitizedItem === undefined ? null : sanitizedItem;
        });
      }
      const out: Record<string, unknown> = {};
      for (const [key, entryValue] of Object.entries(value)) {
        if (typeof entryValue === "string") {
          if (
            isSensitiveFeedbackMetaKey(key) &&
            entryValue.trim().length > 0 &&
            !isAlreadyRedactedMetaValue(entryValue)
          ) {
            out[key] = REDACTED_VALUE;
          } else {
            out[key] = sanitizePersonalText(entryValue).text;
          }
        } else {
          const sanitizedEntry = sanitizeFeedbackMetaValue(entryValue, depth + 1, ancestors);
          if (sanitizedEntry !== undefined) {
            out[key] = sanitizedEntry;
          }
        }
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  const truncateFeedbackMetaJson = (serialized: string): string => {
    if (serialized.length <= MAX_FEEDBACK_META_JSON_CHARS) {
      return serialized;
    }
    const buildEnvelope = (len: number): string => {
      let safeLen = Math.max(0, Math.min(len, serialized.length));
      if (safeLen > 0 && safeLen < serialized.length) {
        const code = serialized.charCodeAt(safeLen - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          safeLen -= 1;
        }
      }
      return JSON.stringify({
        truncated: true,
        preview: serialized.slice(0, safeLen),
      });
    };

    let low = 0;
    let high = Math.min(serialized.length, MAX_FEEDBACK_META_JSON_CHARS);
    let best = buildEnvelope(0);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = buildEnvelope(mid);
      if (candidate.length <= MAX_FEEDBACK_META_JSON_CHARS) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  };

  const sanitizeFeedbackMetaJson = (input: PersonalFeedbackInput): string | null => {
    let sourceValue: unknown;
    let hasSource = false;
    if (typeof input.metaJson === "string" && input.metaJson.trim().length > 0) {
      const trimmed = input.metaJson.trim();
      try {
        sourceValue = JSON.parse(trimmed);
      } catch {
        sourceValue = { raw: input.metaJson };
      }
      hasSource = true;
    } else if (input.meta !== undefined && input.meta !== null) {
      sourceValue = input.meta;
      hasSource = true;
    }
    if (!hasSource) {
      return null;
    }
    const sanitizedValue = sanitizeFeedbackMetaValue(sourceValue, 0, new Set<object>());
    if (sanitizedValue === undefined) {
      return null;
    }
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(sanitizedValue);
    } catch {
      return null;
    }
    if (typeof serialized !== "string" || serialized.length === 0) {
      return null;
    }
    return truncateFeedbackMetaJson(serialized);
  };

  const normalizeFeedbackRating = (raw: string): PersonalFeedbackRating =>
    raw === "helpful" || raw === "neutral" || raw === "unhelpful" ? raw : "neutral";

  const rowToPersonalFeedback = (row: PersonalFeedbackRow): PersonalFeedbackRecord => ({
    id: row.id,
    dimension: normalizePersonalFeedbackDimension(row.dimension),
    rating: normalizeFeedbackRating(row.rating),
    targetType: row.target_type,
    targetId: row.target_id,
    threadId: row.thread_id,
    scope: normalizeMemoryScope(row.scope),
    inboxItemId:
      typeof row.inbox_item_id === "number" && Number.isFinite(row.inbox_item_id)
        ? row.inbox_item_id
        : null,
    inboxExternalId: row.inbox_external_id,
    summary: row.summary,
    metaJson: row.meta_json,
    createdAt: row.created_at,
  });

  const recordFeedback = (input: PersonalFeedbackInput, nowIso: string): PersonalFeedbackRecord => {
    const conn = ensureDb();
    const normalizedNowIso = normalizeUtcIso(nowIso);
    const dimension = normalizePersonalFeedbackDimension(input.dimension);
    const rating = normalizeFeedbackRating(input.rating);
    const targetType = sanitizeFeedbackShortText(input.targetType, 64);
    const targetId = sanitizeFeedbackShortText(input.targetId, 200);
    const threadId = sanitizeFeedbackShortText(input.threadId, 200);
    const scope = normalizeMemoryScope(input.scope);
    const inboxItemId =
      typeof input.inboxItemId === "number" && Number.isInteger(input.inboxItemId)
        ? input.inboxItemId
        : null;
    const inboxExternalId = sanitizeFeedbackShortText(input.inboxExternalId, 200);
    const summary = sanitizeFeedbackSummary(input.summary);
    const metaJson = sanitizeFeedbackMetaJson(input);

    if (inboxItemId !== null) {
      conn
        .prepare(
          `
          INSERT INTO personal_feedback (
            dimension,
            rating,
            target_type,
            target_id,
            thread_id,
            scope,
            inbox_item_id,
            inbox_external_id,
            summary,
            meta_json,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(inbox_item_id) WHERE inbox_item_id IS NOT NULL DO UPDATE SET
            dimension = excluded.dimension,
            rating = excluded.rating,
            target_type = excluded.target_type,
            target_id = excluded.target_id,
            thread_id = excluded.thread_id,
            scope = excluded.scope,
            inbox_external_id = excluded.inbox_external_id,
            summary = excluded.summary,
            meta_json = excluded.meta_json,
            created_at = excluded.created_at
        `,
        )
        .run(
          dimension,
          rating,
          targetType,
          targetId,
          threadId,
          scope,
          inboxItemId,
          inboxExternalId,
          summary,
          metaJson,
          normalizedNowIso,
        );
      const row = conn
        .prepare("SELECT * FROM personal_feedback WHERE inbox_item_id = ?")
        .get(inboxItemId) as unknown as PersonalFeedbackRow;
      return rowToPersonalFeedback(row);
    }

    const result = conn
      .prepare(
        `
        INSERT INTO personal_feedback (
          dimension,
          rating,
          target_type,
          target_id,
          thread_id,
          scope,
          inbox_item_id,
          inbox_external_id,
          summary,
          meta_json,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        dimension,
        rating,
        targetType,
        targetId,
        threadId,
        scope,
        null,
        inboxExternalId,
        summary,
        metaJson,
        normalizedNowIso,
      );
    const id = Number(result.lastInsertRowid);
    return {
      id,
      dimension,
      rating,
      targetType,
      targetId,
      threadId,
      scope,
      inboxItemId: null,
      inboxExternalId,
      summary,
      metaJson,
      createdAt: normalizedNowIso,
    };
  };

  const listFeedback = (
    filter?: PersonalFeedbackListFilter,
  ): ReadonlyArray<PersonalFeedbackRecord> => {
    const days =
      filter?.days !== undefined && Number.isFinite(filter.days)
        ? Math.max(1, Math.min(MAX_FEEDBACK_WINDOW_DAYS, Math.trunc(filter.days)))
        : DEFAULT_FEEDBACK_WINDOW_DAYS;
    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(MAX_FEEDBACK_LIST_LIMIT, Math.trunc(filter.limit)))
        : DEFAULT_FEEDBACK_LIST_LIMIT;
    const parsedNowMs = parseTimestampMs(filter?.nowIso);
    const resolvedNowMs =
      parsedNowMs !== null ? parsedNowMs : DateTime.toEpochMillis(DateTime.nowUnsafe());
    const sinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(resolvedNowMs - days * 24 * 60 * 60 * 1000),
    );

    const where: Array<string> = ["created_at >= ?"];
    const params: Array<NodeSqlite.SQLInputValue> = [sinceIso];

    if (filter?.dimension !== undefined) {
      where.push("dimension = ?");
      params.push(normalizePersonalFeedbackDimension(filter.dimension));
    }
    if (filter?.rating !== undefined) {
      where.push("rating = ?");
      params.push(normalizeFeedbackRating(filter.rating));
    }
    params.push(limit);

    const rows = ensureDb()
      .prepare(
        `
        SELECT * FROM personal_feedback
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .all(...params) as unknown as Array<PersonalFeedbackRow>;

    return rows.map(rowToPersonalFeedback);
  };

  const getFeedbackStats = (options?: {
    readonly days?: number | undefined;
    readonly nowIso?: string | undefined;
  }): PersonalFeedbackStatsSummary => {
    const windowDays =
      options?.days !== undefined && Number.isFinite(options.days)
        ? Math.max(1, Math.min(MAX_FEEDBACK_WINDOW_DAYS, Math.trunc(options.days)))
        : DEFAULT_FEEDBACK_WINDOW_DAYS;
    const parsedNowMs = parseTimestampMs(options?.nowIso);
    const resolvedNowMs =
      parsedNowMs !== null ? parsedNowMs : DateTime.toEpochMillis(DateTime.nowUnsafe());
    const sinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(resolvedNowMs - windowDays * 24 * 60 * 60 * 1000),
    );

    const rows = ensureDb()
      .prepare(
        `
        SELECT dimension, rating
        FROM personal_feedback
        WHERE created_at >= ?
      `,
      )
      .all(sinceIso) as unknown as Array<{
      readonly dimension: string;
      readonly rating: string;
    }>;

    let total = 0;
    let helpful = 0;
    let neutral = 0;
    let unhelpful = 0;
    const buckets = new Map<
      PersonalFeedbackDimension,
      { total: number; helpful: number; neutral: number; unhelpful: number }
    >();

    for (const row of rows) {
      const dim = normalizePersonalFeedbackDimension(row.dimension);
      const rating = normalizeFeedbackRating(row.rating);
      total += 1;
      const bucket = buckets.get(dim) ?? { total: 0, helpful: 0, neutral: 0, unhelpful: 0 };
      bucket.total += 1;
      if (rating === "helpful") {
        helpful += 1;
        bucket.helpful += 1;
      } else if (rating === "unhelpful") {
        unhelpful += 1;
        bucket.unhelpful += 1;
      } else {
        neutral += 1;
        bucket.neutral += 1;
      }
      buckets.set(dim, bucket);
    }

    const byDimension: Array<PersonalFeedbackDimensionStats> = [...buckets.entries()]
      .toSorted((left, right) => {
        if (right[1].total !== left[1].total) {
          return right[1].total - left[1].total;
        }
        return left[0].localeCompare(right[0]);
      })
      .map(([dimension, counts]) => ({
        dimension,
        total: counts.total,
        helpful: counts.helpful,
        neutral: counts.neutral,
        unhelpful: counts.unhelpful,
        helpfulRate: counts.total === 0 ? 0 : counts.helpful / counts.total,
      }));

    return {
      windowDays,
      total,
      helpful,
      neutral,
      unhelpful,
      helpfulRate: total === 0 ? 0 : helpful / total,
      byDimension,
    };
  };

  const pruneFeedback = (nowIso: string, maxRows = FEEDBACK_MAX_ROWS): number => {
    const conn = ensureDb();
    const parsedNowMs = parseTimestampMs(nowIso);
    const resolvedNowMs =
      parsedNowMs !== null ? parsedNowMs : DateTime.toEpochMillis(DateTime.nowUnsafe());
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(resolvedNowMs - FEEDBACK_RETENTION_DAYS * 24 * 60 * 60 * 1000),
    );
    const ttlResult = conn
      .prepare("DELETE FROM personal_feedback WHERE created_at < ?")
      .run(cutoffIso);
    const normalizedMaxRows = Number.isFinite(maxRows)
      ? Math.max(0, Math.trunc(maxRows))
      : FEEDBACK_MAX_ROWS;
    const capResult = conn
      .prepare(
        `
        DELETE FROM personal_feedback
        WHERE id NOT IN (
          SELECT id FROM personal_feedback
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        )
      `,
      )
      .run(normalizedMaxRows);
    return Number(ttlResult.changes) + Number(capResult.changes);
  };

  const setKv = (key: string, value: string, nowIso: string): void => {
    ensureDb()
      .prepare(
        `
        INSERT INTO personal_kv (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `,
      )
      .run(key, value, nowIso);
  };

  let transactionDepth = 0;

  const runInTransaction = <T>(fn: () => T): T => {
    const conn = ensureDb();
    if (transactionDepth === 0) {
      conn.exec("BEGIN IMMEDIATE");
      transactionDepth += 1;
      try {
        const result = fn();
        conn.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          conn.exec("ROLLBACK");
        } catch {
          // Ignore rollback error if transaction was already aborted by SQLite.
        }
        throw error;
      } finally {
        transactionDepth -= 1;
      }
    }

    const savepointName = `sp_personal_${transactionDepth}`;
    conn.exec(`SAVEPOINT ${savepointName}`);
    transactionDepth += 1;
    try {
      const result = fn();
      conn.exec(`RELEASE SAVEPOINT ${savepointName}`);
      return result;
    } catch (error) {
      try {
        conn.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        conn.exec(`RELEASE SAVEPOINT ${savepointName}`);
      } catch {
        // Ignore savepoint rollback errors on already-aborted transactions.
      }
      throw error;
    } finally {
      transactionDepth -= 1;
    }
  };

  const close = (): void => {
    if (db !== null) {
      db.close();
      db = null;
    }
  };

  return {
    dbPath,
    listTasks,
    listTasksInInsertionOrder,
    getTask,
    getTaskBySourceRef,
    getTaskByDeliveredInboxExternalId,
    upsertTask,
    upsertTaskDetailed,
    updateTaskFields,
    updateTaskStatus,
    deleteTask,
    replaceAllTasks,
    listDueAutoTasks,
    listDueBannerTasks,
    recordHeartbeatRun,
    getHeartbeatStats,
    recordActivity,
    listActivities,
    listLessons,
    getLesson,
    upsertLesson,
    upsertLessonDetailed,
    updateLesson,
    updateLessonDetailed,
    deleteLesson,
    repairLessonRowsPreservingTimestamps,
    recordLessonHits,
    archiveStaleZeroHitLessons,
    recordLessonRecall,
    listLessonRecalls,
    getLessonRecallStats,
    pruneLessonRecalls,
    recordFeedback,
    listFeedback,
    getFeedbackStats,
    pruneFeedback,
    runInTransaction,
    getKv,
    setKv,
    close,
  };
}
