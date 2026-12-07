import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type Project,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { isSlashCommandMessage as defaultIsSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import type { ProjectOperationError } from "../project/ProjectService.ts";
import type { PluginServiceShape } from "./PluginService.ts";

const DEFAULT_PROJECT_SLUG = "general";

const AUTOMATED_EXTERNAL_MESSAGE_ID_PREFIXES = [
  "plugin-proxy:",
  "plugin:",
  "personal-heartbeat:",
  "slack-relay:",
] as const;

function isAutomatedTurnContextMessageId(messageId: string): boolean {
  return AUTOMATED_EXTERNAL_MESSAGE_ID_PREFIXES.some((prefix) => messageId.startsWith(prefix));
}

export function toTurnContextProjectSlug(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, "");

  if (normalized.length === 0 || !/[a-z0-9]/.test(normalized)) {
    return DEFAULT_PROJECT_SLUG;
  }

  return normalized;
}

export type TurnContextEligibleMessageFields = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "createdBy"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "notification"
  | "delegatedCompletion"
  | "idleCompaction"
  | "workflowScript"
>;

export type TurnContextHistoryMessage = TurnContextEligibleMessageFields &
  Pick<OrchestrationV2ConversationMessage, "role" | "text"> & {
    readonly attachments?: OrchestrationV2ConversationMessage["attachments"] | undefined;
  };

function isEligibleTurnContextMessage(message: TurnContextEligibleMessageFields): boolean {
  if (message.createdBy !== "user") return false;
  if (message.scheduledTaskId !== undefined) return false;
  if (message.senderThreadId !== undefined) return false;
  if (message.linkedSender !== undefined) return false;
  if (message.notification !== undefined) return false;
  if (message.delegatedCompletion !== undefined) return false;
  if (message.idleCompaction !== undefined) return false;
  if (message.workflowScript === true) return false;
  if (isAutomatedTurnContextMessageId(message.id)) return false;
  return true;
}

export interface TurnContextEligibilityInput {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "workflowRun">;
  readonly providerMessage: TurnContextEligibleMessageFields;
  readonly messages?: ReadonlyArray<TurnContextHistoryMessage> | undefined;
  readonly slashCommand: boolean;
  readonly compact?: boolean | undefined;
  readonly manualResume: boolean;
  readonly unsentResumeMessage?: unknown | undefined;
}

/**
 * Pure eligibility predicate deciding whether a turn is a direct top-level user prompt
 * eligible to receive plugin-contributed turn context blocks.
 */
export function isEligibleTurnContextTurn(input: TurnContextEligibilityInput): boolean {
  const { thread, providerMessage, messages, slashCommand, manualResume, unsentResumeMessage } =
    input;
  if (!isListedThreadLineage(thread.lineage)) return false;
  if (isDelegatedAppThread(thread)) return false;
  if (thread.workflowRun != null) return false;
  if (messages !== undefined) {
    const firstUserMessage = messages.find((message) => message.role === "user");
    if (firstUserMessage !== undefined && !isEligibleTurnContextMessage(firstUserMessage)) {
      return false;
    }
  }
  if (!isEligibleTurnContextMessage(providerMessage)) return false;
  if (slashCommand) return false;
  if (input.compact === true) return false;
  if (manualResume && unsentResumeMessage === undefined) return false;
  return true;
}

export interface HasDeliveredTurnContextPromptInput {
  readonly acceptedAttempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "nativeThreadId">
  >;
  readonly loadedNativeThreadId: string | null | undefined;
  readonly sameNativeThread: boolean;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId">>;
  readonly messages: ReadonlyArray<TurnContextHistoryMessage>;
  readonly currentRunOrdinal: number;
  readonly isSlashCommandMessage?: (
    message: Pick<OrchestrationV2ConversationMessage, "role" | "text">,
  ) => boolean;
  readonly importedNativeSession?: boolean | undefined;
  readonly nativeForkTransfer?: unknown | undefined;
  readonly portableForkFallback?: unknown | undefined;
}

/**
 * Returns `true` when the active native provider session already carries prior conversational
 * history from an eligible user prompt (an earlier delivered eligible non-slash user turn,
 * an imported v1 native session, or a native fork that did not fall back to portable handoff).
 */
export function hasDeliveredPromptOnNativeThread(
  input: HasDeliveredTurnContextPromptInput,
): boolean {
  if (input.importedNativeSession === true) {
    return true;
  }
  if (input.nativeForkTransfer !== undefined && input.portableForkFallback === undefined) {
    return true;
  }
  if (input.acceptedAttempts.length === 0) {
    return false;
  }

  const isSlashCommand = input.isSlashCommandMessage ?? defaultIsSlashCommandMessage;
  const hasRecordedNativeThreadId = input.acceptedAttempts.some(
    (attempt) => attempt.nativeThreadId !== undefined,
  );
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const messagesById = new Map(input.messages.map((message) => [message.id, message]));

  for (const attempt of input.acceptedAttempts) {
    const onCurrentNativeThread =
      attempt.nativeThreadId !== undefined
        ? input.loadedNativeThreadId != null &&
          attempt.nativeThreadId === input.loadedNativeThreadId
        : input.sameNativeThread && !hasRecordedNativeThreadId;
    if (!onCurrentNativeThread) {
      continue;
    }

    const sourceRun = runsById.get(attempt.runId);
    if (sourceRun === undefined || sourceRun.ordinal >= input.currentRunOrdinal) {
      continue;
    }

    const sourceMessage = messagesById.get(sourceRun.userMessageId);
    if (
      sourceMessage !== undefined &&
      (!isEligibleTurnContextMessage(sourceMessage) ||
        isSlashCommand(sourceMessage) ||
        isCompactionCommandMessage(sourceMessage))
    ) {
      continue;
    }

    return true;
  }

  return false;
}

export interface ResolveTurnPluginContextInput {
  readonly pluginService: Option.Option<
    Pick<PluginServiceShape, "hasEnabledTurnContextPlugins" | "collectTurnContexts">
  >;
  readonly projects: {
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<
      Option.Option<Pick<Project, "title" | "workspaceRoot">>,
      ProjectOperationError
    >;
  };
  readonly pathService: Pick<Path.Path, "basename">;
  readonly nowIso: string;
  readonly projection: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "id" | "projectId" | "lineage" | "delegatedFrom" | "workflowRun"
    >;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId">>;
    readonly messages: ReadonlyArray<TurnContextHistoryMessage>;
  };
  readonly acceptedAttempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "nativeThreadId">
  >;
  readonly loadedNativeThreadId: string | null | undefined;
  readonly sameNativeThread: boolean;
  readonly currentRunOrdinal: number;
  readonly providerMessage: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "role"
    | "text"
    | "attachments"
    | "createdBy"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
    | "notification"
    | "delegatedCompletion"
    | "idleCompaction"
    | "workflowScript"
  >;
  readonly slashCommand: boolean;
  readonly compact?: boolean | undefined;
  readonly manualResume: boolean;
  readonly unsentResumeMessage?: unknown | undefined;
  readonly importedNativeSession?: boolean | undefined;
  readonly nativeForkTransfer?: unknown | undefined;
  readonly portableForkFallback?: unknown | undefined;
  readonly isSlashCommandMessage?: (
    message: Pick<OrchestrationV2ConversationMessage, "role" | "text">,
  ) => boolean;
}

export interface ResolveTurnPluginContextResult {
  /**
   * True when at least one enabled plugin provides `contributes.turnContext`.
   * Callers must not fall back to legacy built-in context injection when `handled` is true.
   */
  readonly handled: boolean;
  readonly context: string;
}

/**
 * Resolves plugin-contributed turn context blocks for a provider turn start.
 * Performs zero I/O when `PluginService` is absent, no `turnContext` plugins are enabled,
 * the turn is ineligible, or the native session already has delivered eligible user history.
 * Degrades to `{ handled, context: "" }` on any failure.
 */
export const resolveTurnPluginContext = (
  input: ResolveTurnPluginContextInput,
): Effect.Effect<ResolveTurnPluginContextResult> => {
  if (Option.isNone(input.pluginService)) {
    return Effect.succeed({ handled: false, context: "" });
  }

  const service = input.pluginService.value;
  return Effect.gen(function* () {
    const hasProviders = yield* service
      .hasEnabledTurnContextPlugins()
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!hasProviders) {
      return { handled: false, context: "" };
    }

    const compact = input.compact ?? isCompactionCommandMessage(input.providerMessage);
    if (
      !isEligibleTurnContextTurn({
        thread: input.projection.thread,
        providerMessage: input.providerMessage,
        messages: input.projection.messages,
        slashCommand: input.slashCommand,
        compact,
        manualResume: input.manualResume,
        unsentResumeMessage: input.unsentResumeMessage,
      })
    ) {
      return { handled: true, context: "" };
    }

    const isFollowUpTurn = hasDeliveredPromptOnNativeThread({
      acceptedAttempts: input.acceptedAttempts,
      loadedNativeThreadId: input.loadedNativeThreadId,
      sameNativeThread: input.sameNativeThread,
      runs: input.projection.runs,
      messages: input.projection.messages,
      currentRunOrdinal: input.currentRunOrdinal,
      ...(input.isSlashCommandMessage === undefined
        ? {}
        : { isSlashCommandMessage: input.isSlashCommandMessage }),
      importedNativeSession: input.importedNativeSession === true,
      nativeForkTransfer: input.nativeForkTransfer,
      portableForkFallback: input.portableForkFallback,
    });

    if (isFollowUpTurn) {
      const hasFollowUpProviders = yield* service
        .hasEnabledTurnContextPlugins({ followUpOnly: true })
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (!hasFollowUpProviders) {
        return { handled: true, context: "" };
      }
    }

    const projectOption = yield* input.projects
      .getById(input.projection.thread.projectId, { includeDeleted: true })
      .pipe(Effect.catchCause(() => Effect.succeedNone));
    const project = Option.getOrUndefined(projectOption);
    const trimmedTitle = project?.title?.trim() ?? "";
    const workspaceRoot = project?.workspaceRoot ?? "";
    const workspaceName = workspaceRoot ? input.pathService.basename(workspaceRoot) : "";
    const projectSlug = toTurnContextProjectSlug(
      trimmedTitle || workspaceName || input.projection.thread.projectId,
    );

    const contexts = yield* service
      .collectTurnContexts({
        threadId: input.projection.thread.id,
        projectId: input.projection.thread.projectId,
        projectTitle: project?.title ?? "",
        projectSlug,
        workspaceRoot,
        userMessage: input.providerMessage.text,
        nowIso: input.nowIso,
        ...(isFollowUpTurn ? { isFollowUpTurn: true } : {}),
      })
      .pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])));

    const joined = contexts
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0)
      .join("\n\n");
    return { handled: true, context: joined };
  }).pipe(Effect.catchCause(() => Effect.succeed({ handled: false, context: "" })));
};
