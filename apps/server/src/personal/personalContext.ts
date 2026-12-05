import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { GLOBAL_MEMORY_SCOPE, normalizeMemoryScope, toProjectSlug } from "./personalPaths.ts";
import type {
  PersonalContextBuildInput,
  PersonalLesson,
  PersonalTask,
  WorkingItem,
  WorkingPriority,
} from "./personalTypes.ts";

export const DEFAULT_PERSONAL_CONTEXT_MAX_BYTES = 5600;
export const DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES = 2400;
const MAX_ACTIVE_WORKING_ITEMS = 2;
const MAX_RELEVANT_PERSONAL_TASKS = 3;
const MAX_PREPARED_BRIEF_INLINE_CHARS = 220;
const MAX_LESSON_INDEX_ITEMS = 7;
const MAX_PROJECT_LESSON_INDEX_ITEMS = 4;
const MAX_RELEVANT_LESSONS_WITH_PROMPT = 4;
const MAX_RELEVANT_LESSONS_WITHOUT_PROMPT = 3;
const MAX_LESSON_CUE_CHARS = 56;
const MAX_LESSON_INJECT_BODY_CHARS = 180;
const MIN_LESSONS_BUDGET_BYTES = 900;
const MAX_PROJECT_META_BYTES = 200;

const PRIORITY_RANK: Readonly<Record<WorkingPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

const PAUSE_DIRECTIVE_PATTERN =
  /^(?:[-*+]\s+|\d+\.\s+)?Pause:\s*([a-zA-Z0-9_*.-]+)(?:\s+until\s+(\d{4}-\d{2}-\d{2}))?(?:\s*(?:\([^)]*\)|$))/i;

const LESSON_BULLET_PATTERN = /^(?:[-*+]\s+|\d+\.\s+)(.+)$/;

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

const BACKTICK_FENCE_OPEN_RE = /^(?:[ \t]*(?:[-*+]\s+|\d+[.)]\s+)?)?(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_RE = /^(?:[ \t]*(?:[-*+]\s+|\d+[.)]\s+)?)?(~{3,}).*$/;

function updateFenceState(line: string, current: FenceState | null): FenceState | null {
  if (current === null) {
    const backtick = BACKTICK_FENCE_OPEN_RE.exec(line);
    if (backtick?.[1]) {
      return { char: "`", length: backtick[1].length };
    }
    const tilde = TILDE_FENCE_OPEN_RE.exec(line);
    if (tilde?.[1]) {
      return { char: "~", length: tilde[1].length };
    }
    return null;
  }
  const trimmed = line.trim();
  if (
    trimmed.length >= current.length &&
    trimmed.split("").every((character) => character === current.char)
  ) {
    return null;
  }
  return current;
}

const PROTOCOL_SECTION = `[发言协议]
默认直接回答正事、零闲聊、不复述已知偏好。若用户请求明显偏离下方【当前重心】、撞上明确暂缓/不做项、或触发【取舍原则】中的已知反例，先用 1~2 句直接提问或质疑确认（讲清依据，不当杠精），确认后再推进。下方待跟进事项中：[已预分析] 且与当前话题相关时可直接共享结论（必要时提示详报路径）；[按需分析: 可调 personal_task_trigger] 可在不阻塞主回复前提下触发后台只读分析；[待跟进] 仅在高度相关且未提醒时末尾用 1~2 行 P.S. 带过并立刻调 personal_working_update 标记 reminded；必达提醒（high 优先级或带 remindAt 的定时提醒）由界面提醒横幅持久展示，不通过 P.S. 播报。相关经验已按话题召回并附 ID，发现过时或有误时可调 personal_lesson_update 修订/归档，需查更多历史经验时调 personal_memory_search。遇到用户明确纠偏、新长期偏好、取舍原则或当前重心变化、暂停提醒（写入 \`- Pause: <all|scope> until YYYY-MM-DD\` 到 guardrails）或高价值可复用踩坑时，回复前先调 personal_memory_note 立即落盘（若推翻旧偏好请注明「覆盖旧偏好：…」，不记流水账）。用户要求未来某时间提醒时，通过 personal_memory_note(target="working", remindAt="<ISO>", ...) 记录。`;

const TOOLS_SECTION = `[个人记忆工具]
- personal_memory_search：按关键词/scope 检索长期记忆、任务与经验。
- personal_memory_note：记录 guardrails / profile / lesson / working。
- personal_lesson_update：按 ID 修订、归档、恢复或删除经验。
- personal_working_update：更新待跟进事项状态（reminded / done / dismiss）。
- personal_tasks_list / personal_task_upsert / personal_task_trigger：查询、创建更新或按需触发后台分析任务。
- personal_thread_privacy / personal_reflect_now：切换会话隐私或手动反思整理。`;

export interface ProactivePauseRules {
  readonly pauseAll: boolean;
  readonly pausedScopes: ReadonlySet<string>;
}

export interface BuildPersonalContextBlockParams {
  readonly input: PersonalContextBuildInput;
  readonly isOptOut: boolean;
  readonly guardrails: string;
  readonly profile: string;
  readonly workingItems?: ReadonlyArray<WorkingItem> | undefined;
  readonly personalTasks?: ReadonlyArray<PersonalTask> | undefined;
  readonly lessons?: Readonly<Record<string, string>> | undefined;
  readonly lessonItems?: ReadonlyArray<PersonalLesson> | undefined;
}

export interface BuildPersonalContextBlockResult {
  readonly text: string;
  readonly selectedLessonIds: ReadonlyArray<string>;
}

/**
 * Truncates a string to fit strictly within `maxBytes` in UTF-8 without splitting
 * multi-byte Unicode code points.
 */
function truncateUtf8(text: string, maxBytes: number, ellipsis = "…"): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }

  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const budget = maxBytes >= ellipsisBytes ? maxBytes - ellipsisBytes : maxBytes;
  let used = 0;
  let out = "";

  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) {
      break;
    }
    out += ch;
    used += chBytes;
  }

  return maxBytes >= ellipsisBytes ? `${out.trimEnd()}${ellipsis}` : out;
}

function isExpired(expiresAt: string | null, nowIso: string): boolean {
  if (expiresAt === null) {
    return false;
  }
  const trimmed = expiresAt.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const expiresUtc = DateTime.make(trimmed);
  const nowUtc = DateTime.make(nowIso);
  if (Option.isSome(expiresUtc) && Option.isSome(nowUtc)) {
    return DateTime.toEpochMillis(expiresUtc.value) <= DateTime.toEpochMillis(nowUtc.value);
  }
  // Fallback for non-standard ISO-like strings.
  return trimmed <= nowIso;
}

function isPauseUntilActive(untilDate: string, nowIso: string): boolean | null {
  const probe = DateTime.make(`${untilDate}T00:00:00.000Z`);
  if (Option.isNone(probe) || DateTime.formatIso(probe.value).slice(0, 10) !== untilDate) {
    return null;
  }
  const untilEnd = DateTime.make(`${untilDate}T23:59:59.999Z`);
  const nowUtc = DateTime.make(nowIso);
  if (Option.isSome(untilEnd) && Option.isSome(nowUtc)) {
    return DateTime.toEpochMillis(nowUtc.value) <= DateTime.toEpochMillis(untilEnd.value);
  }
  return nowIso.slice(0, 10) <= untilDate;
}

/**
 * Parses machine-readable proactive pause directives from `guardrails.md`:
 * - `- Pause: all` or `- Pause: all until YYYY-MM-DD`
 * - `- Pause: <scope>` or `- Pause: <scope> until YYYY-MM-DD`
 * Expired `until` directives are ignored automatically at runtime.
 */
export function parseProactivePauseRules(guardrails: string, nowIso: string): ProactivePauseRules {
  let pauseAll = false;
  const pausedScopes = new Set<string>();
  let fence: FenceState | null = null;

  for (const rawLine of guardrails.replace(/\r\n/g, "\n").split("\n")) {
    const nextFence = updateFenceState(rawLine, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (inFence) {
      continue;
    }
    const trimmed = rawLine.trim();
    const match = PAUSE_DIRECTIVE_PATTERN.exec(trimmed);
    if (match?.[1] === undefined) {
      continue;
    }
    const rawScope = match[1].trim().toLowerCase();
    const untilDate = match[2];
    if (untilDate !== undefined) {
      const active = isPauseUntilActive(untilDate, nowIso);
      if (active !== true) {
        continue;
      }
    }
    if (rawScope === "all" || rawScope === "*") {
      pauseAll = true;
    } else {
      pausedScopes.add(normalizeMemoryScope(rawScope));
    }
  }

  return { pauseAll, pausedScopes };
}

function isExpiredPauseLine(line: string, nowIso: string): boolean {
  const match = PAUSE_DIRECTIVE_PATTERN.exec(line.trim());
  if (match?.[2] === undefined) {
    return false;
  }
  return isPauseUntilActive(match[2], nowIso) === false;
}

/**
 * Selects up to `limit` contextual working items (`remindAt === null`, `priority !== "high"`)
 * for `"global"` or `projectSlug`, excluding banner-owned reminders and paused scopes.
 */
export function selectActiveWorkingItems(
  workingItems: ReadonlyArray<WorkingItem>,
  projectSlug: string | null,
  nowIso: string,
  limit = MAX_ACTIVE_WORKING_ITEMS,
  pauseRules?: ProactivePauseRules,
): ReadonlyArray<WorkingItem> {
  if (pauseRules?.pauseAll) {
    return [];
  }

  const normalizedProject =
    projectSlug !== null && projectSlug.trim().length > 0 ? toProjectSlug(projectSlug) : null;

  const scopeRank = (scope: string): number => {
    if (normalizedProject !== null && scope === normalizedProject) {
      return 0;
    }
    if (scope === GLOBAL_MEMORY_SCOPE) {
      return 1;
    }
    return 2;
  };

  return workingItems
    .filter((item) => {
      if (item.status !== "open" || item.reminded) {
        return false;
      }
      if (item.remindAt !== null || item.priority === "high") {
        return false;
      }
      if (isExpired(item.expiresAt, nowIso)) {
        return false;
      }
      const itemScope = normalizeMemoryScope(item.scope);
      if (pauseRules !== undefined && pauseRules.pausedScopes.has(itemScope)) {
        return false;
      }
      if (itemScope === GLOBAL_MEMORY_SCOPE) {
        return true;
      }
      return normalizedProject !== null && itemScope === normalizedProject;
    })
    .toSorted((a, b) => {
      const rankDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const scopeDiff =
        scopeRank(normalizeMemoryScope(a.scope)) - scopeRank(normalizeMemoryScope(b.scope));
      if (scopeDiff !== 0) {
        return scopeDiff;
      }
      const updatedDiff = b.updatedAt.localeCompare(a.updatedAt);
      if (updatedDiff !== 0) {
        return updatedDiff;
      }
      return a.id.localeCompare(b.id);
    })
    .slice(0, limit);
}

/** Compacts markdown prose into concise bullet lines suitable for a bounded prompt block. */
function summarizeMarkdown(
  markdown: string,
  stripExpiredPauseNowIso?: string,
  preserveSubheadings = false,
): string {
  const out: Array<string> = [];
  let fence: FenceState | null = null;

  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const nextFence = updateFenceState(rawLine, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;

    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) {
      if (!inFence && preserveSubheadings && /^##\s+\S/.test(line)) {
        out.push(`【${line.slice(2).trim().replace(/\s+/g, " ")}】`);
      }
      continue;
    }
    if (line.startsWith(">")) continue;
    if (line.startsWith("<!--") && line.endsWith("-->")) continue;
    if (
      !inFence &&
      stripExpiredPauseNowIso !== undefined &&
      isExpiredPauseLine(line, stripExpiredPauseNowIso)
    ) {
      continue;
    }
    out.push(line.replace(/\s+/g, " "));
  }

  return out.join("\n");
}

function compactLessonCue(rawText: string): string {
  const cleaned = rawText
    .replace(/^#+\s*/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_LESSON_CUE_CHARS) {
    return cleaned;
  }
  // Prefer stopping at a natural Chinese/English clause boundary when it keeps enough substance.
  const windowText = cleaned.slice(0, MAX_LESSON_CUE_CHARS);
  for (const sep of ["。", "；", "; "]) {
    const idx = windowText.indexOf(sep);
    if (idx >= 20) {
      return windowText.slice(0, idx).trimEnd();
    }
  }
  return `${cleaned.slice(0, MAX_LESSON_CUE_CHARS - 1).trimEnd()}…`;
}

function extractLessonBullets(markdown: string): ReadonlyArray<string> {
  const bullets: Array<string> = [];
  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    const match = LESSON_BULLET_PATTERN.exec(trimmed);
    if (match?.[1] === undefined) {
      continue;
    }
    const body = match[1].trim();
    if (body.length === 0 || /^（待.*）$/.test(body)) {
      continue;
    }
    bullets.push(body);
  }
  return bullets;
}

const LESSON_RELEVANCE_STOP_TOKENS = new Set([
  "in",
  "to",
  "of",
  "on",
  "at",
  "by",
  "as",
  "is",
  "it",
  "be",
  "or",
  "an",
  "if",
  "so",
  "do",
  "no",
  "my",
  "we",
  "us",
  "up",
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "has",
  "will",
  "your",
  "they",
  "them",
  "about",
  "into",
  "when",
  "what",
  "which",
  "where",
  "there",
  "their",
  "then",
  "than",
  "only",
  "also",
  "just",
  "need",
  "please",
  "help",
  "can",
  "how",
  "why",
  "are",
  "was",
  "were",
  "not",
  "but",
  "all",
  "any",
  "you",
  "our",
  "use",
  "using",
  "get",
  "set",
  "make",
  "check",
  "看看",
  "一下",
  "帮我",
  "请帮",
  "这个",
  "那个",
  "可以",
  "需要",
  "我们",
  "你们",
  "他们",
  "什么",
  "怎么",
  "如何",
  "为什么",
  "为什",
  "已经",
  "就是",
  "还是",
  "或者",
  "以及",
  "因为",
  "所以",
  "如果",
  "但是",
  "没有",
  "不是",
  "一个",
  "一些",
  "问题",
  "时候",
  "处理",
  "方式",
  "应该",
  "现在",
  "目前",
  "今天",
  "关于",
]);

const CJK_STOP_WORD_STRIP_REGEX = new RegExp(
  [...LESSON_RELEVANCE_STOP_TOKENS]
    .filter((token) => /^[\u4e00-\u9fff]{2,}$/.test(token))
    .toSorted((a, b) => b.length - a.length)
    .join("|"),
  "g",
);

const ASCII_WORD_TOKEN_PATTERN = /[a-z0-9][a-z0-9._-]*/g;
const MIN_LESSON_PROMPT_MATCH_SCORE = 6;
const MIN_ASCII_PREFIX_MATCH_LENGTH = 6;
const MIN_ASCII_PREFIX_RATIO = 0.7;

function extractAsciiWordSet(textLower: string): ReadonlySet<string> {
  const words = new Set<string>();
  for (const match of textLower.matchAll(ASCII_WORD_TOKEN_PATTERN)) {
    const word = match[0];
    if (word !== undefined && word.length >= 2) {
      words.add(word);
    }
  }
  return words;
}

function matchesAsciiTokenPair(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length < MIN_ASCII_PREFIX_MATCH_LENGTH) {
    return false;
  }
  return longer.startsWith(shorter) && shorter.length / longer.length >= MIN_ASCII_PREFIX_RATIO;
}

function matchesAsciiWord(words: ReadonlySet<string>, token: string): boolean {
  if (words.has(token)) {
    return true;
  }
  if (token.length < MIN_ASCII_PREFIX_MATCH_LENGTH) {
    return false;
  }
  for (const word of words) {
    if (matchesAsciiTokenPair(word, token)) {
      return true;
    }
  }
  return false;
}

function scoreLessonRelevance(
  lesson: PersonalLesson,
  normalizedProject: string | null,
  promptLower: string,
  promptTokens: ReadonlyArray<string>,
): { readonly score: number; readonly matchedPrompt: boolean } {
  const normalizedKeywords = lesson.keywords
    .map((kw) => kw.trim().toLowerCase())
    .filter((kw) => kw.length >= 2 && !LESSON_RELEVANCE_STOP_TOKENS.has(kw));
  const titleLower = lesson.title.toLowerCase();
  const bodyLower = lesson.body.toLowerCase();
  const promptAsciiWords = extractAsciiWordSet(promptLower);
  const titleAsciiWords = extractAsciiWordSet(titleLower);
  const bodyAsciiWords = extractAsciiWordSet(bodyLower);

  let keywordDirectScore = 0;
  for (const kw of normalizedKeywords) {
    const isAsciiKw = /^[a-z0-9._-]+$/.test(kw);
    const matched = isAsciiKw ? matchesAsciiWord(promptAsciiWords, kw) : promptLower.includes(kw);
    if (matched) {
      // A single 2-char ASCII token alone must not exceed MIN_LESSON_PROMPT_MATCH_SCORE.
      keywordDirectScore += isAsciiKw && kw.length <= 2 ? 3 : 14;
    }
  }
  keywordDirectScore = Math.min(keywordDirectScore, 42);

  let tokenScore = 0;
  for (const token of promptTokens) {
    if (LESSON_RELEVANCE_STOP_TOKENS.has(token)) {
      continue;
    }
    const isAscii = /^[a-z0-9._-]+$/.test(token);
    if (isAscii) {
      const isShortAscii = token.length <= 2;
      if (matchesAsciiWord(titleAsciiWords, token)) {
        tokenScore += isShortAscii ? 2 : 10;
      } else if (normalizedKeywords.some((kw) => matchesAsciiTokenPair(kw, token))) {
        tokenScore += isShortAscii ? 2 : 8;
      } else if (matchesAsciiWord(bodyAsciiWords, token)) {
        tokenScore += isShortAscii ? 1 : 6;
      }
    } else if (titleLower.includes(token)) {
      tokenScore += token.length >= 3 ? 8 : 6;
    } else if (
      normalizedKeywords.some((kw) => kw.includes(token) || (kw.length >= 2 && token.includes(kw)))
    ) {
      tokenScore += token.length >= 3 ? 7 : 6;
    } else if (bodyLower.includes(token)) {
      tokenScore += token.length >= 3 ? 6 : 2;
    }
  }
  tokenScore = Math.min(tokenScore, 40);

  const promptMatchScore = keywordDirectScore + tokenScore;
  if (promptMatchScore < MIN_LESSON_PROMPT_MATCH_SCORE) {
    return { score: 0, matchedPrompt: false };
  }

  let totalScore = promptMatchScore;
  const lessonScope = normalizeMemoryScope(lesson.scope);
  if (normalizedProject !== null && lessonScope === normalizedProject) {
    totalScore += 4;
  }
  if (lesson.hitCount > 0) {
    totalScore += Math.min(6, Math.round(Math.log2(lesson.hitCount + 1) * 2));
  }
  return { score: totalScore, matchedPrompt: true };
}

// With a non-empty prompt, return only genuinely relevant active lessons (0 if none match);
// without a prompt, return top active lessons ordered by project > global, hitCount DESC, updatedAt DESC.
export function selectRelevantLessons(
  lessons: ReadonlyArray<PersonalLesson>,
  projectSlug: string | null,
  userPrompt?: string | null,
  limit?: number,
): ReadonlyArray<PersonalLesson> {
  const promptLower = (userPrompt ?? "").trim().toLowerCase();
  const hasPrompt = promptLower.length > 0;
  const effectiveLimit =
    limit ?? (hasPrompt ? MAX_RELEVANT_LESSONS_WITH_PROMPT : MAX_RELEVANT_LESSONS_WITHOUT_PROMPT);
  if (effectiveLimit <= 0 || lessons.length === 0) {
    return [];
  }

  const normalizedProject =
    projectSlug !== null && projectSlug.trim().length > 0 ? toProjectSlug(projectSlug) : null;

  const eligible = lessons.filter((lesson) => {
    if (lesson.status !== "active") {
      return false;
    }
    const scope = normalizeMemoryScope(lesson.scope);
    if (scope === GLOBAL_MEMORY_SCOPE) {
      return true;
    }
    return normalizedProject !== null && scope === normalizedProject;
  });

  if (eligible.length === 0) {
    return [];
  }

  if (!hasPrompt) {
    return eligible
      .toSorted((a, b) => {
        const aProj =
          normalizedProject !== null && normalizeMemoryScope(a.scope) === normalizedProject ? 0 : 1;
        const bProj =
          normalizedProject !== null && normalizeMemoryScope(b.scope) === normalizedProject ? 0 : 1;
        if (aProj !== bProj) {
          return aProj - bProj;
        }
        if (b.hitCount !== a.hitCount) {
          return b.hitCount - a.hitCount;
        }
        const updatedDiff = b.updatedAt.localeCompare(a.updatedAt);
        if (updatedDiff !== 0) {
          return updatedDiff;
        }
        return a.id.localeCompare(b.id);
      })
      .slice(0, effectiveLimit);
  }

  // Strip CJK filler stop-words before generating sliding 2-grams so cross-word
  // filler boundaries (e.g. "们可", "个问") cannot produce false-positive matches.
  const cleanedPromptForTokens = promptLower.replace(CJK_STOP_WORD_STRIP_REGEX, " ");
  const promptTokens = extractRelevanceTokens(cleanedPromptForTokens);
  const matched: Array<{ readonly lesson: PersonalLesson; readonly score: number }> = [];
  for (const lesson of eligible) {
    const scored = scoreLessonRelevance(lesson, normalizedProject, promptLower, promptTokens);
    if (scored.matchedPrompt) {
      matched.push({ lesson, score: scored.score });
    }
  }

  if (matched.length === 0) {
    return [];
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const aProj =
      normalizedProject !== null && normalizeMemoryScope(a.lesson.scope) === normalizedProject
        ? 0
        : 1;
    const bProj =
      normalizedProject !== null && normalizeMemoryScope(b.lesson.scope) === normalizedProject
        ? 0
        : 1;
    if (aProj !== bProj) {
      return aProj - bProj;
    }
    if (b.lesson.hitCount !== a.lesson.hitCount) {
      return b.lesson.hitCount - a.lesson.hitCount;
    }
    const updatedDiff = b.lesson.updatedAt.localeCompare(a.lesson.updatedAt);
    if (updatedDiff !== 0) {
      return updatedDiff;
    }
    return a.lesson.id.localeCompare(b.lesson.id);
  });

  return matched.slice(0, effectiveLimit).map((entry) => entry.lesson);
}

function formatSingleRelevantLesson(lesson: PersonalLesson): string {
  const scope = normalizeMemoryScope(lesson.scope);
  const title = lesson.title.replace(/\s+/g, " ").trim();
  const rawBody = lesson.body.replace(/\s+/g, " ").trim();
  if (rawBody.length === 0 || rawBody === title) {
    return `- [${lesson.id}] [${scope}] ${title}`;
  }
  const conciseBody =
    rawBody.length <= MAX_LESSON_INJECT_BODY_CHARS
      ? rawBody
      : `${rawBody.slice(0, MAX_LESSON_INJECT_BODY_CHARS - 1).trimEnd()}…`;
  return `- [${lesson.id}] [${scope}] ${title}：${conciseBody}`;
}

function formatRelevantLessons(lessons: ReadonlyArray<PersonalLesson>): string {
  return lessons.map(formatSingleRelevantLesson).join("\n");
}

function renderPackedLessonSection(
  lessons: ReadonlyArray<PersonalLesson>,
  maxBytes: number,
): { readonly rendered: string; readonly renderedIds: ReadonlyArray<string> } {
  if (lessons.length === 0 || maxBytes <= 0) {
    return { rendered: "", renderedIds: [] };
  }
  const header = "[经验索引 Lessons]\n";
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (maxBytes <= headerBytes + 4) {
    return { rendered: "", renderedIds: [] };
  }
  let bodyBudget = maxBytes - headerBytes;
  const lines: Array<string> = [];
  const renderedIds: Array<string> = [];

  for (const lesson of lessons) {
    const line = formatSingleRelevantLesson(lesson);
    const newlineBytes = lines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (newlineBytes + lineBytes <= bodyBudget) {
      lines.push(line);
      renderedIds.push(lesson.id);
      bodyBudget -= newlineBytes + lineBytes;
      continue;
    }
    if (lines.length === 0) {
      const idMarker = `[${lesson.id}]`;
      const clipped = truncateUtf8(line, bodyBudget);
      if (clipped.includes(idMarker) && clipped.length > idMarker.length + 4) {
        lines.push(clipped);
        renderedIds.push(lesson.id);
      }
    }
    break;
  }

  if (lines.length === 0) {
    return { rendered: "", renderedIds: [] };
  }
  return {
    rendered: `${header}${lines.join("\n")}`,
    renderedIds,
  };
}

/**
 * Builds a compact 1-line-per-lesson index.
 * - When given structured `PersonalLesson[]`, delegates to zero-I/O relevance-based `selectRelevantLessons`.
 * - When given a legacy `Record<string, string>` Markdown map, retains compatibility by rendering recent cues.
 */
export function buildLessonsIndex(
  lessons: ReadonlyArray<PersonalLesson> | Readonly<Record<string, string>> | undefined,
  projectSlug: string | null,
  maxItems?: number,
  userPrompt?: string | null,
): string {
  if (lessons === undefined) {
    return "";
  }
  if (Array.isArray(lessons)) {
    const selected = selectRelevantLessons(lessons, projectSlug, userPrompt, maxItems);
    return formatRelevantLessons(selected);
  }
  const effectiveMax = maxItems ?? MAX_LESSON_INDEX_ITEMS;
  if (effectiveMax <= 0) {
    return "";
  }
  const normalizedProject =
    projectSlug !== null && projectSlug.trim().length > 0 ? toProjectSlug(projectSlug) : null;

  const lines: Array<string> = [];
  const lessonMap = lessons as Readonly<Record<string, string>>;
  const appendScope = (scope: string, cap: number) => {
    const raw = lessonMap[scope];
    if (raw === undefined || raw.trim().length === 0 || cap <= 0) {
      return;
    }
    const bullets = extractLessonBullets(raw);
    for (const bullet of bullets.slice(-cap).toReversed()) {
      const cue = compactLessonCue(bullet);
      if (cue.length > 0) {
        lines.push(`- [${scope}] ${cue}`);
      }
    }
  };

  if (normalizedProject !== null && normalizedProject !== GLOBAL_MEMORY_SCOPE) {
    appendScope(normalizedProject, Math.min(MAX_PROJECT_LESSON_INDEX_ITEMS, effectiveMax));
  }
  const remaining = effectiveMax - lines.length;
  if (remaining > 0) {
    appendScope(GLOBAL_MEMORY_SCOPE, remaining);
  }

  return lines.join("\n");
}

const RELEVANCE_TOKEN_PATTERN = /[a-z0-9][a-z0-9._-]{1,}|[\u4e00-\u9fff]{2,}/gi;

function extractRelevanceTokens(text: string): ReadonlyArray<string> {
  const lower = text.toLowerCase();
  const seen = new Set<string>();
  const tokens: Array<string> = [];
  for (const match of lower.matchAll(RELEVANCE_TOKEN_PATTERN)) {
    const token = match[0]?.trim();
    if (token === undefined || token.length < 2) {
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
    // Emit CJK 2-grams so Chinese prompts without spaces still overlap concisely with keywords/titles.
    if (/^[\u4e00-\u9fff]+$/.test(token) && token.length > 2) {
      const cap = Math.min(token.length - 1, 16);
      for (let i = 0; i < cap; i += 1) {
        const bigram = token.slice(i, i + 2);
        if (!seen.has(bigram)) {
          seen.add(bigram);
          tokens.push(bigram);
        }
      }
    }
  }
  return tokens;
}

function hasPreparedBrief(task: PersonalTask): boolean {
  return task.preparedBrief !== null && task.preparedBrief.trim().length > 0;
}

function scorePersonalTaskRelevance(
  task: PersonalTask,
  normalizedProject: string | null,
  promptLower: string,
  promptTokens: ReadonlyArray<string>,
): { readonly score: number; readonly matchedPrompt: boolean } {
  let score = 0;

  const taskScope = normalizeMemoryScope(task.scope);
  if (normalizedProject !== null && taskScope === normalizedProject) {
    score += 5;
  }
  if (task.status === "ready" && hasPreparedBrief(task)) {
    score += 8;
  }
  if (task.triggerMode === "on_chat") {
    score += 3;
  }
  score += task.priority === "high" ? 2 : task.priority === "medium" ? 1 : 0;

  if (promptLower.length === 0) {
    return { score, matchedPrompt: false };
  }

  const normalizedKeywords = task.keywords
    .map((kw) => kw.trim().toLowerCase())
    .filter((kw) => kw.length > 0);
  const titleLower = task.title.toLowerCase();
  const detailLower = task.detail.toLowerCase();
  const briefLower = (task.preparedBrief ?? "").toLowerCase();

  let keywordScore = 0;
  for (const kw of normalizedKeywords) {
    if (promptLower.includes(kw)) {
      keywordScore += 12;
    }
  }
  score += Math.min(keywordScore, 36);

  let tokenScore = 0;
  for (const token of promptTokens) {
    const isAscii = /^[a-z0-9._-]+$/.test(token);
    const weight = isAscii ? 6 : token.length >= 3 ? 5 : 2;
    if (titleLower.includes(token)) {
      tokenScore += weight;
    } else if (
      normalizedKeywords.some((kw) => kw.includes(token) || (kw.length >= 2 && token.includes(kw)))
    ) {
      tokenScore += weight;
    } else if (detailLower.includes(token) || briefLower.includes(token)) {
      tokenScore += Math.max(1, Math.floor(weight / 2));
    }
  }
  score += Math.min(tokenScore, 24);

  return { score, matchedPrompt: keywordScore > 0 || tokenScore > 0 };
}

/**
 * Selects up to `limit` relevant active `PersonalTask`s for human-turn `<personal_context>`
 * injection using zero-I/O keyword/token relevance matching against `userPrompt`.
 * Excludes delivered Inbox/banner-owned reminders so must-deliver reminders never double-show.
 */
export function selectRelevantPersonalTasks(
  tasks: ReadonlyArray<PersonalTask>,
  projectSlug: string | null,
  nowIso: string,
  userPrompt?: string | null,
  limit = MAX_RELEVANT_PERSONAL_TASKS,
  pauseRules?: ProactivePauseRules,
): ReadonlyArray<PersonalTask> {
  if (pauseRules?.pauseAll || limit <= 0) {
    return [];
  }

  const normalizedProject =
    projectSlug !== null && projectSlug.trim().length > 0 ? toProjectSlug(projectSlug) : null;
  const promptLower = (userPrompt ?? "").trim().toLowerCase();
  const promptTokens = promptLower.length > 0 ? extractRelevanceTokens(promptLower) : [];

  const eligible = tasks.filter((task) => {
    if (task.status !== "pending" && task.status !== "ready") {
      return false;
    }
    if (isExpired(task.expiresAt, nowIso)) {
      return false;
    }
    const taskScope = normalizeMemoryScope(task.scope);
    if (pauseRules !== undefined && pauseRules.pausedScopes.has(taskScope)) {
      return false;
    }
    if (
      taskScope !== GLOBAL_MEMORY_SCOPE &&
      (normalizedProject === null || taskScope !== normalizedProject)
    ) {
      return false;
    }
    // Exclude banner / inbox-delivered reminders so must-deliver alerts stay in Inbox/Banner.
    if (task.deliveredInboxExternalId !== null) {
      return false;
    }
    if (task.remindAt !== null) {
      return false;
    }
    const readyBrief = hasPreparedBrief(task);
    if (task.priority === "high" && task.actionKind === "remind" && !readyBrief) {
      return false;
    }
    if (task.actionKind === "remind" && !readyBrief && task.reminded) {
      return false;
    }
    return true;
  });

  const scored = eligible.map((task) => {
    const { score, matchedPrompt } = scorePersonalTaskRelevance(
      task,
      normalizedProject,
      promptLower,
      promptTokens,
    );
    return {
      task,
      score,
      matchedPrompt,
      readyBrief: task.status === "ready" && hasPreparedBrief(task),
    };
  });

  scored.sort((a, b) => {
    if (a.matchedPrompt !== b.matchedPrompt) {
      return a.matchedPrompt ? -1 : 1;
    }
    if (a.matchedPrompt && a.readyBrief !== b.readyBrief) {
      return a.readyBrief ? -1 : 1;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const rankDiff = PRIORITY_RANK[a.task.priority] - PRIORITY_RANK[b.task.priority];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const updatedDiff = b.task.updatedAt.localeCompare(a.task.updatedAt);
    if (updatedDiff !== 0) {
      return updatedDiff;
    }
    return a.task.id.localeCompare(b.task.id);
  });

  return scored.slice(0, limit).map((entry) => entry.task);
}

function formatPersonalTasks(tasks: ReadonlyArray<PersonalTask>): string {
  return tasks
    .map((task) => {
      const scope = normalizeMemoryScope(task.scope);
      const title = task.title.replace(/\s+/g, " ").trim();
      if (hasPreparedBrief(task)) {
        const brief = task.preparedBrief!.replace(/\s+/g, " ").trim();
        const clippedBrief =
          brief.length <= MAX_PREPARED_BRIEF_INLINE_CHARS
            ? brief
            : `${brief.slice(0, MAX_PREPARED_BRIEF_INLINE_CHARS - 1).trimEnd()}…`;
        const detailHint =
          task.detailPath !== null && task.detailPath.trim().length > 0
            ? ` (详报: ${task.detailPath.trim()})`
            : "";
        return `- [${task.id}] [已预分析] (${task.priority}, ${scope}): ${title}: ${clippedBrief}${detailHint}`;
      }
      if (
        task.triggerMode === "on_chat" &&
        task.actionKind === "analyze" &&
        task.status === "pending"
      ) {
        return `- [${task.id}] [按需分析: 可调 personal_task_trigger] (${task.priority}, ${scope}): ${title}`;
      }
      return `- [${task.id}] [待跟进] (${task.priority}, ${scope}): ${title}`;
    })
    .join("\n");
}

function formatWorkingItems(items: ReadonlyArray<WorkingItem>): string {
  return items
    .map((item) => {
      const singleLineSummary = item.summary.replace(/\s+/g, " ").trim();
      const scope = normalizeMemoryScope(item.scope);
      return `- [${item.id}] (${item.priority}, ${scope}): ${singleLineSummary}`;
    })
    .join("\n");
}

function renderSection(title: string, body: string, maxBytes: number): string {
  if (body.trim().length === 0 || maxBytes <= 0) {
    return "";
  }
  const header = `${title}\n`;
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (maxBytes <= headerBytes + 4) {
    return "";
  }
  const clippedBody = truncateUtf8(body, maxBytes - headerBytes);
  return `${header}${clippedBody}`;
}

function buildProjectMeta(
  projectTitle: string | null | undefined,
  normalizedProjectSlug: string | null,
): string {
  const rawTitle = projectTitle?.replace(/\s+/g, " ").trim() ?? "";
  if (rawTitle.length > 0) {
    const prefix = "[当前项目] ";
    if (normalizedProjectSlug !== null) {
      const suffix = ` (${normalizedProjectSlug})`;
      const titleBudget =
        MAX_PROJECT_META_BYTES -
        Buffer.byteLength(prefix, "utf8") -
        Buffer.byteLength(suffix, "utf8");
      if (titleBudget >= 16) {
        return `${prefix}${truncateUtf8(rawTitle, titleBudget)}${suffix}`;
      }
      return truncateUtf8(`${prefix}${rawTitle}${suffix}`, MAX_PROJECT_META_BYTES);
    }
    return truncateUtf8(`${prefix}${rawTitle}`, MAX_PROJECT_META_BYTES);
  }
  if (normalizedProjectSlug !== null) {
    return truncateUtf8(`[当前项目] ${normalizedProjectSlug}`, MAX_PROJECT_META_BYTES);
  }
  return "";
}

/**
 * Detailed builder for `<personal_context>` returning both the rendered text and the IDs of
 * structured lessons that were selected and rendered into the block (for hit tracking).
 */
export function buildPersonalContextBlockDetailed(
  params: BuildPersonalContextBlockParams,
): BuildPersonalContextBlockResult {
  if (params.isOptOut) {
    return { text: "", selectedLessonIds: [] };
  }

  const maxBytes = Math.floor(params.input.maxBytes ?? DEFAULT_PERSONAL_CONTEXT_MAX_BYTES);
  const openTag = "<personal_context>\n";
  const closeTag = "\n</personal_context>";
  const wrapperBytes = Buffer.byteLength(openTag, "utf8") + Buffer.byteLength(closeTag, "utf8");
  if (maxBytes <= wrapperBytes + 8) {
    return { text: "", selectedLessonIds: [] };
  }

  const normalizedProjectSlug =
    params.input.projectSlug !== undefined &&
    params.input.projectSlug !== null &&
    params.input.projectSlug.trim().length > 0
      ? toProjectSlug(params.input.projectSlug)
      : null;

  const pauseRules = parseProactivePauseRules(params.guardrails, params.input.nowIso);

  const workingRaw =
    params.personalTasks !== undefined
      ? formatPersonalTasks(
          selectRelevantPersonalTasks(
            params.personalTasks,
            normalizedProjectSlug,
            params.input.nowIso,
            params.input.userPrompt,
            MAX_RELEVANT_PERSONAL_TASKS,
            pauseRules,
          ),
        )
      : formatWorkingItems(
          selectActiveWorkingItems(
            params.workingItems ?? [],
            normalizedProjectSlug,
            params.input.nowIso,
            MAX_ACTIVE_WORKING_ITEMS,
            pauseRules,
          ),
        );

  const projectMeta = buildProjectMeta(params.input.projectTitle, normalizedProjectSlug);

  // Keep PROTOCOL_SECTION first so a long projectTitle or tight budget can never crowd it out.
  const coreParts = [
    PROTOCOL_SECTION,
    ...(projectMeta.length > 0 ? [projectMeta] : []),
    TOOLS_SECTION,
  ];
  const coreText = coreParts.join("\n\n");
  const coreBytes = Buffer.byteLength(coreText, "utf8");

  // If maxBytes is too tight to even hold the core protocol + tools cleanly, hard-truncate inside intact tags.
  if (wrapperBytes + coreBytes >= maxBytes) {
    const innerBudget = maxBytes - wrapperBytes;
    const clippedCore = truncateUtf8(coreText, innerBudget);
    if (clippedCore.trim().length === 0) {
      return { text: "", selectedLessonIds: [] };
    }
    return { text: `${openTag}${clippedCore}${closeTag}`, selectedLessonIds: [] };
  }

  const guardrailsRaw = summarizeMarkdown(params.guardrails, params.input.nowIso);
  const profileRaw = summarizeMarkdown(params.profile, undefined, true);

  let selectedLessons: ReadonlyArray<PersonalLesson> = [];
  let lessonsIndexRaw = "";
  if (params.lessonItems !== undefined) {
    selectedLessons = selectRelevantLessons(
      params.lessonItems,
      normalizedProjectSlug,
      params.input.userPrompt,
    );
    lessonsIndexRaw = formatRelevantLessons(selectedLessons);
  } else if (params.lessons !== undefined) {
    lessonsIndexRaw = buildLessonsIndex(params.lessons, normalizedProjectSlug);
  }

  // Reserve separator bytes (`\n\n` = 2 bytes) per optional section dynamically.
  // Priority: Guardrails (hard redlines) -> Working -> Profile (reserving guaranteed minimum
  // budget for matched Lessons) -> Lessons.
  let remaining = maxBytes - wrapperBytes - coreBytes;
  const optionalSections: Array<string> = [];
  const sepBytes = 2; // "\n\n"
  const hasProfile = profileRaw.trim().length > 0;
  const hasLessons = lessonsIndexRaw.trim().length > 0;

  const topEntries: ReadonlyArray<{
    readonly title: string;
    readonly body: string;
    readonly share: number;
  }> = [
    { title: "[红线 Guardrails]", body: guardrailsRaw, share: 0.5 },
    { title: "[待跟进 Working]", body: workingRaw, share: 0.35 },
  ].filter((entry) => entry.body.trim().length > 0);

  for (let i = 0; i < topEntries.length; i += 1) {
    const entry = topEntries[i]!;
    if (remaining <= sepBytes + 12) {
      break;
    }
    const available = remaining - sepBytes;
    const isLastOverall = i === topEntries.length - 1 && !hasProfile && !hasLessons;
    const headerBytes = Buffer.byteLength(`${entry.title}\n`, "utf8");
    const minViable = headerBytes + 16;
    const fullBytes = Buffer.byteLength(`${entry.title}\n${entry.body}`, "utf8");
    const targetBudget = isLastOverall
      ? available
      : Math.min(available, Math.max(Math.floor(available * entry.share), minViable));
    const allocated = fullBytes <= targetBudget ? fullBytes : targetBudget;
    const rendered = renderSection(entry.title, entry.body, allocated);
    if (rendered.length > 0) {
      optionalSections.push(rendered);
      remaining -= sepBytes + Buffer.byteLength(rendered, "utf8");
    }
  }

  let renderedLessonIds: ReadonlyArray<string> = [];
  if (hasProfile && remaining > sepBytes + 12) {
    const lessonsFullBytes = hasLessons
      ? Buffer.byteLength(`[经验索引 Lessons]\n${lessonsIndexRaw}`, "utf8")
      : 0;
    const desiredLessonReserve = hasLessons
      ? Math.min(lessonsFullBytes, MIN_LESSONS_BUDGET_BYTES) + sepBytes
      : 0;
    const maxSafeReserve = Math.max(0, remaining - sepBytes - 96);
    const actualReserve = hasLessons ? Math.min(desiredLessonReserve, maxSafeReserve) : 0;
    const profileAvailable = Math.max(0, remaining - sepBytes - actualReserve);
    const profileFullBytes = Buffer.byteLength(`[偏好 Profile]\n${profileRaw}`, "utf8");
    const allocated = Math.min(profileFullBytes, profileAvailable);
    const rendered = renderSection("[偏好 Profile]", profileRaw, allocated);
    if (rendered.length > 0) {
      optionalSections.push(rendered);
      remaining -= sepBytes + Buffer.byteLength(rendered, "utf8");
    }
  }

  if (hasLessons && remaining > sepBytes + 12) {
    const available = remaining - sepBytes;
    if (params.lessonItems !== undefined) {
      const packed = renderPackedLessonSection(selectedLessons, available);
      if (packed.rendered.length > 0) {
        optionalSections.push(packed.rendered);
        remaining -= sepBytes + Buffer.byteLength(packed.rendered, "utf8");
        renderedLessonIds = packed.renderedIds;
      }
    } else {
      const rendered = renderSection("[经验索引 Lessons]", lessonsIndexRaw, available);
      if (rendered.length > 0) {
        optionalSections.push(rendered);
        remaining -= sepBytes + Buffer.byteLength(rendered, "utf8");
      }
    }
  }

  const assembled = `${openTag}${[coreText, ...optionalSections].join("\n\n")}${closeTag}`;
  if (Buffer.byteLength(assembled, "utf8") <= maxBytes) {
    return { text: assembled, selectedLessonIds: renderedLessonIds };
  }

  // Unbreakable final UTF-8 byte ceiling guard with guaranteed well-formed wrapper tags.
  const inner = [coreText, ...optionalSections].join("\n\n");
  const clippedInner = truncateUtf8(inner, maxBytes - wrapperBytes);
  if (clippedInner.trim().length === 0) {
    return { text: "", selectedLessonIds: [] };
  }
  const survivedLessonIds = renderedLessonIds.filter((id) => clippedInner.includes(`[${id}]`));
  return {
    text: `${openTag}${clippedInner}${closeTag}`,
    selectedLessonIds: survivedLessonIds,
  };
}

/**
 * Pure builder for the `<personal_context>` prompt block injected into agent turns.
 * Guarantees `Buffer.byteLength(result, "utf8") <= maxBytes` (default 5600) and never emits
 * malformed XML missing its closing `</personal_context>` tag.
 */
export function buildPersonalContextBlock(params: BuildPersonalContextBlockParams): string {
  return buildPersonalContextBlockDetailed(params).text;
}

/**
 * Pure builder for a read-only preferences summary (Guardrails + Profile only) exposed to local
 * workflow plugins. Excludes protocol, memory tools, working items, lessons, and wrapper XML tags.
 * Guarantees `Buffer.byteLength(result, "utf8") <= maxBytes` (default 2400).
 */
export function buildReadOnlyPreferencesBlock(params: {
  readonly guardrails: string;
  readonly profile: string;
  readonly nowIso: string;
  readonly maxBytes?: number | undefined;
}): string {
  const maxBytes = Math.floor(params.maxBytes ?? DEFAULT_READ_ONLY_PREFERENCES_MAX_BYTES);
  if (maxBytes <= 0) {
    return "";
  }

  const guardrailsRaw = summarizeMarkdown(params.guardrails, params.nowIso);
  const profileRaw = summarizeMarkdown(params.profile, undefined, true);

  const entries: ReadonlyArray<{
    readonly title: string;
    readonly body: string;
    readonly share: number;
  }> = [
    { title: "[红线 Guardrails]", body: guardrailsRaw, share: 0.45 },
    { title: "[偏好 Profile]", body: profileRaw, share: 1.0 },
  ];

  const nonEmptyEntries = entries.filter((entry) => entry.body.trim().length > 0);
  if (nonEmptyEntries.length === 0) {
    return "";
  }

  let remaining = maxBytes;
  const sections: Array<string> = [];

  for (let i = 0; i < nonEmptyEntries.length; i += 1) {
    const entry = nonEmptyEntries[i]!;
    const sepBytes = sections.length > 0 ? 2 : 0; // "\n\n"
    if (remaining <= sepBytes + 12) {
      break;
    }
    const available = remaining - sepBytes;
    const isLast = i === nonEmptyEntries.length - 1;
    const headerBytes = Buffer.byteLength(`${entry.title}\n`, "utf8");
    const minViable = headerBytes + 16;
    const fullSection = `${entry.title}\n${entry.body}`;
    const fullBytes = Buffer.byteLength(fullSection, "utf8");
    const targetBudget = isLast
      ? available
      : Math.min(available, Math.max(Math.floor(available * entry.share), minViable));
    const allocated = fullBytes <= targetBudget ? fullBytes : targetBudget;
    const rendered = renderSection(entry.title, entry.body, allocated);
    if (rendered.length > 0) {
      sections.push(rendered);
      remaining -= sepBytes + Buffer.byteLength(rendered, "utf8");
    }
  }

  if (sections.length === 0) {
    return "";
  }

  const assembled = sections.join("\n\n");
  if (Buffer.byteLength(assembled, "utf8") <= maxBytes) {
    return assembled;
  }

  return truncateUtf8(assembled, maxBytes);
}
