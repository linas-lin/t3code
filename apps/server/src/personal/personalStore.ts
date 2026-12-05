// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous SHA-256 hashing and temp filename entropy without expanding PersonalMemoryService layer requirements.
import * as NodeCrypto from "node:crypto";

import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  DEFAULT_GUARDRAILS_TEMPLATE,
  composeGuardrailsMarkdown,
  parseProactivePauseRules,
  pruneExpiredPauseLines,
  splitGuardrailsMarkdown,
} from "./personalGuardrails.ts";
import {
  GLOBAL_MEMORY_SCOPE,
  lessonFilePath,
  normalizeMemoryScope,
  toProjectSlug,
  type PersonalPaths,
} from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import {
  createPersonalTaskDb,
  deriveLessonTitleAndBody,
  extractLessonKeywords,
  personalTaskToWorkingItem,
  workingItemToTaskUpsert,
  type PersonalTaskDb,
} from "./personalTaskDb.ts";
import {
  DEFAULT_PERSONAL_STATE,
  PersonalState,
  PersonalStoreError,
  type AddNoteInput,
  type AddNoteResult,
  type HeartbeatRunInput,
  type HeartbeatRunRecord,
  type HeartbeatStatsSummary,
  type MemorySearchInput,
  type MemorySearchMatch,
  type PersonalActivityInput,
  type PersonalActivityListFilter,
  type PersonalActivityListResult,
  type PersonalActivityRecord,
  type PersonalFeedbackInput,
  type PersonalFeedbackListFilter,
  type PersonalFeedbackRecord,
  type PersonalFeedbackStatsSummary,
  type PersonalLesson,
  type PersonalLessonListFilter,
  type PersonalLessonPatchInput,
  type PersonalLessonRecallInput,
  type PersonalLessonRecallListFilter,
  type PersonalLessonRecallRecord,
  type PersonalLessonRecallSummary,
  type PersonalLessonSource,
  type PersonalLessonUpsertInput,
  type PersonalMemoryOverview,
  type PersonalTask,
  type PersonalTaskListFilter,
  type PersonalTaskPatchInput,
  type PersonalTaskStatus,
  type PersonalTaskUpsertInput,
  type ReflectionSnapshot,
  type ReflectionUpdatesInput,
  type ReflectionUpdatesResult,
  type WorkingClosureInput,
  type WorkingItem,
  type WorkingItemUpsertInput,
  type WorkingPriority,
  type WorkingStatus,
  type WorkingUpdateAction,
} from "./personalTypes.ts";

const WORKING_START_MARKER = "<!-- working-items:start -->";
const WORKING_END_MARKER = "<!-- working-items:end -->";
const GIT_TIMEOUT = "10 seconds";
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SNIPPET_CHARS = 240;
const CLOSED_WORKING_RETENTION_DAYS = 1;
const WORKING_MD_MIGRATED_KV_KEY = "migrated_working_md";
const WORKING_MD_BACKUP_FILENAME = "working.md.migrated.bak";
const LESSONS_MD_MIGRATED_KV_KEY = "migrated_lessons_md";
const LESSONS_MD_BACKUP_DIRNAME = "lessons.migrated.bak";
const REPAIR_LESSON_TITLE_BODY_KV_KEY = "migration:repair_lesson_title_body_v1";
const PERSONAL_GITIGNORE_ENTRIES = [
  "state.json",
  ".tmp-*",
  "personal.db",
  "personal.db-wal",
  "personal.db-shm",
  "briefs/",
  WORKING_MD_BACKUP_FILENAME,
  `${LESSONS_MD_BACKUP_DIRNAME}/`,
] as const;

export function sha256Text(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export interface Layer1CompactionHashes {
  readonly profileHash: string;
  readonly guardrailsCustomHash: string;
  readonly workingSignatureHash: string;
}

/** Computes deterministic SHA-256 watermarks for Layer 1 daily compaction gating. */
export function computeLayer1CompactionHashes(input: {
  readonly profile: string;
  readonly guardrails: string;
  readonly workingItems: ReadonlyArray<WorkingItem>;
}): Layer1CompactionHashes {
  const profileNormalized = input.profile.replace(/\r\n/g, "\n").trim();
  const split = splitGuardrailsMarkdown(input.guardrails);
  const openWorking = input.workingItems
    .filter((item) => item.status === "open")
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((item) => ({
      id: item.id,
      priority: item.priority,
      scope: normalizeMemoryScope(item.scope),
      reminded: item.reminded,
      expiresAt: item.expiresAt,
      remindAt: item.remindAt,
      updatedAt: item.updatedAt,
      summary: item.summary.replace(/\s+/g, " ").trim(),
    }));
  return {
    profileHash: sha256Text(profileNormalized),
    guardrailsCustomHash: sha256Text(split.customSection),
    workingSignatureHash: sha256Text(JSON.stringify(openWorking)),
  };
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

const REMINDER_PRIORITY_RANK: Readonly<Record<WorkingPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

function isWorkingItemExpired(expiresAt: string | null, nowIso: string): boolean {
  if (expiresAt === null) {
    return false;
  }
  const trimmed = expiresAt.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const expiresMs = parseTimestampMillis(trimmed);
  const nowMs = parseTimestampMillis(nowIso);
  if (expiresMs !== null && nowMs !== null) {
    return expiresMs <= nowMs;
  }
  return trimmed <= nowIso;
}

function isTimestampDue(targetIso: string, nowIso: string): boolean {
  const trimmed = targetIso.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const targetMs = parseTimestampMillis(trimmed);
  const nowMs = parseTimestampMillis(nowIso);
  if (targetMs !== null && nowMs !== null) {
    return targetMs <= nowMs;
  }
  return trimmed <= nowIso;
}

function normalizeOptionalTimestamp(value: string | null | undefined): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const trimmed = value.trim().replace(/[|\r\n]+/g, "");
  return trimmed.length === 0 ? null : trimmed;
}

function compareTimestampAsc(left: string, right: string): number {
  const leftMs = parseTimestampMillis(left);
  const rightMs = parseTimestampMillis(right);
  if (leftMs !== null && rightMs !== null && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
}

/**
 * Selects open, unexpired, unpaused banner reminders: due timed items (`remindAt <= nowIso`)
 * and untimed `high`-priority items, sorted by priority, `remindAt ?? createdAt`, `createdAt`, `id`.
 */
export function selectDueReminders(
  workingItems: ReadonlyArray<WorkingItem>,
  guardrails: string,
  nowIso: string,
): ReadonlyArray<WorkingItem> {
  if (workingItems.length === 0) {
    return [];
  }
  const pauseRules = parseProactivePauseRules(guardrails, nowIso);
  if (pauseRules.pauseAll) {
    return [];
  }
  return workingItems
    .filter((item) => {
      if (item.status !== "open") {
        return false;
      }
      const isDueTimed = item.remindAt !== null && isTimestampDue(item.remindAt, nowIso);
      const isUnscheduledHigh = item.remindAt === null && item.priority === "high";
      if (!isDueTimed && !isUnscheduledHigh) {
        return false;
      }
      if (isWorkingItemExpired(item.expiresAt, nowIso)) {
        return false;
      }
      const itemScope = normalizeMemoryScope(item.scope);
      if (pauseRules.pausedScopes.has(itemScope)) {
        return false;
      }
      return true;
    })
    .toSorted((left, right) => {
      const priorityDiff =
        REMINDER_PRIORITY_RANK[left.priority] - REMINDER_PRIORITY_RANK[right.priority];
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      const remindDiff = compareTimestampAsc(
        left.remindAt ?? left.createdAt,
        right.remindAt ?? right.createdAt,
      );
      if (remindDiff !== 0) {
        return remindDiff;
      }
      const createdDiff = compareTimestampAsc(left.createdAt, right.createdAt);
      if (createdDiff !== 0) {
        return createdDiff;
      }
      return left.id.localeCompare(right.id);
    });
}

function isTaskActive(status: PersonalTaskStatus): boolean {
  return status !== "done" && status !== "dismissed";
}

function applyTaskClosures(
  existingTasks: ReadonlyArray<PersonalTask>,
  closures: ReadonlyArray<WorkingClosureInput>,
  nowIso: string,
): { readonly tasks: ReadonlyArray<PersonalTask>; readonly changed: boolean } {
  if (closures.length === 0 || existingTasks.length === 0) {
    return { tasks: existingTasks, changed: false };
  }
  const closureMap = new Map(closures.map((directive) => [directive.id, directive.status]));
  let changed = false;
  const nextTasks: Array<PersonalTask> = [];
  for (const task of existingTasks) {
    const nextStatus = closureMap.get(task.id);
    if (nextStatus === undefined) {
      nextTasks.push(task);
      continue;
    }
    if (task.status === nextStatus && task.reminded) {
      nextTasks.push(task);
      continue;
    }
    changed = true;
    nextTasks.push({
      ...task,
      status: nextStatus,
      reminded: true,
      updatedAt: nowIso,
    });
  }
  return { tasks: nextTasks, changed };
}

function pruneExpiredTasks(
  tasks: ReadonlyArray<PersonalTask>,
  nowIso: string,
): { readonly tasks: ReadonlyArray<PersonalTask>; readonly changed: boolean } {
  if (tasks.length === 0) {
    return { tasks, changed: false };
  }
  const nowMs = parseTimestampMillis(nowIso);
  const retentionCutoffMs =
    nowMs !== null ? nowMs - CLOSED_WORKING_RETENTION_DAYS * 24 * 60 * 60 * 1000 : null;

  let changed = false;
  const nextTasks: Array<PersonalTask> = [];

  for (const task of tasks) {
    const active = isTaskActive(task.status);
    const expired = active && isWorkingItemExpired(task.expiresAt, nowIso);
    if (task.remindAt !== null && (expired || !active)) {
      changed = true;
      continue;
    }

    if (expired) {
      changed = true;
      nextTasks.push({
        ...task,
        status: "dismissed",
        reminded: true,
        updatedAt: nowIso,
      });
      continue;
    }

    if (!active && retentionCutoffMs !== null) {
      const updatedMs = parseTimestampMillis(task.updatedAt);
      if (updatedMs !== null && updatedMs <= retentionCutoffMs) {
        changed = true;
        continue;
      }
    }

    nextTasks.push(task);
  }

  return { tasks: nextTasks, changed };
}

/**
 * Deterministically prunes working items for daily compaction:
 * - Drops expired or closed scheduled reminders.
 * - Dismisses expired open todos and drops closed todos after 1 day (history stays in git).
 */
export function pruneExpiredWorkingItems(
  items: ReadonlyArray<WorkingItem>,
  nowIso: string,
): { readonly items: ReadonlyArray<WorkingItem>; readonly changed: boolean } {
  if (items.length === 0) {
    return { items, changed: false };
  }
  const nowMs = parseTimestampMillis(nowIso);
  const retentionCutoffMs =
    nowMs !== null ? nowMs - CLOSED_WORKING_RETENTION_DAYS * 24 * 60 * 60 * 1000 : null;

  let changed = false;
  const nextItems: Array<WorkingItem> = [];

  for (const item of items) {
    const expired = item.status === "open" && isWorkingItemExpired(item.expiresAt, nowIso);
    if (item.remindAt !== null && (expired || item.status !== "open")) {
      changed = true;
      continue;
    }

    if (expired) {
      changed = true;
      nextItems.push({
        ...item,
        status: "dismissed",
        reminded: true,
        updatedAt: nowIso,
      });
      continue;
    }

    if (item.status !== "open" && retentionCutoffMs !== null) {
      const updatedMs = parseTimestampMillis(item.updatedAt);
      if (updatedMs !== null && updatedMs <= retentionCutoffMs) {
        changed = true;
        continue;
      }
    }

    nextItems.push(item);
  }

  return { items: nextItems, changed };
}

export const DEFAULT_PROFILE_TEMPLATE = `# 个人画像与偏好 (Profile)

> 记录长期稳定的沟通习惯、工作流偏好与技术环境特征，可随时手动编辑。

## 沟通偏好

- 偏好直接给出结论与关键依据，避免冗长铺垫。

## 工作流与环境

- （待后续协作中逐步沉淀）
`;

export const DEFAULT_GLOBAL_LESSONS_TEMPLATE = `# 全局经验与教训 (Global Lessons)

> 记录跨项目可复用的踩坑经验、排查套路与实践结论。
`;

const LESSON_BULLET_LINE_RE = /^(?:[-*+]\s+|\d+\.\s+)(.+)$/;
const LESSON_TRAILING_DATE_RE = /\s*\[(\d{4}-\d{2}-\d{2})\]\s*$/;

export interface ParsedLegacyLessonBullet {
  readonly title: string;
  readonly body: string;
  readonly keywords: ReadonlyArray<string>;
  readonly createdAt: string;
}

function stripContinuationIndent(rawLine: string): string {
  if (rawLine.startsWith("\t")) {
    return rawLine.slice(1);
  }
  if (rawLine.startsWith("  ")) {
    return rawLine.slice(2);
  }
  if (rawLine.startsWith(" ")) {
    return rawLine.slice(1);
  }
  return rawLine;
}

function matchOpeningFence(
  rawLine: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(rawLine);
  if (!match?.[1]) {
    return null;
  }
  const marker = match[1];
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: marker.length };
}

function isClosingFence(
  rawLine: string,
  fence: { readonly char: "`" | "~"; readonly length: number },
): boolean {
  // Strip an optional trailing `[YYYY-MM-DD]` mirror tag so multi-line bullets
  // ending in a fenced code block still close cleanly on round-trip.
  const withoutTrailingDate = rawLine.replace(LESSON_TRAILING_DATE_RE, "");
  const trimmed = withoutTrailingDate.trim();
  if (trimmed.length < fence.length) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) {
      return false;
    }
  }
  return true;
}

function parseSingleLessonEntry(
  rawText: string,
  fallbackCreatedAt: string,
): ParsedLegacyLessonBullet | null {
  let text = rawText.trim();
  if (text.length === 0 || /^（待.*）$/.test(text)) {
    return null;
  }
  let createdAt = fallbackCreatedAt;
  const dateMatch = LESSON_TRAILING_DATE_RE.exec(text);
  if (dateMatch?.[1] !== undefined) {
    const candidateIso = `${dateMatch[1]}T00:00:00.000Z`;
    if (parseTimestampMillis(candidateIso) !== null) {
      createdAt = candidateIso;
    }
    text = text.slice(0, dateMatch.index).trim();
  }
  if (text.length === 0) {
    return null;
  }
  const derived = deriveLessonTitleAndBody({ body: text });
  const cleanedBody = derived.body.replace(LESSON_TRAILING_DATE_RE, "").trim() || derived.title;
  const keywords = extractLessonKeywords(derived.title, cleanedBody);
  return {
    title: derived.title,
    body: cleanedBody,
    keywords,
    createdAt,
  };
}

function extractNonHeadingLessonProse(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const kept: Array<string> = [];
  let activeFence: { readonly char: "`" | "~"; readonly length: number } | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (activeFence !== null) {
      kept.push(rawLine);
      if (isClosingFence(rawLine, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const opened = matchOpeningFence(rawLine);
    if (opened !== null) {
      activeFence = opened;
      kept.push(rawLine);
      continue;
    }

    if (trimmed.length === 0) {
      if (kept.length > 0 && kept[kept.length - 1] !== "") {
        kept.push("");
      }
      continue;
    }

    if (
      trimmed.startsWith("#") ||
      trimmed.startsWith(">") ||
      /^<!--.*-->$/.test(trimmed) ||
      /^（待.*）$/.test(trimmed)
    ) {
      continue;
    }

    kept.push(rawLine);
  }

  return kept.join("\n").trim();
}

/**
 * Parses legacy markdown bullets from `lessons/<scope>.md` into structured lesson payloads
 * for one-time migration into `personal_lessons`.
 */
export function parseLessonMarkdownBullets(
  markdown: string,
  fallbackCreatedAt: string,
): ReadonlyArray<ParsedLegacyLessonBullet> {
  const rawBullets: Array<string> = [];
  let current: Array<string> | null = null;
  let activeFence: { readonly char: "`" | "~"; readonly length: number } | null = null;

  const flush = () => {
    if (current === null) return;
    const joined = current.join("\n").trim();
    if (joined.length > 0 && !/^（待.*）$/.test(joined)) {
      rawBullets.push(joined);
    }
    current = null;
  };

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx] ?? "";
    const trimmed = rawLine.trim();

    if (activeFence !== null) {
      if (current !== null) {
        current.push(stripContinuationIndent(rawLine));
      }
      if (isClosingFence(rawLine, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    if (trimmed.length === 0) {
      if (current !== null) {
        let nextNonEmptyIdx = idx + 1;
        while (
          nextNonEmptyIdx < lines.length &&
          (lines[nextNonEmptyIdx] ?? "").trim().length === 0
        ) {
          nextNonEmptyIdx += 1;
        }
        const nextLine = lines[nextNonEmptyIdx];
        if (nextLine !== undefined && /^\s+/.test(nextLine)) {
          current.push("");
          continue;
        }
      }
      flush();
      continue;
    }

    const openedFence = matchOpeningFence(rawLine);
    if (openedFence !== null) {
      activeFence = openedFence;
      if (current !== null) {
        current.push(stripContinuationIndent(rawLine));
      }
      continue;
    }

    const isIndented = /^\s/.test(rawLine);
    if (!isIndented) {
      if (trimmed.startsWith("#") || trimmed.startsWith(">") || /^<!--.*-->$/.test(trimmed)) {
        flush();
        continue;
      }
      const bulletMatch = LESSON_BULLET_LINE_RE.exec(trimmed);
      if (bulletMatch?.[1] !== undefined) {
        flush();
        current = [bulletMatch[1].trim()];
        continue;
      }
      flush();
      continue;
    }

    if (current !== null) {
      current.push(stripContinuationIndent(rawLine));
      continue;
    }
    flush();
  }
  flush();

  const parsed: Array<ParsedLegacyLessonBullet> = [];
  for (const rawBullet of rawBullets) {
    const entry = parseSingleLessonEntry(rawBullet, fallbackCreatedAt);
    if (entry !== null) {
      parsed.push(entry);
    }
  }
  return parsed;
}

/**
 * Renders the read-only Markdown mirror for a single scope from active `PersonalLesson` rows.
 */
export function renderLessonMarkdownMirror(
  scope: string,
  activeLessons: ReadonlyArray<PersonalLesson>,
): string {
  const normalizedScope = normalizeMemoryScope(scope);
  const header =
    normalizedScope === GLOBAL_MEMORY_SCOPE
      ? `${DEFAULT_GLOBAL_LESSONS_TEMPLATE.trimEnd()}\n\n<!-- Read-only mirror synced from personal.db -->`
      : `# 项目经验：${normalizedScope}\n\n<!-- Read-only mirror synced from personal.db -->`;

  if (activeLessons.length === 0) {
    return `${header}\n`;
  }

  const lines = activeLessons.map((lesson) => {
    const dateTag = (lesson.updatedAt || lesson.createdAt).slice(0, 10);
    const dateSuffix = /^\d{4}-\d{2}-\d{2}$/.test(dateTag) ? ` [${dateTag}]` : "";
    const title = lesson.title.replace(/\s+/g, " ").trim();
    const rawBody = lesson.body.replace(/\r\n/g, "\n").trim();
    if (rawBody.length === 0 || rawBody === title) {
      return `- **${title}**${dateSuffix}`;
    }
    const bodyLines = rawBody.split("\n");
    if (bodyLines.length === 1) {
      return `- **${title}**: ${bodyLines[0]}${dateSuffix}`;
    }
    const indentedRest = bodyLines
      .slice(1)
      .map((line, index, arr) => {
        const suffix = index === arr.length - 1 ? dateSuffix : "";
        if (line.trim().length === 0) {
          return suffix.length > 0 ? `  ${suffix.trimStart()}` : "";
        }
        return `  ${line}${suffix}`;
      })
      .join("\n");
    return `- **${title}**: ${bodyLines[0]}\n${indentedRest}`;
  });

  return `${header}\n\n${lines.join("\n")}\n`;
}

const decodePersonalStateJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PersonalState));
const encodePersonalStateJson = Schema.encodeEffect(fromJsonStringPretty(PersonalState));

const WORKING_HEADER_PATTERN = /^- \[([ xX-])\] (.+)$/;

function isWorkingPriority(value: string): value is WorkingPriority {
  return value === "high" || value === "medium" || value === "low";
}

function isWorkingStatus(value: string): value is WorkingStatus {
  return value === "open" || value === "done" || value === "dismissed";
}

function checkboxForStatus(status: WorkingStatus): string {
  switch (status) {
    case "done":
      return "x";
    case "dismissed":
      return "-";
    case "open":
      return " ";
  }
}

function dedupeStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const output: Array<string> = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function sanitizeWorkingItem(item: WorkingItem): {
  readonly item: WorkingItem;
  readonly redactedCount: number;
} {
  const sanitizedSummary = sanitizePersonalText(item.summary.trim());
  return {
    item: {
      ...item,
      id: item.id.trim().replace(/[|\r\n\s]+/g, "-"),
      scope: normalizeMemoryScope(item.scope),
      remindAt: normalizeOptionalTimestamp(item.remindAt) ?? null,
      sourceThreadIds: dedupeStrings(item.sourceThreadIds),
      summary: sanitizedSummary.text,
    },
    redactedCount: sanitizedSummary.redactedCount,
  };
}

/**
 * Parses structured `WorkingItem` entries from `working.md`.
 * Tolerates user edits to checkboxes (`[x]` -> `done`, `[-]` -> `dismissed`) and prose
 * outside the structured list.
 */
export function parseWorkingMarkdown(markdown: string): ReadonlyArray<WorkingItem> {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(WORKING_START_MARKER);
  const endIdx = normalized.indexOf(WORKING_END_MARKER);
  const section =
    startIdx !== -1 && endIdx !== -1 && endIdx > startIdx
      ? normalized.slice(startIdx + WORKING_START_MARKER.length, endIdx)
      : normalized;

  const lines = section.split("\n");
  const items: Array<WorkingItem> = [];

  let current: {
    id: string;
    priority: WorkingPriority;
    scope: string;
    reminded: boolean;
    status: WorkingStatus;
    expiresAt: string | null;
    remindAt: string | null;
    sourceThreadIds: ReadonlyArray<string>;
    createdAt: string;
    updatedAt: string;
    summaryLines: Array<string>;
  } | null = null;

  const flush = () => {
    if (current === null) {
      return;
    }
    while (
      current.summaryLines.length > 0 &&
      current.summaryLines[current.summaryLines.length - 1]?.trim() === ""
    ) {
      current.summaryLines.pop();
    }
    items.push({
      id: current.id,
      priority: current.priority,
      scope: current.scope,
      reminded: current.reminded,
      status: current.status,
      expiresAt: current.expiresAt,
      remindAt: current.remindAt,
      sourceThreadIds: current.sourceThreadIds,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      summary: current.summaryLines.join("\n").trim(),
    });
    current = null;
  };

  for (const line of lines) {
    const headerMatch = WORKING_HEADER_PATTERN.exec(line);
    if (headerMatch !== null) {
      const checkbox = headerMatch[1] ?? " ";
      const metaRaw = headerMatch[2] ?? "";
      const fields = new Map<string, string>();

      for (const token of metaRaw.split("|")) {
        const trimmed = token.trim();
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx <= 0) {
          continue;
        }
        const key = trimmed.slice(0, eqIdx).trim();
        const value = trimmed.slice(eqIdx + 1).trim();
        fields.set(key, value);
      }

      const id = fields.get("id");
      if (id !== undefined && id.length > 0) {
        flush();
        const rawPriority = fields.get("priority") ?? "medium";
        const priority: WorkingPriority = isWorkingPriority(rawPriority) ? rawPriority : "medium";
        const rawStatus = fields.get("status") ?? "open";
        let status: WorkingStatus = isWorkingStatus(rawStatus) ? rawStatus : "open";
        if (status === "open") {
          if (checkbox === "x" || checkbox === "X") {
            status = "done";
          } else if (checkbox === "-") {
            status = "dismissed";
          }
        }
        const scope = normalizeMemoryScope(fields.get("scope"));
        const reminded = fields.get("reminded") === "true";
        const rawExpires = fields.get("expires") ?? "none";
        const expiresAt = rawExpires === "" || rawExpires === "none" ? null : rawExpires;
        const rawRemindAt = fields.get("remindAt") ?? fields.get("remind") ?? "none";
        const remindAt = rawRemindAt === "" || rawRemindAt === "none" ? null : rawRemindAt;
        const rawThreads = fields.get("threads") ?? "none";
        const sourceThreadIds =
          rawThreads === "" || rawThreads === "none" ? [] : dedupeStrings(rawThreads.split(","));
        const createdAt = fields.get("created") ?? "";
        const updatedAt = fields.get("updated") ?? createdAt;

        current = {
          id,
          priority,
          scope,
          reminded,
          status,
          expiresAt,
          remindAt,
          sourceThreadIds,
          createdAt,
          updatedAt,
          summaryLines: [],
        };
        continue;
      }
    }

    if (current !== null) {
      if (line.startsWith("  ")) {
        current.summaryLines.push(line.slice(2));
      } else if (line.trim().length === 0) {
        if (current.summaryLines.length > 0) {
          current.summaryLines.push("");
        }
      } else {
        flush();
      }
    }
  }

  flush();
  return items;
}

/**
 * Serializes `WorkingItem` entries into a human-readable Markdown document that
 * round-trips losslessly through `parseWorkingMarkdown`.
 */
export function serializeWorkingMarkdown(
  items: ReadonlyArray<WorkingItem>,
  existingMarkdown?: string,
): string {
  const renderedItems = items
    .map((item) => {
      const box = checkboxForStatus(item.status);
      const expires = item.expiresAt ?? "none";
      const remindSegment =
        item.remindAt !== null && item.remindAt.trim().length > 0
          ? ` | remindAt=${item.remindAt.trim()}`
          : "";
      const threads = item.sourceThreadIds.length > 0 ? item.sourceThreadIds.join(",") : "none";
      const header = `- [${box}] id=${item.id} | priority=${item.priority} | scope=${normalizeMemoryScope(item.scope)} | reminded=${item.reminded ? "true" : "false"} | status=${item.status} | expires=${expires}${remindSegment} | threads=${threads} | created=${item.createdAt} | updated=${item.updatedAt}`;
      const bodyLines = item.summary
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => (line.length > 0 ? `  ${line}` : "  "));
      return `${header}\n${bodyLines.join("\n")}`;
    })
    .join("\n\n");

  const block =
    renderedItems.length > 0
      ? `${WORKING_START_MARKER}\n${renderedItems}\n${WORKING_END_MARKER}`
      : `${WORKING_START_MARKER}\n${WORKING_END_MARKER}`;

  if (existingMarkdown !== undefined) {
    const normalized = existingMarkdown.replace(/\r\n/g, "\n");
    const startIdx = normalized.indexOf(WORKING_START_MARKER);
    const endIdx = normalized.indexOf(WORKING_END_MARKER);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const before = normalized.slice(0, startIdx);
      const after = normalized.slice(endIdx + WORKING_END_MARKER.length);
      return `${before}${block}${after}`;
    }
  }

  return `# 当前待跟进事项 (Working Memory)

> 记录尚未完成或需要适时提醒的短期事项。可手动编辑；下方标记区块由系统按结构化格式读写。

${block}
`;
}

function storeError(
  operation: string,
  targetPath?: string,
): (cause: unknown) => PersonalStoreError {
  return (cause) =>
    new PersonalStoreError({
      operation,
      ...(targetPath === undefined ? {} : { targetPath }),
      cause,
    });
}

function sanitizeCommitReason(reason: string): string {
  const cleaned = sanitizePersonalText(reason)
    .text.replace(/[\r\n]+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "update";
}

function formatBulletNote(content: string): string {
  const lines = content
    .replace(/\r\n/g, "\n")
    .trim()
    .split("\n")
    .map((line) => line.trimEnd());
  if (lines.length === 0 || (lines.length === 1 && lines[0]?.trim().length === 0)) {
    return "";
  }
  const first = lines[0] ?? "";
  const hasLeadingBullet = /^[-*+]\s+|^\d+\.\s+/.test(first);
  if (hasLeadingBullet) {
    return lines.join("\n");
  }
  if (lines.length === 1) {
    return `- ${first}`;
  }
  const rest = lines.slice(1).map((line) => (line.length > 0 ? `  ${line}` : ""));
  return [`- ${first}`, ...rest].join("\n");
}

function appendSectionContent(existing: string, addition: string): string {
  const trimmedAddition = addition.trim();
  if (trimmedAddition.length === 0) {
    return existing;
  }
  const normalized = existing.replace(/\r\n/g, "\n").trimEnd();
  if (normalized.length === 0) {
    return `${trimmedAddition}\n`;
  }
  return `${normalized}\n${trimmedAddition}\n`;
}

function tokenizeQuery(query: string): ReadonlyArray<string> {
  const lower = query.trim().toLowerCase();
  if (lower.length === 0) {
    return [];
  }
  const rawTokens = lower
    .split(/[\s,.;:!?()[\]{}<>/\\|"'`~@#$%^&*+=，。；：！？（）【】《》、]+/)
    .filter((token) => token.length > 0);
  const terms = new Set<string>();
  for (const token of rawTokens) {
    terms.add(token);
    // Add CJK bigrams for multi-character CJK tokens so partial Chinese phrases match naturally.
    if (/[\u4e00-\u9fff]{3,}/.test(token)) {
      for (let i = 0; i < token.length - 1; i += 1) {
        const bigram = token.slice(i, i + 2);
        if (/^[\u4e00-\u9fff]{2}$/.test(bigram)) {
          terms.add(bigram);
        }
      }
    }
  }
  return [...terms];
}

function truncateSnippet(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_SNIPPET_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function scoreLine(
  line: string,
  queryTrimmed: string,
  queryLower: string,
  tokens: ReadonlyArray<string>,
  sourceBoost: number,
  scopeBoost: number,
): number {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed === WORKING_START_MARKER || trimmed === WORKING_END_MARKER) {
    return 0;
  }
  const lineLower = trimmed.toLowerCase();
  let matchScore = 0;

  if (lineLower.includes(queryLower)) {
    matchScore += 10;
    if (trimmed.includes(queryTrimmed)) {
      matchScore += 2;
    }
  }

  let matchedTokens = 0;
  for (const token of tokens) {
    if (lineLower.includes(token)) {
      matchedTokens += 1;
      matchScore += 3;
    }
  }

  if (matchScore === 0) {
    return 0;
  }

  const coverageBonus = tokens.length > 0 ? (matchedTokens / tokens.length) * 5 : 0;
  return Number((matchScore + coverageBonus + sourceBoost + scopeBoost).toFixed(2));
}

export interface PersonalStoreDeps {
  readonly paths: PersonalPaths;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}

export interface PersonalStore {
  readonly paths: PersonalPaths;
  readonly ensureInitialized: () => Effect.Effect<void, PersonalStoreError>;
  readonly readGuardrails: () => Effect.Effect<string, PersonalStoreError>;
  readonly readProfile: () => Effect.Effect<string, PersonalStoreError>;
  readonly writeProfile: (
    content: string,
    reason?: string,
  ) => Effect.Effect<{ readonly redactedCount: number }, PersonalStoreError>;
  readonly appendGuardrail: (
    rule: string,
    reason?: string,
  ) => Effect.Effect<{ readonly redactedCount: number }, PersonalStoreError>;
  readonly listLessonScopes: () => Effect.Effect<ReadonlyArray<string>, PersonalStoreError>;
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
  readonly archiveStaleZeroHitLessons: (
    cutoffIso: string,
    nowIso?: string,
  ) => Effect.Effect<ReadonlyArray<string>, PersonalStoreError>;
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
  readonly recordFeedback: (
    input: PersonalFeedbackInput,
    nowIso?: string,
  ) => Effect.Effect<PersonalFeedbackRecord, PersonalStoreError>;
  readonly listFeedback: (
    filter?: PersonalFeedbackListFilter,
  ) => Effect.Effect<ReadonlyArray<PersonalFeedbackRecord>, PersonalStoreError>;
  readonly getFeedbackStats: (options?: {
    readonly days?: number | undefined;
    readonly nowIso?: string | undefined;
  }) => Effect.Effect<PersonalFeedbackStatsSummary, PersonalStoreError>;
  readonly pruneFeedback: (
    nowIso?: string,
    maxRows?: number,
  ) => Effect.Effect<number, PersonalStoreError>;
  readonly readLesson: (scope: string) => Effect.Effect<string, PersonalStoreError>;
  readonly appendLesson: (
    scope: string,
    content: string,
    reason?: string,
    options?: {
      readonly title?: string | undefined;
      readonly keywords?: ReadonlyArray<string> | undefined;
      readonly source?: PersonalLessonSource | undefined;
      readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
    },
  ) => Effect.Effect<
    {
      readonly path: string;
      readonly scope: string;
      readonly redactedCount: number;
      readonly lessonId: string;
      readonly lesson: PersonalLesson;
    },
    PersonalStoreError
  >;
  readonly writeLesson: (
    scope: string,
    content: string,
    reason?: string,
  ) => Effect.Effect<
    { readonly path: string; readonly scope: string; readonly redactedCount: number },
    PersonalStoreError
  >;
  readonly readWorkingItems: () => Effect.Effect<ReadonlyArray<WorkingItem>, PersonalStoreError>;
  readonly writeWorkingItems: (
    items: ReadonlyArray<WorkingItem>,
    reason?: string,
  ) => Effect.Effect<
    { readonly items: ReadonlyArray<WorkingItem>; readonly redactedCount: number },
    PersonalStoreError
  >;
  readonly upsertWorkingItem: (
    input: WorkingItemUpsertInput,
    reason?: string,
  ) => Effect.Effect<
    { readonly item: WorkingItem; readonly redactedCount: number },
    PersonalStoreError
  >;
  readonly updateWorkingItemStatus: (
    id: string,
    action: WorkingUpdateAction,
    reason?: string,
  ) => Effect.Effect<WorkingItem | null, PersonalStoreError>;
  readonly snoozeWorkingItem: (
    id: string,
    remindAt: string,
    reason?: string,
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
  readonly readState: () => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly updateState: (
    updater: (current: PersonalState) => PersonalState,
    reason?: string,
  ) => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly setThreadOptOut: (
    threadId: string,
    optOut: boolean,
    reason?: string,
  ) => Effect.Effect<PersonalState, PersonalStoreError>;
  readonly searchMemory: (
    input: MemorySearchInput,
  ) => Effect.Effect<ReadonlyArray<MemorySearchMatch>, PersonalStoreError>;
  readonly addNote: (input: AddNoteInput) => Effect.Effect<AddNoteResult, PersonalStoreError>;
  readonly readSnapshotForReflection: () => Effect.Effect<ReflectionSnapshot, PersonalStoreError>;
  readonly applyReflectionUpdates: (
    input: ReflectionUpdatesInput,
  ) => Effect.Effect<ReflectionUpdatesResult, PersonalStoreError>;
  readonly close: () => void;
}

export function createPersonalStore(deps: PersonalStoreDeps): PersonalStore {
  const { paths, fs, path, spawner } = deps;
  let itemSequence = 0;
  let taskDb: PersonalTaskDb | null = null;

  const nextItemId = Effect.fn("personalStore.nextItemId")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    itemSequence += 1;
    return `w-${nowMs.toString(36)}-${itemSequence.toString(36)}`;
  });

  const nowIsoString = Effect.fn("personalStore.nowIsoString")(function* () {
    return DateTime.formatIso(yield* DateTime.now);
  });

  const openTaskDb = Effect.fn("personalStore.openTaskDb")(function* () {
    return yield* Effect.try({
      try: () => {
        if (taskDb === null) {
          taskDb = createPersonalTaskDb(paths.tasksDbPath);
        }
        return taskDb;
      },
      catch: storeError("openTasksDb", paths.tasksDbPath),
    });
  });

  const withTaskDb = <A>(operation: string, fn: (db: PersonalTaskDb) => A) =>
    openTaskDb().pipe(
      Effect.flatMap((db) =>
        Effect.try({
          try: () => fn(db),
          catch: storeError(operation, paths.tasksDbPath),
        }),
      ),
    );

  const runGit = Effect.fn("personalStore.runGit")(function* (args: ReadonlyArray<string>) {
    const command = ChildProcess.make("git", args, {
      cwd: paths.personalDir,
      extendEnv: true,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CEILING_DIRECTORIES: path.dirname(paths.personalDir),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "gc.auto",
        GIT_CONFIG_VALUE_0: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    return yield* spawner.spawn(command).pipe(
      Effect.flatMap((handle) =>
        Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map(([stdout, stderr, exitCode]) => ({
        ok: exitCode === 0,
        exitCode,
        stdout,
        stderr,
      })),
      Effect.scoped,
      Effect.timeout(GIT_TIMEOUT),
      Effect.catch((cause) =>
        Effect.logWarning("Personal memory git command failed; continuing without blocking.", {
          args,
          cause,
        }).pipe(
          Effect.as({
            ok: false,
            exitCode: -1,
            stdout: "",
            stderr: String(cause),
          }),
        ),
      ),
    );
  });

  const commitAllIfDirty = Effect.fn("personalStore.commitAllIfDirty")(function* (message: string) {
    const gitDir = path.join(paths.personalDir, ".git");
    const hasGit = yield* fs.exists(gitDir).pipe(Effect.orElseSucceed(() => false));
    if (!hasGit) {
      return;
    }
    const status = yield* runGit(["status", "--porcelain"]);
    if (!status.ok) {
      yield* Effect.logWarning("Personal memory git status check failed; skipping snapshot.", {
        stderr: status.stderr.trim(),
      });
      return;
    }
    if (status.stdout.trim().length === 0) {
      return;
    }
    const added = yield* runGit(["add", "-A"]);
    if (!added.ok) {
      yield* Effect.logWarning("Personal memory git add failed; skipping snapshot.", {
        stderr: added.stderr.trim(),
      });
      return;
    }
    const committed = yield* runGit(["commit", "--no-verify", "-m", message]);
    if (!committed.ok) {
      yield* Effect.logWarning("Personal memory git commit failed; continuing without blocking.", {
        message,
        stderr: committed.stderr.trim(),
      });
    }
  });

  const writeFileAtomic = Effect.fn("personalStore.writeFileAtomic")(function* (
    filePath: string,
    content: string,
    operation: string,
  ) {
    const dir = path.dirname(filePath);
    yield* fs
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.mapError(storeError(operation, filePath)));
    const tmpPath = path.join(
      dir,
      `.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    yield* fs.writeFileString(tmpPath, content).pipe(
      Effect.andThen(fs.rename(tmpPath, filePath)),
      Effect.onError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(storeError(operation, filePath)),
    );
  });

  const ensureGitIgnore = Effect.fn("personalStore.ensureGitIgnore")(function* () {
    const gitignorePath = path.join(paths.personalDir, ".gitignore");
    const exists = yield* fs.exists(gitignorePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      yield* writeFileAtomic(
        gitignorePath,
        `${PERSONAL_GITIGNORE_ENTRIES.join("\n")}\n`,
        "ensureGitIgnore",
      );
      return true;
    }
    const raw = yield* fs
      .readFileString(gitignorePath)
      .pipe(Effect.mapError(storeError("readGitIgnore", gitignorePath)));
    const normalized = raw.replace(/\r\n/g, "\n");
    const existingLines = new Set(normalized.split("\n").map((line) => line.trim()));
    const missing = PERSONAL_GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry));
    if (missing.length === 0) {
      return false;
    }
    const base = normalized.trimEnd();
    const next = base.length > 0 ? `${base}\n${missing.join("\n")}\n` : `${missing.join("\n")}\n`;
    yield* writeFileAtomic(gitignorePath, next, "ensureGitIgnore");
    return true;
  });

  let gitInitializedChecked = false;

  const ensureGitInitialized = Effect.fn("personalStore.ensureGitInitialized")(function* (
    gitignoreChanged: boolean,
  ) {
    const gitDir = path.join(paths.personalDir, ".git");
    const hasGit = yield* fs.exists(gitDir).pipe(Effect.orElseSucceed(() => false));
    if (!hasGit) {
      gitInitializedChecked = false;
      const init = yield* runGit(["init"]);
      if (!init.ok) {
        yield* Effect.logWarning("Personal memory git init failed; snapshots disabled.", {
          stderr: init.stderr.trim(),
        });
        return;
      }
      yield* runGit(["config", "user.name", "CT Code Personal"]);
      yield* runGit(["config", "user.email", "personal@local.invalid"]);
      yield* runGit(["config", "commit.gpgsign", "false"]);
      yield* commitAllIfDirty("personal: init");
      gitInitializedChecked = true;
      return;
    }

    if (gitInitializedChecked && !gitignoreChanged) {
      return;
    }

    // Ensure runtime state & migrated working.md are never tracked in upgraded repositories
    // while preserving files on disk and leaving any unstaged user manual edits untouched.
    const stateTracked = yield* runGit(["ls-files", "--error-unmatch", "state.json"]);
    const workingExists = yield* fs
      .exists(paths.workingPath)
      .pipe(Effect.orElseSucceed(() => false));
    const workingTracked = workingExists
      ? { ok: false }
      : yield* runGit(["ls-files", "--error-unmatch", "working.md"]);

    if (stateTracked.ok || workingTracked.ok) {
      if (stateTracked.ok) {
        yield* runGit(["rm", "--cached", "--ignore-unmatch", "state.json"]);
      }
      if (workingTracked.ok) {
        yield* runGit(["rm", "--cached", "--ignore-unmatch", "working.md"]);
      }
      yield* runGit(["add", ".gitignore"]);
      const staged = yield* runGit(["diff", "--cached", "--name-only"]);
      if (staged.ok && staged.stdout.trim().length > 0) {
        const message = workingTracked.ok
          ? "personal: migrate working.md to personal.db"
          : "personal: untrack state.json";
        const committed = yield* runGit(["commit", "--no-verify", "-m", message]);
        if (!committed.ok) {
          yield* Effect.logWarning("Failed to commit untracking of runtime files; continuing.", {
            stderr: committed.stderr.trim(),
          });
        }
      }
    } else if (gitignoreChanged) {
      const status = yield* runGit(["status", "--porcelain", "--", ".gitignore"]);
      if (status.ok && status.stdout.trim().length > 0) {
        yield* runGit(["add", ".gitignore"]);
        const staged = yield* runGit(["diff", "--cached", "--name-only", "--", ".gitignore"]);
        if (staged.ok && staged.stdout.trim().length > 0) {
          const committed = yield* runGit([
            "commit",
            "--no-verify",
            "-m",
            "personal: ignore runtime state",
          ]);
          if (!committed.ok) {
            yield* Effect.logWarning("Failed to commit personal .gitignore update; continuing.", {
              stderr: committed.stderr.trim(),
            });
          }
        }
      }
    }

    gitInitializedChecked = true;
  });

  const writeSanitizedFile = Effect.fn("personalStore.writeSanitizedFile")(function* (
    filePath: string,
    rawContent: string,
    operation: string,
  ) {
    const sanitized = sanitizePersonalText(rawContent);
    yield* writeFileAtomic(filePath, sanitized.text, operation);
    return sanitized;
  });

  const writeStateFileRaw = Effect.fn("personalStore.writeStateFileRaw")(function* (
    state: PersonalState,
  ) {
    const encoded = yield* encodePersonalStateJson(state).pipe(
      Effect.mapError(storeError("encodeState", paths.statePath)),
    );
    yield* writeSanitizedFile(paths.statePath, `${encoded}\n`, "writeState");
  });

  const ensureFileIfMissing = Effect.fn("personalStore.ensureFileIfMissing")(function* (
    filePath: string,
    defaultContent: string,
  ) {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      yield* writeSanitizedFile(filePath, defaultContent, "ensureFileIfMissing");
    }
  });

  const migrateLegacyWorkingMdIfNeeded = Effect.fn("personalStore.migrateLegacyWorkingMdIfNeeded")(
    function* () {
      const alreadyMigrated = yield* withTaskDb("checkWorkingMigration", (db) =>
        db.getKv(WORKING_MD_MIGRATED_KV_KEY),
      );
      if (alreadyMigrated === "1") {
        return;
      }

      const nowIso = yield* nowIsoString();
      const hasWorkingMd = yield* fs
        .exists(paths.workingPath)
        .pipe(Effect.orElseSucceed(() => false));

      if (hasWorkingMd) {
        const rawWorking = yield* fs
          .readFileString(paths.workingPath)
          .pipe(Effect.mapError(storeError("readLegacyWorkingMd", paths.workingPath)));
        const legacyItems = parseWorkingMarkdown(rawWorking);

        yield* withTaskDb("migrateWorkingMd", (db) => {
          for (const item of legacyItems) {
            db.upsertTask(workingItemToTaskUpsert(item, { source: "migrated_working" }), nowIso);
          }
          db.setKv(WORKING_MD_MIGRATED_KV_KEY, "1", nowIso);
        });

        const backupPath = path.join(paths.personalDir, WORKING_MD_BACKUP_FILENAME);
        yield* fs
          .rename(paths.workingPath, backupPath)
          .pipe(Effect.mapError(storeError("backupLegacyWorkingMd", backupPath)));
        return;
      }

      yield* withTaskDb("markWorkingMigrationDone", (db) => {
        db.setKv(WORKING_MD_MIGRATED_KV_KEY, "1", nowIso);
      });
    },
  );

  const syncLessonMarkdownMirrorRaw = Effect.fn("personalStore.syncLessonMarkdownMirrorRaw")(
    function* (scope: string) {
      const normalizedScope = normalizeMemoryScope(scope);
      const targetPath = lessonFilePath(paths, normalizedScope, path);
      const activeLessons = yield* withTaskDb("listActiveLessonsForMirror", (db) =>
        db.listLessons({ scope: normalizedScope, status: "active" }),
      );
      if (activeLessons.length === 0 && normalizedScope !== GLOBAL_MEMORY_SCOPE) {
        yield* fs.remove(targetPath, { force: true }).pipe(Effect.ignore);
        return { path: targetPath, removed: true };
      }
      const rendered = renderLessonMarkdownMirror(normalizedScope, activeLessons);
      yield* writeSanitizedFile(targetPath, rendered, "syncLessonMarkdownMirror");
      return { path: targetPath, removed: false };
    },
  );

  const migrateLegacyLessonsMdIfNeeded = Effect.fn("personalStore.migrateLegacyLessonsMdIfNeeded")(
    function* () {
      const alreadyMigrated = yield* withTaskDb("checkLessonsMigration", (db) =>
        db.getKv(LESSONS_MD_MIGRATED_KV_KEY),
      );
      if (alreadyMigrated === "1") {
        return;
      }

      const nowIso = yield* nowIsoString();
      const entries = yield* fs
        .readDirectory(paths.lessonsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const mdFiles = entries.filter((name) => name.endsWith(".md")).sort();

      const nonEmptyFiles: Array<{
        readonly fileName: string;
        readonly filePath: string;
        readonly scope: string;
        readonly rawContent: string;
        readonly bullets: ReadonlyArray<ParsedLegacyLessonBullet>;
      }> = [];

      for (const fileName of mdFiles) {
        const scope = normalizeMemoryScope(fileName.slice(0, -3));
        const filePath = path.join(paths.lessonsDir, fileName);
        const rawContent = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
        if (rawContent.trim().length === 0) {
          continue;
        }
        const statInfo = yield* fs.stat(filePath).pipe(Effect.option);
        const fallbackCreatedAt =
          Option.isSome(statInfo) && Option.isSome(statInfo.value.mtime)
            ? statInfo.value.mtime.value.toISOString()
            : nowIso;
        let bullets = parseLessonMarkdownBullets(rawContent, fallbackCreatedAt);
        if (bullets.length === 0) {
          const prose = extractNonHeadingLessonProse(rawContent);
          const proseLesson = parseSingleLessonEntry(prose, fallbackCreatedAt);
          if (proseLesson !== null) {
            bullets = [proseLesson];
          }
        }
        nonEmptyFiles.push({
          fileName,
          filePath,
          scope,
          rawContent,
          bullets,
        });
      }

      if (nonEmptyFiles.length > 0) {
        const backupDir = path.join(paths.personalDir, LESSONS_MD_BACKUP_DIRNAME);
        yield* fs
          .makeDirectory(backupDir, { recursive: true })
          .pipe(Effect.mapError(storeError("mkdirLessonsBackup", backupDir)));
        for (const file of nonEmptyFiles) {
          const backupFile = path.join(backupDir, file.fileName);
          const backupExists = yield* fs.exists(backupFile).pipe(Effect.orElseSucceed(() => false));
          if (!backupExists) {
            yield* writeFileAtomic(backupFile, file.rawContent, "backupLegacyLessonMd");
          }
        }

        const filesWithLessons = nonEmptyFiles.filter((file) => file.bullets.length > 0);
        yield* withTaskDb("migrateLessonsMd", (db) => {
          db.runInTransaction(() => {
            for (const file of filesWithLessons) {
              for (const bullet of file.bullets) {
                db.upsertLessonDetailed(
                  {
                    scope: file.scope,
                    title: bullet.title,
                    body: bullet.body,
                    keywords: bullet.keywords,
                    source: "migrated_md",
                    status: "active",
                    createdAt: bullet.createdAt,
                    // Give migrated legacy lessons a full grace period from migration time
                    // before stale zero-hit auto-archival can retire them.
                    updatedAt: nowIso,
                  },
                  nowIso,
                );
              }
            }
            db.setKv(LESSONS_MD_MIGRATED_KV_KEY, "1", nowIso);
          });
        });

        const migratedScopes = new Set(filesWithLessons.map((file) => file.scope));
        for (const scope of migratedScopes) {
          yield* syncLessonMarkdownMirrorRaw(scope);
        }
        return;
      }

      yield* withTaskDb("markLessonsMigrationDone", (db) => {
        db.setKv(LESSONS_MD_MIGRATED_KV_KEY, "1", nowIso);
      });
    },
  );

  const repairLessonEntryIfDirty = (lesson: PersonalLesson): PersonalLesson | null => {
    const cleanTitle = lesson.title.replace(/\s+/g, " ").trim();
    const cleanBody = lesson.body.replace(/\r\n/g, "\n").trim();
    const hasTrailingDate = LESSON_TRAILING_DATE_RE.test(cleanTitle);
    const hasUnbalancedBackticks = (cleanTitle.match(/`/g)?.length ?? 0) % 2 !== 0;
    const isTruncatedTitle = cleanTitle.endsWith("…");
    const titleBase = isTruncatedTitle ? cleanTitle.slice(0, -1).trimEnd() : cleanTitle;
    const normalizedBody = cleanBody.replace(/\s+/g, " ").trim();

    const truncatedTitleMatchesBodyPrefix =
      isTruncatedTitle && titleBase.length >= 4 && normalizedBody.startsWith(titleBase);
    const escapedTitle = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bodyRepeatsTitlePrefix =
      cleanTitle.length > 0 &&
      new RegExp(
        `^(?:\\*\\*)?${escapedTitle}(?:\\*\\*)?(?:\\s*\\[\\d{4}-\\d{2}-\\d{2}\\])?(?:：\\s*|:\\s+)\\S`,
      ).test(normalizedBody);
    const titleEqualsBody = cleanTitle.length > 0 && cleanTitle === normalizedBody;

    let nextTitle = lesson.title;
    let nextBody = lesson.body;

    if (truncatedTitleMatchesBodyPrefix || bodyRepeatsTitlePrefix) {
      const derived = deriveLessonTitleAndBody({ body: cleanBody });
      nextTitle = derived.title;
      nextBody = derived.body;
    } else if (titleEqualsBody) {
      const derived = deriveLessonTitleAndBody({ body: cleanBody });
      if (derived.title !== lesson.title || derived.body !== lesson.body) {
        nextTitle = derived.title;
        nextBody = derived.body;
      }
    } else if (hasTrailingDate || hasUnbalancedBackticks) {
      let repairedTitle = cleanTitle.replace(LESSON_TRAILING_DATE_RE, "").trim() || cleanTitle;
      if ((repairedTitle.match(/`/g)?.length ?? 0) % 2 !== 0) {
        repairedTitle = repairedTitle.replace(/`/g, "").trim() || cleanTitle;
      }
      const derived = deriveLessonTitleAndBody({ title: repairedTitle, body: cleanBody });
      nextTitle = derived.title;
      nextBody = derived.body;
    } else {
      return null;
    }

    // Preserve curated keywords; only scrub corrupted fragments (ellipsis, backticks, truncated stems,
    // or naive 6-char CJK prefix slices from >8-char segments) and backfill from fresh extraction.
    const extracted = extractLessonKeywords(nextTitle, nextBody);
    const extractedLower = new Set(extracted.map((kw) => kw.toLowerCase()));
    const naiveCjkSlices = new Set<string>();
    for (const match of `${cleanTitle}\n${cleanBody}`.matchAll(/[\u4e00-\u9fff]{9,}/g)) {
      naiveCjkSlices.add(match[0].slice(0, 6));
    }
    const truncatedTailToken = isTruncatedTitle
      ? (/([A-Za-z][A-Za-z0-9_./-]{1,40})$/.exec(titleBase)?.[1]?.toLowerCase() ?? null)
      : null;

    const keptKeywords = lesson.keywords.filter((kw) => {
      const trimmedKw = kw.trim();
      if (trimmedKw.length === 0) return false;
      if (trimmedKw.includes("…") || trimmedKw.includes("`")) return false;
      if (
        truncatedTailToken !== null &&
        trimmedKw.toLowerCase() === truncatedTailToken &&
        !extractedLower.has(truncatedTailToken)
      ) {
        return false;
      }
      if (naiveCjkSlices.has(trimmedKw) && !extractedLower.has(trimmedKw.toLowerCase())) {
        return false;
      }
      return true;
    });

    const hadDirtyKeywords = keptKeywords.length < lesson.keywords.length;
    const nextKeywords =
      keptKeywords.length === 0
        ? [...extracted]
        : hadDirtyKeywords
          ? dedupeStrings([...keptKeywords, ...extracted]).slice(0, 8)
          : [...lesson.keywords];

    const sameKeywords =
      nextKeywords.length === lesson.keywords.length &&
      nextKeywords.every((kw, idx) => kw === lesson.keywords[idx]);

    if (nextTitle === lesson.title && nextBody === lesson.body && sameKeywords) {
      return null;
    }

    return {
      ...lesson,
      title: nextTitle,
      body: nextBody,
      keywords: nextKeywords,
    };
  };

  const repairDuplicatedLessonsIfNeeded = Effect.fn(
    "personalStore.repairDuplicatedLessonsIfNeeded",
  )(function* () {
    const alreadyRepaired = yield* withTaskDb("checkRepairDuplicatedLessons", (db) =>
      db.getKv(REPAIR_LESSON_TITLE_BODY_KV_KEY),
    );
    if (alreadyRepaired === "1") {
      return;
    }

    const nowIso = yield* nowIsoString();
    const allLessons = yield* withTaskDb("listLessonsForRepair", (db) => db.listLessons());
    const repairedLessons: Array<PersonalLesson> = [];
    for (const lesson of allLessons) {
      const repaired = repairLessonEntryIfDirty(lesson);
      if (repaired !== null) {
        repairedLessons.push(repaired);
      }
    }

    if (repairedLessons.length > 0) {
      yield* commitAllIfDirty("user: manual edit");
    }

    yield* withTaskDb("repairDuplicatedLessons", (db) => {
      db.runInTransaction(() => {
        db.repairLessonRowsPreservingTimestamps(repairedLessons);
        db.setKv(REPAIR_LESSON_TITLE_BODY_KV_KEY, "1", nowIso);
      });
    });

    if (repairedLessons.length > 0) {
      const repairedScopes = new Set(repairedLessons.map((lesson) => lesson.scope));
      for (const scope of repairedScopes) {
        yield* syncLessonMarkdownMirrorRaw(scope);
      }
      yield* commitAllIfDirty("personal: repair duplicated lesson titles and bodies");
    }
  });

  const ensureInitialized = Effect.fn("personalStore.ensureInitialized")(function* () {
    yield* fs
      .makeDirectory(paths.personalDir, { recursive: true })
      .pipe(Effect.mapError(storeError("mkdirPersonalDir", paths.personalDir)));
    yield* fs
      .makeDirectory(paths.lessonsDir, { recursive: true })
      .pipe(Effect.mapError(storeError("mkdirLessonsDir", paths.lessonsDir)));

    yield* fs.chmod(paths.personalDir, 0o700).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restrict personal directory permissions to 0700.", {
          personalDir: paths.personalDir,
          cause,
        }),
      ),
    );

    const gitignoreChanged = yield* ensureGitIgnore();

    yield* ensureFileIfMissing(paths.guardrailsPath, DEFAULT_GUARDRAILS_TEMPLATE);
    yield* ensureFileIfMissing(paths.profilePath, DEFAULT_PROFILE_TEMPLATE);

    const hasState = yield* fs.exists(paths.statePath).pipe(Effect.orElseSucceed(() => false));
    if (!hasState) {
      yield* writeStateFileRaw(DEFAULT_PERSONAL_STATE);
    }

    yield* migrateLegacyWorkingMdIfNeeded();
    yield* migrateLegacyLessonsMdIfNeeded();
    yield* ensureFileIfMissing(
      lessonFilePath(paths, GLOBAL_MEMORY_SCOPE, path),
      DEFAULT_GLOBAL_LESSONS_TEMPLATE,
    );
    yield* ensureGitInitialized(gitignoreChanged);
    yield* repairDuplicatedLessonsIfNeeded();
  });

  const withGitSnapshot = Effect.fn("personalStore.withGitSnapshot")(function* <A>(
    reason: string,
    writeEffect: Effect.Effect<A, PersonalStoreError>,
  ) {
    yield* ensureInitialized();
    yield* commitAllIfDirty("user: manual edit");
    const result = yield* writeEffect;
    yield* commitAllIfDirty(`personal: ${sanitizeCommitReason(reason)}`);
    return result;
  });

  const readTextFile = Effect.fn("personalStore.readTextFile")(function* (
    filePath: string,
    operation: string,
  ) {
    return yield* fs
      .readFileString(filePath)
      .pipe(Effect.mapError(storeError(operation, filePath)));
  });

  const readTextFileIfExists = Effect.fn("personalStore.readTextFileIfExists")(function* (
    filePath: string,
    operation: string,
  ) {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return "";
    }
    return yield* readTextFile(filePath, operation);
  });

  const readGuardrails = Effect.fn("personalStore.readGuardrails")(function* () {
    yield* ensureInitialized();
    return yield* readTextFile(paths.guardrailsPath, "readGuardrails");
  });

  const readProfile = Effect.fn("personalStore.readProfile")(function* () {
    yield* ensureInitialized();
    return yield* readTextFile(paths.profilePath, "readProfile");
  });

  const writeProfile = Effect.fn("personalStore.writeProfile")(function* (
    content: string,
    reason = "update profile",
  ) {
    return yield* withGitSnapshot(
      reason,
      writeSanitizedFile(paths.profilePath, content, "writeProfile").pipe(
        Effect.map((sanitized) => ({ redactedCount: sanitized.redactedCount })),
      ),
    );
  });

  const appendGuardrail = Effect.fn("personalStore.appendGuardrail")(function* (
    rule: string,
    reason = "append guardrail",
  ) {
    return yield* withGitSnapshot(
      reason,
      Effect.gen(function* () {
        const sanitizedRule = sanitizePersonalText(rule);
        const bullet = formatBulletNote(sanitizedRule.text);
        if (bullet.length === 0) {
          return { redactedCount: sanitizedRule.redactedCount };
        }
        const current = yield* readTextFileIfExists(paths.guardrailsPath, "readGuardrails");
        const next = appendSectionContent(current, bullet);
        yield* writeSanitizedFile(paths.guardrailsPath, next, "appendGuardrail");
        return { redactedCount: sanitizedRule.redactedCount };
      }),
    );
  });

  const listLessonScopes = Effect.fn("personalStore.listLessonScopes")(function* () {
    yield* ensureInitialized();
    const entries = yield* fs
      .readDirectory(paths.lessonsDir)
      .pipe(Effect.mapError(storeError("listLessonScopes", paths.lessonsDir)));

    const scopes = entries
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.slice(0, -3))
      .sort((a, b) => {
        if (a === GLOBAL_MEMORY_SCOPE && b !== GLOBAL_MEMORY_SCOPE) return -1;
        if (b === GLOBAL_MEMORY_SCOPE && a !== GLOBAL_MEMORY_SCOPE) return 1;
        return a.localeCompare(b);
      });
    return scopes;
  });

  const listLessons = Effect.fn("personalStore.listLessons")(function* (
    filter?: PersonalLessonListFilter,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("listLessons", (db) => db.listLessons(filter));
  });

  const getLesson = Effect.fn("personalStore.getLesson")(function* (id: string) {
    yield* ensureInitialized();
    return yield* withTaskDb("getLesson", (db) => db.getLesson(id));
  });

  const upsertLesson = Effect.fn("personalStore.upsertLesson")(function* (
    input: PersonalLessonUpsertInput,
    reason?: string,
  ) {
    const normalizedScope = normalizeMemoryScope(input.scope);
    return yield* withGitSnapshot(
      reason ?? `upsert lesson (${normalizedScope})`,
      Effect.gen(function* () {
        const nowIso = yield* nowIsoString();
        const result = yield* withTaskDb("upsertLesson", (db) =>
          db.upsertLessonDetailed({ ...input, scope: normalizedScope }, nowIso),
        );
        const mirror = yield* syncLessonMarkdownMirrorRaw(result.lesson.scope);
        return {
          lesson: result.lesson,
          path: mirror.path,
          redactedCount: result.redactedCount,
          created: result.created,
          deduplicated: result.deduplicated,
        };
      }),
    );
  });

  const updateLesson = Effect.fn("personalStore.updateLesson")(function* (
    id: string,
    patch: PersonalLessonPatchInput,
    reason?: string,
  ) {
    yield* ensureInitialized();
    const existing = yield* withTaskDb("getLessonForUpdate", (db) => db.getLesson(id));
    if (existing === null) {
      return null;
    }
    return yield* withGitSnapshot(
      reason ?? `update lesson (${id})`,
      Effect.gen(function* () {
        const nowIso = yield* nowIsoString();
        const updated = yield* withTaskDb("updateLesson", (db) =>
          db.updateLessonDetailed(id, patch, nowIso),
        );
        if (updated === null) {
          return null;
        }
        const mirror = yield* syncLessonMarkdownMirrorRaw(updated.lesson.scope);
        const updatedFiles: Array<string> = [mirror.path];
        if (updated.previousScope !== updated.lesson.scope) {
          const previousMirror = yield* syncLessonMarkdownMirrorRaw(updated.previousScope);
          if (!updatedFiles.includes(previousMirror.path)) {
            updatedFiles.push(previousMirror.path);
          }
        }
        return {
          lesson: updated.lesson,
          path: mirror.path,
          updatedFiles,
          redactedCount: updated.redactedCount,
        };
      }),
    );
  });

  const archiveLesson = Effect.fn("personalStore.archiveLesson")(function* (
    id: string,
    reason?: string,
  ) {
    const result = yield* updateLesson(
      id,
      { status: "archived" },
      reason ?? `archive lesson (${id})`,
    );
    return result?.lesson ?? null;
  });

  const restoreLesson = Effect.fn("personalStore.restoreLesson")(function* (
    id: string,
    reason?: string,
  ) {
    const result = yield* updateLesson(
      id,
      { status: "active" },
      reason ?? `restore lesson (${id})`,
    );
    return result?.lesson ?? null;
  });

  const deleteLesson = Effect.fn("personalStore.deleteLesson")(function* (
    id: string,
    reason?: string,
  ) {
    yield* ensureInitialized();
    const existing = yield* withTaskDb("getLessonForDelete", (db) => db.getLesson(id));
    if (existing === null) {
      return { deleted: false, updatedFiles: [] as ReadonlyArray<string> };
    }
    return yield* withGitSnapshot(
      reason ?? `delete lesson (${id})`,
      Effect.gen(function* () {
        const deleted = yield* withTaskDb("deleteLesson", (db) => db.deleteLesson(id));
        const updatedFiles: Array<string> = [];
        if (deleted) {
          const mirror = yield* syncLessonMarkdownMirrorRaw(existing.scope);
          updatedFiles.push(mirror.path);
        }
        return { deleted, updatedFiles };
      }),
    );
  });

  const recordLessonHits = Effect.fn("personalStore.recordLessonHits")(function* (
    ids: ReadonlyArray<string>,
    nowIso?: string,
  ) {
    if (ids.length === 0) {
      return 0;
    }
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    // Strictly SQLite-only: never rewrite markdown mirrors or create git commits on turn hits.
    return yield* withTaskDb("recordLessonHits", (db) => db.recordLessonHits(ids, resolvedNowIso));
  });

  const recordLessonRecall = Effect.fn("personalStore.recordLessonRecall")(function* (
    input: PersonalLessonRecallInput,
    nowIso?: string,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    // Strictly SQLite-only: never rewrite markdown mirrors or create git commits on turn recalls.
    return yield* withTaskDb("recordLessonRecall", (db) =>
      db.recordLessonRecall(input, resolvedNowIso),
    );
  });

  const listLessonRecalls = Effect.fn("personalStore.listLessonRecalls")(function* (
    filter?: PersonalLessonRecallListFilter,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("listLessonRecalls", (db) => db.listLessonRecalls(filter));
  });

  const getLessonRecallStats = Effect.fn("personalStore.getLessonRecallStats")(function* (
    windowDays?: number,
    nowIso?: string,
    recentLimit?: number,
    scope?: string | null,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("getLessonRecallStats", (db) =>
      db.getLessonRecallStats(windowDays, resolvedNowIso, recentLimit, scope),
    );
  });

  const pruneLessonRecalls = Effect.fn("personalStore.pruneLessonRecalls")(function* (
    cutoffIso: string,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("pruneLessonRecalls", (db) => db.pruneLessonRecalls(cutoffIso));
  });

  const recordFeedback = Effect.fn("personalStore.recordFeedback")(function* (
    input: PersonalFeedbackInput,
    nowIso?: string,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("recordFeedback", (db) => db.recordFeedback(input, resolvedNowIso));
  });

  const listFeedback = Effect.fn("personalStore.listFeedback")(function* (
    filter?: PersonalFeedbackListFilter,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = filter?.nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("listFeedback", (db) =>
      db.listFeedback({
        ...filter,
        nowIso: resolvedNowIso,
      }),
    );
  });

  const getFeedbackStats = Effect.fn("personalStore.getFeedbackStats")(function* (options?: {
    readonly days?: number | undefined;
    readonly nowIso?: string | undefined;
  }) {
    yield* ensureInitialized();
    const resolvedNowIso = options?.nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("getFeedbackStats", (db) =>
      db.getFeedbackStats({
        ...(options?.days !== undefined ? { days: options.days } : {}),
        nowIso: resolvedNowIso,
      }),
    );
  });

  const pruneFeedback = Effect.fn("personalStore.pruneFeedback")(function* (
    nowIso?: string,
    maxRows?: number,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("pruneFeedback", (db) => db.pruneFeedback(resolvedNowIso, maxRows));
  });

  const archiveStaleZeroHitLessons = Effect.fn("personalStore.archiveStaleZeroHitLessons")(
    function* (cutoffIso: string, nowIso?: string) {
      yield* ensureInitialized();
      const resolvedNowIso = nowIso ?? (yield* nowIsoString());
      const affectedLessons = yield* withTaskDb("listCandidateStaleLessons", (db) =>
        db
          .listLessons({ status: "active" })
          .filter((lesson) => lesson.hitCount === 0 && lesson.updatedAt < cutoffIso),
      );
      if (affectedLessons.length === 0) {
        return [] as ReadonlyArray<string>;
      }
      const affectedScopes = new Set(affectedLessons.map((lesson) => lesson.scope));
      return yield* withGitSnapshot(
        `archive stale zero-hit lessons (${affectedLessons.length})`,
        Effect.gen(function* () {
          const archivedIds = yield* withTaskDb("archiveStaleZeroHitLessons", (db) =>
            db.archiveStaleZeroHitLessons(cutoffIso, resolvedNowIso),
          );
          if (archivedIds.length > 0) {
            for (const scope of affectedScopes) {
              yield* syncLessonMarkdownMirrorRaw(scope);
            }
          }
          return archivedIds;
        }),
      );
    },
  );

  const readLesson = Effect.fn("personalStore.readLesson")(function* (scope: string) {
    yield* ensureInitialized();
    const targetPath = lessonFilePath(paths, scope, path);
    return yield* readTextFileIfExists(targetPath, "readLesson");
  });

  const writeLesson = Effect.fn("personalStore.writeLesson")(function* (
    scope: string,
    content: string,
    reason?: string,
  ) {
    const normalizedScope = normalizeMemoryScope(scope);
    const targetPath = lessonFilePath(paths, normalizedScope, path);
    return yield* withGitSnapshot(
      reason ?? `update lesson (${normalizedScope})`,
      Effect.gen(function* () {
        const nowIso = yield* nowIsoString();
        const sanitized = sanitizePersonalText(content);
        const parsedBullets = parseLessonMarkdownBullets(sanitized.text, nowIso);
        yield* withTaskDb("replaceScopeLessons", (db) => {
          db.runInTransaction(() => {
            const existing = db.listLessons({ scope: normalizedScope, status: "active" });
            for (const item of existing) {
              db.deleteLesson(item.id);
            }
            for (const bullet of parsedBullets) {
              db.upsertLessonDetailed(
                {
                  scope: normalizedScope,
                  title: bullet.title,
                  body: bullet.body,
                  keywords: bullet.keywords,
                  source: "user",
                  status: "active",
                  createdAt: bullet.createdAt,
                  updatedAt: nowIso,
                },
                nowIso,
              );
            }
          });
        });
        yield* syncLessonMarkdownMirrorRaw(normalizedScope);
        return {
          path: targetPath,
          scope: normalizedScope,
          redactedCount: sanitized.redactedCount,
        };
      }),
    );
  });

  const appendLesson = Effect.fn("personalStore.appendLesson")(function* (
    scope: string,
    content: string,
    reason?: string,
    options?: {
      readonly title?: string | undefined;
      readonly keywords?: ReadonlyArray<string> | undefined;
      readonly source?: PersonalLessonSource | undefined;
      readonly sourceThreadIds?: ReadonlyArray<string> | undefined;
    },
  ) {
    const normalizedScope = normalizeMemoryScope(scope);
    const result = yield* upsertLesson(
      {
        scope: normalizedScope,
        body: content,
        ...(options?.title !== undefined ? { title: options.title } : {}),
        ...(options?.keywords !== undefined ? { keywords: options.keywords } : {}),
        source: options?.source ?? "user",
        ...(options?.sourceThreadIds !== undefined
          ? { sourceThreadIds: options.sourceThreadIds }
          : {}),
      },
      reason ?? `append lesson (${normalizedScope})`,
    );
    return {
      path: result.path,
      scope: result.lesson.scope,
      redactedCount: result.redactedCount,
      lessonId: result.lesson.id,
      lesson: result.lesson,
    };
  });

  const readWorkingItemsRaw = Effect.fn("personalStore.readWorkingItemsRaw")(function* () {
    const tasks = yield* withTaskDb("readWorkingItems", (db) => db.listTasksInInsertionOrder());
    return tasks.map(personalTaskToWorkingItem);
  });

  const readWorkingItems = Effect.fn("personalStore.readWorkingItems")(function* () {
    yield* ensureInitialized();
    return yield* readWorkingItemsRaw();
  });

  const buildTasksFromWorkingItems = (
    items: ReadonlyArray<WorkingItem>,
    existingTasks: ReadonlyArray<PersonalTask>,
    nowIso: string,
  ): { readonly tasks: ReadonlyArray<PersonalTask>; readonly redactedCount: number } => {
    const existingById = new Map(existingTasks.map((task) => [task.id, task]));
    let redactedCount = 0;
    const nextTasks: Array<PersonalTask> = [];

    for (const item of items) {
      const sanitized = sanitizeWorkingItem(item);
      redactedCount += sanitized.redactedCount;
      const clean = sanitized.item;
      const existing = existingById.get(clean.id);

      const mappedStatus: PersonalTaskStatus =
        clean.status === "done"
          ? "done"
          : clean.status === "dismissed"
            ? "dismissed"
            : existing !== undefined && isTaskActive(existing.status)
              ? existing.status
              : "pending";

      const fallbackTriggerMode =
        clean.remindAt !== null || clean.priority === "high" ? "auto" : "on_chat";

      nextTasks.push({
        id: clean.id,
        source: existing?.source ?? "user",
        sourceRef: existing?.sourceRef ?? null,
        title: clean.summary,
        detail: existing?.detail ?? "",
        scope: normalizeMemoryScope(clean.scope),
        keywords: existing?.keywords ?? [],
        triggerMode: existing?.triggerMode ?? fallbackTriggerMode,
        actionKind: existing?.actionKind ?? "remind",
        priority: clean.priority,
        status: mappedStatus,
        reminded: clean.reminded,
        remindAt: clean.remindAt,
        expiresAt: clean.expiresAt,
        nextRunAt: clean.remindAt ?? existing?.nextRunAt ?? null,
        cooldownMinutes: existing?.cooldownMinutes ?? 0,
        runCount: existing?.runCount ?? 0,
        lastRunAt: existing?.lastRunAt ?? null,
        lastError: existing?.lastError ?? null,
        preparedBrief: existing?.preparedBrief ?? null,
        detailPath: existing?.detailPath ?? null,
        sourceThreadIds: dedupeStrings(clean.sourceThreadIds),
        analysisThreadId: existing?.analysisThreadId ?? null,
        inboxSource: existing?.inboxSource ?? null,
        inboxExternalId: existing?.inboxExternalId ?? null,
        inboxItemId: existing?.inboxItemId ?? null,
        deliveredInboxExternalId: existing?.deliveredInboxExternalId ?? null,
        createdAt: clean.createdAt || existing?.createdAt || nowIso,
        updatedAt: clean.updatedAt || nowIso,
      });
    }

    return { tasks: nextTasks, redactedCount };
  };

  const writeWorkingItemsRaw = Effect.fn("personalStore.writeWorkingItemsRaw")(function* (
    items: ReadonlyArray<WorkingItem>,
  ) {
    const nowIso = yield* nowIsoString();
    return yield* withTaskDb("writeWorkingItems", (db) => {
      const existing = db.listTasksInInsertionOrder();
      const converted = buildTasksFromWorkingItems(items, existing, nowIso);
      db.replaceAllTasks(converted.tasks);
      return {
        items: converted.tasks.map(personalTaskToWorkingItem),
        redactedCount: converted.redactedCount,
      };
    });
  });

  const writeWorkingItems = Effect.fn("personalStore.writeWorkingItems")(function* (
    items: ReadonlyArray<WorkingItem>,
    _reason = "update working items",
  ) {
    yield* ensureInitialized();
    return yield* writeWorkingItemsRaw(items);
  });

  const upsertWorkingItemInDb = Effect.fn("personalStore.upsertWorkingItemInDb")(function* (
    input: WorkingItemUpsertInput,
    defaultSource: "user" | "reflection",
  ) {
    const nowIso = yield* nowIsoString();
    const targetId = input.id?.trim();
    const normalizedRemindAt = normalizeOptionalTimestamp(input.remindAt);

    const existing =
      targetId !== undefined && targetId.length > 0
        ? yield* withTaskDb("getTaskForWorkingUpsert", (db) => db.getTask(targetId))
        : null;
    const resolvedId =
      targetId !== undefined && targetId.length > 0 ? targetId : yield* nextItemId();

    const mappedStatus: PersonalTaskStatus | undefined =
      input.status === undefined
        ? undefined
        : input.status === "done"
          ? "done"
          : input.status === "dismissed"
            ? "dismissed"
            : existing !== null && isTaskActive(existing.status)
              ? existing.status
              : "pending";

    const upsertPayload: PersonalTaskUpsertInput = {
      id: resolvedId,
      ...(existing === null ? { source: defaultSource, actionKind: "remind" as const } : {}),
      title: input.summary,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(mappedStatus !== undefined ? { status: mappedStatus } : {}),
      ...(input.reminded !== undefined ? { reminded: input.reminded } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(normalizedRemindAt !== undefined ? { remindAt: normalizedRemindAt } : {}),
      ...(normalizedRemindAt !== undefined && normalizedRemindAt !== null
        ? { triggerMode: "auto" as const, nextRunAt: normalizedRemindAt }
        : existing === null
          ? {
              triggerMode: input.priority === "high" ? ("auto" as const) : ("on_chat" as const),
            }
          : {}),
      ...(input.sourceThreadIds !== undefined ? { sourceThreadIds: input.sourceThreadIds } : {}),
    };

    return yield* withTaskDb("upsertWorkingItem", (db) => {
      const result = db.upsertTaskDetailed(upsertPayload, nowIso);
      return {
        item: personalTaskToWorkingItem(result.task),
        redactedCount: result.redactedCount,
      };
    });
  });

  const upsertWorkingItem = Effect.fn("personalStore.upsertWorkingItem")(function* (
    input: WorkingItemUpsertInput,
    _reason = "upsert working item",
  ) {
    yield* ensureInitialized();
    return yield* upsertWorkingItemInDb(input, "user");
  });

  const updateWorkingItemStatus = Effect.fn("personalStore.updateWorkingItemStatus")(function* (
    id: string,
    action: WorkingUpdateAction,
    _reason?: string,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    return yield* withTaskDb("updateWorkingItemStatus", (db) => {
      const existing = db.getTask(id);
      if (existing === null) {
        return null;
      }
      const updated =
        action === "reminded"
          ? db.updateTaskFields(id, { reminded: true }, nowIso)
          : action === "done"
            ? db.updateTaskStatus(id, "done", { nowIso, reminded: true })
            : db.updateTaskStatus(id, "dismissed", { nowIso, reminded: true });
      return updated === null ? null : personalTaskToWorkingItem(updated);
    });
  });

  const snoozeWorkingItem = Effect.fn("personalStore.snoozeWorkingItem")(function* (
    id: string,
    remindAt: string,
    _reason?: string,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    const normalizedRemindAt = normalizeOptionalTimestamp(remindAt) ?? null;

    return yield* withTaskDb("snoozeWorkingItem", (db) => {
      const updated = db.updateTaskStatus(id, "snoozed", {
        nowIso,
        remindAt: normalizedRemindAt,
        nextRunAt: normalizedRemindAt,
        reminded: false,
        deliveredInboxExternalId: null,
      });
      return updated === null ? null : personalTaskToWorkingItem(updated);
    });
  });

  const listDueReminders = Effect.fn("personalStore.listDueReminders")(function* (nowIso?: string) {
    const hasDb = yield* fs.exists(paths.tasksDbPath).pipe(Effect.orElseSucceed(() => false));
    if (!hasDb) {
      const workingRaw = yield* readTextFileIfExists(paths.workingPath, "readWorkingItems");
      if (workingRaw.trim().length === 0) {
        return [] as ReadonlyArray<WorkingItem>;
      }
      const items = parseWorkingMarkdown(workingRaw);
      if (items.length === 0) {
        return [] as ReadonlyArray<WorkingItem>;
      }
      const resolvedNowIso = nowIso ?? (yield* nowIsoString());
      const guardrails = yield* readTextFileIfExists(paths.guardrailsPath, "readGuardrails");
      return selectDueReminders(items, guardrails, resolvedNowIso);
    }

    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    const dueTasks = yield* withTaskDb("listDueBannerTasks", (db) =>
      db.listDueBannerTasks(resolvedNowIso),
    );
    if (dueTasks.length === 0) {
      return [] as ReadonlyArray<WorkingItem>;
    }
    const guardrails = yield* readTextFileIfExists(paths.guardrailsPath, "readGuardrails");
    const pauseRules = parseProactivePauseRules(guardrails, resolvedNowIso);
    if (pauseRules.pauseAll) {
      return [] as ReadonlyArray<WorkingItem>;
    }
    return dueTasks
      .filter((task) => !pauseRules.pausedScopes.has(normalizeMemoryScope(task.scope)))
      .map(personalTaskToWorkingItem);
  });

  const listTasks = Effect.fn("personalStore.listTasks")(function* (
    filter?: PersonalTaskListFilter,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("listTasks", (db) => db.listTasks(filter));
  });

  const getTask = Effect.fn("personalStore.getTask")(function* (id: string) {
    yield* ensureInitialized();
    return yield* withTaskDb("getTask", (db) => db.getTask(id));
  });

  const upsertTask = Effect.fn("personalStore.upsertTask")(function* (
    input: PersonalTaskUpsertInput,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    const providedId = input.id?.trim();
    const providedSourceRef = input.sourceRef?.trim();
    let idToUse = providedId && providedId.length > 0 ? providedId : undefined;
    if (idToUse === undefined) {
      const existingByRef =
        providedSourceRef && providedSourceRef.length > 0
          ? yield* withTaskDb("getTaskBySourceRef", (db) =>
              db.getTaskBySourceRef(providedSourceRef),
            )
          : null;
      if (existingByRef === null) {
        idToUse = yield* nextItemId();
      }
    }
    const normalizedInput: PersonalTaskUpsertInput =
      idToUse !== undefined ? { ...input, id: idToUse } : input;
    return yield* withTaskDb("upsertTask", (db) => db.upsertTask(normalizedInput, nowIso));
  });

  const updateTask = Effect.fn("personalStore.updateTask")(function* (
    id: string,
    patch: PersonalTaskPatchInput,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    return yield* withTaskDb("updateTask", (db) => db.updateTaskFields(id, patch, nowIso));
  });

  const getTaskBySourceRef = Effect.fn("personalStore.getTaskBySourceRef")(function* (
    sourceRef: string,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("getTaskBySourceRef", (db) => db.getTaskBySourceRef(sourceRef));
  });

  const getTaskByDeliveredInboxExternalId = Effect.fn(
    "personalStore.getTaskByDeliveredInboxExternalId",
  )(function* (externalId: string) {
    yield* ensureInitialized();
    return yield* withTaskDb("getTaskByDeliveredInboxExternalId", (db) =>
      db.getTaskByDeliveredInboxExternalId(externalId),
    );
  });

  const listDueAutoTasks = Effect.fn("personalStore.listDueAutoTasks")(function* (
    nowIso: string,
    limit?: number,
  ) {
    yield* ensureInitialized();
    return yield* withTaskDb("listDueAutoTasks", (db) => db.listDueAutoTasks(nowIso, limit));
  });

  const recordHeartbeatRun = Effect.fn("personalStore.recordHeartbeatRun")(function* (
    run: HeartbeatRunInput,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    const normalizedRun: HeartbeatRunInput = {
      ...run,
      ranAt: run.ranAt ?? nowIso,
    };
    return yield* withTaskDb("recordHeartbeatRun", (db) => db.recordHeartbeatRun(normalizedRun));
  });

  const getHeartbeatStats = Effect.fn("personalStore.getHeartbeatStats")(function* (
    nowIso?: string,
    recentLimit?: number,
  ) {
    yield* ensureInitialized();
    const resolvedNowIso = nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("getHeartbeatStats", (db) =>
      db.getHeartbeatStats(resolvedNowIso, recentLimit),
    );
  });

  const recordActivity = Effect.fn("personalStore.recordActivity")(function* (
    input: PersonalActivityInput,
  ) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    return yield* withTaskDb("recordActivity", (db) => db.recordActivity(input, nowIso));
  });

  const listActivities = Effect.fn("personalStore.listActivities")(function* (
    filter?: PersonalActivityListFilter,
  ) {
    yield* ensureInitialized();
    const nowIso = filter?.nowIso ?? (yield* nowIsoString());
    return yield* withTaskDb("listActivities", (db) => db.listActivities({ ...filter, nowIso }));
  });

  const readMemoryOverview = Effect.fn("personalStore.readMemoryOverview")(function* () {
    yield* ensureInitialized();
    const [guardrails, profile, state, lessonScopes, lessonItems] = yield* Effect.all(
      [
        readTextFileIfExists(paths.guardrailsPath, "readGuardrails"),
        readTextFileIfExists(paths.profilePath, "readProfile"),
        readStateRaw(),
        listLessonScopes(),
        withTaskDb("listOverviewLessons", (db) => db.listLessons()),
      ],
      { concurrency: "unbounded" },
    );

    const lessons = yield* Effect.forEach(
      lessonScopes,
      (scope) =>
        readTextFileIfExists(lessonFilePath(paths, scope, path), "readLesson").pipe(
          Effect.map((content) => ({ scope, content })),
        ),
      { concurrency: "unbounded" },
    );
    const sortedLessons = [...lessons].sort((a, b) => {
      if (a.scope === GLOBAL_MEMORY_SCOPE && b.scope !== GLOBAL_MEMORY_SCOPE) return -1;
      if (b.scope === GLOBAL_MEMORY_SCOPE && a.scope !== GLOBAL_MEMORY_SCOPE) return 1;
      return a.scope.localeCompare(b.scope);
    });

    return {
      guardrails,
      profile,
      lessons: sortedLessons,
      lessonItems,
      state,
    } satisfies PersonalMemoryOverview;
  });

  const getKv = Effect.fn("personalStore.getKv")(function* (key: string) {
    yield* ensureInitialized();
    return yield* withTaskDb("getKv", (db) => db.getKv(key));
  });

  const setKv = Effect.fn("personalStore.setKv")(function* (key: string, value: string) {
    yield* ensureInitialized();
    const nowIso = yield* nowIsoString();
    yield* withTaskDb("setKv", (db) => {
      db.setKv(key, value, nowIso);
    });
  });

  const writeTaskBriefFile = Effect.fn("personalStore.writeTaskBriefFile")(function* (
    taskId: string,
    markdownContent: string,
  ) {
    yield* ensureInitialized();
    const safeId =
      taskId
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "brief";
    const filePath = path.join(paths.briefsDir, `${safeId}.md`);
    yield* writeSanitizedFile(filePath, markdownContent, "writeTaskBriefFile");
    return filePath;
  });

  const readStateRaw = Effect.fn("personalStore.readStateRaw")(function* () {
    const raw = yield* readTextFileIfExists(paths.statePath, "readState");
    if (raw.trim().length === 0) {
      return DEFAULT_PERSONAL_STATE;
    }
    return yield* decodePersonalStateJson(raw).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Personal memory state.json is invalid; falling back to defaults.", {
          statePath: paths.statePath,
          cause,
        }).pipe(Effect.as(DEFAULT_PERSONAL_STATE)),
      ),
    );
  });

  const readState = Effect.fn("personalStore.readState")(function* () {
    yield* ensureInitialized();
    return yield* readStateRaw();
  });

  const updateState = Effect.fn("personalStore.updateState")(function* (
    updater: (current: PersonalState) => PersonalState,
    _reason = "update state",
  ) {
    yield* ensureInitialized();
    const current = yield* readStateRaw();
    const nextRaw = updater(current);
    const next: PersonalState = {
      ...nextRaw,
      version: 1,
      optOutThreadIds: dedupeStrings(nextRaw.optOutThreadIds),
    };
    yield* writeStateFileRaw(next);
    return next;
  });

  const setThreadOptOut = Effect.fn("personalStore.setThreadOptOut")(function* (
    threadId: string,
    optOut: boolean,
    reason?: string,
  ) {
    const trimmedThreadId = threadId.trim();
    return yield* updateState(
      (current) => {
        const nextIds = optOut
          ? dedupeStrings([...current.optOutThreadIds, trimmedThreadId])
          : current.optOutThreadIds.filter((id) => id !== trimmedThreadId);
        return {
          ...current,
          optOutThreadIds: nextIds,
        };
      },
      reason ?? `${optOut ? "enable" : "disable"} thread privacy (${trimmedThreadId})`,
    );
  });

  const searchMemory = Effect.fn("personalStore.searchMemory")(function* (
    input: MemorySearchInput,
  ) {
    yield* ensureInitialized();
    const queryTrimmed = input.query.trim();
    if (queryTrimmed.length === 0) {
      return [] as ReadonlyArray<MemorySearchMatch>;
    }
    const queryLower = queryTrimmed.toLowerCase();
    const tokens = tokenizeQuery(queryTrimmed);
    const limit = Math.max(1, Math.floor(input.limit ?? DEFAULT_SEARCH_LIMIT));
    const rawScopeFilter = input.scope?.trim() ?? "";
    const filterScope =
      rawScopeFilter.length === 0 || rawScopeFilter === "*" || rawScopeFilter === "all"
        ? null
        : rawScopeFilter.toLowerCase() === GLOBAL_MEMORY_SCOPE
          ? GLOBAL_MEMORY_SCOPE
          : toProjectSlug(rawScopeFilter);

    const matches: Array<MemorySearchMatch> = [];

    const scanDocument = (
      source: string,
      docScope: string,
      content: string,
      sourceBoost: number,
    ) => {
      if (filterScope !== null && docScope !== GLOBAL_MEMORY_SCOPE && docScope !== filterScope) {
        return;
      }
      const scopeBoost =
        filterScope !== null && docScope === filterScope && filterScope !== GLOBAL_MEMORY_SCOPE
          ? 2
          : 0;
      const lines = content.replace(/\r\n/g, "\n").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        const score = scoreLine(line, queryTrimmed, queryLower, tokens, sourceBoost, scopeBoost);
        if (score > 0) {
          matches.push({
            source,
            scope: docScope,
            line: i + 1,
            snippet: truncateSnippet(line),
            score,
          });
        }
      }
    };

    const [guardrails, profile, tasks, lessonItems] = yield* Effect.all(
      [
        readTextFileIfExists(paths.guardrailsPath, "readGuardrails"),
        readTextFileIfExists(paths.profilePath, "readProfile"),
        withTaskDb("searchTasks", (db) => db.listTasksInInsertionOrder()),
        withTaskDb("searchLessons", (db) => db.listLessons()),
      ],
      { concurrency: "unbounded" },
    );

    scanDocument("guardrails.md", GLOBAL_MEMORY_SCOPE, guardrails, 1.5);
    scanDocument("profile.md", GLOBAL_MEMORY_SCOPE, profile, 1.0);

    // Scan personal_tasks with per-task scope awareness across title, detail, preparedBrief, keywords.
    for (let i = 0; i < tasks.length; i += 1) {
      const task = tasks[i]!;
      const taskScope = normalizeMemoryScope(task.scope);
      if (filterScope !== null && taskScope !== GLOBAL_MEMORY_SCOPE && taskScope !== filterScope) {
        continue;
      }
      const scopeBoost =
        filterScope !== null && taskScope === filterScope && filterScope !== GLOBAL_MEMORY_SCOPE
          ? 2
          : 0;
      const parts = [
        task.title,
        task.detail,
        task.preparedBrief ?? "",
        task.keywords.length > 0 ? task.keywords.join(" ") : "",
      ].filter((part) => part.trim().length > 0);
      const combined = parts.join(" | ");
      const score = scoreLine(combined, queryTrimmed, queryLower, tokens, 1.2, scopeBoost);
      if (score > 0) {
        const snippetParts = [
          `[${task.status}] ${task.title}`,
          ...(task.preparedBrief !== null && task.preparedBrief.trim().length > 0
            ? [task.preparedBrief.trim()]
            : task.detail.trim().length > 0
              ? [task.detail.trim()]
              : []),
        ];
        matches.push({
          source: "personal_tasks",
          scope: taskScope,
          line: i + 1,
          snippet: truncateSnippet(snippetParts.join(": ")),
          score,
        });
      }
    }

    // Query structured personal_lessons directly (active ranked above archived; archived still searchable).
    const perScopeIndex = new Map<string, number>();
    for (const lesson of lessonItems) {
      const lessonScope = normalizeMemoryScope(lesson.scope);
      if (
        filterScope !== null &&
        lessonScope !== GLOBAL_MEMORY_SCOPE &&
        lessonScope !== filterScope
      ) {
        continue;
      }
      const lineIdx = (perScopeIndex.get(lessonScope) ?? 0) + 1;
      perScopeIndex.set(lessonScope, lineIdx);

      const scopeBoost =
        filterScope !== null && lessonScope === filterScope && filterScope !== GLOBAL_MEMORY_SCOPE
          ? 2
          : 0;
      const isArchived = lesson.status === "archived";
      const sourceBoost = isArchived
        ? lessonScope === GLOBAL_MEMORY_SCOPE
          ? 0.1
          : 0.2
        : lessonScope === GLOBAL_MEMORY_SCOPE
          ? 1.6
          : 2.3;
      const combined = [
        lesson.title,
        lesson.body,
        lesson.keywords.length > 0 ? lesson.keywords.join(" ") : "",
      ]
        .filter((part) => part.trim().length > 0)
        .join(" | ");
      const rawScore = scoreLine(
        combined,
        queryTrimmed,
        queryLower,
        tokens,
        sourceBoost,
        scopeBoost,
      );
      if (rawScore > 0) {
        // Ensure active lessons always rank above archived lessons with comparable text matches.
        const adjustedScore = isArchived ? Math.max(0.1, rawScore * 0.5) : rawScore + 3;
        const snippetBody =
          lesson.title && lesson.body && lesson.title !== lesson.body
            ? `${lesson.title}: ${lesson.body}`
            : lesson.body || lesson.title;
        const snippet = isArchived ? `[archived] ${snippetBody}` : snippetBody;
        matches.push({
          source: `lessons/${lessonScope}.md`,
          scope: lessonScope,
          line: lineIdx,
          snippet: truncateSnippet(snippet),
          score: adjustedScore,
        });
      }
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const sourceCmp = a.source.localeCompare(b.source);
      if (sourceCmp !== 0) return sourceCmp;
      return a.line - b.line;
    });

    return matches.slice(0, limit);
  });

  const addNote = Effect.fn("personalStore.addNote")(function* (input: AddNoteInput) {
    const normalizedScope = normalizeMemoryScope(input.scope);

    switch (input.target) {
      case "guardrails": {
        const result = yield* appendGuardrail(input.content, "add guardrail note");
        return {
          target: "guardrails",
          path: paths.guardrailsPath,
          scope: GLOBAL_MEMORY_SCOPE,
          redactedCount: result.redactedCount,
        } satisfies AddNoteResult;
      }
      case "profile": {
        const result = yield* withGitSnapshot(
          "add profile note",
          Effect.gen(function* () {
            const sanitized = sanitizePersonalText(input.content);
            const bullet = formatBulletNote(sanitized.text);
            if (bullet.length === 0) {
              return { redactedCount: sanitized.redactedCount };
            }
            const current = yield* readTextFileIfExists(paths.profilePath, "readProfile");
            const next = appendSectionContent(current, bullet);
            yield* writeSanitizedFile(paths.profilePath, next, "addProfileNote");
            return { redactedCount: sanitized.redactedCount };
          }),
        );
        return {
          target: "profile",
          path: paths.profilePath,
          scope: GLOBAL_MEMORY_SCOPE,
          redactedCount: result.redactedCount,
        } satisfies AddNoteResult;
      }
      case "lesson": {
        const result = yield* appendLesson(normalizedScope, input.content, "add lesson note", {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
          source: input.source ?? "user",
          ...(input.sourceThreadId !== undefined && input.sourceThreadId !== null
            ? { sourceThreadIds: [input.sourceThreadId] }
            : {}),
        });
        return {
          target: "lesson",
          path: result.path,
          scope: result.scope,
          redactedCount: result.redactedCount,
          lessonId: result.lessonId,
        } satisfies AddNoteResult;
      }
      case "working": {
        const result = yield* upsertWorkingItem(
          {
            summary: input.content,
            scope: normalizedScope,
            ...(input.priority === undefined ? {} : { priority: input.priority }),
            ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
            ...(input.remindAt === undefined ? {} : { remindAt: input.remindAt }),
            ...(input.sourceThreadId !== undefined && input.sourceThreadId !== null
              ? { sourceThreadIds: [input.sourceThreadId] }
              : {}),
          },
          "add working note",
        );
        return {
          target: "working",
          path: paths.tasksDbPath,
          scope: result.item.scope,
          redactedCount: result.redactedCount,
          workingItem: result.item,
        } satisfies AddNoteResult;
      }
    }
  });

  const readSnapshotForReflection = Effect.fn("personalStore.readSnapshotForReflection")(
    function* () {
      yield* ensureInitialized();
      const [guardrails, profile, workingItems, state, lessonScopes, lessonItems] =
        yield* Effect.all(
          [
            readTextFileIfExists(paths.guardrailsPath, "readGuardrails"),
            readTextFileIfExists(paths.profilePath, "readProfile"),
            readWorkingItemsRaw(),
            readStateRaw(),
            listLessonScopes(),
            withTaskDb("listReflectionLessons", (db) => db.listLessons()),
          ],
          { concurrency: "unbounded" },
        );

      const lessonEntries = yield* Effect.forEach(
        lessonScopes,
        (scope) =>
          readTextFileIfExists(lessonFilePath(paths, scope, path), "readLesson").pipe(
            Effect.map((content) => [scope, content] as const),
          ),
        { concurrency: "unbounded" },
      );

      const lessons = Object.fromEntries(lessonEntries);
      const lessonHashes = Object.fromEntries(
        lessonEntries.map(([scope, content]) => [scope, sha256Text(content)] as const),
      );

      return {
        guardrails,
        profile,
        workingItems,
        lessons,
        lessonItems,
        state,
        contentHashes: {
          profile: sha256Text(profile),
          guardrails: sha256Text(guardrails),
          lessons: lessonHashes,
        },
      } satisfies ReflectionSnapshot;
    },
  );

  const applyReflectionUpdates = Effect.fn("personalStore.applyReflectionUpdates")(function* (
    input: ReflectionUpdatesInput,
  ) {
    yield* ensureInitialized();
    const currentState = yield* readStateRaw();

    // TOCTOU privacy check: abort persistence if any reflected thread was opted out mid-flight.
    if (input.reflectedThreadIds !== undefined && input.reflectedThreadIds.length > 0) {
      const optOutSet = new Set(currentState.optOutThreadIds);
      const optedOutNow = input.reflectedThreadIds.filter((threadId) => optOutSet.has(threadId));
      if (optedOutNow.length > 0) {
        yield* Effect.logWarning(
          "Skipping personal reflection persistence because reflected thread(s) were opted out during reflection.",
          { optedOutThreadIds: optedOutNow },
        );
        return {
          updatedFiles: [],
          redactedCount: 0,
          state: currentState,
          lessonCounts: { added: 0, updated: 0, archived: 0 },
        } satisfies ReflectionUpdatesResult;
      }
    }

    const plannedWrites = new Map<
      string,
      { readonly filePath: string; readonly content: string; readonly operation: string }
    >();
    let redactedCount = 0;
    let profileConflictSkipped = false;
    let guardrailsConflictSkipped = false;
    let workingConflictSkipped = false;

    if (input.expectedBaseHashes?.profile !== undefined) {
      const currentProfile = yield* readTextFileIfExists(paths.profilePath, "readProfile");
      const currentHash = sha256Text(currentProfile);
      if (currentHash !== input.expectedBaseHashes.profile) {
        profileConflictSkipped = true;
        if (input.profile !== undefined) {
          yield* Effect.logWarning(
            "Skipping profile replacement due to concurrent modification during reflection.",
            {
              expectedHash: input.expectedBaseHashes.profile,
              currentHash,
            },
          );
        }
      }
    }

    if (input.profile !== undefined && !profileConflictSkipped) {
      plannedWrites.set(paths.profilePath, {
        filePath: paths.profilePath,
        content: input.profile,
        operation: "reflectionWriteProfile",
      });
    }

    const currentGuardrailsForApply =
      input.expectedBaseHashes?.guardrails !== undefined ||
      input.guardrailsCustomReplace !== undefined ||
      input.pruneExpiredNowIso !== undefined
        ? yield* readTextFileIfExists(paths.guardrailsPath, "readGuardrails")
        : undefined;

    if (
      input.expectedBaseHashes?.guardrails !== undefined &&
      currentGuardrailsForApply !== undefined
    ) {
      const currentHash = sha256Text(currentGuardrailsForApply);
      if (currentHash !== input.expectedBaseHashes.guardrails) {
        guardrailsConflictSkipped = true;
        if (input.guardrailsCustomReplace !== undefined) {
          yield* Effect.logWarning(
            "Skipping guardrails custom section replacement due to concurrent modification during reflection.",
            {
              expectedHash: input.expectedBaseHashes.guardrails,
              currentHash,
            },
          );
        }
      }
    }

    if (input.expectedBaseHashes?.workingSignature !== undefined) {
      const currentWorking = yield* readWorkingItemsRaw();
      const currentWorkingSig = computeLayer1CompactionHashes({
        profile: "",
        guardrails: "",
        workingItems: currentWorking,
      }).workingSignatureHash;
      if (currentWorkingSig !== input.expectedBaseHashes.workingSignature) {
        workingConflictSkipped = true;
      }
    }

    if (input.guardrailsCustomReplace !== undefined && currentGuardrailsForApply !== undefined) {
      // Atomic cross-section guard: if profile replacement was skipped due to concurrent edit,
      // skip custom guardrails replacement too so rules migrated to profile are never lost.
      if (input.profile !== undefined && profileConflictSkipped) {
        guardrailsConflictSkipped = true;
        yield* Effect.logWarning(
          "Skipping guardrails custom replacement because paired profile replacement conflicted.",
        );
      } else if (!guardrailsConflictSkipped) {
        const sanitizedCustom = sanitizePersonalText(input.guardrailsCustomReplace);
        redactedCount += sanitizedCustom.redactedCount;
        const split = splitGuardrailsMarkdown(currentGuardrailsForApply);
        const nextGuardrails = composeGuardrailsMarkdown(
          split.protectedPrefix,
          sanitizedCustom.text,
          {
            previousCustomSection: split.customSection,
            ...(input.pruneExpiredNowIso !== undefined ? { nowIso: input.pruneExpiredNowIso } : {}),
          },
        );
        if (nextGuardrails !== currentGuardrailsForApply) {
          plannedWrites.set(paths.guardrailsPath, {
            filePath: paths.guardrailsPath,
            content: nextGuardrails,
            operation: "reflectionReplaceGuardrailsCustom",
          });
        }
      }
    } else if (input.pruneExpiredNowIso !== undefined && currentGuardrailsForApply !== undefined) {
      const prunedPause = pruneExpiredPauseLines(
        currentGuardrailsForApply,
        input.pruneExpiredNowIso,
      );
      if (prunedPause.changed) {
        plannedWrites.set(paths.guardrailsPath, {
          filePath: paths.guardrailsPath,
          content: prunedPause.markdown,
          operation: "reflectionPruneExpiredPauses",
        });
      }
    }

    if (input.guardrailsAppend !== undefined && input.guardrailsAppend.length > 0) {
      let current =
        plannedWrites.get(paths.guardrailsPath)?.content ??
        (yield* readTextFileIfExists(paths.guardrailsPath, "readGuardrails"));
      let changed = false;
      for (const rule of input.guardrailsAppend) {
        const sanitized = sanitizePersonalText(rule);
        redactedCount += sanitized.redactedCount;
        const bullet = formatBulletNote(sanitized.text);
        if (bullet.length > 0 && !current.includes(bullet)) {
          current = appendSectionContent(current, bullet);
          changed = true;
        }
      }
      if (changed) {
        plannedWrites.set(paths.guardrailsPath, {
          filePath: paths.guardrailsPath,
          content: current,
          operation: "reflectionAppendGuardrails",
        });
      }
    }

    const touchedLessonScopes = new Set<string>();
    let lessonsAdded = 0;
    let lessonsUpdated = 0;
    let lessonsArchived = 0;
    const hasLessonMutations =
      (input.lessonsReplace !== undefined && Object.keys(input.lessonsReplace).length > 0) ||
      (input.lessonsAppend !== undefined && Object.keys(input.lessonsAppend).length > 0) ||
      (input.lessonAdds !== undefined && input.lessonAdds.length > 0) ||
      (input.lessonUpdates !== undefined && input.lessonUpdates.length > 0) ||
      (input.lessonArchives !== undefined && input.lessonArchives.length > 0);

    if (hasLessonMutations) {
      const lessonNowIso = input.pruneExpiredNowIso ?? (yield* nowIsoString());
      const reflectedThreadIds = input.reflectedThreadIds ?? [];

      if (input.lessonsReplace !== undefined) {
        const hasExpectedLessons = input.expectedBaseHashes?.lessons !== undefined;
        for (const [scope, content] of Object.entries(input.lessonsReplace)) {
          const normalizedScope = normalizeMemoryScope(scope);
          const targetPath = lessonFilePath(paths, normalizedScope, path);
          if (hasExpectedLessons) {
            const currentLesson = yield* readTextFileIfExists(targetPath, "readLesson");
            const expectedHash =
              input.expectedBaseHashes?.lessons?.[normalizedScope] ??
              input.expectedBaseHashes?.lessons?.[scope];
            const currentHash = sha256Text(currentLesson);
            const conflict =
              expectedHash !== undefined ? currentHash !== expectedHash : currentLesson.length > 0;
            if (conflict) {
              yield* Effect.logWarning(
                "Skipping lesson replacement due to concurrent modification during reflection.",
                {
                  scope: normalizedScope,
                  expectedHash: expectedHash ?? null,
                  currentHash,
                },
              );
              continue;
            }
          }
          const sanitized = sanitizePersonalText(content);
          redactedCount += sanitized.redactedCount;
          const parsedBullets = parseLessonMarkdownBullets(sanitized.text, lessonNowIso);
          const replaceCounts = yield* withTaskDb("reflectionReplaceLessons", (db) => {
            let added = 0;
            let updated = 0;
            db.runInTransaction(() => {
              const existing = db.listLessons({ scope: normalizedScope, status: "active" });
              for (const item of existing) {
                db.deleteLesson(item.id);
              }
              for (const bullet of parsedBullets) {
                const res = db.upsertLessonDetailed(
                  {
                    scope: normalizedScope,
                    title: bullet.title,
                    body: bullet.body,
                    keywords: bullet.keywords,
                    source: "reflection",
                    status: "active",
                    sourceThreadIds: reflectedThreadIds,
                    createdAt: bullet.createdAt,
                    updatedAt: lessonNowIso,
                  },
                  lessonNowIso,
                );
                if (res.created) {
                  added += 1;
                } else {
                  updated += 1;
                }
              }
            });
            return { added, updated };
          });
          lessonsAdded += replaceCounts.added;
          lessonsUpdated += replaceCounts.updated;
          touchedLessonScopes.add(normalizedScope);
        }
      }

      if (input.lessonsAppend !== undefined) {
        for (const [scope, notes] of Object.entries(input.lessonsAppend)) {
          if (notes.length === 0) {
            continue;
          }
          const normalizedScope = normalizeMemoryScope(scope);
          for (const note of notes) {
            const result = yield* withTaskDb("reflectionAppendLesson", (db) =>
              db.upsertLessonDetailed(
                {
                  scope: normalizedScope,
                  body: note,
                  source: "reflection",
                  sourceThreadIds: reflectedThreadIds,
                },
                lessonNowIso,
              ),
            );
            redactedCount += result.redactedCount;
            if (result.created) {
              lessonsAdded += 1;
            } else {
              lessonsUpdated += 1;
            }
            touchedLessonScopes.add(result.lesson.scope);
          }
        }
      }

      if (input.lessonAdds !== undefined && input.lessonAdds.length > 0) {
        for (const addItem of input.lessonAdds) {
          const normalizedScope = normalizeMemoryScope(addItem.scope);
          const result = yield* withTaskDb("reflectionAddLesson", (db) =>
            db.upsertLessonDetailed(
              {
                scope: normalizedScope,
                ...(addItem.title !== undefined ? { title: addItem.title } : {}),
                body: addItem.body,
                ...(addItem.keywords !== undefined ? { keywords: addItem.keywords } : {}),
                source: "reflection",
                sourceThreadIds: reflectedThreadIds,
              },
              lessonNowIso,
            ),
          );
          redactedCount += result.redactedCount;
          if (result.created) {
            lessonsAdded += 1;
          } else {
            lessonsUpdated += 1;
          }
          touchedLessonScopes.add(result.lesson.scope);
        }
      }

      if (input.lessonUpdates !== undefined && input.lessonUpdates.length > 0) {
        for (const updateItem of input.lessonUpdates) {
          const updated = yield* withTaskDb("reflectionUpdateLesson", (db) => {
            const existing = db.getLesson(updateItem.id);
            if (existing === null) {
              return null;
            }
            return db.updateLessonDetailed(
              updateItem.id,
              {
                ...(updateItem.title !== undefined ? { title: updateItem.title } : {}),
                ...(updateItem.body !== undefined ? { body: updateItem.body } : {}),
                ...(updateItem.keywords !== undefined ? { keywords: updateItem.keywords } : {}),
                ...(updateItem.scope !== undefined ? { scope: updateItem.scope } : {}),
                ...(reflectedThreadIds.length > 0 ? { sourceThreadIds: reflectedThreadIds } : {}),
              },
              lessonNowIso,
            );
          });
          if (updated === null) {
            yield* Effect.logWarning(
              "Skipping reflection lesson_update because lesson ID was not found.",
              { lessonId: updateItem.id },
            );
            continue;
          }
          redactedCount += updated.redactedCount;
          lessonsUpdated += 1;
          touchedLessonScopes.add(updated.previousScope);
          touchedLessonScopes.add(updated.lesson.scope);
        }
      }

      if (input.lessonArchives !== undefined && input.lessonArchives.length > 0) {
        for (const archiveItem of input.lessonArchives) {
          const archived = yield* withTaskDb("reflectionArchiveLesson", (db) => {
            const existing = db.getLesson(archiveItem.id);
            if (existing === null) {
              return null;
            }
            if (existing.status === "archived") {
              return { lesson: existing, changed: false };
            }
            const res = db.updateLessonDetailed(
              archiveItem.id,
              { status: "archived" },
              lessonNowIso,
            );
            return res === null ? null : { lesson: res.lesson, changed: true };
          });
          if (archived === null) {
            yield* Effect.logWarning(
              "Skipping reflection lesson_archive because lesson ID was not found.",
              { lessonId: archiveItem.id },
            );
            continue;
          }
          if (archived.changed) {
            lessonsArchived += 1;
            touchedLessonScopes.add(archived.lesson.scope);
          }
        }
      }
    }

    const hasWorkingReplace = input.workingItemsReplace !== undefined;
    const hasPrune = input.pruneExpiredNowIso !== undefined;
    const hasClosures = input.workingClosures !== undefined && input.workingClosures.length > 0;
    const hasUpserts =
      input.workingItemsUpsert !== undefined && input.workingItemsUpsert.length > 0;

    const updatedFiles = new Set<string>();
    if (touchedLessonScopes.size > 0) {
      updatedFiles.add(paths.tasksDbPath);
    }

    if (hasWorkingReplace || hasPrune || hasClosures || hasUpserts) {
      const nowIso = input.pruneExpiredNowIso ?? (yield* nowIsoString());
      let tasksChanged = false;

      if (hasWorkingReplace || hasClosures || hasPrune) {
        const existingTasks = yield* withTaskDb("listTasksForReflection", (db) =>
          db.listTasksInInsertionOrder(),
        );
        let nextTasks: ReadonlyArray<PersonalTask>;
        if (hasWorkingReplace) {
          const converted = buildTasksFromWorkingItems(
            input.workingItemsReplace!,
            existingTasks,
            nowIso,
          );
          nextTasks = converted.tasks;
          redactedCount += converted.redactedCount;
          tasksChanged = true;
        } else {
          nextTasks = existingTasks;
        }

        if (hasClosures) {
          const closed = applyTaskClosures(nextTasks, input.workingClosures!, nowIso);
          if (closed.changed) {
            nextTasks = closed.tasks;
            tasksChanged = true;
          }
        }

        if (hasPrune) {
          const pruned = pruneExpiredTasks(nextTasks, input.pruneExpiredNowIso!);
          if (pruned.changed) {
            nextTasks = pruned.tasks;
            tasksChanged = true;
          }
        }

        if (tasksChanged) {
          yield* withTaskDb("replaceTasksForReflection", (db) => {
            db.replaceAllTasks(nextTasks);
          });
        }
      }

      if (hasUpserts) {
        for (const upsert of input.workingItemsUpsert!) {
          const result = yield* upsertWorkingItemInDb(upsert, "reflection");
          redactedCount += result.redactedCount;
          tasksChanged = true;
        }
      }

      if (tasksChanged) {
        updatedFiles.add(paths.tasksDbPath);
      }
    }

    // Only create git snapshots when Markdown memory files (or lesson mirrors) actually change.
    if (plannedWrites.size > 0 || touchedLessonScopes.size > 0) {
      yield* commitAllIfDirty("user: manual edit");
      for (const write of plannedWrites.values()) {
        const written = yield* writeSanitizedFile(write.filePath, write.content, write.operation);
        redactedCount += written.redactedCount;
        updatedFiles.add(write.filePath);
      }
      for (const scope of touchedLessonScopes) {
        const mirror = yield* syncLessonMarkdownMirrorRaw(scope);
        updatedFiles.add(mirror.path);
      }
      yield* commitAllIfDirty(
        `personal: ${sanitizeCommitReason(input.reason ?? "reflection update")}`,
      );
    }

    let state = currentState;
    const hasWatermarkRefresh =
      input.refreshLayer1Watermarks === true ||
      (typeof input.refreshLayer1Watermarks === "object" &&
        input.refreshLayer1Watermarks !== null &&
        (input.refreshLayer1Watermarks.profile === true ||
          input.refreshLayer1Watermarks.guardrails === true ||
          input.refreshLayer1Watermarks.working === true));
    if (input.statePatch !== undefined || hasWatermarkRefresh) {
      const patch = input.statePatch ?? {};
      let nextWatermarks =
        patch.compactionWatermarks !== undefined || state.compactionWatermarks !== undefined
          ? {
              ...state.compactionWatermarks,
              ...patch.compactionWatermarks,
              ...(patch.compactionWatermarks?.lessonScopes !== undefined ||
              state.compactionWatermarks?.lessonScopes !== undefined
                ? {
                    lessonScopes: {
                      ...state.compactionWatermarks?.lessonScopes,
                      ...patch.compactionWatermarks?.lessonScopes,
                    },
                  }
                : {}),
            }
          : undefined;

      if (hasWatermarkRefresh) {
        const refreshRegions =
          input.refreshLayer1Watermarks === true
            ? { profile: true, guardrails: true, working: true }
            : {
                profile: input.refreshLayer1Watermarks?.profile === true,
                guardrails: input.refreshLayer1Watermarks?.guardrails === true,
                working: input.refreshLayer1Watermarks?.working === true,
              };
        const [finalProfile, finalGuardrails, finalWorkingItems] = yield* Effect.all(
          [
            readTextFileIfExists(paths.profilePath, "readProfileForWatermark"),
            readTextFileIfExists(paths.guardrailsPath, "readGuardrailsForWatermark"),
            readWorkingItemsRaw(),
          ],
          { concurrency: "unbounded" },
        );
        const layer1Hashes = computeLayer1CompactionHashes({
          profile: finalProfile,
          guardrails: finalGuardrails,
          workingItems: finalWorkingItems,
        });
        nextWatermarks = {
          ...nextWatermarks,
          ...(refreshRegions.profile && !profileConflictSkipped
            ? { profileHash: layer1Hashes.profileHash }
            : {}),
          ...(refreshRegions.guardrails && !guardrailsConflictSkipped
            ? { guardrailsCustomHash: layer1Hashes.guardrailsCustomHash }
            : {}),
          ...(refreshRegions.working && !workingConflictSkipped
            ? { workingSignatureHash: layer1Hashes.workingSignatureHash }
            : {}),
        };
      }

      const nextState: PersonalState = {
        version: 1,
        ...(patch.reflectionModelSelection !== undefined
          ? { reflectionModelSelection: patch.reflectionModelSelection }
          : state.reflectionModelSelection !== undefined
            ? { reflectionModelSelection: state.reflectionModelSelection }
            : {}),
        threadCursors:
          patch.threadCursors !== undefined
            ? { ...state.threadCursors, ...patch.threadCursors }
            : state.threadCursors,
        optOutThreadIds:
          patch.optOutThreadIds !== undefined
            ? dedupeStrings(patch.optOutThreadIds)
            : state.optOutThreadIds,
        lastIncrementalAt:
          patch.lastIncrementalAt !== undefined ? patch.lastIncrementalAt : state.lastIncrementalAt,
        lastDailyCompactAt:
          patch.lastDailyCompactAt !== undefined
            ? patch.lastDailyCompactAt
            : state.lastDailyCompactAt,
        ...(nextWatermarks !== undefined ? { compactionWatermarks: nextWatermarks } : {}),
      };
      yield* writeStateFileRaw(nextState);
      state = nextState;
      updatedFiles.add(paths.statePath);
    }

    return {
      updatedFiles: [...updatedFiles],
      redactedCount,
      state,
      lessonCounts: {
        added: lessonsAdded,
        updated: lessonsUpdated,
        archived: lessonsArchived,
      },
    } satisfies ReflectionUpdatesResult;
  });

  const close = () => {
    if (taskDb !== null) {
      taskDb.close();
      taskDb = null;
    }
  };

  return {
    paths,
    ensureInitialized,
    readGuardrails,
    readProfile,
    writeProfile,
    appendGuardrail,
    listLessonScopes,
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
    recordFeedback,
    listFeedback,
    getFeedbackStats,
    pruneFeedback,
    archiveStaleZeroHitLessons,
    readLesson,
    appendLesson,
    writeLesson,
    readWorkingItems,
    writeWorkingItems,
    upsertWorkingItem,
    updateWorkingItemStatus,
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
    readState,
    updateState,
    setThreadOptOut,
    searchMemory,
    addNote,
    readSnapshotForReflection,
    applyReflectionUpdates,
    close,
  };
}
