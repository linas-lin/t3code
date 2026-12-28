import { MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import type { CtThreadOrigin } from "./ctThreadOrigin.ts";

export const MAX_THREAD_DETAIL_MESSAGES_LIMIT = 200;

export type CtThreadFeedVisibility = "visible" | "background";

export interface CtThreadRunStateSummary {
  readonly status: "working" | "blocked" | "done" | "idle";
  readonly isRunning: boolean;
  readonly activeRunId: string | null;
}

export interface CtThreadDetailExtensions {
  readonly tags: ReadonlyArray<string>;
  readonly visibility: CtThreadFeedVisibility;
  readonly origin?: CtThreadOrigin | undefined;
  readonly lastVisitedAt: string | null;
  readonly latestRunCompletedAt: string | null;
  readonly latestUserAuthoredMessageAt: string | null;
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly workflowRun?: OrchestrationV2ThreadShell["workflowRun"];
}

export interface CtThreadSummaryExtensions
  extends CtThreadRunStateSummary, CtThreadDetailExtensions {}

export type ParsedThreadDetailQuery =
  | {
      readonly ok: true;
      readonly afterMessageId?: MessageId | undefined;
      readonly limit?: number | undefined;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

function toIsoString(value: DateTime.Utc | string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return DateTime.formatIso(value);
}

function summarizeShellRunState(shell: OrchestrationV2ThreadShell): CtThreadRunStateSummary {
  const activeRunId =
    typeof shell.activeRunId === "string" && shell.activeRunId.length > 0
      ? shell.activeRunId
      : null;
  const isBlocked =
    (shell.pendingRuntimeRequest != null && shell.pendingRuntimeRequest.blocking !== false) ||
    shell.blockedOnThreadWait === true ||
    shell.hasActionableProposedPlan === true ||
    shell.activityRunStatus === "waiting" ||
    shell.status === "waiting";
  const isWorking =
    activeRunId !== null ||
    shell.activityRunStatus === "preparing" ||
    shell.activityRunStatus === "starting" ||
    shell.activityRunStatus === "running" ||
    shell.status === "preparing" ||
    shell.status === "starting" ||
    shell.status === "running" ||
    shell.status === "queued" ||
    (shell.runningSubagentCount ?? 0) > 0 ||
    (shell.pendingBackgroundTasks?.length ?? 0) > 0;

  if (isBlocked) {
    return { status: "blocked", isRunning: false, activeRunId };
  }
  if (isWorking) {
    return { status: "working", isRunning: true, activeRunId };
  }
  if (shell.status === "completed") {
    return { status: "done", isRunning: false, activeRunId: null };
  }
  return { status: "idle", isRunning: false, activeRunId: null };
}

function normalizeShellTags(shell: OrchestrationV2ThreadShell): ReadonlyArray<string> {
  if (!Array.isArray(shell.tags)) return [];
  return shell.tags.filter((tag): tag is string => typeof tag === "string");
}

function extractSearchParams(input: string | URL | URLSearchParams): URLSearchParams {
  if (input instanceof URLSearchParams) {
    return input;
  }
  if (input instanceof URL) {
    return input.searchParams;
  }
  if (input.startsWith("?")) {
    return new URLSearchParams(input.slice(1));
  }
  const queryIndex = input.indexOf("?");
  if (queryIndex !== -1) {
    return new URLSearchParams(input.slice(queryIndex + 1));
  }
  return new URLSearchParams();
}

export function buildThreadDetailExtensions(
  shell: OrchestrationV2ThreadShell,
  origin?: CtThreadOrigin,
): CtThreadDetailExtensions {
  const tags = normalizeShellTags(shell);
  const visibility: CtThreadFeedVisibility = tags.includes(CT_BACKGROUND_THREAD_TAG)
    ? "background"
    : "visible";
  return {
    tags,
    visibility,
    ...(origin !== undefined ? { origin } : {}),
    lastVisitedAt: toIsoString(shell.lastVisitedAt),
    latestRunCompletedAt: toIsoString(shell.latestRunCompletedAt),
    latestUserAuthoredMessageAt: toIsoString(shell.latestUserAuthoredMessageAt),
    ...(shell.delegatedFrom !== undefined ? { delegatedFrom: shell.delegatedFrom } : {}),
    ...(shell.workflowRun !== undefined ? { workflowRun: shell.workflowRun } : {}),
  };
}

export function buildThreadSummaryExtensions(
  shell: OrchestrationV2ThreadShell,
  runState?: CtThreadRunStateSummary,
  origin?: CtThreadOrigin,
): CtThreadSummaryExtensions {
  return {
    ...(runState ?? summarizeShellRunState(shell)),
    ...buildThreadDetailExtensions(shell, origin),
  };
}

export function parseThreadDetailQuery(
  urlOrParams: string | URL | URLSearchParams,
): ParsedThreadDetailQuery {
  const query = extractSearchParams(urlOrParams);
  const rawAfterMessageId = query.get("afterMessageId")?.trim() ?? "";
  const afterMessageId =
    rawAfterMessageId.length > 0 ? MessageId.make(rawAfterMessageId) : undefined;

  let limit: number | undefined;
  const rawLimit = query.get("limit");
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const parsedLimit = Number(rawLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || !Number.isInteger(parsedLimit)) {
      return {
        ok: false,
        error: `Query parameter 'limit' must be an integer between 1 and ${MAX_THREAD_DETAIL_MESSAGES_LIMIT}.`,
      };
    }
    limit = Math.min(parsedLimit, MAX_THREAD_DETAIL_MESSAGES_LIMIT);
  }

  return {
    ok: true,
    ...(afterMessageId !== undefined ? { afterMessageId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function buildThreadMessagesRecordFilter(
  query: Extract<ParsedThreadDetailQuery, { readonly ok: true }>,
): ProjectionRecordFilter | undefined {
  if (query.afterMessageId === undefined && query.limit === undefined) {
    return undefined;
  }
  return {
    ...(query.afterMessageId !== undefined ? { afterMessageId: query.afterMessageId } : {}),
    ...(query.limit !== undefined ? { messageLimit: query.limit } : {}),
  };
}

export function buildThreadMessageExtensions(
  message: Pick<OrchestrationV2ConversationMessage, "runId">,
): { readonly runId?: RunId | undefined } {
  return typeof message.runId === "string" && message.runId.length > 0
    ? { runId: message.runId }
    : {};
}

/**
 * Restores strict `(created_at ASC, message_id ASC)` cursor order matching
 * `ctProjectionMessageCursor.ts`, preventing `ProjectionStore.sortMessagesByTurnItemOrder`
 * from pushing notification / delegated-completion messages (which have no `user_message` or
 * `assistant_message` turn item) to the end behind newer replies.
 */
export function sortMessagesByCursorOrder<
  T extends Pick<OrchestrationV2ConversationMessage, "id" | "createdAt">,
>(messages: ReadonlyArray<T>): Array<T> {
  return messages.toSorted((left, right) => {
    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}
