import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { splitGuardrailsMarkdown } from "./personalGuardrails.ts";
import { GLOBAL_MEMORY_SCOPE, normalizeMemoryScope } from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import { isAutomatedExternalMessageId, isExternalProxyMessageId } from "./personalTurnContext.ts";
import {
  DEFAULT_GLOBAL_LESSONS_TEMPLATE,
  DEFAULT_PROFILE_TEMPLATE,
  computeLayer1CompactionHashes,
  pruneExpiredWorkingItems,
} from "./personalStore.ts";
import type {
  LessonScopeCompactionWatermark,
  PersonalLesson,
  ReflectionLessonAddInput,
  ReflectionLessonArchiveInput,
  ReflectionLessonUpdateInput,
  ReflectionSnapshot,
  ReflectionUpdatesInput,
  WorkingClosureInput,
  WorkingItem,
  WorkingItemUpsertInput,
  WorkingPriority,
} from "./personalTypes.ts";

export { pruneExpiredWorkingItems };

export type ReflectionMode = "incremental" | "daily_compact";

export interface ReflectNowInput {
  readonly mode?: ReflectionMode | undefined;
  readonly lookbackDays?: number | undefined;
}

export interface ReflectionRunResult {
  readonly mode: ReflectionMode;
  readonly skipped: boolean;
  readonly reason?: string | undefined;
  readonly scannedThreads: number;
  readonly reflectedThreads: number;
  readonly updatedFiles: ReadonlyArray<string>;
  readonly redactedCount: number;
  readonly modelUsed?: string | undefined;
}

export class PersonalReflectionError extends Schema.TaggedError<
  PersonalReflectionError,
  { readonly brand: unique symbol }
>()("PersonalReflectionError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Personal reflection "${this.operation}" failed: ${this.detail}`;
  }
}

export interface ReflectionFormattedMessage {
  readonly role: "user" | "assistant";
  readonly createdAt: string;
  readonly text: string;
  readonly redactedCount: number;
  readonly originalIndex: number;
}

export interface ThreadMessageSlice {
  readonly threadId: string;
  readonly title: string;
  readonly projectSlug: string;
  readonly projectTitle?: string | undefined;
  readonly updatedAt: string;
  readonly totalMessageCount: number;
  readonly messages: ReadonlyArray<ReflectionFormattedMessage>;
  readonly redactedCount: number;
}

export interface ReflectableThreadLike {
  readonly lineage?: OrchestrationV2AppThread["lineage"] | undefined;
  readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"] | null | undefined;
  readonly workflowRun?: unknown;
}

export interface ReflectableMessageLike {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt: string | DateTime.Utc;
  readonly scheduledTaskId?: string | undefined;
  readonly notification?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly idleCompaction?: unknown;
  readonly workflowScript?: boolean | undefined;
}

export interface ExtractReflectionMessagesOptions {
  readonly cursorLastCount?: number | undefined;
  readonly endIndex?: number | undefined;
  readonly sinceIso?: string | undefined;
}

export type ExtractedReflectionMessage<T extends ReflectableMessageLike = ReflectableMessageLike> =
  T & {
    readonly role: "user" | "assistant";
    readonly originalIndex: number;
  };

export interface FormatMessageForReflectionResult {
  readonly text: string;
  readonly redactedCount: number;
}

export type WorkingCloseDirective = WorkingClosureInput;

export interface ParsedReflectionOutput extends Omit<
  ReflectionUpdatesInput,
  | "reason"
  | "statePatch"
  | "workingClosures"
  | "pruneExpiredNowIso"
  | "expectedBaseHashes"
  | "reflectedThreadIds"
  | "refreshLayer1Watermarks"
> {
  readonly summary?: string | undefined;
  readonly reason?: string | undefined;
  readonly workingClosures: ReadonlyArray<WorkingCloseDirective>;
  readonly hasContentChanges: boolean;
}

export interface MalformedReflectionDiagnostics {
  readonly reason:
    | "unclosed_profile_replace"
    | "unclosed_guardrails_custom_replace"
    | "unparsed_reflection_tags";
  readonly detectedTags: ReadonlyArray<string>;
  readonly rawLength: number;
  readonly unwrappedLength: number;
  readonly headPreview: string;
  readonly tailPreview: string;
}

export interface BoundedConversationSlicesResult {
  readonly text: string;
  readonly includedEndIndexByThread: ReadonlyMap<string, number>;
  readonly fullyIncludedThreadIds: ReadonlySet<string>;
  readonly redactedCount: number;
}

export interface IncrementalReflectionPromptResult {
  readonly prompt: string;
  readonly truncatedProfile: boolean;
  readonly truncatedLessonScopes: ReadonlySet<string>;
  readonly includedEndIndexByThread: ReadonlyMap<string, number>;
  readonly fullyIncludedThreadIds: ReadonlySet<string>;
  readonly redactedCount: number;
}

export interface DailyCompactPromptResult {
  readonly prompt: string;
  readonly truncatedProfile: boolean;
  readonly truncatedGuardrailsCustom: boolean;
  readonly truncatedLessonScopes: ReadonlySet<string>;
  readonly redactedCount: number;
}

export interface ScopeLessonCompactionPlan {
  readonly mode: "skip" | "incremental" | "full";
  readonly batches: ReadonlyArray<ReadonlyArray<PersonalLesson>>;
  readonly dirtyLessonIds: ReadonlySet<string>;
}

export interface Layer1CompactionDecision {
  readonly run: boolean;
  readonly reasons: ReadonlyArray<string>;
}

export interface ScopeLessonCompactPromptResult {
  readonly prompt: string;
  readonly scope: string;
  readonly lessonCount: number;
  readonly redactedCount: number;
}

export const MAX_REFLECTION_SLICES_CHARS = 16_000;
export const STALE_ZERO_HIT_LESSON_DAYS = 45;
const DAILY_COMPACT_SCOPE_FULL_LESSON_THRESHOLD = 20;
const DAILY_COMPACT_SCOPE_FULL_INTERVAL_DAYS = 7;
const DAILY_COMPACT_PROFILE_CHAR_BUDGET = 1250;
const DAILY_COMPACT_CUSTOM_GUARDRAILS_MAX_BYTES = 1500;
const DAILY_COMPACT_WORKING_AGING_DAYS = 3;
const DAILY_COMPACT_MAX_SCOPE_LESSONS_SINGLE_CALL = 50;
const DAILY_COMPACT_LESSON_CHUNK_SIZE = 40;
const MAX_CODE_BLOCK_CHARS = 400;
const MAX_USER_MESSAGE_CHARS = 1200;
const MAX_ASSISTANT_MESSAGE_CHARS = 800;
const MIN_SUBSTANTIVE_USER_CHARS = 6;
const DEFAULT_WORKING_EXPIRES_DAYS = 7;
const MAX_PROMPT_LESSON_CHARS = 3000;
const MAX_PROMPT_INCREMENTAL_LESSON_CHARS = 2400;
const MAX_PROMPT_TOTAL_LESSONS_CHARS = 12_000;
const MAX_PROMPT_PROFILE_CHARS = 3000;
const MAX_PROMPT_GUARDRAILS_CHARS = 2000;
const MAX_PROMPT_CUSTOM_GUARDRAILS_CHARS = MAX_PROMPT_GUARDRAILS_CHARS * 2;
const MAX_STRUCTURED_LESSON_SNIPPET_CHARS = 220;
const MAX_STRUCTURED_COMPACT_BODY_CHARS = 480;
const CODE_BLOCK_OMITTED = "[code block omitted]";

const FENCE_OPEN_PATTERN = /^[ \t]*(`{3,}|~{3,})[^\n]*$/;
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const REFLECTION_XML_TAG_PATTERN =
  /<(?:profile_replace|guardrails_custom_replace|lesson|lesson_add|lesson_update|lesson_archive|working_upsert|working_close)\b/i;
const REFLECTION_XML_TAG_GLOBAL_PATTERN =
  /<(profile_replace|guardrails_custom_replace|lesson|lesson_add|lesson_update|lesson_archive|working_upsert|working_close)\b/gi;
const MALFORMED_PREVIEW_CHARS = 200;
const PLACEHOLDER_WORKING_IDS = new Set(["optional", "new", "auto", "none", "tbd", "null"]);

function foldLargeFencedCodeBlocks(text: string, maxChars: number): string {
  const lines = text.split("\n");
  const output: Array<string> = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let blockLines: Array<string> = [];

  const flushBlock = () => {
    const joined = blockLines.join("\n");
    output.push(joined.length > maxChars ? CODE_BLOCK_OMITTED : joined);
    fenceChar = null;
    fenceLen = 0;
    blockLines = [];
  };

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = FENCE_OPEN_PATTERN.exec(line);
      if (openMatch?.[1] !== undefined) {
        const marker = openMatch[1];
        const ch = marker[0] as "`" | "~";
        // Per CommonMark, backtick info strings cannot contain backticks.
        const rest = line.slice(line.indexOf(marker) + marker.length);
        if (ch === "`" && rest.includes("`")) {
          output.push(line);
          continue;
        }
        fenceChar = ch;
        fenceLen = marker.length;
        blockLines = [line];
        continue;
      }
      output.push(line);
    } else {
      blockLines.push(line);
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && [...trimmed].every((c) => c === fenceChar)) {
        flushBlock();
      }
    }
  }

  if (fenceChar !== null) {
    flushBlock();
  }

  return output.join("\n");
}

function dedentBlock(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let start = 0;
  while (start < lines.length && (lines[start]?.trim().length ?? 0) === 0) {
    start += 1;
  }
  let end = lines.length - 1;
  while (end >= start && (lines[end]?.trim().length ?? 0) === 0) {
    end -= 1;
  }
  if (start > end) {
    return "";
  }

  const sliced = lines.slice(start, end + 1);
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of sliced) {
    if (line.trim().length === 0) {
      continue;
    }
    const leadingMatch = /^[ \t]*/.exec(line);
    const indentLen = leadingMatch?.[0].length ?? 0;
    if (indentLen < minIndent) {
      minIndent = indentLen;
    }
  }

  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return sliced
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  }

  return sliced
    .map((line) => (line.trim().length === 0 ? "" : line.slice(minIndent).trimEnd()))
    .join("\n")
    .trim();
}

export function toIsoTimestamp(value: string | DateTime.Utc): string {
  return typeof value === "string" ? value : DateTime.formatIso(value);
}

function parseTimestampMillis(value: string | DateTime.Utc): number | null {
  if (typeof value !== "string") {
    return DateTime.toEpochMillis(value);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = DateTime.make(trimmed);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
}

function isAtOrAfterIso(createdAt: string | DateTime.Utc, sinceIso: string): boolean {
  const createdMs = parseTimestampMillis(createdAt);
  const sinceMs = parseTimestampMillis(sinceIso);
  if (createdMs !== null && sinceMs !== null) {
    return createdMs >= sinceMs;
  }
  return toIsoTimestamp(createdAt) >= sinceIso;
}

function defaultExpiresIso(nowIso: string, days = DEFAULT_WORKING_EXPIRES_DAYS): string | null {
  const nowMs = parseTimestampMillis(nowIso);
  if (nowMs === null) {
    return null;
  }
  const target = DateTime.make(nowMs + days * 24 * 60 * 60 * 1000);
  if (Option.isNone(target)) {
    return null;
  }
  const isoDate = DateTime.formatIso(target.value).slice(0, 10);
  return `${isoDate}T23:59:59.000Z`;
}

function normalizeExpiresAttribute(rawExpires: string | undefined, nowIso: string): string | null {
  if (rawExpires === undefined) {
    return defaultExpiresIso(nowIso);
  }
  const trimmed = rawExpires.trim();
  if (trimmed.length === 0) {
    return defaultExpiresIso(nowIso);
  }
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "never" || lower === "null") {
    return null;
  }

  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly !== null) {
    const isoDate = `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
    const probe = DateTime.make(`${isoDate}T00:00:00.000Z`);
    if (Option.isSome(probe) && DateTime.formatIso(probe.value).slice(0, 10) === isoDate) {
      return `${isoDate}T23:59:59.000Z`;
    }
    return defaultExpiresIso(nowIso);
  }

  const parsed = DateTime.make(trimmed);
  if (Option.isSome(parsed)) {
    return DateTime.formatIso(parsed.value);
  }

  return defaultExpiresIso(nowIso);
}

function truncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 1) {
    return "…";
  }
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function dedupeStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Determines whether a thread and its messages are eligible for personal memory reflection.
 * Excludes unlisted lineages (subagents, side chats, workflow steps), delegated threads,
 * workflow runs, scheduled task threads, and external proxy threads (Slack relay).
 */
export function isReflectableThreadMessages(
  thread: ReflectableThreadLike,
  messages: ReadonlyArray<Pick<ReflectableMessageLike, "id" | "scheduledTaskId">>,
): boolean {
  if (thread.lineage !== undefined) {
    if (!isListedThreadLineage(thread.lineage)) {
      return false;
    }
    if (
      isDelegatedAppThread({
        lineage: thread.lineage,
        ...(thread.delegatedFrom != null ? { delegatedFrom: thread.delegatedFrom } : {}),
      })
    ) {
      return false;
    }
  } else if (thread.delegatedFrom != null) {
    return false;
  }
  if (thread.workflowRun != null) {
    return false;
  }
  for (const message of messages) {
    if (message.scheduledTaskId !== undefined) {
      return false;
    }
    if (isExternalProxyMessageId(message.id)) {
      return false;
    }
  }
  return true;
}

function isEffectiveTurnUserMessage(message: ReflectableMessageLike): boolean {
  if (message.role !== "user" || message.streaming) {
    return false;
  }
  if (
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.idleCompaction !== undefined ||
    message.workflowScript === true
  ) {
    return false;
  }
  return message.text.trim().length > 0;
}

function findPrecedingTurnUserMessage<T extends ReflectableMessageLike>(
  messages: ReadonlyArray<T>,
  assistantIndex: number,
): T | undefined {
  for (let prev = assistantIndex - 1; prev >= 0; prev -= 1) {
    const prevMsg = messages[prev];
    if (prevMsg !== undefined && isEffectiveTurnUserMessage(prevMsg)) {
      return prevMsg;
    }
  }
  return undefined;
}

function isRegularUserMessage(message: ReflectableMessageLike): boolean {
  if (!isEffectiveTurnUserMessage(message)) {
    return false;
  }
  if (isAutomatedExternalMessageId(message.id)) {
    return false;
  }
  return !message.text.trimStart().startsWith("/");
}

function isSubstantiveUserMessage(message: ReflectableMessageLike): boolean {
  return isRegularUserMessage(message) && message.text.trim().length >= MIN_SUBSTANTIVE_USER_CHARS;
}

/**
 * Extracts new conversation messages within `[startIndex, safeCount)`, preserving `originalIndex`.
 * Stops at the first `streaming: true` message and resets `startIndex` to `0` on thread rollback.
 */
export function extractNewMessagesForReflection<T extends ReflectableMessageLike>(
  messages: ReadonlyArray<T>,
  options: ExtractReflectionMessagesOptions = {},
): ReadonlyArray<ExtractedReflectionMessage<T>> {
  const firstStreamingIdx = messages.findIndex((message) => message.streaming === true);
  const safeCount = firstStreamingIdx === -1 ? messages.length : firstStreamingIdx;
  const effectiveEnd =
    options.endIndex !== undefined
      ? Math.min(Math.max(0, Math.floor(options.endIndex)), safeCount)
      : safeCount;

  const sinceIso = options.sinceIso?.trim();
  const useSinceIso = sinceIso !== undefined && sinceIso.length > 0;
  const rawCursor = Math.max(0, Math.floor(options.cursorLastCount ?? 0));
  const startIndex = useSinceIso ? 0 : messages.length < rawCursor ? 0 : rawCursor;

  const filtered: Array<ExtractedReflectionMessage<T>> = [];
  let hasSubstantiveUserMessage = false;
  let hasAssistantContinuingSubstantiveUser = false;

  for (let idx = startIndex; idx < effectiveEnd; idx += 1) {
    const message = messages[idx];
    if (message === undefined) {
      continue;
    }
    if (useSinceIso && !isAtOrAfterIso(message.createdAt, sinceIso)) {
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    if (message.streaming) {
      continue;
    }
    if (
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.idleCompaction !== undefined ||
      message.workflowScript === true
    ) {
      continue;
    }

    const trimmed = message.text.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (message.role === "user") {
      if (isAutomatedExternalMessageId(message.id) || message.text.trimStart().startsWith("/")) {
        continue;
      }
      if (trimmed.length >= MIN_SUBSTANTIVE_USER_CHARS) {
        hasSubstantiveUserMessage = true;
      }
    } else {
      const precedingUser = findPrecedingTurnUserMessage(messages, idx);
      if (precedingUser === undefined || !isSubstantiveUserMessage(precedingUser)) {
        continue;
      }
      if (!hasSubstantiveUserMessage && !useSinceIso && startIndex > 0) {
        hasAssistantContinuingSubstantiveUser = true;
      }
    }

    filtered.push({
      ...message,
      role: message.role,
      originalIndex: idx,
    });
  }

  return hasSubstantiveUserMessage || hasAssistantContinuingSubstantiveUser ? filtered : [];
}

/**
 * Sanitizes a single message, folds fenced code blocks over 400 characters, and truncates
 * by role (`user <= 1200 chars`, `assistant <= 800 chars`).
 */
export function formatMessageForReflection(
  text: string,
  role: "user" | "assistant",
): FormatMessageForReflectionResult {
  const sanitized = sanitizePersonalText(text);
  const normalized = foldLargeFencedCodeBlocks(
    sanitized.text.replace(/\r\n/g, "\n"),
    MAX_CODE_BLOCK_CHARS,
  );

  const trimmed = normalized.trim();
  const maxChars = role === "user" ? MAX_USER_MESSAGE_CHARS : MAX_ASSISTANT_MESSAGE_CHARS;

  return {
    text: truncateChars(trimmed, maxChars),
    redactedCount: sanitized.redactedCount,
  };
}

function renderWorkingItemsForPrompt(items: ReadonlyArray<WorkingItem>): {
  readonly text: string;
  readonly redactedCount: number;
} {
  if (items.length === 0) {
    return { text: "(none)", redactedCount: 0 };
  }
  let redactedCount = 0;
  const lines = items.map((item) => {
    const expires = item.expiresAt ?? "none";
    const threads = item.sourceThreadIds.length > 0 ? item.sourceThreadIds.join(",") : "none";
    const sanitizedSummary = sanitizePersonalText(item.summary.replace(/\s+/g, " ").trim());
    redactedCount += sanitizedSummary.redactedCount;
    return `- id=${item.id} | status=${item.status} | priority=${item.priority} | scope=${item.scope} | expires=${expires} | threads=${threads} | updated=${item.updatedAt} :: ${sanitizedSummary.text}`;
  });
  return {
    text: lines.join("\n"),
    redactedCount,
  };
}

function renderStructuredLessonsForPrompt(
  lessonItems: ReadonlyArray<PersonalLesson>,
  touchedScopes: ReadonlySet<string>,
  maxBodyChars = MAX_STRUCTURED_LESSON_SNIPPET_CHARS,
  dirtyLessonIds?: ReadonlySet<string>,
): {
  readonly text: string;
  readonly redactedCount: number;
} {
  let redactedCount = 0;
  const active = lessonItems
    .filter(
      (lesson) =>
        lesson.status === "active" &&
        (touchedScopes.size === 0 || touchedScopes.has(normalizeMemoryScope(lesson.scope))),
    )
    .toSorted((left, right) => {
      if (left.scope === GLOBAL_MEMORY_SCOPE && right.scope !== GLOBAL_MEMORY_SCOPE) return -1;
      if (right.scope === GLOBAL_MEMORY_SCOPE && left.scope !== GLOBAL_MEMORY_SCOPE) return 1;
      const scopeCmp = left.scope.localeCompare(right.scope);
      if (scopeCmp !== 0) return scopeCmp;
      if (dirtyLessonIds !== undefined) {
        const leftDirty = dirtyLessonIds.has(left.id) ? 0 : 1;
        const rightDirty = dirtyLessonIds.has(right.id) ? 0 : 1;
        if (leftDirty !== rightDirty) return leftDirty - rightDirty;
      }
      if (right.hitCount !== left.hitCount) return right.hitCount - left.hitCount;
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  if (active.length === 0) {
    return { text: "(none)", redactedCount: 0 };
  }

  const lines: Array<string> = [];
  for (const lesson of active) {
    const sanitizedTitle = sanitizePersonalText(lesson.title.replace(/\s+/g, " ").trim());
    const sanitizedBody = sanitizePersonalText(lesson.body.replace(/\s+/g, " ").trim());
    redactedCount += sanitizedTitle.redactedCount + sanitizedBody.redactedCount;
    const updatedDate = lesson.updatedAt.slice(0, 10);
    const snippet = truncateChars(sanitizedBody.text, maxBodyChars);
    const kwSuffix =
      lesson.keywords.length > 0 ? ` | keywords=${lesson.keywords.slice(0, 8).join(",")}` : "";
    const statusTag =
      dirtyLessonIds !== undefined
        ? dirtyLessonIds.has(lesson.id)
          ? "[NEW/UPDATED] "
          : "[EXISTING] "
        : "";
    lines.push(
      `- ${statusTag}id=${lesson.id} | scope=${lesson.scope} | hits=${lesson.hitCount} | updated=${updatedDate}${kwSuffix} | ${sanitizedTitle.text} :: ${snippet}`,
    );
  }

  return {
    text: lines.join("\n"),
    redactedCount,
  };
}

function normalizeComparableTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, "")
    .trim();
}

function findDuplicateNormalizedTitles(
  lessons: ReadonlyArray<PersonalLesson>,
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const item of lessons) {
    const normalized = normalizeComparableTitle(item.title);
    if (normalized.length >= 4) {
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  const duplicated = new Set<string>();
  for (const [key, count] of counts.entries()) {
    if (count > 1) {
      duplicated.add(key);
    }
  }
  return duplicated;
}

function isTimestampAfterIso(candidateIso: string, referenceIso: string): boolean {
  const candidateMs = parseTimestampMillis(candidateIso);
  const referenceMs = parseTimestampMillis(referenceIso);
  if (candidateMs !== null && referenceMs !== null) {
    return candidateMs > referenceMs;
  }
  return candidateIso > referenceIso;
}

function isElapsedDaysAtLeast(sinceIso: string | null, nowIso: string, days: number): boolean {
  if (sinceIso === null) {
    return true;
  }
  const sinceMs = parseTimestampMillis(sinceIso);
  const nowMs = parseTimestampMillis(nowIso);
  if (sinceMs === null || nowMs === null) {
    return true;
  }
  return nowMs - sinceMs >= days * 24 * 60 * 60 * 1000;
}

function buildIncrementalScopeBatches(
  active: ReadonlyArray<PersonalLesson>,
  dirtyLessonIds: ReadonlySet<string>,
  duplicateTitles: ReadonlySet<string>,
): ReadonlyArray<ReadonlyArray<PersonalLesson>> {
  if (active.length <= DAILY_COMPACT_MAX_SCOPE_LESSONS_SINGLE_CALL) {
    return [active];
  }

  const dirty = active.filter((lesson) => dirtyLessonIds.has(lesson.id));
  const existing = active.filter((lesson) => !dirtyLessonIds.has(lesson.id));

  const dirtyTokenPool = new Set<string>();
  for (const lesson of dirty) {
    for (const kw of lesson.keywords) {
      const lower = kw.trim().toLowerCase();
      if (lower.length >= 2) dirtyTokenPool.add(lower);
    }
    const titleNorm = normalizeComparableTitle(lesson.title);
    if (titleNorm.length >= 2) dirtyTokenPool.add(titleNorm);
  }

  const rankedExisting = existing.toSorted((left, right) => {
    const leftDup = duplicateTitles.has(normalizeComparableTitle(left.title)) ? 1 : 0;
    const rightDup = duplicateTitles.has(normalizeComparableTitle(right.title)) ? 1 : 0;
    if (rightDup !== leftDup) return rightDup - leftDup;

    const scoreOverlap = (lesson: PersonalLesson): number => {
      let score = 0;
      if (dirtyTokenPool.has(normalizeComparableTitle(lesson.title))) {
        score += 10;
      }
      for (const kw of lesson.keywords) {
        if (dirtyTokenPool.has(kw.trim().toLowerCase())) {
          score += 4;
        }
      }
      return score;
    };
    const overlapDiff = scoreOverlap(right) - scoreOverlap(left);
    if (overlapDiff !== 0) return overlapDiff;
    if (right.hitCount !== left.hitCount) return right.hitCount - left.hitCount;
    return right.updatedAt.localeCompare(left.updatedAt);
  });

  if (dirty.length === 0) {
    return [rankedExisting.slice(0, DAILY_COMPACT_MAX_SCOPE_LESSONS_SINGLE_CALL)];
  }

  // Single-batch incremental reconciliation (dirty <= 40): pair all dirty lessons with top-K
  // most relevant existing lessons so every lesson ID enters at most one LLM batch per run.
  // Long-tail existing lessons beyond the single-call budget are reconciled by the weekly full audit.
  const existingBudget = Math.max(0, DAILY_COMPACT_MAX_SCOPE_LESSONS_SINGLE_CALL - dirty.length);
  return [[...dirty, ...rankedExisting.slice(0, existingBudget)]];
}

/**
 * Plans Layer 2 per-scope lesson compaction:
 * - `full`: weekly full audit (`active >= 20` & elapsed >= 7d) or large dirty wave (`dirty > 40`, non-overlapping chunks).
 * - `incremental`: single-batch dirty reconciliation (`dirty > 0 && active >= 2`, or duplicate titles).
 * - `skip`: clean scope -> 0 LLM tokens.
 */
export function planScopeLessonCompaction(
  lessons: ReadonlyArray<PersonalLesson>,
  watermark: LessonScopeCompactionWatermark | undefined,
  nowIso: string,
): ScopeLessonCompactionPlan {
  const active = lessons.filter((item) => item.status === "active");
  if (active.length === 0) {
    return { mode: "skip", batches: [], dirtyLessonIds: new Set() };
  }

  const lastInc = watermark?.lastIncrementalCompactAt ?? null;
  const dirtyLessons =
    lastInc === null
      ? active
      : active.filter((lesson) => isTimestampAfterIso(lesson.updatedAt, lastInc));
  const dirtyLessonIds = new Set(dirtyLessons.map((lesson) => lesson.id));
  const duplicateTitles = findDuplicateNormalizedTitles(active);

  const lastFull = watermark?.lastFullCompactAt ?? null;
  const weeklyFullDue =
    active.length >= DAILY_COMPACT_SCOPE_FULL_LESSON_THRESHOLD &&
    isElapsedDaysAtLeast(lastFull, nowIso, DAILY_COMPACT_SCOPE_FULL_INTERVAL_DAYS);
  const largeDirtyWave = dirtyLessons.length > DAILY_COMPACT_LESSON_CHUNK_SIZE;

  if (weeklyFullDue || largeDirtyWave) {
    return {
      mode: "full",
      batches: chunkLessonsForCompaction(active),
      dirtyLessonIds,
    };
  }

  if ((dirtyLessons.length > 0 && active.length >= 2) || duplicateTitles.size > 0) {
    return {
      mode: "incremental",
      batches: buildIncrementalScopeBatches(active, dirtyLessonIds, duplicateTitles),
      dirtyLessonIds,
    };
  }

  return { mode: "skip", batches: [], dirtyLessonIds };
}

/**
 * Evaluates Layer 1 (`Custom Guardrails + Profile + Open Working`) dirty & budget gates
 * for `daily_compact`. Returns `run: false` (0 LLM tokens) when all three regions are
 * unchanged and within budgets/aging thresholds.
 */
export function shouldRunLayer1Compaction(
  snapshot: ReflectionSnapshot,
  nowIso: string,
): Layer1CompactionDecision {
  const reasons: Array<string> = [];
  const watermarks = snapshot.state.compactionWatermarks;
  const hashes = computeLayer1CompactionHashes({
    profile: snapshot.profile,
    guardrails: snapshot.guardrails,
    workingItems: snapshot.workingItems,
  });

  const profileTrimmed = snapshot.profile.replace(/\r\n/g, "\n").trim();
  const hasSubstantiveProfile =
    profileTrimmed.length > 0 && profileTrimmed !== DEFAULT_PROFILE_TEMPLATE.trim();
  if (hasSubstantiveProfile) {
    if (watermarks?.profileHash !== hashes.profileHash) {
      reasons.push("profile_dirty");
    } else if (profileTrimmed.length > DAILY_COMPACT_PROFILE_CHAR_BUDGET) {
      reasons.push("profile_over_budget");
    }
  }

  const guardrailsSplit = splitGuardrailsMarkdown(snapshot.guardrails);
  if (guardrailsSplit.hasCustomRules) {
    if (watermarks?.guardrailsCustomHash !== hashes.guardrailsCustomHash) {
      reasons.push("guardrails_custom_dirty");
    } else if (guardrailsSplit.customSection.includes("覆盖旧偏好")) {
      reasons.push("guardrails_override_migration");
    } else if (
      Buffer.byteLength(guardrailsSplit.customSection, "utf8") >
      DAILY_COMPACT_CUSTOM_GUARDRAILS_MAX_BYTES
    ) {
      reasons.push("guardrails_custom_over_budget");
    }
  }

  const openWorking = snapshot.workingItems.filter((item) => item.status === "open");
  if (openWorking.length > 0) {
    if (watermarks?.workingSignatureHash !== hashes.workingSignatureHash) {
      reasons.push("working_dirty");
    } else if (
      openWorking.length >= 2 &&
      openWorking.some((item) =>
        isElapsedDaysAtLeast(item.updatedAt, nowIso, DAILY_COMPACT_WORKING_AGING_DAYS),
      )
    ) {
      reasons.push("working_aging");
    }
  }

  return {
    run: reasons.length > 0,
    reasons,
  };
}

/**
 * Splits a scope's active lessons into safe batches so no single compaction prompt ever truncates.
 */
function chunkLessonsForCompaction(
  lessons: ReadonlyArray<PersonalLesson>,
  maxSingleCall = DAILY_COMPACT_MAX_SCOPE_LESSONS_SINGLE_CALL,
  chunkSize = DAILY_COMPACT_LESSON_CHUNK_SIZE,
): ReadonlyArray<ReadonlyArray<PersonalLesson>> {
  if (lessons.length === 0) {
    return [];
  }
  if (lessons.length <= maxSingleCall) {
    return [lessons];
  }
  const safeChunkSize = Math.max(1, chunkSize);
  const chunks: Array<ReadonlyArray<PersonalLesson>> = [];
  for (let i = 0; i < lessons.length; i += safeChunkSize) {
    chunks.push(lessons.slice(i, i + safeChunkSize));
  }
  return chunks;
}

function renderLessonsForPrompt(
  lessons: Readonly<Record<string, string>>,
  includeFullContent: boolean,
): {
  readonly text: string;
  readonly truncatedScopes: ReadonlySet<string>;
  readonly redactedCount: number;
} {
  const truncatedScopes = new Set<string>();
  let redactedCount = 0;
  const scopes = Object.keys(lessons).toSorted((a, b) => {
    if (a === GLOBAL_MEMORY_SCOPE && b !== GLOBAL_MEMORY_SCOPE) return -1;
    if (b === GLOBAL_MEMORY_SCOPE && a !== GLOBAL_MEMORY_SCOPE) return 1;
    return a.localeCompare(b);
  });
  if (scopes.length === 0) {
    return { text: "(none)", truncatedScopes, redactedCount: 0 };
  }

  let usedChars = 0;
  const blocks: Array<string> = [];
  for (const scope of scopes) {
    const normalizedScope = normalizeMemoryScope(scope);
    const sanitized = sanitizePersonalText((lessons[scope] ?? "").trim());
    redactedCount += sanitized.redactedCount;
    const raw = sanitized.text;
    if (raw.length === 0) {
      continue;
    }
    const perScopeLimit = includeFullContent
      ? MAX_PROMPT_LESSON_CHARS
      : MAX_PROMPT_INCREMENTAL_LESSON_CHARS;
    const remaining = MAX_PROMPT_TOTAL_LESSONS_CHARS - usedChars;
    if (remaining <= 64) {
      truncatedScopes.add(normalizedScope);
      truncatedScopes.add(scope);
      blocks.push(`### scope=${scope}\n(omitted due to prompt budget)`);
      continue;
    }
    const effectiveLimit = Math.min(perScopeLimit, remaining);
    if (raw.length > effectiveLimit) {
      truncatedScopes.add(normalizedScope);
      truncatedScopes.add(scope);
    }
    const body = truncateChars(raw, effectiveLimit);
    const rendered = `### scope=${scope}\n${body}`;
    blocks.push(rendered);
    usedChars += rendered.length + 2;
  }

  return {
    text: blocks.length > 0 ? blocks.join("\n\n") : "(none)",
    truncatedScopes,
    redactedCount,
  };
}

export function renderConversationSlicesBounded(
  slices: ReadonlyArray<ThreadMessageSlice>,
  maxChars = MAX_REFLECTION_SLICES_CHARS,
): BoundedConversationSlicesResult {
  const includedEndIndexByThread = new Map<string, number>();
  const fullyIncludedThreadIds = new Set<string>();
  let redactedCount = 0;

  if (slices.length === 0 || maxChars <= 0) {
    return {
      text: "",
      includedEndIndexByThread,
      fullyIncludedThreadIds,
      redactedCount,
    };
  }

  const parts: Array<string> = [];
  let usedChars = 0;

  for (const slice of slices) {
    const sep = parts.length > 0 ? "\n\n" : "";
    const sanitizedTitle = sanitizePersonalText(slice.title);
    redactedCount += sanitizedTitle.redactedCount;

    let projectDesc = slice.projectSlug;
    if (slice.projectTitle !== undefined && slice.projectTitle.trim().length > 0) {
      const sanitizedProjectTitle = sanitizePersonalText(slice.projectTitle.trim());
      redactedCount += sanitizedProjectTitle.redactedCount;
      projectDesc = `${slice.projectSlug} (${sanitizedProjectTitle.text})`;
    }

    const header = `### Thread: ${sanitizedTitle.text} | id=${slice.threadId} | project=${projectDesc} | updated=${slice.updatedAt}`;
    const minBlockLen = sep.length + header.length + 20;
    if (usedChars + minBlockLen > maxChars) {
      break;
    }

    const lines: Array<string> = [header];
    let blockChars = header.length;
    const budgetForThisSlice = maxChars - usedChars - sep.length;

    let fullMessagesIncluded = 0;
    let lastFullEndIndex: number | undefined;
    let hitTruncation = false;

    for (const message of slice.messages) {
      const sanitizedText = sanitizePersonalText(message.text);
      redactedCount += sanitizedText.redactedCount;
      const prefix = `[${message.role} | ${message.createdAt}] `;
      const line = `${prefix}${sanitizedText.text}`;
      const added = 1 + line.length;
      if (blockChars + added <= budgetForThisSlice) {
        lines.push(line);
        blockChars += added;
        fullMessagesIncluded += 1;
        lastFullEndIndex = message.originalIndex + 1;
      } else {
        hitTruncation = true;
        // Only emit a truncated fallback line when no message at all has fit into the prompt yet;
        // never mark a truncated message as fully included so the cursor stops before it.
        if (parts.length === 0 && fullMessagesIncluded === 0) {
          const remaining = budgetForThisSlice - blockChars - 1;
          if (remaining > prefix.length + 24) {
            lines.push(truncateChars(line, remaining));
          }
        }
        break;
      }
    }

    if (lines.length <= 1) {
      break;
    }

    const block = lines.join("\n");
    parts.push(block);
    usedChars += sep.length + block.length;

    if (lastFullEndIndex !== undefined) {
      includedEndIndexByThread.set(slice.threadId, lastFullEndIndex);
    }
    if (!hitTruncation && fullMessagesIncluded === slice.messages.length) {
      fullyIncludedThreadIds.add(slice.threadId);
    }

    if (usedChars >= maxChars) {
      break;
    }
  }

  const combined = parts.join("\n\n");
  return {
    text: combined.length <= maxChars ? combined : truncateChars(combined, maxChars),
    includedEndIndexByThread,
    fullyIncludedThreadIds,
    redactedCount,
  };
}

/**
 * Builds the incremental reflection prompt.
 * Bounds conversation slices to `<= 16,000` characters, sanitizes all memory & thread metadata,
 * and returns truncation + slice inclusion metadata to protect against cursor loss and truncation overwrites.
 */
export function buildIncrementalReflectionPrompt(params: {
  readonly snapshot: ReflectionSnapshot;
  readonly slices: ReadonlyArray<ThreadMessageSlice>;
  readonly nowIso: string;
}): IncrementalReflectionPromptResult {
  const { snapshot, slices, nowIso } = params;
  const defaultExpiry = defaultExpiresIso(nowIso)?.slice(0, 10) ?? "none";

  const sanitizedGuardrails = sanitizePersonalText(snapshot.guardrails.trim());
  const sanitizedProfile = sanitizePersonalText(snapshot.profile.trim());
  const truncatedProfile = sanitizedProfile.text.length > MAX_PROMPT_PROFILE_CHARS;

  const openWorking = snapshot.workingItems.filter((item) => item.status === "open");
  const renderedWorking = renderWorkingItemsForPrompt(openWorking);
  const touchedScopes = new Set<string>([GLOBAL_MEMORY_SCOPE]);
  for (const slice of slices) {
    touchedScopes.add(normalizeMemoryScope(slice.projectSlug));
  }
  const hasStructuredLessons = snapshot.lessonItems !== undefined;
  const renderedStructuredLessons = hasStructuredLessons
    ? renderStructuredLessonsForPrompt(snapshot.lessonItems!, touchedScopes)
    : null;
  const renderedLegacyLessons = hasStructuredLessons
    ? null
    : renderLessonsForPrompt(snapshot.lessons, false);
  const lessonsSnapshotText =
    renderedStructuredLessons?.text ?? renderedLegacyLessons?.text ?? "(none)";
  const lessonsRedactedCount =
    renderedStructuredLessons?.redactedCount ?? renderedLegacyLessons?.redactedCount ?? 0;
  const renderedSlices = renderConversationSlicesBounded(slices, MAX_REFLECTION_SLICES_CHARS);

  const prompt = `你是一个克制、严谨的个人工程协作记忆整理助手（Personal Agent Reflector）。
当前时间（UTC ISO）：${nowIso}

请阅读用户近期的新增对话切片，对照当前已保存的个人记忆快照，提炼**确实值得长期保留或跨 Thread 跟进**的新变化。

## 严格输出协议（必须遵守）
1. **只能输出一个合法的 JSON 对象**：\`{"transcription": "<你的标签化内容>"}\`。不要输出 Markdown 代码块（如 \`\`\`json）、不要输出任何 JSON 以外的前后缀说明。
2. 在 \`transcription\` 字符串内部，使用下列 XML 标签分节表达更新；若无任何值得记录的变化，输出 \`{"transcription": ""}\`。
3. 叙述统一用大白话中文直接说清：不用职场黑话（如“收口”“抓手”“闭环”“沉淀”“分诊”“兜底”），不自造压缩词（如“硬锁”“原子护栏”），不生硬直译英文术语（如“代码围栏”“门控”）；业务专有名词、产品名称、技术框架、代码标识符与配置名保留英文原词。
4. **绝对禁止**写入任何密码、Token、API Key、Cookie、私钥或敏感业务凭据。
5. 宁缺毋滥（记忆不是工作日志）：只提炼真正可跨会话复用的暗坑根因、架构约束、艰难调试结论与操作规则，以及用户的否定/推翻/取舍与当前重心变化；**严禁**记录一次性任务流水账、单次 PR/commit hash、或属于仓库 \`AGENTS.md\` 的静态代码库事实。
6. **冲突对账（Reconcile）**：若新对话修正/扩展了已有经验，优先输出 \`<lesson_update id="...">\` 就地更新而非重复新建；若已有经验明显过时或被推翻，输出 \`<lesson_archive id="..." reason="..." />\` 归档它。

## 支持的 XML 标签（写在 transcription 字段内）
- \`<profile_replace>...</profile_replace>\`
  - 仅当对话中出现**当前主线重心/暂缓项变化、明确的取舍原则（否定/推翻/二选一）或新的长期稳定习惯**时输出；输出更新后的完整 \`profile.md\` Markdown（**总计控制在 1000 字以内**以保证每轮完整注入不截断）。
  - 推荐按此结构置顶高价值信息：\`## 当前重心\`（≤ 3 条：正在攻的主线 + 明确暂缓/不做的事）→ \`## 表达风格\`（如有）→ \`## 取舍原则\`（写成 \`A vs B → 优先 A，除非 C\`，保留血泪反例）→ \`## 习惯与协作\`（跨项目/跨模型偏好，不重复单仓 \`AGENTS.md\` 已有规范）；必要时可在文末保留 \`## 近期校准\`（最多 2 条，过期即删）。无变化时请完全省略此标签。
- \`<lesson_add scope="global|project-slug" title="简短主题标题" keywords="kw1,kw2,kw3">...</lesson_add>\`
  - 可输出多条；仅记录真正有跨会话复用价值的暗坑根因、架构约束与排障结论。\`title\` 精炼概括主题（≤ 30 字），\`keywords\` 提供 2~6 个便于检索的英文/中文关键词，正文 1~2 句精炼说明结论与边界；跨项目通用用 \`scope="global"\`，项目专属用对应 \`project-slug\`。
- \`<lesson_update id="l-xxx" title="更新后的主题标题" keywords="kw1,kw2">...</lesson_update>\`
  - 当新对话修正、补充或合并了下方已有经验时，按 \`id\` 就地更新，避免同主题重复累积。
- \`<lesson_archive id="l-xxx" reason="简短原因" />\`
  - 当下方某条已有经验已被明确推翻、过时或已迁入仓库 \`AGENTS.md\` 不再需要单独记忆时，按 \`id\` 归档它（不会物理丢失，仍可检索）。
- \`<working_upsert id="optional" priority="high|medium|low" scope="global|project-slug" expires="YYYY-MM-DD|none" threads="id1,id2">...</working_upsert>\`
  - **严格收紧建项门槛**：严禁把常规讨论或阶段进展写成流水账！仅在满足以下之一时才新建或更新：① 用户明确要求“帮我盯着/记一下/提醒我”；② 明确还没做完的后续动作（如待发外部评论、待清理测试数据、已打包待实测、未 push/未提 PR 的分支）。更新已有项时务必复用下方已有 \`id\` 避免重复建项；新建时省略 \`id\` 或填 \`optional\`；\`expires\` 默认 7 天后（${defaultExpiry}），非长期挂起项不要填 \`none\`。
  - **严格控制 \`priority="high"\`**：\`priority="high"\`（以及带 \`remindAt\` 的定时提醒）会持续显示在界面顶部提醒横幅直到用户手动处理，仅限紧急/必达提醒或用户明确要求强烈提醒的事项；常规待跟进统一使用 \`medium\`（次要参考用 \`low\`）。
- \`<working_close id="W-xxx" status="done|dismissed" />\`
  - 若新对话表明下方某条 open working 已完成（\`done\`）或已取消/不再需要（\`dismissed\`），输出此标签关闭它。
- \`<summary>...</summary>\`（可选）
  - 用 1-2 句中文概括本次反思提炼或调整了什么；若无需更新记忆，可简述未发现需要长期记下来的新变化。
- \`<reason>...</reason>\`（可选）
  - 用 1 句中文说明为什么做出上述记忆更新（或为何无需更新）。

## 当前记忆快照
<current_guardrails>
${truncateChars(sanitizedGuardrails.text, MAX_PROMPT_GUARDRAILS_CHARS)}
</current_guardrails>

<current_profile>
${truncateChars(sanitizedProfile.text, MAX_PROMPT_PROFILE_CHARS)}
</current_profile>

<current_open_working>
${renderedWorking.text}
</current_open_working>

<current_lessons_summary>
${lessonsSnapshotText}
</current_lessons_summary>

## 待反思的新增对话切片
<conversations>
${renderedSlices.text}
</conversations>

请严格返回 JSON 对象 \`{"transcription": "..."}\`。`;

  return {
    prompt,
    truncatedProfile,
    truncatedLessonScopes: renderedLegacyLessons?.truncatedScopes ?? new Set<string>(),
    includedEndIndexByThread: renderedSlices.includedEndIndexByThread,
    fullyIncludedThreadIds: renderedSlices.fullyIncludedThreadIds,
    redactedCount:
      sanitizedGuardrails.redactedCount +
      sanitizedProfile.redactedCount +
      renderedWorking.redactedCount +
      lessonsRedactedCount +
      renderedSlices.redactedCount,
  };
}

/**
 * Builds the Layer 1 daily compaction prompt for `guardrails` custom rules, `profile.md`, and open `working` items.
 * Built-in guardrails (1..6) are locked in code and never passed to the model for rewriting.
 * Lessons are compacted separately per-scope via `buildScopeLessonCompactPrompt` using ID-scoped directives.
 */
export function buildDailyCompactPrompt(params: {
  readonly snapshot: ReflectionSnapshot;
  readonly nowIso: string;
}): DailyCompactPromptResult {
  const { snapshot, nowIso } = params;
  const profileBudget = MAX_PROMPT_PROFILE_CHARS * 2;
  const splitGuardrails = splitGuardrailsMarkdown(snapshot.guardrails);
  const sanitizedCustomGuardrails = sanitizePersonalText(splitGuardrails.customSection.trim());
  const truncatedGuardrailsCustom =
    sanitizedCustomGuardrails.text.length > MAX_PROMPT_CUSTOM_GUARDRAILS_CHARS;
  const customGuardrailsText =
    sanitizedCustomGuardrails.text.length > 0
      ? truncateChars(sanitizedCustomGuardrails.text, MAX_PROMPT_CUSTOM_GUARDRAILS_CHARS)
      : "(none)";
  const sanitizedProfile = sanitizePersonalText(snapshot.profile.trim());
  const truncatedProfile = sanitizedProfile.text.length > profileBudget;
  const openWorking = snapshot.workingItems.filter((item) => item.status === "open");
  const renderedWorking = renderWorkingItemsForPrompt(openWorking);

  const prompt = `你是一个克制、严谨的个人记忆整理与瘦身助手（Personal Agent Daily Compactor）。
当前时间（UTC ISO）：${nowIso}

请一起核对当前**自定义红线（Custom Guardrails）**、**个人画像（Profile）**与**活跃待办（Open Working）**，完成去重、合并与精简，保持内容清晰、不膨胀。（默认内置 6 条红线由代码固定保护，不在此修改；Scoped Lessons 会按 scope 独立整理，此处无需处理 lessons。）

## 严格输出协议（必须遵守）
1. **只能输出一个合法的 JSON 对象**：\`{"transcription": "<你的标签化内容>"}\`。不要输出 Markdown 代码块（如 \`\`\`json）、不要输出任何 JSON 以外的前后缀说明。
2. 在 \`transcription\` 字符串内部，使用下列 XML 标签分节表达整理结果；如果当前记忆已经很精炼无需任何改动，输出 \`{"transcription": ""}\`。
3. 叙述统一用大白话中文直接说清：不用职场黑话（如“收口”“抓手”“闭环”“沉淀”“分诊”“兜底”），不自造压缩词（如“硬锁”“原子护栏”），不生硬直译英文术语（如“代码围栏”“门控”）；专有名词与代码标识符保留英文原词；严禁写入任何敏感凭据。
4. 保留用户明确手写的稳定偏好与重要结论，不要随意删掉有效信息，只合并重复、消除相互矛盾的旧结论（以更新或更具体的为准）并去除过时噪音。

## 整理规则与支持标签（写在 transcription 字段内）
- \`<guardrails_custom_replace>...</guardrails_custom_replace>\`
  - 仅整理下方 \`<current_custom_guardrails>\` 中的自定义红线条目（输出简洁 \`- ...\` 列表，不要输出默认 1..6 条内置红线）：
    1. 合并重复自定义红线及「覆盖旧偏好」条款；
    2. **将非安全/权限红线的工作流习惯、沟通偏好或取舍原则迁入 \`<profile_replace>\`，并从自定义红线区移除，避免两边重复记录**；
    3. **保留所有未过期的 \`- Pause: <all|scope> until YYYY-MM-DD\` 指令**（不要删掉有效静音规则）；
    4. 若迁移后自定义区已无任何规则或 \`Pause:\` 指令，可输出空标签 \`<guardrails_custom_replace></guardrails_custom_replace>\` 清空自定义区；若自定义区无需变动则完全省略此标签。
- \`<profile_replace>...</profile_replace>\`
  - 当 \`profile.md\` 存在重复条目、冗长表述、与单仓 \`AGENTS.md\` 重叠的琐碎规则、超过 1000 字，或从自定义红线迁入了非安全偏好/取舍规则时，输出压缩整理后的完整 \`profile.md\`（**<= 1000 字**以保证每轮完整注入不截断）。优先保持 \`## 当前重心\`（≤ 3 条，含明确暂缓/不做项）→ \`## 表达风格\`（如有）→ \`## 取舍原则\` → \`## 习惯与协作\` 结构；同步梳理 \`## 近期校准\`（已成长期偏好或取舍的并入正文，过时的清理）。无需调整则省略。
- \`<working_close id="W-xxx" status="done|dismissed" />\`
  - 对明显已过期、重复、仅是常规进展流水账或已完成的 \`open\` working 项输出关闭标签（已完成用 \`done\`，过期或冗余用 \`dismissed\`）。
- \`<summary>...</summary>\`（可选）
  - 用 1-2 句中文概括本次整理压缩了什么；若当前记忆已精炼无需调整，也可简述原因。
- \`<reason>...</reason>\`（可选）
  - 用 1 句中文说明为什么做出上述整理决定。

## 当前记忆快照
<current_custom_guardrails>
${customGuardrailsText}
</current_custom_guardrails>

<current_profile>
${truncateChars(sanitizedProfile.text, profileBudget)}
</current_profile>

<current_open_working>
${renderedWorking.text}
</current_open_working>

请严格返回 JSON 对象 \`{"transcription": "..."}\`。`;

  return {
    prompt,
    truncatedProfile,
    truncatedGuardrailsCustom,
    truncatedLessonScopes: new Set<string>(),
    redactedCount:
      sanitizedCustomGuardrails.redactedCount +
      sanitizedProfile.redactedCount +
      renderedWorking.redactedCount,
  };
}

/**
 * Builds an ID-based compaction prompt for a single scope's lessons (or a chunk of up to 40-50 lessons).
 * Because every directive targets explicit lesson IDs, unseen lessons can never be wiped.
 */
export function buildScopeLessonCompactPrompt(params: {
  readonly scope: string;
  readonly lessons: ReadonlyArray<PersonalLesson>;
  readonly nowIso: string;
  readonly batchIndex?: number | undefined;
  readonly batchTotal?: number | undefined;
  readonly dirtyLessonIds?: ReadonlySet<string> | undefined;
  readonly compactMode?: "full" | "incremental" | undefined;
}): ScopeLessonCompactPromptResult {
  const normalizedScope = normalizeMemoryScope(params.scope);
  const compactMode = params.compactMode ?? "full";
  const rendered = renderStructuredLessonsForPrompt(
    params.lessons,
    new Set<string>(),
    MAX_STRUCTURED_COMPACT_BODY_CHARS,
    compactMode === "incremental" ? params.dirtyLessonIds : undefined,
  );
  const batchNote =
    params.batchTotal !== undefined && params.batchTotal > 1 && params.batchIndex !== undefined
      ? `（第 ${params.batchIndex + 1}/${params.batchTotal} 批）`
      : "";
  const incrementalGuide =
    compactMode === "incremental"
      ? `\n5. **增量对账模式**：条目已标注 \`[NEW/UPDATED]\`（本次变更/新增）与 \`[EXISTING]\`（存量）。请重点拿 \`[NEW/UPDATED]\` 与 \`[EXISTING]\` 对照，合并重复项、更新或归档被推翻的冲突条目；未受影响的 \`[EXISTING]\` 保持不动即可。`
      : "";

  const prompt = `你是一个克制、严谨的个人经验库整理助手（Scoped Lessons Compactor）。
当前时间（UTC ISO）：${params.nowIso}
整理作用域：${normalizedScope}${batchNote}

请审查下方作用域 \`${normalizedScope}\` 内的结构化经验条目，通过**基于 ID 的精确指令**完成去重合并、标题与关键词提炼、以及过时/低价值条目归档。未提及的 ID 会自动保持不变，绝不会丢失。

## 严格输出协议（必须遵守）
1. **只能输出一个合法的 JSON 对象**：\`{"transcription": "<你的标签化内容>"}\`。不要输出 Markdown 代码块（如 \`\`\`json）、不要输出 JSON 以外的任何说明。
2. 若当前条目已经清晰精炼、无重复也无过时噪音，输出 \`{"transcription": ""}\`。
3. 叙述统一用大白话中文直接说清：不用职场黑话，不自造压缩词，不生硬直译英文术语；业务专有名词、技术框架与代码标识符保留英文原词；严禁写入任何敏感凭据。
4. 保留有真实跨会话复用价值的暗坑、架构约束和排障规则（尤其是 \`hits > 0\` 的高频条目）；果断归档一次性流水账、单次 PR/commit 备忘、已过期结论或重复冗余条目。${incrementalGuide}

## 支持的 XML 标签（写在 transcription 字段内）
- \`<lesson_update id="l-xxx" title="精炼主题标题" keywords="kw1,kw2,kw3">优化后的简洁正文</lesson_update>\`
  - 当某条经验表述冗长、标题不清晰、缺少精准 \`keywords\`，或将多条重复经验合并到其中一条保留的 ID 上时使用。
- \`<lesson_archive id="l-xxx" reason="简短归档原因" />\`
  - 归档重复项（合并后归档多余 ID）、过时/已被推翻的结论、一次性流水账或低价值噪音条目。
- \`<lesson_add scope="${normalizedScope}" title="精炼主题标题" keywords="kw1,kw2">合并后的正文</lesson_add>\`
  - 仅在确实需要新建一条整合条目（并同时归档被合并的旧 ID）时使用；通常直接 \`<lesson_update>\` 保留主 ID 更佳。
- \`<summary>...</summary>\`（可选）
- \`<reason>...</reason>\`（可选）

## 当前作用域经验列表（scope=${normalizedScope}）
<scope_lessons>
${rendered.text}
</scope_lessons>

请严格返回 JSON 对象 \`{"transcription": "..."}\`。`;

  return {
    prompt,
    scope: normalizedScope,
    lessonCount: params.lessons.length,
    redactedCount: rendered.redactedCount,
  };
}

function tryParseReflectionJsonEnvelope(candidate: string): {
  readonly content: string;
  readonly jsonSummary?: string | undefined;
  readonly jsonReason?: string | undefined;
} | null {
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const jsonSummary =
        typeof record["summary"] === "string" && record["summary"].trim().length > 0
          ? record["summary"].trim()
          : undefined;
      const jsonReason =
        typeof record["reason"] === "string" && record["reason"].trim().length > 0
          ? record["reason"].trim()
          : undefined;
      if (typeof record["transcription"] === "string") {
        return {
          content: record["transcription"].trim(),
          ...(jsonSummary !== undefined ? { jsonSummary } : {}),
          ...(jsonReason !== undefined ? { jsonReason } : {}),
        };
      }
      if (jsonSummary !== undefined || jsonReason !== undefined) {
        return {
          content: "",
          ...(jsonSummary !== undefined ? { jsonSummary } : {}),
          ...(jsonReason !== undefined ? { jsonReason } : {}),
        };
      }
    }
  } catch {
    // Caller handles fallback.
  }
  return null;
}

function tryRecoverEscapedTranscriptionString(candidate: string): string | null {
  const prefixMatch = /^\{\s*"transcription"\s*:\s*"/i.exec(candidate);
  if (prefixMatch === null) {
    return null;
  }
  let inner = candidate.slice(prefixMatch[0].length);
  inner = inner.replace(/"\s*\}\s*$/, "").replace(/"\s*$/, "");
  if (inner.length === 0) {
    return null;
  }
  const unescaped = inner.replace(/\\(n|r|t|"|\\)/g, (_m, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case '"':
        return '"';
      case "\\":
        return "\\";
      default:
        return ch;
    }
  });
  const trimmed = unescaped.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (REFLECTION_XML_TAG_PATTERN.test(trimmed) || /<(?:summary|reason)\b/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function unwrapRawReflectionEnvelope(rawText: string): {
  readonly content: string;
  readonly jsonSummary?: string | undefined;
  readonly jsonReason?: string | undefined;
} {
  let text = rawText.trim();
  if (text.length === 0) {
    return { content: "" };
  }

  // Tolerate accidental outer markdown fence around XML tags or JSON.
  const fenced = /^```(?:json|xml|markdown|text)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced?.[1] !== undefined) {
    text = fenced[1].trim();
  }

  // Tolerate double-wrapped JSON `{"transcription": "...", "summary"?: "...", "reason"?: "..."}`.
  const directJson = tryParseReflectionJsonEnvelope(text);
  if (directJson !== null) {
    return directJson;
  }

  // If the output does not start directly with an XML tag, tolerate prose wrapping a fenced block or JSON object.
  if (!text.startsWith("<")) {
    const embeddedFence = /```(?:json|xml|markdown|text)?\s*\n([\s\S]*?)\n```/i.exec(text);
    if (embeddedFence?.[1] !== undefined) {
      const inner = embeddedFence[1].trim();
      const embeddedJson = tryParseReflectionJsonEnvelope(inner);
      if (embeddedJson !== null) {
        return embeddedJson;
      }
      const recoveredFromFence = tryRecoverEscapedTranscriptionString(inner);
      if (recoveredFromFence !== null) {
        return { content: recoveredFromFence };
      }
      if (REFLECTION_XML_TAG_PATTERN.test(inner) || /<(?:summary|reason)\b/i.test(inner)) {
        return { content: inner };
      }
    }

    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = text.slice(firstBrace, lastBrace + 1).trim();
      const embeddedJson = tryParseReflectionJsonEnvelope(slice);
      if (embeddedJson !== null) {
        return embeddedJson;
      }
    }

    const jsonStart = text.indexOf('{"transcription"');
    const recoveryCandidate = jsonStart >= 0 ? text.slice(jsonStart) : text;
    const recovered = tryRecoverEscapedTranscriptionString(recoveryCandidate);
    if (recovered !== null) {
      return { content: recovered };
    }
  }

  return { content: text };
}

function unwrapRawReflectionText(rawText: string): string {
  return unwrapRawReflectionEnvelope(rawText).content;
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(quot|apos|lt|gt|amp);/g, (match, entity: string) => {
    switch (entity) {
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

function parseTagAttributes(rawAttributes: string): Readonly<Record<string, string>> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/g;
  let match: RegExpExecArray | null = attrPattern.exec(rawAttributes);
  while (match !== null) {
    const key = (match[1] ?? "").toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (key.length > 0) {
      attrs[key] = decodeXmlEntities(value).trim();
    }
    match = attrPattern.exec(rawAttributes);
  }
  return attrs;
}

function parseWorkingPriority(raw: string | undefined): WorkingPriority {
  const lower = raw?.trim().toLowerCase();
  if (lower === "high" || lower === "medium" || lower === "low") {
    return lower;
  }
  return "medium";
}

function parseWorkingCloseStatus(raw: string | undefined): "done" | "dismissed" {
  const lower = raw?.trim().toLowerCase();
  if (
    lower === "dismissed" ||
    lower === "dismiss" ||
    lower === "cancelled" ||
    lower === "canceled"
  ) {
    return "dismissed";
  }
  return "done";
}

function parseWorkingId(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || PLACEHOLDER_WORKING_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  return trimmed.replace(/[|\r\n\s]+/g, "-");
}

function parseThreadIdsAttribute(raw: string | undefined): ReadonlyArray<string> {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  const parts = raw
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.toLowerCase() !== "none");
  return dedupeStrings(parts);
}

function parseKeywordsAttribute(raw: string | undefined): ReadonlyArray<string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const parts = trimmed
    .split(/[,，;；]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const deduped = dedupeStrings(parts);
  return deduped.length > 0 ? deduped : undefined;
}

function parseLessonIdAttribute(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || PLACEHOLDER_WORKING_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  return trimmed;
}

/**
 * Fault-tolerant parser for reflection XML tags inside `transcription` output.
 * Produces a patch object directly compatible with `PersonalMemoryService.applyReflectionUpdates`,
 * plus `workingClosures` for lossless status closure against existing working items.
 */
export function parseReflectionOutput(rawText: string, nowIso: string): ParsedReflectionOutput {
  const envelope = unwrapRawReflectionEnvelope(rawText);
  const content = envelope.content;
  if (content.length === 0) {
    return {
      ...(envelope.jsonSummary !== undefined ? { summary: envelope.jsonSummary } : {}),
      ...(envelope.jsonReason !== undefined ? { reason: envelope.jsonReason } : {}),
      workingClosures: [],
      hasContentChanges: false,
    };
  }

  let summary: string | undefined = envelope.jsonSummary;
  const summaryPattern = /<summary\b[^>]*>([\s\S]*?)<\/summary>/gi;
  let summaryMatch = summaryPattern.exec(content);
  while (summaryMatch !== null) {
    const body = dedentBlock(summaryMatch[1] ?? "");
    if (body.length > 0) {
      summary = body;
    }
    summaryMatch = summaryPattern.exec(content);
  }

  let reason: string | undefined = envelope.jsonReason;
  const reasonPattern = /<reason\b[^>]*>([\s\S]*?)<\/reason>/gi;
  let reasonMatch = reasonPattern.exec(content);
  while (reasonMatch !== null) {
    const body = dedentBlock(reasonMatch[1] ?? "");
    if (body.length > 0) {
      reason = body;
    }
    reasonMatch = reasonPattern.exec(content);
  }

  let profile: string | undefined;
  const profilePattern = /<profile_replace\b[^>]*>([\s\S]*?)<\/profile_replace>/gi;
  let profileMatch = profilePattern.exec(content);
  while (profileMatch !== null) {
    const body = dedentBlock(profileMatch[1] ?? "");
    if (body.length > 0) {
      profile = `${body}\n`;
    }
    profileMatch = profilePattern.exec(content);
  }

  let guardrailsCustomReplace: string | undefined;
  const guardrailsCustomPattern =
    /<guardrails_custom_replace\b[^>]*?(?:\/>|>([\s\S]*?)<\/guardrails_custom_replace>)/gi;
  let guardrailsCustomMatch = guardrailsCustomPattern.exec(content);
  while (guardrailsCustomMatch !== null) {
    guardrailsCustomReplace = dedentBlock(guardrailsCustomMatch[1] ?? "");
    guardrailsCustomMatch = guardrailsCustomPattern.exec(content);
  }

  const lessonAdds: Array<ReflectionLessonAddInput> = [];
  const lessonAddSeenKeys = new Set<string>();
  const lessonAddPattern = /<lesson_add\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/lesson_add>/gi;
  let lessonAddMatch = lessonAddPattern.exec(content);
  while (lessonAddMatch !== null) {
    const attrs = parseTagAttributes(lessonAddMatch[1] ?? "");
    const body = dedentBlock(lessonAddMatch[2] ?? "");
    const title = attrs["title"]?.trim();
    const keywords = parseKeywordsAttribute(attrs["keywords"]);
    if (body.length > 0) {
      const scope = normalizeMemoryScope(attrs["scope"]);
      const dedupeKey = `${scope}::${title ?? ""}::${body}`;
      if (!lessonAddSeenKeys.has(dedupeKey)) {
        lessonAddSeenKeys.add(dedupeKey);
        lessonAdds.push({
          scope,
          ...(title !== undefined && title.length > 0 ? { title } : {}),
          body,
          ...(keywords !== undefined ? { keywords } : {}),
        });
      }
    }
    lessonAddMatch = lessonAddPattern.exec(content);
  }

  const lessonUpdatesById = new Map<string, ReflectionLessonUpdateInput>();
  const lessonUpdatePattern =
    /<lesson_update\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/lesson_update>/gi;
  let lessonUpdateMatch = lessonUpdatePattern.exec(content);
  while (lessonUpdateMatch !== null) {
    const attrs = parseTagAttributes(lessonUpdateMatch[1] ?? "");
    const id = parseLessonIdAttribute(attrs["id"]);
    if (id !== undefined) {
      const body = dedentBlock(lessonUpdateMatch[2] ?? "");
      const title = attrs["title"]?.trim();
      const keywords = parseKeywordsAttribute(attrs["keywords"]);
      const scope =
        attrs["scope"] !== undefined && attrs["scope"].trim().length > 0
          ? normalizeMemoryScope(attrs["scope"])
          : undefined;
      if (
        body.length > 0 ||
        (title !== undefined && title.length > 0) ||
        keywords !== undefined ||
        scope !== undefined
      ) {
        lessonUpdatesById.set(id, {
          id,
          ...(title !== undefined && title.length > 0 ? { title } : {}),
          ...(body.length > 0 ? { body } : {}),
          ...(keywords !== undefined ? { keywords } : {}),
          ...(scope !== undefined ? { scope } : {}),
        });
      }
    }
    lessonUpdateMatch = lessonUpdatePattern.exec(content);
  }
  const lessonUpdates = [...lessonUpdatesById.values()];

  const lessonArchivesById = new Map<string, ReflectionLessonArchiveInput>();
  const lessonArchivePattern =
    /<lesson_archive\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/lesson_archive>)/gi;
  let lessonArchiveMatch = lessonArchivePattern.exec(content);
  while (lessonArchiveMatch !== null) {
    const attrs = parseTagAttributes(lessonArchiveMatch[1] ?? "");
    const id = parseLessonIdAttribute(attrs["id"]);
    if (id !== undefined) {
      const attrReason = attrs["reason"]?.trim();
      const bodyReason = dedentBlock(lessonArchiveMatch[2] ?? "");
      const archiveReason =
        attrReason !== undefined && attrReason.length > 0
          ? attrReason
          : bodyReason.length > 0
            ? bodyReason
            : undefined;
      lessonArchivesById.set(id, {
        id,
        ...(archiveReason !== undefined ? { reason: archiveReason } : {}),
      });
    }
    lessonArchiveMatch = lessonArchivePattern.exec(content);
  }
  const lessonArchives = [...lessonArchivesById.values()];

  const lessonsAppendMap = new Map<string, Array<string>>();
  const lessonPattern = /<lesson\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/lesson>/gi;
  let lessonMatch = lessonPattern.exec(content);
  while (lessonMatch !== null) {
    const attrs = parseTagAttributes(lessonMatch[1] ?? "");
    const body = dedentBlock(lessonMatch[2] ?? "");
    if (body.length > 0) {
      const scope = normalizeMemoryScope(attrs["scope"]);
      const existing = lessonsAppendMap.get(scope) ?? [];
      if (!existing.includes(body)) {
        existing.push(body);
        lessonsAppendMap.set(scope, existing);
      }
    }
    lessonMatch = lessonPattern.exec(content);
  }

  const workingItemsUpsert: Array<WorkingItemUpsertInput> = [];
  const workingUpsertPattern = /<working_upsert\b([^>]*)>([\s\S]*?)<\/working_upsert>/gi;
  let upsertMatch = workingUpsertPattern.exec(content);
  while (upsertMatch !== null) {
    const attrs = parseTagAttributes(upsertMatch[1] ?? "");
    const summary = dedentBlock(upsertMatch[2] ?? "");
    if (summary.length > 0) {
      const id = parseWorkingId(attrs["id"]);
      const priority = parseWorkingPriority(attrs["priority"]);
      const scope = normalizeMemoryScope(attrs["scope"]);
      const expiresAt = normalizeExpiresAttribute(attrs["expires"], nowIso);
      const sourceThreadIds = parseThreadIdsAttribute(attrs["threads"]);
      workingItemsUpsert.push({
        ...(id === undefined ? {} : { id }),
        priority,
        scope,
        expiresAt,
        ...(sourceThreadIds.length > 0 ? { sourceThreadIds } : {}),
        summary,
      });
    }
    upsertMatch = workingUpsertPattern.exec(content);
  }

  const closuresById = new Map<string, "done" | "dismissed">();
  const workingClosePattern = /<working_close\b([^>]*?)(?:\/>|>[\s\S]*?<\/working_close>)/gi;
  let closeMatch = workingClosePattern.exec(content);
  while (closeMatch !== null) {
    const attrs = parseTagAttributes(closeMatch[1] ?? "");
    const id = parseWorkingId(attrs["id"]);
    if (id !== undefined) {
      closuresById.set(id, parseWorkingCloseStatus(attrs["status"]));
    }
    closeMatch = workingClosePattern.exec(content);
  }

  const workingClosures: Array<WorkingCloseDirective> = [...closuresById.entries()].map(
    ([id, status]) => ({ id, status }),
  );

  const lessonsAppend: Readonly<Record<string, ReadonlyArray<string>>> | undefined =
    lessonsAppendMap.size > 0 ? Object.fromEntries(lessonsAppendMap.entries()) : undefined;

  const hasContentChanges =
    profile !== undefined ||
    guardrailsCustomReplace !== undefined ||
    lessonAdds.length > 0 ||
    lessonUpdates.length > 0 ||
    lessonArchives.length > 0 ||
    lessonsAppend !== undefined ||
    workingItemsUpsert.length > 0 ||
    workingClosures.length > 0;

  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(guardrailsCustomReplace !== undefined ? { guardrailsCustomReplace } : {}),
    ...(lessonAdds.length > 0 ? { lessonAdds } : {}),
    ...(lessonUpdates.length > 0 ? { lessonUpdates } : {}),
    ...(lessonArchives.length > 0 ? { lessonArchives } : {}),
    ...(lessonsAppend !== undefined ? { lessonsAppend } : {}),
    ...(workingItemsUpsert.length > 0 ? { workingItemsUpsert } : {}),
    workingClosures,
    hasContentChanges,
  };
}

function stripNonDirectiveProseForMalformedScan(unwrapped: string): string {
  // Strip properly closed <summary>/<reason> commentary and inline code spans so prose mentioning
  // tag names (e.g. "无需输出 `<profile_replace>`") does not trigger false malformed positives.
  return unwrapped
    .replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, "")
    .replace(/<reason\b[^>]*>[\s\S]*?<\/reason>/gi, "")
    .replace(/`[^`\n]+`/g, "");
}

function collectDetectedReflectionTags(text: string): ReadonlyArray<string> {
  const tags = new Set<string>();
  const pattern = new RegExp(REFLECTION_XML_TAG_GLOBAL_PATTERN.source, "gi");
  let match = pattern.exec(text);
  while (match !== null) {
    const tag = match[1]?.toLowerCase();
    if (tag) {
      tags.add(tag);
    }
    match = pattern.exec(text);
  }
  return [...tags];
}

function buildSanitizedMalformedPreviews(text: string): {
  readonly headPreview: string;
  readonly tailPreview: string;
} {
  const compact = sanitizePersonalText(text).text.replace(/\s+/g, " ").trim();
  if (compact.length <= MALFORMED_PREVIEW_CHARS) {
    return { headPreview: compact, tailPreview: "" };
  }
  const headPreview = `${compact.slice(0, MALFORMED_PREVIEW_CHARS).trimEnd()}…`;
  if (compact.length <= MALFORMED_PREVIEW_CHARS * 2) {
    return {
      headPreview,
      tailPreview: `…${compact.slice(MALFORMED_PREVIEW_CHARS).trimStart()}`,
    };
  }
  return {
    headPreview,
    tailPreview: `…${compact.slice(-MALFORMED_PREVIEW_CHARS).trimStart()}`,
  };
}

/**
 * Diagnoses whether the model returned malformed/unclosed reflection XML tags.
 * Returns structured sanitized diagnostics when fail-closed protection triggers, or `null` when valid.
 */
export function diagnoseMalformedReflectionOutput(
  rawText: string,
  parsed: ParsedReflectionOutput,
): MalformedReflectionDiagnostics | null {
  const unwrapped = unwrapRawReflectionText(rawText);
  if (unwrapped.length === 0) {
    return null;
  }
  const scannable = stripNonDirectiveProseForMalformedScan(unwrapped);

  let reason: MalformedReflectionDiagnostics["reason"] | null = null;
  // Fail-closed when a critical whole-section replacement tag opened but was truncated/unclosed,
  // preventing half-applied cross-section migrations (e.g. cleared guardrails + truncated profile).
  if (/<profile_replace\b/i.test(scannable) && parsed.profile === undefined) {
    reason = "unclosed_profile_replace";
  } else if (
    /<guardrails_custom_replace\b/i.test(scannable) &&
    parsed.guardrailsCustomReplace === undefined
  ) {
    reason = "unclosed_guardrails_custom_replace";
  } else if (!parsed.hasContentChanges && REFLECTION_XML_TAG_PATTERN.test(scannable)) {
    reason = "unparsed_reflection_tags";
  }

  if (reason === null) {
    return null;
  }

  const previews = buildSanitizedMalformedPreviews(unwrapped);
  return {
    reason,
    detectedTags: collectDetectedReflectionTags(scannable),
    rawLength: rawText.length,
    unwrappedLength: unwrapped.length,
    headPreview: previews.headPreview,
    tailPreview: previews.tailPreview,
  };
}

/**
 * Returns true when the model returned non-empty text containing an apparent reflection XML tag
 * (e.g. unclosed or truncated tags) yet `parseReflectionOutput` extracted zero valid changes.
 * Callers must avoid advancing cursors in this state so conversations are not silently swallowed.
 */
export function isMalformedReflectionOutput(
  rawText: string,
  parsed: ParsedReflectionOutput,
): boolean {
  return diagnoseMalformedReflectionOutput(rawText, parsed) !== null;
}

function hasSubstantiveProfileOrWorkingForCompact(snapshot: ReflectionSnapshot): boolean {
  const profileTrimmed = snapshot.profile.trim();
  if (profileTrimmed.length > 0 && profileTrimmed !== DEFAULT_PROFILE_TEMPLATE.trim()) {
    return true;
  }
  if (splitGuardrailsMarkdown(snapshot.guardrails).hasCustomRules) {
    return true;
  }
  if (snapshot.workingItems.some((item) => item.status === "open")) {
    return true;
  }
  return false;
}

/**
 * Returns true if the memory snapshot contains substantive user content beyond initial
 * default templates (used to skip LLM calls during `daily_compact` on empty memory).
 */
export function hasSubstantiveMemoryForCompact(snapshot: ReflectionSnapshot): boolean {
  if (hasSubstantiveProfileOrWorkingForCompact(snapshot)) {
    return true;
  }

  if (
    snapshot.lessonItems !== undefined &&
    snapshot.lessonItems.some((l) => l.status === "active")
  ) {
    return true;
  }

  for (const [scope, content] of Object.entries(snapshot.lessons)) {
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (scope !== GLOBAL_MEMORY_SCOPE) {
      return true;
    }
    if (trimmed !== DEFAULT_GLOBAL_LESSONS_TEMPLATE.trim()) {
      return true;
    }
  }

  return false;
}
