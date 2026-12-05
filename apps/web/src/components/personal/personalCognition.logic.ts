import type { PersonalLesson, PersonalLessonStatus } from "./personalApiClient";

export interface ParsedProfileItem {
  readonly id: string;
  readonly label?: string;
  readonly body: string;
  readonly raw: string;
}

export interface ParsedProfileSection {
  readonly id: string;
  readonly title: string;
  readonly items: ReadonlyArray<ParsedProfileItem>;
  readonly extraMarkdown: string;
}

export interface ParsedProfileDocument {
  readonly title?: string;
  readonly description?: string;
  readonly linkDefinitions?: string;
  readonly sections: ReadonlyArray<ParsedProfileSection>;
  readonly isEmpty: boolean;
}

export interface ParsedPauseRule {
  readonly id: string;
  readonly scope: string;
  readonly until?: string;
  readonly note?: string;
  readonly raw: string;
  readonly isActive: boolean;
}

export interface ParsedGuardrailRule {
  readonly id: string;
  readonly index?: number;
  readonly title?: string;
  readonly body: string;
  readonly raw: string;
}

export interface ParsedGuardrailSection {
  readonly id: string;
  readonly title: string;
  readonly rules: ReadonlyArray<ParsedGuardrailRule>;
  readonly extraMarkdown: string;
}

export interface ParsedGuardrailsDocument {
  readonly title?: string;
  readonly description?: string;
  readonly linkDefinitions?: string;
  readonly pauseRules: ReadonlyArray<ParsedPauseRule>;
  readonly sections: ReadonlyArray<ParsedGuardrailSection>;
  readonly isEmpty: boolean;
}

export interface ParsedLessonItem {
  readonly id: string;
  readonly title?: string;
  readonly date?: string;
  readonly section?: string;
  readonly body: string;
  readonly raw: string;
}

export interface ParsedLessonDocument {
  readonly scope: string;
  readonly title?: string;
  readonly description?: string;
  readonly linkDefinitions?: string;
  readonly items: ReadonlyArray<ParsedLessonItem>;
  readonly extraMarkdown: string;
  readonly itemCount: number;
  readonly isEmpty: boolean;
}

export interface ParsedCognitionSnapshot {
  readonly profile: ParsedProfileDocument;
  readonly guardrails: ParsedGuardrailsDocument;
  readonly lessons: ReadonlyArray<ParsedLessonDocument>;
}

export interface FilteredLessonScope {
  readonly document: ParsedLessonDocument;
  readonly totalCount: number;
  readonly matchCount: number;
  readonly descriptionMatched: boolean;
}

export interface FilteredCognitionSnapshot {
  readonly query: string;
  readonly isFiltering: boolean;
  readonly profile: ParsedProfileDocument;
  readonly profileMatchCount: number;
  readonly profileDescriptionMatched: boolean;
  readonly guardrails: ParsedGuardrailsDocument;
  readonly guardrailsMatchCount: number;
  readonly guardrailsDescriptionMatched: boolean;
  readonly lessons: ReadonlyArray<FilteredLessonScope>;
  readonly totalMatches: number;
}

const MAX_LABEL_LENGTH = 36;
const BACKTICK_FENCE_OPEN_RE = /^(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_RE = /^(~{3,}).*$/;
const TOP_LEVEL_BACKTICK_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,})[^`]*$/;
const TOP_LEVEL_TILDE_FENCE_OPEN_RE = /^[ ]{0,3}(~{3,}).*$/;
const H1_RE = /^#\s+(.+?)\s*#*\s*$/;
const TOP_LEVEL_H2_RE = /^[ ]{0,3}##[ \t]+(.+?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;
const UNORDERED_ITEM_RE = /^[ ]{0,1}[-*+]\s+(.*)$/;
const ORDERED_ITEM_RE = /^[ ]{0,1}(\d+)[.)]\s+(.*)$/;
const INDENTED_CONTINUATION_RE = /^(?:[ ]{2,}|\t)/;
// Matches apps/server/src/personal/personalGuardrails.ts PAUSE_DIRECTIVE_PATTERN exactly.
const PAUSE_RULE_RE =
  /^(?:[-*+]\s+|\d+\.\s+)?Pause:\s*([a-zA-Z0-9_*.-]+)(?:\s+until\s+(\d{4}-\d{2}-\d{2}))?(?:\s*(\([^)]*\))|\s*$)/i;
const LINK_REF_DEF_RE =
  /^[ ]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<[^>\n]+>|[^\s<>]+)(?:[ \t]+(?:"(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*'|\((?:\\.|[^)\n])*\)))?[ \t]*$/;
const LINK_REF_DEF_WITH_TITLE_RE =
  /^[ ]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<[^>\n]+>|[^\s<>]+)[ \t]+(?:"(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*'|\((?:\\.|[^)\n])*\))[ \t]*$/;
const LINK_REF_TITLE_LINE_RE =
  /^[ ]{0,3}(?:"(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*'|\((?:\\.|[^)\n])*\))[ \t]*$/;
const LEADING_DATE_TAG_RE = /^[[(](\d{4}-\d{2}-\d{2})[\])](?:\s*[-–—:：]?\s*)(.*)$/;
const TRAILING_DATE_TAG_RE = /^(.*?)\s*[[(](\d{4}-\d{2}-\d{2})[\])]\s*$/;
const URL_SCHEME_PREFIX_RE = /^(?:https?|ftp|mailto|file|ssh|git|ws|wss)$/i;

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function matchFenceOpen(text: string): FenceState | null {
  const backtick = BACKTICK_FENCE_OPEN_RE.exec(text);
  if (backtick?.[1]) {
    return { char: "`", length: backtick[1].length };
  }
  const tilde = TILDE_FENCE_OPEN_RE.exec(text);
  if (tilde?.[1]) {
    return { char: "~", length: tilde[1].length };
  }
  return null;
}

function matchTopLevelFenceOpen(line: string): FenceState | null {
  const backtick = TOP_LEVEL_BACKTICK_FENCE_OPEN_RE.exec(line);
  if (backtick?.[1]) {
    return { char: "`", length: backtick[1].length };
  }
  const tilde = TOP_LEVEL_TILDE_FENCE_OPEN_RE.exec(line);
  if (tilde?.[1]) {
    return { char: "~", length: tilde[1].length };
  }
  return null;
}

function isFenceClose(line: string, current: FenceState): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length >= current.length &&
    trimmed.split("").every((character) => character === current.char)
  );
}

function updateTopLevelFenceState(line: string, current: FenceState | null): FenceState | null {
  if (current === null) {
    return matchTopLevelFenceOpen(line);
  }
  return isFenceClose(line, current) ? null : current;
}

function matchListItemStart(line: string): {
  readonly orderedIndex?: number;
  readonly firstLine: string;
} | null {
  const unordered = UNORDERED_ITEM_RE.exec(line);
  if (unordered?.[1] !== undefined) {
    return { firstLine: unordered[1] };
  }
  const ordered = ORDERED_ITEM_RE.exec(line);
  if (ordered?.[1] !== undefined && ordered[2] !== undefined) {
    return {
      orderedIndex: Number.parseInt(ordered[1], 10),
      firstLine: ordered[2],
    };
  }
  return null;
}

function normalizeNewlines(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n");
}

function extractDocumentHeader(markdown: string): {
  readonly title?: string;
  readonly description?: string;
  readonly bodyLines: ReadonlyArray<string>;
} {
  const lines = normalizeNewlines(markdown).split("\n");
  let cursor = 0;

  while (cursor < lines.length && lines[cursor]!.trim().length === 0) {
    cursor += 1;
  }

  let title: string | undefined;
  const firstLine = lines[cursor];
  if (firstLine !== undefined) {
    const h1Match = H1_RE.exec(firstLine.trim());
    if (h1Match?.[1]) {
      title = h1Match[1].trim();
      cursor += 1;
      while (cursor < lines.length && lines[cursor]!.trim().length === 0) {
        cursor += 1;
      }
    }
  }

  const quoteLines: string[] = [];
  while (cursor < lines.length) {
    const line = lines[cursor]!;
    const quoteMatch = BLOCKQUOTE_RE.exec(line.trim());
    if (!quoteMatch) {
      break;
    }
    quoteLines.push(quoteMatch[1] ?? "");
    cursor += 1;
  }

  const description = quoteLines.join("\n").trim() || undefined;
  while (cursor < lines.length && lines[cursor]!.trim().length === 0) {
    cursor += 1;
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    bodyLines: lines.slice(cursor),
  };
}

function hasIndentedContinuationAhead(lines: ReadonlyArray<string>, startIndex: number): boolean {
  for (let i = startIndex; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim().length === 0) {
      continue;
    }
    return INDENTED_CONTINUATION_RE.test(candidate);
  }
  return false;
}

function extractTopLevelLinkDefinitions(lines: ReadonlyArray<string>): {
  readonly bodyLines: ReadonlyArray<string>;
  readonly linkDefinitions?: string;
} {
  const bodyLines: string[] = [];
  const definitions: string[] = [];
  let outerFence: FenceState | null = null;
  let inListItem = false;
  let itemFence: FenceState | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    if (inListItem) {
      if (itemFence !== null) {
        itemFence = isFenceClose(line, itemFence) ? null : itemFence;
        bodyLines.push(line);
        continue;
      }
      if (line.trim().length === 0) {
        if (!hasIndentedContinuationAhead(lines, index + 1)) {
          inListItem = false;
        }
        bodyLines.push(line);
        continue;
      }
      if (INDENTED_CONTINUATION_RE.test(line)) {
        itemFence = matchFenceOpen(line.trimStart());
        bodyLines.push(line);
        continue;
      }
      inListItem = false;
    }

    if (outerFence !== null) {
      outerFence = isFenceClose(line, outerFence) ? null : outerFence;
      bodyLines.push(line);
      continue;
    }

    const openedFence = matchTopLevelFenceOpen(line);
    if (openedFence !== null) {
      outerFence = openedFence;
      bodyLines.push(line);
      continue;
    }

    const linkDefMatch = LINK_REF_DEF_RE.exec(line);
    if (linkDefMatch?.[1] && linkDefMatch[1].trim().length > 0 && !linkDefMatch[1].includes("[")) {
      definitions.push(line.trim());
      if (
        !LINK_REF_DEF_WITH_TITLE_RE.test(line) &&
        index + 1 < lines.length &&
        LINK_REF_TITLE_LINE_RE.test(lines[index + 1]!)
      ) {
        definitions.push(lines[index + 1]!.trim());
        index += 1;
      }
      continue;
    }

    const listStart = matchListItemStart(line);
    if (listStart !== null) {
      inListItem = true;
      itemFence = matchFenceOpen(listStart.firstLine.trimStart());
    }
    bodyLines.push(line);
  }

  const linkDefinitions = definitions.join("\n").trim() || undefined;
  return {
    bodyLines,
    ...(linkDefinitions !== undefined ? { linkDefinitions } : {}),
  };
}

interface RawSectionBlock {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
}

function splitByH2Sections(lines: ReadonlyArray<string>): ReadonlyArray<RawSectionBlock> {
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current: { title: string; lines: string[] } = { title: "", lines: [] };
  let outerFence: FenceState | null = null;
  let inListItem = false;
  let itemFence: FenceState | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    if (inListItem) {
      if (itemFence !== null) {
        itemFence = isFenceClose(line, itemFence) ? null : itemFence;
        current.lines.push(line);
        continue;
      }
      if (line.trim().length === 0) {
        if (!hasIndentedContinuationAhead(lines, index + 1)) {
          inListItem = false;
        }
        current.lines.push(line);
        continue;
      }
      if (INDENTED_CONTINUATION_RE.test(line)) {
        itemFence = matchFenceOpen(line.trimStart());
        current.lines.push(line);
        continue;
      }
      inListItem = false;
    }

    if (outerFence !== null) {
      outerFence = isFenceClose(line, outerFence) ? null : outerFence;
      current.lines.push(line);
      continue;
    }

    const openedFence = matchTopLevelFenceOpen(line);
    if (openedFence !== null) {
      outerFence = openedFence;
      current.lines.push(line);
      continue;
    }

    const h2Match = TOP_LEVEL_H2_RE.exec(line);
    if (h2Match?.[1]) {
      if (current.title.length > 0 || current.lines.some((entry) => entry.trim().length > 0)) {
        sections.push(current);
      }
      current = { title: h2Match[1].trim(), lines: [] };
      continue;
    }

    const listStart = matchListItemStart(line);
    if (listStart !== null) {
      inListItem = true;
      itemFence = matchFenceOpen(listStart.firstLine.trimStart());
    }

    current.lines.push(line);
  }

  if (current.title.length > 0 || current.lines.some((entry) => entry.trim().length > 0)) {
    sections.push(current);
  }

  return sections;
}

interface RawListEntry {
  readonly orderedIndex?: number;
  readonly firstLine: string;
  readonly continuationLines: ReadonlyArray<string>;
  readonly raw: string;
}

function dedentContinuationLines(lines: ReadonlyArray<string>): string {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) {
    return "";
  }
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of nonEmpty) {
    const match = /^([ \t]+)/.exec(line);
    if (!match?.[1]) {
      minIndent = 0;
      break;
    }
    const width = match[1].replace(/\t/g, "  ").length;
    if (width < minIndent) {
      minIndent = width;
    }
  }
  const stripCount = Number.isFinite(minIndent) ? Math.min(minIndent, 4) : 0;
  return lines
    .map((line) => {
      if (line.trim().length === 0) {
        return "";
      }
      const expanded = line.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
      return expanded.slice(stripCount);
    })
    .join("\n")
    .trimEnd();
}

function parseListAndExtraLines(lines: ReadonlyArray<string>): {
  readonly items: ReadonlyArray<RawListEntry>;
  readonly extraMarkdown: string;
} {
  const items: RawListEntry[] = [];
  const extraLines: string[] = [];

  let currentItem: {
    orderedIndex?: number;
    firstLine: string;
    continuationLines: string[];
    rawLines: string[];
    fence: FenceState | null;
  } | null = null;
  let outerFence: FenceState | null = null;

  const flushCurrentItem = () => {
    if (!currentItem) {
      return;
    }
    const trimmedCont = [...currentItem.continuationLines];
    while (trimmedCont.length > 0 && trimmedCont.at(-1)!.trim().length === 0) {
      trimmedCont.pop();
    }
    const trimmedRaw = [...currentItem.rawLines];
    while (trimmedRaw.length > 0 && trimmedRaw.at(-1)!.trim().length === 0) {
      trimmedRaw.pop();
    }
    items.push({
      ...(currentItem.orderedIndex !== undefined ? { orderedIndex: currentItem.orderedIndex } : {}),
      firstLine: currentItem.firstLine,
      continuationLines: trimmedCont,
      raw: trimmedRaw.join("\n").trim(),
    });
    currentItem = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    if (currentItem !== null) {
      if (currentItem.fence !== null) {
        currentItem.continuationLines.push(line);
        currentItem.rawLines.push(line);
        if (isFenceClose(line, currentItem.fence)) {
          currentItem.fence = null;
        }
        continue;
      }

      if (line.trim().length === 0) {
        if (hasIndentedContinuationAhead(lines, index + 1)) {
          currentItem.continuationLines.push("");
          currentItem.rawLines.push(line);
          continue;
        }
        flushCurrentItem();
        if (extraLines.length > 0) {
          extraLines.push("");
        }
        continue;
      }

      if (INDENTED_CONTINUATION_RE.test(line)) {
        currentItem.continuationLines.push(line);
        currentItem.rawLines.push(line);
        currentItem.fence = matchFenceOpen(line.trimStart());
        continue;
      }

      flushCurrentItem();
    }

    const nextOuterFence = updateTopLevelFenceState(line, outerFence);
    if (outerFence === null && nextOuterFence === null) {
      const listStart = matchListItemStart(line);
      if (listStart !== null) {
        currentItem = {
          ...(listStart.orderedIndex !== undefined ? { orderedIndex: listStart.orderedIndex } : {}),
          firstLine: listStart.firstLine,
          continuationLines: [],
          rawLines: [line],
          fence: matchFenceOpen(listStart.firstLine.trimStart()),
        };
        continue;
      }
    }

    outerFence = nextOuterFence;
    extraLines.push(line);
  }

  flushCurrentItem();

  return {
    items,
    extraMarkdown: extraLines.join("\n").trim(),
  };
}

function findMatchingBackticksEnd(text: string, start: number): number | null {
  let tickLen = 0;
  while (start + tickLen < text.length && text[start + tickLen] === "`") {
    tickLen += 1;
  }
  let cursor = start + tickLen;
  while (cursor < text.length) {
    if (text[cursor] === "`") {
      let run = 0;
      while (cursor + run < text.length && text[cursor + run] === "`") {
        run += 1;
      }
      if (run === tickLen) {
        return cursor + run;
      }
      cursor += run;
    } else {
      cursor += 1;
    }
  }
  return null;
}

function findMatchingBracketEnd(text: string, openIndex: number): number | null {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findMatchingBackticksEnd(text, i);
      if (codeEnd !== null) {
        i = codeEnd - 1;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return null;
}

function findMatchingParenEnd(text: string, openIndex: number): number | null {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return null;
}

function findPlainLabelSplit(
  text: string,
  allowTrailingColon: boolean,
): { readonly prefix: string; readonly rest: string } | null {
  if (matchFenceOpen(text) !== null) {
    return null;
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;

    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }

    if (ch === "`") {
      const codeEnd = findMatchingBackticksEnd(text, i);
      if (codeEnd !== null) {
        i = codeEnd - 1;
      }
      continue;
    }

    if (ch === "<") {
      let j = i + 1;
      while (j < text.length && text[j] !== ">" && text[j] !== "<" && !/\s/.test(text[j]!)) {
        j += 1;
      }
      if (j > i + 1 && j < text.length && text[j] === ">") {
        i = j;
        continue;
      }
    }

    if (ch === "[") {
      const closeBracket = findMatchingBracketEnd(text, i);
      if (closeBracket !== null) {
        const nextChar = text[closeBracket + 1];
        if (nextChar === "(") {
          const closeParen = findMatchingParenEnd(text, closeBracket + 1);
          if (closeParen !== null) {
            i = closeParen;
            continue;
          }
        } else if (nextChar === "[") {
          const closeRef = findMatchingBracketEnd(text, closeBracket + 1);
          if (closeRef !== null) {
            i = closeRef;
            continue;
          }
        }
        i = closeBracket;
        continue;
      }
    }

    if (ch === "：") {
      const prefix = text.slice(0, i).trim();
      const rest = text.slice(i + 1).trim();
      if (prefix.length > 0 && (rest.length > 0 || allowTrailingColon)) {
        return { prefix, rest };
      }
      return null;
    }

    if (ch === ":") {
      const hasFollowingSpace = i + 1 < text.length && /\s/.test(text[i + 1]!);
      const isTrailing = i === text.length - 1 && allowTrailingColon;
      if (hasFollowingSpace || isTrailing) {
        const prefix = text.slice(0, i).trim();
        const rest = text.slice(i + 1).trim();
        if (prefix.length > 0 && (rest.length > 0 || allowTrailingColon)) {
          return { prefix, rest };
        }
        return null;
      }
    }
  }

  return null;
}

function isValidLabelCandidate(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_LENGTH) {
    return false;
  }
  if (URL_SCHEME_PREFIX_RE.test(trimmed)) {
    return false;
  }
  if (trimmed.includes("](") || trimmed.includes("][") || trimmed.includes("://")) {
    return false;
  }
  const backtickCount = trimmed.match(/`/g)?.length ?? 0;
  if (backtickCount % 2 !== 0) {
    return false;
  }
  return true;
}

function splitOptionalLabel(
  firstLine: string,
  continuationText: string,
): { readonly label?: string; readonly body: string } {
  const trimmedFirst = firstLine.trim();
  const fullBody = continuationText ? `${trimmedFirst}\n${continuationText}`.trim() : trimmedFirst;

  if (matchFenceOpen(trimmedFirst) !== null) {
    return { body: fullBody };
  }

  // 1a. **Label**: body  OR  **Label**：body
  const boldOuter = /^\*\*([^*\n]+?)\*\*\s*([:：])\s*(.*)$/.exec(trimmedFirst);
  if (boldOuter?.[1]) {
    const candidate = boldOuter[1].trim();
    const restFirst = (boldOuter[3] ?? "").trim();
    const combinedBody = restFirst
      ? continuationText
        ? `${restFirst}\n${continuationText}`
        : restFirst
      : continuationText;
    if (isValidLabelCandidate(candidate) && combinedBody.trim().length > 0) {
      return { label: candidate, body: combinedBody.trim() };
    }
  }

  // 1b. **Label:** body  OR  **Label：** body
  const boldInner = /^\*\*([^*\n]+?)([:：])\*\*\s*(.*)$/.exec(trimmedFirst);
  if (boldInner?.[1]) {
    const candidate = boldInner[1].trim();
    const restFirst = (boldInner[3] ?? "").trim();
    const combinedBody = restFirst
      ? continuationText
        ? `${restFirst}\n${continuationText}`
        : restFirst
      : continuationText;
    if (isValidLabelCandidate(candidate) && combinedBody.trim().length > 0) {
      return { label: candidate, body: combinedBody.trim() };
    }
  }

  // 2. Plain Label: body / Label：body (ignoring colons inside links, code spans, and autolinks)
  const plainSplit = findPlainLabelSplit(trimmedFirst, continuationText.trim().length > 0);
  if (plainSplit !== null) {
    const combinedBody = plainSplit.rest
      ? continuationText
        ? `${plainSplit.rest}\n${continuationText}`
        : plainSplit.rest
      : continuationText;
    if (
      isValidLabelCandidate(plainSplit.prefix) &&
      !plainSplit.rest.startsWith("//") &&
      combinedBody.trim().length > 0
    ) {
      return { label: plainSplit.prefix, body: combinedBody.trim() };
    }
  }

  return { body: fullBody };
}

function parseCalendarDateParts(
  ymd: string,
): { readonly year: number; readonly month: number; readonly day: number } | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!parts) {
    return null;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function isValidCalendarDate(ymd: string): boolean {
  return parseCalendarDateParts(ymd) !== null;
}

function isPauseUntilActiveUtc(untilDate: string, now: Date): boolean | null {
  const parts = parseCalendarDateParts(untilDate);
  if (parts === null) {
    return null;
  }
  const untilEndUtc = Date.UTC(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999);
  return now.getTime() <= untilEndUtc;
}

function countMarkdownBlocks(markdown: string): number {
  const trimmed = markdown.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return splitMarkdownBlocksPreservingFences(trimmed).length;
}

function splitMarkdownBlocksPreservingFences(markdown: string): ReadonlyArray<string> {
  const trimmed = markdown.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: FenceState | null = null;

  for (const line of normalizeNewlines(trimmed).split("\n")) {
    const nextFence = updateTopLevelFenceState(line, fence);
    if (fence === null && nextFence === null && line.trim().length === 0) {
      if (current.length > 0) {
        blocks.push(current.join("\n").trim());
        current = [];
      }
      continue;
    }
    fence = nextFence;
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current.join("\n").trim());
  }
  return blocks.filter((block) => block.length > 0);
}

function filterExtraMarkdownBlocks(markdown: string, queryLower: string): string {
  const blocks = splitMarkdownBlocksPreservingFences(markdown);
  if (blocks.length === 0) {
    return "";
  }
  return blocks.filter((block) => block.toLowerCase().includes(queryLower)).join("\n\n");
}

function matchesSubstring(text: string | undefined, queryLower: string): boolean {
  return text !== undefined && text.toLowerCase().includes(queryLower);
}

export function parseProfileDocument(markdown: string): ParsedProfileDocument {
  const { title, description, bodyLines: headerBodyLines } = extractDocumentHeader(markdown);
  const { bodyLines, linkDefinitions } = extractTopLevelLinkDefinitions(headerBodyLines);
  const rawSections = splitByH2Sections(bodyLines);

  const sections: ParsedProfileSection[] = [];
  for (const [sectionIndex, rawSection] of rawSections.entries()) {
    const { items: rawItems, extraMarkdown } = parseListAndExtraLines(rawSection.lines);
    const items: ParsedProfileItem[] = rawItems.map((entry, itemIndex) => {
      const continuationText = dedentContinuationLines(entry.continuationLines);
      const { label, body } = splitOptionalLabel(entry.firstLine, continuationText);
      return {
        id: `profile-s${sectionIndex}-i${itemIndex}`,
        ...(label !== undefined ? { label } : {}),
        body,
        raw: entry.raw,
      };
    });

    if (items.length === 0 && extraMarkdown.length === 0) {
      continue;
    }

    sections.push({
      id: `profile-s${sectionIndex}`,
      title: rawSection.title,
      items,
      extraMarkdown,
    });
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(linkDefinitions !== undefined ? { linkDefinitions } : {}),
    sections,
    isEmpty: sections.length === 0,
  };
}

export function parseGuardrailsDocument(
  markdown: string,
  now: Date = new Date(),
): ParsedGuardrailsDocument {
  const { title, description, bodyLines: headerBodyLines } = extractDocumentHeader(markdown);
  const { bodyLines, linkDefinitions } = extractTopLevelLinkDefinitions(headerBodyLines);

  const pauseRules: ParsedPauseRule[] = [];
  const filteredBodyLines: string[] = [];
  let outerFence: FenceState | null = null;
  let inListItem = false;
  let itemFence: FenceState | null = null;

  for (let index = 0; index < bodyLines.length; index += 1) {
    const line = bodyLines[index]!;

    if (inListItem) {
      if (itemFence !== null) {
        itemFence = isFenceClose(line, itemFence) ? null : itemFence;
        filteredBodyLines.push(line);
        continue;
      }
      if (line.trim().length === 0) {
        if (!hasIndentedContinuationAhead(bodyLines, index + 1)) {
          inListItem = false;
        }
        filteredBodyLines.push(line);
        continue;
      }
      if (INDENTED_CONTINUATION_RE.test(line)) {
        itemFence = matchFenceOpen(line.trimStart());
        filteredBodyLines.push(line);
        continue;
      }
      inListItem = false;
    }

    if (outerFence !== null) {
      outerFence = isFenceClose(line, outerFence) ? null : outerFence;
      filteredBodyLines.push(line);
      continue;
    }

    const openedFence = matchTopLevelFenceOpen(line);
    if (openedFence !== null) {
      outerFence = openedFence;
      filteredBodyLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    const pauseMatch = PAUSE_RULE_RE.exec(trimmed);
    if (pauseMatch?.[1]) {
      const scope = pauseMatch[1].trim();
      const until = pauseMatch[2];
      const activeState = until === undefined ? true : isPauseUntilActiveUtc(until, now);
      if (activeState !== null) {
        const trailing = trimmed.slice(pauseMatch.index + pauseMatch[0].length).trim();
        const noteParts = [pauseMatch[3]?.trim() ?? "", trailing].filter((part) => part.length > 0);
        const note = noteParts.join(" ") || undefined;
        pauseRules.push({
          id: `pause-${pauseRules.length}`,
          scope,
          ...(until !== undefined ? { until } : {}),
          ...(note !== undefined ? { note } : {}),
          raw: trimmed,
          isActive: activeState,
        });
        continue;
      }
    }

    const listStart = matchListItemStart(line);
    if (listStart !== null) {
      inListItem = true;
      itemFence = matchFenceOpen(listStart.firstLine.trimStart());
    }
    filteredBodyLines.push(line);
  }

  const rawSections = splitByH2Sections(filteredBodyLines);
  const sections: ParsedGuardrailSection[] = [];

  for (const [sectionIndex, rawSection] of rawSections.entries()) {
    const { items: rawItems, extraMarkdown } = parseListAndExtraLines(rawSection.lines);
    const rules: ParsedGuardrailRule[] = rawItems.map((entry, itemIndex) => {
      const continuationText = dedentContinuationLines(entry.continuationLines);
      const { label, body } = splitOptionalLabel(entry.firstLine, continuationText);
      return {
        id: `guardrail-s${sectionIndex}-r${itemIndex}`,
        ...(entry.orderedIndex !== undefined ? { index: entry.orderedIndex } : {}),
        ...(label !== undefined ? { title: label } : {}),
        body,
        raw: entry.raw,
      };
    });

    if (rules.length === 0 && extraMarkdown.length === 0) {
      continue;
    }

    sections.push({
      id: `guardrail-s${sectionIndex}`,
      title: rawSection.title,
      rules,
      extraMarkdown,
    });
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(linkDefinitions !== undefined ? { linkDefinitions } : {}),
    pauseRules,
    sections,
    isEmpty: pauseRules.length === 0 && sections.length === 0,
  };
}

function extractDateFromTitle(rawTitle: string): {
  readonly title: string;
  readonly date?: string;
} {
  const trimmed = rawTitle.trim();
  const leading = LEADING_DATE_TAG_RE.exec(trimmed);
  if (leading?.[1] && isValidCalendarDate(leading[1])) {
    return {
      title: (leading[2] ?? "").trim(),
      date: leading[1],
    };
  }
  const trailing = TRAILING_DATE_TAG_RE.exec(trimmed);
  if (trailing?.[2] && isValidCalendarDate(trailing[2])) {
    return {
      title: (trailing[1] ?? "").trim(),
      date: trailing[2],
    };
  }
  return { title: trimmed };
}

function parseLessonEntryFields(
  firstLine: string,
  continuationText: string,
): {
  readonly title?: string;
  readonly date?: string;
  readonly body: string;
} {
  let workingFirst = firstLine.trim();
  let date: string | undefined;

  if (matchFenceOpen(workingFirst) !== null) {
    const body = continuationText ? `${workingFirst}\n${continuationText}`.trim() : workingFirst;
    return { body };
  }

  // 1. Leading date tag before title/body: `[2026-11-28] ...` or `(2026-11-28) ...`
  const leadingDate = LEADING_DATE_TAG_RE.exec(workingFirst);
  if (leadingDate?.[1] && isValidCalendarDate(leadingDate[1]) && leadingDate[2]) {
    date = leadingDate[1];
    workingFirst = leadingDate[2].trim();
  }

  // 2. Bold title with optional date right after `**`: `**Title** [2026-11-28]: body` or `**Title**: body`
  const boldWithOptionalDate =
    /^\*\*([^*\n]+?)\*\*\s*(?:[[(](\d{4}-\d{2}-\d{2})[\])])?\s*([:：])\s*(.*)$/.exec(workingFirst);
  if (boldWithOptionalDate?.[1]) {
    const extracted = extractDateFromTitle(boldWithOptionalDate[1]);
    const inlineDate =
      date ??
      (boldWithOptionalDate[2] && isValidCalendarDate(boldWithOptionalDate[2])
        ? boldWithOptionalDate[2]
        : extracted.date);
    const restFirst = (boldWithOptionalDate[4] ?? "").trim();
    const combinedBody = restFirst
      ? continuationText
        ? `${restFirst}\n${continuationText}`
        : restFirst
      : continuationText;
    if (isValidLabelCandidate(extracted.title) && combinedBody.trim().length > 0) {
      return {
        title: extracted.title,
        ...(inlineDate !== undefined ? { date: inlineDate } : {}),
        body: combinedBody.trim(),
      };
    }
  }

  // 3. Bold title with colon inside: `**Title:** body` or `**Title [2026-11-28]：** body`
  const boldInner = /^\*\*([^*\n]+?)([:：])\*\*\s*(.*)$/.exec(workingFirst);
  if (boldInner?.[1]) {
    const extracted = extractDateFromTitle(boldInner[1]);
    const inlineDate = date ?? extracted.date;
    const restFirst = (boldInner[3] ?? "").trim();
    const combinedBody = restFirst
      ? continuationText
        ? `${restFirst}\n${continuationText}`
        : restFirst
      : continuationText;
    if (isValidLabelCandidate(extracted.title) && combinedBody.trim().length > 0) {
      return {
        title: extracted.title,
        ...(inlineDate !== undefined ? { date: inlineDate } : {}),
        body: combinedBody.trim(),
      };
    }
  }

  // 4. Plain title with optional date right before `:` / `：` (ignoring colons inside links, code spans, autolinks)
  const plainSplit = findPlainLabelSplit(workingFirst, continuationText.trim().length > 0);
  if (plainSplit !== null) {
    const extracted = extractDateFromTitle(plainSplit.prefix);
    const inlineDate = date ?? extracted.date;
    const combinedBody = plainSplit.rest
      ? continuationText
        ? `${plainSplit.rest}\n${continuationText}`
        : plainSplit.rest
      : continuationText;
    if (
      isValidLabelCandidate(extracted.title) &&
      !plainSplit.rest.startsWith("//") &&
      combinedBody.trim().length > 0
    ) {
      return {
        title: extracted.title,
        ...(inlineDate !== undefined ? { date: inlineDate } : {}),
        body: combinedBody.trim(),
      };
    }
  }

  // 5. Fallback: plain body, optionally peeling trailing `[YYYY-MM-DD]` / `(YYYY-MM-DD)` if no date yet
  let body = continuationText ? `${workingFirst}\n${continuationText}`.trim() : workingFirst;
  if (date === undefined) {
    const trailing = TRAILING_DATE_TAG_RE.exec(body);
    if (trailing?.[2] && isValidCalendarDate(trailing[2]) && trailing[1]?.trim()) {
      date = trailing[2];
      body = trailing[1].trim();
    }
  }

  return {
    ...(date !== undefined ? { date } : {}),
    body,
  };
}

export function parseLessonDocument(scope: string, markdown: string): ParsedLessonDocument {
  const { title, description, bodyLines: headerBodyLines } = extractDocumentHeader(markdown);
  const { bodyLines, linkDefinitions } = extractTopLevelLinkDefinitions(headerBodyLines);
  const rawSections = splitByH2Sections(bodyLines);

  const items: ParsedLessonItem[] = [];
  const extraParts: string[] = [];

  for (const rawSection of rawSections) {
    const { items: rawItems, extraMarkdown } = parseListAndExtraLines(rawSection.lines);
    for (const entry of rawItems) {
      const continuationText = dedentContinuationLines(entry.continuationLines);
      const parsed = parseLessonEntryFields(entry.firstLine, continuationText);
      items.push({
        id: `lesson-${scope}-${items.length}`,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.date !== undefined ? { date: parsed.date } : {}),
        ...(rawSection.title.length > 0 ? { section: rawSection.title } : {}),
        body: parsed.body,
        raw: entry.raw,
      });
    }

    if (extraMarkdown.length > 0) {
      if (rawSection.title.length > 0 && rawItems.length === 0) {
        extraParts.push(`## ${rawSection.title}\n\n${extraMarkdown}`);
      } else {
        extraParts.push(extraMarkdown);
      }
    }
  }

  const extraMarkdown = extraParts.join("\n\n").trim();
  const itemCount = items.length + countMarkdownBlocks(extraMarkdown);

  return {
    scope,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(linkDefinitions !== undefined ? { linkDefinitions } : {}),
    items,
    extraMarkdown,
    itemCount,
    isEmpty: items.length === 0 && extraMarkdown.length === 0,
  };
}

export function filterCognitionByQuery(
  snapshot: ParsedCognitionSnapshot,
  query: string,
): FilteredCognitionSnapshot {
  const trimmed = query.trim();
  const queryLower = trimmed.toLowerCase();

  if (queryLower.length === 0) {
    const profileCount = snapshot.profile.sections.reduce(
      (sum, section) => sum + section.items.length + countMarkdownBlocks(section.extraMarkdown),
      0,
    );
    const guardrailsCount =
      snapshot.guardrails.pauseRules.length +
      snapshot.guardrails.sections.reduce(
        (sum, section) => sum + section.rules.length + countMarkdownBlocks(section.extraMarkdown),
        0,
      );
    const lessons: FilteredLessonScope[] = snapshot.lessons.map((document) => ({
      document,
      totalCount: document.itemCount,
      matchCount: document.itemCount,
      descriptionMatched: false,
    }));
    const lessonsTotal = lessons.reduce((sum, entry) => sum + entry.matchCount, 0);

    return {
      query: trimmed,
      isFiltering: false,
      profile: snapshot.profile,
      profileMatchCount: profileCount,
      profileDescriptionMatched: false,
      guardrails: snapshot.guardrails,
      guardrailsMatchCount: guardrailsCount,
      guardrailsDescriptionMatched: false,
      lessons,
      totalMatches: profileCount + guardrailsCount + lessonsTotal,
    };
  }

  // Filter Profile
  const profileDescriptionMatched = matchesSubstring(snapshot.profile.description, queryLower);
  const filteredProfileSections: ParsedProfileSection[] = [];
  let profileMatchCount = 0;
  for (const section of snapshot.profile.sections) {
    const titleMatches = matchesSubstring(section.title, queryLower);
    const matchingItems = titleMatches
      ? section.items
      : section.items.filter(
          (item) =>
            matchesSubstring(item.label, queryLower) ||
            matchesSubstring(item.body, queryLower) ||
            matchesSubstring(item.raw, queryLower),
        );
    const matchingExtra = titleMatches
      ? section.extraMarkdown
      : filterExtraMarkdownBlocks(section.extraMarkdown, queryLower);

    if (matchingItems.length > 0 || matchingExtra.length > 0) {
      filteredProfileSections.push({
        ...section,
        items: matchingItems,
        extraMarkdown: matchingExtra,
      });
      profileMatchCount += matchingItems.length + countMarkdownBlocks(matchingExtra);
    }
  }

  if (profileDescriptionMatched && filteredProfileSections.length === 0) {
    if (snapshot.profile.sections.length > 0) {
      filteredProfileSections.push(...snapshot.profile.sections);
      profileMatchCount = snapshot.profile.sections.reduce(
        (sum, section) => sum + section.items.length + countMarkdownBlocks(section.extraMarkdown),
        0,
      );
    } else {
      profileMatchCount = 1;
    }
  }

  const filteredProfile: ParsedProfileDocument = {
    ...snapshot.profile,
    sections: filteredProfileSections,
    isEmpty: filteredProfileSections.length === 0,
  };

  // Filter Guardrails
  const guardrailsDescriptionMatched = matchesSubstring(
    snapshot.guardrails.description,
    queryLower,
  );
  const filteredPauseRules = snapshot.guardrails.pauseRules.filter(
    (rule) =>
      matchesSubstring(rule.scope, queryLower) ||
      matchesSubstring(rule.until, queryLower) ||
      matchesSubstring(rule.note, queryLower) ||
      matchesSubstring(rule.raw, queryLower),
  );

  const filteredGuardrailSections: ParsedGuardrailSection[] = [];
  let guardrailRuleMatches = 0;
  for (const section of snapshot.guardrails.sections) {
    const titleMatches = matchesSubstring(section.title, queryLower);
    const matchingRules = titleMatches
      ? section.rules
      : section.rules.filter(
          (rule) =>
            matchesSubstring(rule.title, queryLower) ||
            matchesSubstring(rule.body, queryLower) ||
            matchesSubstring(rule.raw, queryLower),
        );
    const matchingExtra = titleMatches
      ? section.extraMarkdown
      : filterExtraMarkdownBlocks(section.extraMarkdown, queryLower);

    if (matchingRules.length > 0 || matchingExtra.length > 0) {
      filteredGuardrailSections.push({
        ...section,
        rules: matchingRules,
        extraMarkdown: matchingExtra,
      });
      guardrailRuleMatches += matchingRules.length + countMarkdownBlocks(matchingExtra);
    }
  }

  if (guardrailsDescriptionMatched && filteredGuardrailSections.length === 0) {
    if (snapshot.guardrails.sections.length > 0) {
      filteredGuardrailSections.push(...snapshot.guardrails.sections);
      guardrailRuleMatches = snapshot.guardrails.sections.reduce(
        (sum, section) => sum + section.rules.length + countMarkdownBlocks(section.extraMarkdown),
        0,
      );
    }
  }

  const guardrailsMatchCount =
    filteredPauseRules.length +
    guardrailRuleMatches +
    (guardrailsDescriptionMatched &&
    filteredPauseRules.length === 0 &&
    filteredGuardrailSections.length === 0
      ? 1
      : 0);
  const filteredGuardrails: ParsedGuardrailsDocument = {
    ...snapshot.guardrails,
    pauseRules: filteredPauseRules,
    sections: filteredGuardrailSections,
    isEmpty: filteredPauseRules.length === 0 && filteredGuardrailSections.length === 0,
  };

  // Filter Lessons by scope
  const filteredLessons: FilteredLessonScope[] = snapshot.lessons.map((document) => {
    const matchingItems = document.items.filter(
      (item) =>
        matchesSubstring(item.title, queryLower) ||
        matchesSubstring(item.date, queryLower) ||
        matchesSubstring(item.section, queryLower) ||
        matchesSubstring(item.body, queryLower) ||
        matchesSubstring(item.raw, queryLower),
    );
    const matchingExtraBlocks = splitMarkdownBlocksPreservingFences(document.extraMarkdown).filter(
      (block) => block.toLowerCase().includes(queryLower),
    );
    const matchingExtra = matchingExtraBlocks.join("\n\n");
    const descriptionMatched = matchesSubstring(document.description, queryLower);

    if (
      descriptionMatched &&
      matchingItems.length === 0 &&
      matchingExtraBlocks.length === 0 &&
      !document.isEmpty
    ) {
      return {
        document,
        totalCount: document.itemCount,
        matchCount: document.itemCount,
        descriptionMatched: true,
      };
    }

    const matchCount = matchingItems.length + matchingExtraBlocks.length;

    return {
      document: {
        ...document,
        items: matchingItems,
        extraMarkdown: matchingExtra,
        itemCount: matchCount,
        isEmpty: matchingItems.length === 0 && matchingExtra.length === 0,
      },
      totalCount: document.itemCount,
      matchCount,
      descriptionMatched,
    };
  });

  const lessonMatches = filteredLessons.reduce(
    (sum, entry) =>
      sum + (entry.matchCount > 0 ? entry.matchCount : entry.descriptionMatched ? 1 : 0),
    0,
  );

  return {
    query: trimmed,
    isFiltering: true,
    profile: filteredProfile,
    profileMatchCount,
    profileDescriptionMatched,
    guardrails: filteredGuardrails,
    guardrailsMatchCount,
    guardrailsDescriptionMatched,
    lessons: filteredLessons,
    totalMatches: profileMatchCount + guardrailsMatchCount + lessonMatches,
  };
}

export interface StructuredLessonScopeGroup {
  readonly scope: string;
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly activeMatchCount: number;
  readonly archivedMatchCount: number;
  readonly activeItems: ReadonlyArray<PersonalLesson>;
  readonly archivedItems: ReadonlyArray<PersonalLesson>;
}

export interface FilteredStructuredLessonsResult {
  readonly query: string;
  readonly isFiltering: boolean;
  readonly scopes: ReadonlyArray<StructuredLessonScopeGroup>;
  readonly totalActiveCount: number;
  readonly totalArchivedCount: number;
  readonly activeMatchCount: number;
  readonly archivedMatchCount: number;
  readonly totalMatchCount: number;
}

export function formatShortLessonDate(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return match?.[1] ?? iso.slice(0, 10);
}

export function parseLessonKeywordsInput(raw: string): Array<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const part of raw.split(/[,，;；\n]/)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function formatLessonKeywordsInput(keywords: ReadonlyArray<string>): string {
  return keywords.join(", ");
}

function matchesStructuredLesson(lesson: PersonalLesson, queryLower: string): boolean {
  if (queryLower.length === 0) {
    return true;
  }
  if (
    lesson.title.toLowerCase().includes(queryLower) ||
    lesson.body.toLowerCase().includes(queryLower) ||
    lesson.scope.toLowerCase().includes(queryLower) ||
    lesson.id.toLowerCase().includes(queryLower)
  ) {
    return true;
  }
  return lesson.keywords.some((kw) => kw.toLowerCase().includes(queryLower));
}

export function filterStructuredLessons(
  lessons: ReadonlyArray<PersonalLesson>,
  query: string,
): FilteredStructuredLessonsResult {
  const trimmed = query.trim();
  const queryLower = trimmed.toLowerCase();
  const isFiltering = queryLower.length > 0;

  const byScope = new Map<
    string,
    {
      activeAll: PersonalLesson[];
      archivedAll: PersonalLesson[];
      activeMatched: PersonalLesson[];
      archivedMatched: PersonalLesson[];
    }
  >();

  for (const lesson of lessons) {
    const scope = lesson.scope.trim() || "global";
    let bucket = byScope.get(scope);
    if (!bucket) {
      bucket = {
        activeAll: [],
        archivedAll: [],
        activeMatched: [],
        archivedMatched: [],
      };
      byScope.set(scope, bucket);
    }
    const isMatch = matchesStructuredLesson(lesson, queryLower);
    if (lesson.status === "archived") {
      bucket.archivedAll.push(lesson);
      if (isMatch) {
        bucket.archivedMatched.push(lesson);
      }
    } else {
      bucket.activeAll.push(lesson);
      if (isMatch) {
        bucket.activeMatched.push(lesson);
      }
    }
  }

  const sortedScopeNames = [...byScope.keys()].sort((a, b) => {
    if (a === "global") return -1;
    if (b === "global") return 1;
    return a.localeCompare(b);
  });

  let totalActiveCount = 0;
  let totalArchivedCount = 0;
  let activeMatchCount = 0;
  let archivedMatchCount = 0;

  const scopes: StructuredLessonScopeGroup[] = sortedScopeNames.map((scope) => {
    const bucket = byScope.get(scope)!;
    totalActiveCount += bucket.activeAll.length;
    totalArchivedCount += bucket.archivedAll.length;
    activeMatchCount += bucket.activeMatched.length;
    archivedMatchCount += bucket.archivedMatched.length;
    return {
      scope,
      activeCount: bucket.activeAll.length,
      archivedCount: bucket.archivedAll.length,
      activeMatchCount: bucket.activeMatched.length,
      archivedMatchCount: bucket.archivedMatched.length,
      activeItems: bucket.activeMatched,
      archivedItems: bucket.archivedMatched,
    };
  });

  return {
    query: trimmed,
    isFiltering,
    scopes,
    totalActiveCount,
    totalArchivedCount,
    activeMatchCount,
    archivedMatchCount,
    totalMatchCount: activeMatchCount + archivedMatchCount,
  };
}

export function getScopeItemsForStatus(
  group: StructuredLessonScopeGroup,
  status: PersonalLessonStatus,
): ReadonlyArray<PersonalLesson> {
  return status === "archived" ? group.archivedItems : group.activeItems;
}

export interface LessonCardDisplay {
  readonly showTitle: boolean;
  readonly title: string;
  readonly body: string;
}

function normalizeLessonPrefixComparable(text: string): string {
  return text.replace(/`/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Computes deduplicated title/body display for a structured lesson card:
 * - Hides the body row when body duplicates title identically.
 * - Strips redundant `<title>：` / `<title>: ` prefix from body.
 * - Suppresses truncated pseudo-titles (`...…`) that merely repeat the opening of body.
 */
export function getLessonCardDisplay(title: string, body: string): LessonCardDisplay {
  const cleanTitle = title.replace(/\s+/g, " ").trim();
  const cleanBody = body.replace(/\r\n/g, "\n").trim();

  if (cleanTitle.length === 0) {
    return { showTitle: false, title: "", body: cleanBody };
  }
  if (cleanBody.length === 0) {
    return { showTitle: true, title: cleanTitle, body: "" };
  }

  const normalizedTitle = normalizeLessonPrefixComparable(cleanTitle);
  const normalizedBody = normalizeLessonPrefixComparable(cleanBody);

  if (normalizedTitle === normalizedBody) {
    return { showTitle: true, title: cleanTitle, body: "" };
  }

  const escapedTitle = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const repeatedPrefixRe = new RegExp(
    `^(?:\\*\\*)?${escapedTitle}(?:\\*\\*)?(?:\\s*\\[\\d{4}-\\d{2}-\\d{2}\\])?(?:：\\s*|:\\s+)([\\s\\S]+)$`,
  );
  const prefixMatch = repeatedPrefixRe.exec(cleanBody);
  if (prefixMatch?.[1]?.trim()) {
    return {
      showTitle: true,
      title: cleanTitle,
      body: prefixMatch[1].trim(),
    };
  }

  const isTruncatedTitle = cleanTitle.endsWith("…") || cleanTitle.endsWith("...");
  const titleStem = isTruncatedTitle
    ? normalizeLessonPrefixComparable(cleanTitle.replace(/(?:…|\.\.\.)+$/, ""))
    : normalizedTitle;

  if (titleStem.length >= 6 && normalizedBody.startsWith(titleStem)) {
    const afterStem = normalizedBody.slice(titleStem.length);
    if (isTruncatedTitle || /^[。；.;\n]/.test(afterStem)) {
      return {
        showTitle: false,
        title: cleanTitle,
        body: cleanBody,
      };
    }
  }

  return {
    showTitle: true,
    title: cleanTitle,
    body: cleanBody,
  };
}
