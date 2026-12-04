import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import { toProjectSlug } from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import { isAutomatedExternalMessageId, isExternalProxyMessageId } from "./personalTurnContext.ts";

const DEFAULT_ACTIVE_FOCUS_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEFAULT_ACTIVE_FOCUS_MAX_THREADS = 5;
const MAX_FOCUS_TITLE_CHARS = 120;
const MAX_FOCUS_SNIPPET_CHARS = 200;

const WEEKDAY_LABELS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export interface ActiveFocusThread {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectSlug: string;
  readonly projectTitle: string;
  readonly branch: string | null;
  readonly title: string;
  readonly updatedAt: string;
  readonly latestUserSnippet: string;
}

export interface ActiveFocusPrimaryTarget {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly projectSlug: string;
  readonly branch: string | null;
}

export interface ActiveFocusSnapshot {
  readonly nowIso: string;
  readonly localTimeLabel: string;
  readonly windowMs: number;
  readonly threads: ReadonlyArray<ActiveFocusThread>;
  readonly primaryTarget: ActiveFocusPrimaryTarget | null;
  readonly signature: string;
  readonly formattedBlock: string;
}

export type ActiveFocusThreadManagementDeps = Pick<
  ThreadManagementService.ThreadManagementServiceShape,
  "listProjectThreads" | "getThreadShell" | "getThreadRecords"
>;

export type ActiveFocusProjectDeps = Pick<ProjectService.ProjectService["Service"], "getById">;

export interface CollectActiveFocusInput {
  readonly threadManagement: ActiveFocusThreadManagementDeps;
  readonly projectService: ActiveFocusProjectDeps;
  readonly optOutThreadIds?: ReadonlySet<string> | ReadonlyArray<string> | undefined;
  readonly nowMs?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly maxThreads?: number | undefined;
}

function pathBasename(inputPath: string): string {
  const trimmed = inputPath.replace(/[\\/]+$/, "");
  if (trimmed.length === 0) {
    return "";
  }
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function collapseAndTrim(input: string, maxChars: number): string {
  const sanitized = sanitizePersonalText(input).text.replace(/\s+/g, " ").trim();
  if (sanitized.length <= maxChars) {
    return sanitized;
  }
  return `${sanitized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatLocalTimeLabel(nowMs: number): string {
  const zoned = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
  const parts = DateTime.toParts(zoned);
  const year = parts.year;
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  const hours = String(parts.hour).padStart(2, "0");
  const minutes = String(parts.minute).padStart(2, "0");
  const weekday = WEEKDAY_LABELS_ZH[parts.weekDay] ?? "";
  const offsetIso = DateTime.zonedOffsetIso(zoned);
  const tzLabel = offsetIso === "Z" ? "UTC+0" : `UTC${offsetIso}`;
  return `${year}-${month}-${day} ${hours}:${minutes} ${weekday} (${tzLabel})`;
}

export function isAutomatedUserMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "role"
    | "createdBy"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
    | "notification"
    | "idleCompaction"
    | "workflowScript"
  >,
): boolean {
  if (isAutomatedExternalMessageId(message.id) || isExternalProxyMessageId(message.id)) {
    return true;
  }
  if (message.scheduledTaskId !== undefined) {
    return true;
  }
  if (message.senderThreadId !== undefined) {
    return true;
  }
  if (message.linkedSender !== undefined) {
    return true;
  }
  if (message.notification !== undefined) {
    return true;
  }
  if (message.idleCompaction !== undefined) {
    return true;
  }
  if (message.workflowScript === true) {
    return true;
  }
  if (message.createdBy !== undefined && message.createdBy !== "user") {
    return true;
  }
  return false;
}

function formatActiveFocusBlock(input: {
  readonly localTimeLabel: string;
  readonly windowMs: number;
  readonly threads: ReadonlyArray<ActiveFocusThread>;
}): string {
  const windowHours = Math.max(0.5, Math.round((input.windowMs / (60 * 60 * 1000)) * 10) / 10);
  const lines: Array<string> = ["[实时活跃焦点]", `当前本地时间：${input.localTimeLabel}`];
  if (input.threads.length === 0) {
    lines.push(`近 ${windowHours} 小时无活跃人类会话。`);
    return lines.join("\n");
  }
  lines.push(`近 ${windowHours} 小时活跃人类会话（${input.threads.length} 个，按最近活跃排序）：`);
  for (const [index, thread] of input.threads.entries()) {
    const branchSegment = thread.branch ? ` (${thread.branch})` : "";
    const snippetSegment =
      thread.latestUserSnippet.length > 0 ? ` | 最近输入：${thread.latestUserSnippet}` : "";
    lines.push(
      `${index + 1}. [${thread.projectSlug}]${branchSegment} ${thread.title} | 更新：${thread.updatedAt}${snippetSegment}`,
    );
  }
  return lines.join("\n");
}

export function buildActiveFocusSignature(threads: ReadonlyArray<ActiveFocusThread>): string {
  if (threads.length === 0) {
    return "";
  }
  return threads.map((thread) => `${thread.threadId}:${thread.updatedAt}`).join("|");
}

export const collectActiveFocus = Effect.fn("personalFocus.collectActiveFocus")(function* (
  input: CollectActiveFocusInput,
): Effect.fn.Return<ActiveFocusSnapshot> {
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const windowMs = input.windowMs ?? DEFAULT_ACTIVE_FOCUS_WINDOW_MS;
  const maxThreads = Math.max(1, input.maxThreads ?? DEFAULT_ACTIVE_FOCUS_MAX_THREADS);
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const localTimeLabel = formatLocalTimeLabel(nowMs);
  const cutoffMs = nowMs - windowMs;
  const optOutSet =
    input.optOutThreadIds instanceof Set
      ? input.optOutThreadIds
      : new Set(input.optOutThreadIds ?? []);

  const listed = yield* input.threadManagement
    .listProjectThreads({ includeSubagents: false })
    .pipe(Effect.orElseSucceed(() => []));

  const candidates = listed
    .filter((entry) => {
      if (optOutSet.has(entry.id)) {
        return false;
      }
      if (!isListedThreadLineage(entry.lineage) || isDelegatedAppThread(entry)) {
        return false;
      }
      const updatedMs = DateTime.toEpochMillis(entry.updatedAt);
      return updatedMs >= cutoffMs;
    })
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )
    .slice(0, Math.max(maxThreads * 4, 20));

  const projectCache = new Map<
    ProjectId,
    { readonly projectSlug: string; readonly projectTitle: string }
  >();
  const threads: Array<ActiveFocusThread> = [];

  for (const entry of candidates) {
    if (threads.length >= maxThreads) {
      break;
    }

    const shell = yield* input.threadManagement
      .getThreadShell(entry.id)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell !== null) {
      if (shell.workflowRun != null || shell.delegatedFrom != null) {
        continue;
      }
      if (!isListedThreadLineage(shell.lineage)) {
        continue;
      }
    }

    const records = yield* input.threadManagement
      .getThreadRecords(entry.id, ["messages"])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) {
      continue;
    }

    const userMessages = records.messages.filter((message) => message.role === "user");
    const firstUserMessage = userMessages[0];
    if (firstUserMessage === undefined) {
      continue;
    }
    if (isAutomatedUserMessage(firstUserMessage)) {
      continue;
    }

    let latestHumanUserMessage: OrchestrationV2ConversationMessage | undefined;
    for (let i = userMessages.length - 1; i >= 0; i -= 1) {
      const candidate = userMessages[i];
      if (candidate === undefined) continue;
      if (isAutomatedUserMessage(candidate)) continue;
      if (candidate.text.trim().length > 0) {
        latestHumanUserMessage = candidate;
        break;
      }
    }
    const snippetSource = latestHumanUserMessage?.text ?? firstUserMessage.text;
    const latestUserSnippet = collapseAndTrim(snippetSource, MAX_FOCUS_SNIPPET_CHARS);

    let projectMeta = projectCache.get(entry.projectId);
    if (projectMeta === undefined) {
      const projectOpt = yield* input.projectService
        .getById(entry.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(projectOpt)) {
        const project = projectOpt.value;
        const title = project.title.trim();
        const rootBase = pathBasename(project.workspaceRoot);
        const resolvedTitle =
          title.length > 0 ? title : rootBase.length > 0 ? rootBase : entry.projectId;
        projectMeta = {
          projectTitle: resolvedTitle,
          projectSlug: toProjectSlug(resolvedTitle),
        };
      } else {
        projectMeta = {
          projectTitle: entry.projectId,
          projectSlug: toProjectSlug(entry.projectId),
        };
      }
      projectCache.set(entry.projectId, projectMeta);
    }

    const title = collapseAndTrim(entry.title, MAX_FOCUS_TITLE_CHARS) || "(untitled)";
    const updatedAt = DateTime.formatIso(entry.updatedAt);
    threads.push({
      threadId: entry.id,
      projectId: entry.projectId,
      projectSlug: projectMeta.projectSlug,
      projectTitle: projectMeta.projectTitle,
      branch: shell?.branch ?? null,
      title,
      updatedAt,
      latestUserSnippet,
    });
  }

  const primaryThread = threads[0];
  const primaryTarget: ActiveFocusPrimaryTarget | null = primaryThread
    ? {
        projectId: primaryThread.projectId,
        threadId: primaryThread.threadId,
        projectSlug: primaryThread.projectSlug,
        branch: primaryThread.branch,
      }
    : null;

  const signature = buildActiveFocusSignature(threads);
  const formattedBlock = formatActiveFocusBlock({
    localTimeLabel,
    windowMs,
    threads,
  });

  return {
    nowIso,
    localTimeLabel,
    windowMs,
    threads,
    primaryTarget,
    signature,
    formattedBlock,
  };
});
