import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { resolveAndApplyThreadGroup } from "../ctThreadGroups.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { validateSilentAuthInput } from "../preview/SilentAuthBrowser.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  buildThreadDetailExtensions,
  buildThreadMessageExtensions,
  buildThreadMessagesRecordFilter,
  buildThreadSummaryExtensions,
  parseThreadDetailQuery,
  sortMessagesByCursorOrder,
} from "./ctThreadFeedExtensions.ts";
import {
  classifyThreadOrigin,
  loadEarliestUserMessagesByThreadIds,
  type CtOriginMessageFields,
} from "./ctThreadOrigin.ts";
import {
  isValidPluginCapabilityName,
  PluginError,
  pluginErrorHttpStatus,
  type PluginCapabilityName,
  type PluginPermission,
} from "./pluginContract.ts";
import * as PluginService from "./PluginService.ts";
import {
  aggregateRunTokenUsage,
  createLocalCachedRateTableReader,
  listLogicalChainSubagentThreadIds,
  resolveLogicalRunChain,
  type ChildThreadUsageRecords,
  type PluginHostTokenUsage,
} from "./pluginRunUsage.ts";
import {
  computeHostRunnerCapabilities,
  computeProviderSandboxModes,
  findUnsafeReadOnlyModelOptionIds,
  inspectGitWorktree,
  isPluginHostProviderAvailable,
  parsePluginHostSandboxMode,
  PluginThreadSandboxStore,
  stripUnsafeReadOnlyModelOptions,
  supportsReadOnlySandboxDriver,
  supportsWorkspaceWriteSandboxDriver,
  workspaceWriteInitialRuntimeMode,
} from "./pluginThreadSandbox.ts";

const ROUTE_PREFIX = "/api/plugins/_host";
const MAX_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_WAIT_TIMEOUT_MS = MAX_WAIT_TIMEOUT_MS;
const WAIT_POLL_INTERVAL_MS = 100;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const CAPABILITY_FORWARD_TIMEOUT_MS = 60_000;
const DEFAULT_LIST_THREADS_LIMIT = 50;
const MAX_LIST_THREADS_LIMIT = 200;

// Providers without native JSON schema flags (e.g. ACP) validate raw text replies
// against TranscriptionPostProcessingOutput ({ transcription: string }).
const PLUGIN_TEXT_GENERATION_ENVELOPE_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing your full response to the prompt above (with newlines JSON-escaped as \\n). This JSON envelope overrides any plain-text or no-wrapper output-format instructions above; keep the requested content format inside the "transcription" string value. Do not include Markdown fences or commentary outside the JSON object.';

function wrapPluginTextGenerationPrompt(prompt: string): string {
  return `${prompt.trimEnd()}\n\n${PLUGIN_TEXT_GENERATION_ENVELOPE_INSTRUCTION}`;
}

function parseQueryParams(request: HttpServerRequest.HttpServerRequest): URLSearchParams {
  const { queryString } = extractRawPathnameAndQuery(request);
  return new URLSearchParams(queryString.startsWith("?") ? queryString.slice(1) : queryString);
}

function toIsoString(value: DateTime.Utc | string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return DateTime.formatIso(value);
}

function toEpochMillis(value: DateTime.Utc | string | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function resolveThreadLastActivityAt(
  shell: OrchestrationV2ThreadShell | null | undefined,
  extraCandidates?: ReadonlyArray<DateTime.Utc | string | null | undefined>,
): string | null {
  const candidates: Array<DateTime.Utc | string | null | undefined> = [];
  if (shell) {
    candidates.push(
      shell.updatedAt,
      shell.latestVisibleMessage?.updatedAt,
      shell.latestUserMessageAt,
    );
  }
  if (extraCandidates) {
    candidates.push(...extraCandidates);
  }
  let bestIso: string | null = null;
  let bestMs = 0;
  for (const candidate of candidates) {
    const ms = toEpochMillis(candidate);
    if (ms > bestMs) {
      const iso = toIsoString(candidate);
      if (iso !== null) {
        bestMs = ms;
        bestIso = iso;
      }
    }
  }
  return bestIso;
}

function summarizeThreadRunState(shell: OrchestrationV2ThreadShell): {
  readonly status: "working" | "blocked" | "done" | "idle";
  readonly isRunning: boolean;
  readonly activeRunId: string | null;
} {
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

function serializeThreadMessage(msg: OrchestrationV2ConversationMessage) {
  return {
    id: msg.id,
    role: msg.role,
    text: msg.text,
    createdAt: toIsoString(msg.createdAt),
    updatedAt: toIsoString(msg.updatedAt),
    streaming: msg.streaming,
    createdBy: msg.createdBy,
    ...(msg.scheduledTaskId !== undefined ? { scheduledTaskId: msg.scheduledTaskId } : {}),
    ...(msg.senderThreadId !== undefined ? { senderThreadId: msg.senderThreadId } : {}),
    ...(msg.linkedSender !== undefined ? { linkedSender: msg.linkedSender } : {}),
    ...(msg.notification !== undefined ? { notification: msg.notification } : {}),
    ...(msg.delegatedCompletion !== undefined
      ? { delegatedCompletion: msg.delegatedCompletion }
      : {}),
    ...(msg.idleCompaction !== undefined ? { idleCompaction: msg.idleCompaction } : {}),
    ...(msg.workflowScript !== undefined ? { workflowScript: msg.workflowScript } : {}),
    ...buildThreadMessageExtensions(msg),
  };
}

function isPluginCapabilityName(value: string): value is PluginCapabilityName {
  return isValidPluginCapabilityName(value);
}

function extractRawPathnameAndQuery(request: HttpServerRequest.HttpServerRequest): {
  readonly pathname: string;
  readonly queryString: string;
} {
  const rawUrl = request.originalUrl || request.url;
  const queryIndex = rawUrl.indexOf("?");
  const beforeQuery = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const queryString = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);
  let pathname = beforeQuery;
  if (/^https?:\/\//i.test(beforeQuery)) {
    const schemeEnd = beforeQuery.indexOf("://");
    const pathStart = beforeQuery.indexOf("/", schemeEnd + 3);
    pathname = pathStart === -1 ? "/" : beforeQuery.slice(pathStart);
  }
  return { pathname, queryString };
}

function extractCapabilitySubpath(
  request: HttpServerRequest.HttpServerRequest,
  capability: PluginCapabilityName,
):
  | { readonly ok: true; readonly subpath: string; readonly queryString: string }
  | { readonly ok: false; readonly error: string } {
  const { pathname, queryString } = extractRawPathnameAndQuery(request);
  const prefix = `${ROUTE_PREFIX}/capabilities/${capability}/`;
  if (!pathname.startsWith(prefix)) {
    return { ok: false, error: "Capability subpath must not be empty." };
  }
  const subpath = pathname.slice(prefix.length);
  if (subpath.length === 0 || subpath.startsWith("/")) {
    return { ok: false, error: "Capability subpath must not be empty." };
  }
  if (subpath.includes("\0") || /[\r\n\\]/.test(subpath) || /%00/i.test(subpath)) {
    return { ok: false, error: "Capability subpath contains invalid characters." };
  }
  if (/%2e|%2f|%5c/i.test(subpath)) {
    return {
      ok: false,
      error: "Capability subpath must not contain encoded path traversal sequences.",
    };
  }
  const segments = subpath.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return {
      ok: false,
      error: "Capability subpath must not contain path traversal segments ('.' or '..').",
    };
  }
  return { ok: true, subpath, queryString };
}

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);
const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

const jsonNoStore = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

const pluginErrorResponse = (error: PluginError) =>
  jsonNoStore(
    {
      error: error.message,
      code: error.code,
    },
    pluginErrorHttpStatus(error),
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWorkspaceStrategy(
  raw: unknown,
):
  | { readonly ok: true; readonly value: ThreadLaunchService.ThreadLaunchWorkspaceStrategy }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined) {
    return { ok: true, value: { type: "root" } };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: "Field 'workspaceStrategy' must be an object." };
  }
  if (raw.type === "root") {
    if (
      raw.branch !== undefined &&
      (typeof raw.branch !== "string" || raw.branch.trim().length === 0)
    ) {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.branch' must be a non-empty string.",
      };
    }
    return {
      ok: true,
      value: {
        type: "root",
        ...(raw.branch !== undefined ? { branch: raw.branch.trim() } : {}),
      },
    };
  }
  if (raw.type === "existing_worktree") {
    if (typeof raw.worktreePath !== "string" || raw.worktreePath.trim().length === 0) {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.worktreePath' must be a non-empty string.",
      };
    }
    if (
      raw.branch !== undefined &&
      (typeof raw.branch !== "string" || raw.branch.trim().length === 0)
    ) {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.branch' must be a non-empty string.",
      };
    }
    return {
      ok: true,
      value: {
        type: "existing_worktree",
        worktreePath: raw.worktreePath.trim(),
        ...(raw.branch !== undefined ? { branch: raw.branch.trim() } : {}),
      },
    };
  }
  if (raw.type === "worktree") {
    if (
      raw.baseRef !== undefined &&
      (typeof raw.baseRef !== "string" || raw.baseRef.trim().length === 0)
    ) {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.baseRef' must be a non-empty string.",
      };
    }
    if (
      raw.branch !== undefined &&
      (typeof raw.branch !== "string" || raw.branch.trim().length === 0)
    ) {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.branch' must be a non-empty string.",
      };
    }
    if (raw.startFromOrigin !== undefined && typeof raw.startFromOrigin !== "boolean") {
      return {
        ok: false,
        error: "Field 'workspaceStrategy.startFromOrigin' must be a boolean.",
      };
    }
    return {
      ok: true,
      value: {
        type: "worktree",
        baseRef: raw.baseRef !== undefined ? raw.baseRef.trim() : "HEAD",
        ...(raw.branch !== undefined ? { branch: raw.branch.trim() } : {}),
        ...(raw.startFromOrigin !== undefined ? { startFromOrigin: raw.startFromOrigin } : {}),
      },
    };
  }
  return {
    ok: false,
    error: "Field 'workspaceStrategy.type' must be 'root', 'worktree', or 'existing_worktree'.",
  };
}

interface RawAttachmentInput {
  readonly name: string;
  readonly mimeType: string;
  readonly dataBase64: string;
}

function parseAttachmentsInput(
  raw: unknown,
):
  | { readonly ok: true; readonly items: ReadonlyArray<RawAttachmentInput> }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined) {
    return { ok: true, items: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Field 'attachments' must be an array." };
  }
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      error: `Field 'attachments' exceeds maximum of ${MAX_ATTACHMENTS_PER_MESSAGE} items.`,
    };
  }
  const items: RawAttachmentInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) {
      return { ok: false, error: `attachments[${i}] must be an object.` };
    }
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
      return { ok: false, error: `attachments[${i}].name must be a non-empty string.` };
    }
    if (typeof entry.mimeType !== "string" || entry.mimeType.trim().length === 0) {
      return { ok: false, error: `attachments[${i}].mimeType must be a non-empty string.` };
    }
    if (typeof entry.dataBase64 !== "string" || entry.dataBase64.trim().length === 0) {
      return { ok: false, error: `attachments[${i}].dataBase64 must be a non-empty string.` };
    }
    items.push({
      name: entry.name.trim(),
      mimeType: entry.mimeType.trim(),
      dataBase64: entry.dataBase64.trim(),
    });
  }
  return { ok: true, items };
}

function decodeBase64Payload(raw: string): Uint8Array | null {
  const stripped = raw.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  if (
    stripped.length === 0 ||
    stripped.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)
  ) {
    return null;
  }
  const bytes = Buffer.from(stripped, "base64");
  return bytes.byteLength > 0 ? new Uint8Array(bytes) : null;
}

const persistImageAttachments = Effect.fn("PluginHostCallbackHttp.persistImageAttachments")(
  function* (
    fs: FileSystem.FileSystem,
    attachmentsDir: string,
    threadId: ThreadId,
    inputs: ReadonlyArray<RawAttachmentInput>,
  ) {
    if (inputs.length === 0) {
      return {
        attachments: [] as ReadonlyArray<ChatImageAttachment>,
        savedPaths: [] as ReadonlyArray<string>,
      };
    }

    yield* fs.makeDirectory(attachmentsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginError({
            code: "internal_error",
            message: `Failed to prepare attachments directory: ${cause.message}`,
            status: 500,
          }),
      ),
    );

    const attachments: ChatImageAttachment[] = [];
    const savedPaths: string[] = [];

    const cleanupSaved = Effect.forEach(
      savedPaths,
      (filePath) => fs.remove(filePath, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );

    for (let i = 0; i < inputs.length; i += 1) {
      const item = inputs[i]!;
      const rawMime = item.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
      const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      if (!isProviderSendTurnSupportedImageMimeType(normalizedMime)) {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "invalid_request",
          message: `attachments[${i}]: unsupported image mimeType "${item.mimeType}".`,
          status: 400,
        });
      }

      const bytes = decodeBase64Payload(item.dataBase64);
      if (!bytes) {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "invalid_request",
          message: `attachments[${i}]: invalid base64 image data.`,
          status: 400,
        });
      }
      if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "invalid_request",
          message: `attachments[${i}] ("${item.name}") exceeds the ${PROVIDER_SEND_TURN_MAX_IMAGE_BYTES}-byte image size limit.`,
          status: 400,
        });
      }

      const rawId = createAttachmentId(threadId);
      if (!rawId) {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "internal_error",
          message: `Failed to allocate attachment id for "${item.name}".`,
          status: 500,
        });
      }

      const attachment: ChatImageAttachment = {
        type: "image",
        id: ChatAttachmentId.make(rawId),
        name: item.name,
        mimeType: normalizedMime,
        sizeBytes: bytes.byteLength,
      };
      const targetPath = resolveAttachmentPath({
        attachmentsDir,
        attachment,
      });
      if (!targetPath) {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "internal_error",
          message: `Failed to resolve attachment path for "${item.name}".`,
          status: 500,
        });
      }

      const writeResult = yield* fs.writeFile(targetPath, bytes).pipe(Effect.result);
      if (writeResult._tag === "Failure") {
        yield* cleanupSaved;
        return yield* new PluginError({
          code: "internal_error",
          message: `Failed to write attachment "${item.name}": ${writeResult.failure.message}`,
          status: 500,
        });
      }

      attachments.push(attachment);
      savedPaths.push(targetPath);
    }

    return { attachments, savedPaths };
  },
);

function followRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  startRun: OrchestrationV2Run,
): { readonly finalRun: OrchestrationV2Run; readonly chainIds: ReadonlySet<string> } {
  const chainIds = new Set<string>([startRun.id]);
  let current = startRun;
  for (let hops = 0; hops < runs.length; hops += 1) {
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (!next || chainIds.has(next.id)) {
      break;
    }
    chainIds.add(next.id);
    current = next;
  }
  return { finalRun: current, chainIds };
}

function findTargetRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  options: { readonly runId?: string | undefined; readonly afterMessageId?: string | undefined },
): {
  readonly baseRun: OrchestrationV2Run;
  readonly finalRun: OrchestrationV2Run;
  readonly chainIds: ReadonlySet<string>;
} | null {
  if (runs.length === 0) {
    return null;
  }

  let baseRun: OrchestrationV2Run | undefined;
  if (options.runId !== undefined) {
    baseRun = runs.find((run) => run.id === options.runId);
  } else if (options.afterMessageId !== undefined) {
    const matching = runs
      .filter((run) => run.userMessageId === options.afterMessageId)
      .toSorted((left, right) => right.ordinal - left.ordinal);
    baseRun = matching[0];
  } else {
    baseRun = runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
  }

  if (!baseRun) {
    return null;
  }
  return { baseRun, ...followRestartContinuation(runs, baseRun) };
}

function findAssistantReplyText(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  chainIds: ReadonlySet<string>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (
      msg &&
      msg.role === "assistant" &&
      msg.runId !== null &&
      chainIds.has(msg.runId) &&
      typeof msg.text === "string" &&
      msg.text.trim().length > 0
    ) {
      return msg.text.trim();
    }
  }
  return null;
}

function buildIds(
  pluginId: string,
  action: "launch" | "send",
  commandUuid: string,
  messageUuid: string,
  skipPersonalContext: boolean,
  externalProxy: boolean,
): { readonly commandId: CommandId; readonly messageId: MessageId } {
  if (externalProxy) {
    return {
      commandId: CommandId.make(`plugin:${pluginId}:${action}:${commandUuid}`),
      messageId: MessageId.make(`plugin-proxy:${pluginId}:msg:${messageUuid}`),
    };
  }
  if (skipPersonalContext) {
    return {
      commandId: CommandId.make(`plugin:${pluginId}:${action}:${commandUuid}`),
      messageId: MessageId.make(`plugin:${pluginId}:msg:${messageUuid}`),
    };
  }
  return {
    commandId: CommandId.make(`plugin-ctx:${pluginId}:${action}:${commandUuid}`),
    messageId: MessageId.make(`plugin-ctx:${pluginId}:msg:${messageUuid}`),
  };
}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const pluginService = yield* PluginService.PluginService;
    const projectService = yield* ProjectService.ProjectService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
    const textGeneration = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    const serverBrowserOption = yield* Effect.serviceOption(ServerBrowser.ServerBrowser);
    const sandboxStoreOption = yield* Effect.serviceOption(PluginThreadSandboxStore);
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const localRateTableReader = createLocalCachedRateTableReader(
      fs,
      pathService,
      serverConfig.stateDir,
    );

    const loadSubagentChildThreads = Effect.fn("PluginHostCallbackHttp.loadSubagentChildThreads")(
      function* (
        rootThreadId: ThreadId,
        initialChildIds: ReadonlyArray<string>,
      ): Effect.fn.Return<ReadonlyMap<string, ChildThreadUsageRecords>> {
        const result = new Map<string, ChildThreadUsageRecords>();
        if (initialChildIds.length === 0) {
          return result;
        }
        const visited = new Set<string>([rootThreadId]);
        let frontier: string[] = [];
        for (const id of initialChildIds) {
          if (!visited.has(id)) {
            visited.add(id);
            frontier.push(id);
          }
        }
        const MAX_DEPTH = 4;
        for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
          const loaded = yield* Effect.forEach(
            frontier,
            (childId) =>
              threadManagement
                .getThreadRecords(ThreadId.make(childId), [
                  "runs",
                  "attempts",
                  "providerTurns",
                  "messages",
                  "subagents",
                ])
                .pipe(
                  Effect.map((records) => ({ childId, records })),
                  Effect.orElseSucceed(() => ({ childId, records: null })),
                ),
            { concurrency: 4 },
          );
          const nextFrontier: string[] = [];
          for (const { childId, records } of loaded) {
            if (!records) continue;
            const childRuns = Array.isArray(records.runs) ? records.runs : [];
            const childAttempts = Array.isArray(records.attempts) ? records.attempts : [];
            const childTurns = Array.isArray(records.providerTurns) ? records.providerTurns : [];
            const childMessages = Array.isArray(records.messages) ? records.messages : [];
            const childSubagents = Array.isArray(records.subagents) ? records.subagents : [];
            result.set(childId, {
              runs: childRuns,
              attempts: childAttempts,
              providerTurns: childTurns,
              messages: childMessages,
              subagents: childSubagents,
            });
            for (const nested of childSubagents) {
              if (nested.childThreadId && !visited.has(nested.childThreadId)) {
                visited.add(nested.childThreadId);
                nextFrontier.push(nested.childThreadId);
              }
            }
          }
          frontier = nextFrontier;
        }
        return result;
      },
    );

    const readRunUsageSnapshot = Effect.fn("PluginHostCallbackHttp.readRunUsageSnapshot")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly anchorRunId: string | null;
        readonly isTerminal: boolean;
      }): Effect.fn.Return<{
        readonly logicalRunId: string | null;
        readonly usage: PluginHostTokenUsage | null;
      }> {
        if (!input.anchorRunId) {
          return { logicalRunId: null, usage: null };
        }
        return yield* Effect.gen(function* () {
          const records = yield* threadManagement
            .getThreadRecords(input.threadId, [
              "runs",
              "attempts",
              "providerTurns",
              "messages",
              "subagents",
            ])
            .pipe(Effect.orElseSucceed(() => null));
          if (records === null) {
            return { logicalRunId: null, usage: null };
          }
          const runs = Array.isArray(records.runs) ? records.runs : [];
          const attempts = Array.isArray(records.attempts) ? records.attempts : [];
          const providerTurns = Array.isArray(records.providerTurns) ? records.providerTurns : [];
          const messages = Array.isArray(records.messages) ? records.messages : [];
          const subagents = Array.isArray(records.subagents) ? records.subagents : [];
          const anchorRun = runs.find((run) => run.id === input.anchorRunId);
          if (!anchorRun) {
            return { logicalRunId: null, usage: null };
          }
          const childIds = listLogicalChainSubagentThreadIds({
            runs,
            anchorRun,
            messages,
            subagents,
          });
          const childThreads = yield* loadSubagentChildThreads(input.threadId, childIds);
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          const { rateTable, priceOverrides } = yield* localRateTableReader.read(
            settings?.usagePriceOverrides,
          );
          const usage = aggregateRunTokenUsage({
            runs,
            attempts,
            providerTurns,
            messages,
            subagents,
            childThreads,
            anchorRun,
            isTerminal: input.isTerminal,
            rateTable,
            priceOverrides,
          });
          if (usage.providerTurnCount === 0 && !usage.subagentUsage && !usage.otherUsage) {
            return { logicalRunId: null, usage: null };
          }
          return {
            logicalRunId: usage.logicalRunId,
            usage,
          };
        }).pipe(Effect.catchCause(() => Effect.succeed({ logicalRunId: null, usage: null })));
      },
    );

    const authenticateHostCallback = Effect.fn("PluginHostCallbackHttp.authenticate")(function* (
      requiredPermission?: PluginPermission,
    ) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const pluginId = request.headers["x-ct-plugin-id"]?.trim() ?? "";
      const token = request.headers["x-ct-plugin-token"]?.trim() ?? "";
      if (pluginId.length === 0 || token.length === 0) {
        return yield* new PluginError({
          code: "forbidden",
          message: "Missing x-ct-plugin-id or x-ct-plugin-token header.",
          status: 401,
        });
      }
      yield* pluginService.verifyHostCallback(pluginId, token, requiredPermission);
      return pluginId;
    });

    const projectsRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/projects`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const snapshotResult = yield* projectService.snapshot.pipe(Effect.result);
        if (snapshotResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to list projects: ${snapshotResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        const projects = snapshotResult.success.projects
          .filter((project) => project.deletedAt === null)
          .map((project) => ({
            id: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
          }));

        return jsonNoStore({ projects });
      }),
    );

    const providersRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/providers`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const rawProviders = yield* providerRegistry.getProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        const sandboxStoreAvailable = Option.isSome(sandboxStoreOption);
        const providers = rawProviders.map((provider) => ({
          id: provider.instanceId,
          driverKind: provider.driver,
          name: provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
          available: isPluginHostProviderAvailable(provider),
          sandboxModes: computeProviderSandboxModes(provider, {
            settings,
            sandboxStoreAvailable,
          }),
          models: provider.models.map((model) => ({
            slug: model.slug,
            name: model.name,
            ...(model.isDefault !== undefined ? { isDefault: model.isDefault } : {}),
            ...(model.capabilities?.optionDescriptors &&
            model.capabilities.optionDescriptors.length > 0
              ? { options: model.capabilities.optionDescriptors }
              : {}),
          })),
        }));

        const capabilities = computeHostRunnerCapabilities(rawProviders, {
          settings,
          sandboxStoreAvailable,
        });
        return jsonNoStore({
          providers,
          capabilities,
          ...(settings?.defaultModelSelection != null
            ? { defaultModelSelection: settings.defaultModelSelection }
            : {}),
          ...(settings?.textGenerationModelSelection != null
            ? { textGenerationModelSelection: settings.textGenerationModelSelection }
            : {}),
        });
      }),
    );

    const createThreadRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/threads`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        const pluginId = auth.success;

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.projectId !== undefined &&
          (typeof body.projectId !== "string" || body.projectId.trim().length === 0)
        ) {
          return jsonNoStore(
            { error: "Field 'projectId' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (body.projectId === undefined && Option.isNone(managedFolders)) {
          return jsonNoStore(
            { error: "Field 'projectId' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
          return jsonNoStore(
            { error: "Field 'prompt' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (body.title !== undefined && typeof body.title !== "string") {
          return jsonNoStore(
            { error: "Field 'title' must be a string.", code: "invalid_request" },
            400,
          );
        }
        if (body.groupTag !== undefined && typeof body.groupTag !== "string") {
          return jsonNoStore(
            { error: "Field 'groupTag' must be a string.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.skipPersonalContext !== undefined &&
          typeof body.skipPersonalContext !== "boolean"
        ) {
          return jsonNoStore(
            { error: "Field 'skipPersonalContext' must be a boolean.", code: "invalid_request" },
            400,
          );
        }
        if (body.externalProxy !== undefined && typeof body.externalProxy !== "boolean") {
          return jsonNoStore(
            { error: "Field 'externalProxy' must be a boolean.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.visibility !== undefined &&
          body.visibility !== null &&
          body.visibility !== "default" &&
          body.visibility !== "background"
        ) {
          return jsonNoStore(
            {
              error: 'Field \'visibility\' must be "default" or "background".',
              code: "invalid_request",
            },
            400,
          );
        }
        const isBackgroundVisibility = body.visibility === "background";

        let runtimeMode = DEFAULT_RUNTIME_MODE;
        if (body.runtimeMode !== undefined) {
          const decodedMode = decodeRuntimeMode(body.runtimeMode);
          if (Option.isNone(decodedMode)) {
            return jsonNoStore(
              { error: "Field 'runtimeMode' is invalid.", code: "invalid_request" },
              400,
            );
          }
          runtimeMode = decodedMode.value;
        }

        let interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;
        if (body.interactionMode !== undefined) {
          const decodedInteractionMode = decodeInteractionMode(body.interactionMode);
          if (Option.isNone(decodedInteractionMode)) {
            return jsonNoStore(
              { error: "Field 'interactionMode' is invalid.", code: "invalid_request" },
              400,
            );
          }
          interactionMode = decodedInteractionMode.value;
        }

        const parsedWorkspaceStrategy = parseWorkspaceStrategy(body.workspaceStrategy);
        if (!parsedWorkspaceStrategy.ok) {
          return jsonNoStore(
            { error: parsedWorkspaceStrategy.error, code: "invalid_request" },
            400,
          );
        }
        const workspaceStrategy = parsedWorkspaceStrategy.value;

        const parsedSandboxMode = parsePluginHostSandboxMode(body.sandboxMode);
        if (!parsedSandboxMode.ok) {
          return jsonNoStore({ error: parsedSandboxMode.error, code: "invalid_sandbox_mode" }, 400);
        }
        const sandboxMode = parsedSandboxMode.mode;

        const parsedAttachments = parseAttachmentsInput(body.attachments);
        if (!parsedAttachments.ok) {
          return jsonNoStore({ error: parsedAttachments.error, code: "invalid_request" }, 400);
        }

        let projectId: ProjectId;
        if (typeof body.projectId === "string") {
          projectId = ProjectId.make(body.projectId.trim());
        } else {
          if (Option.isNone(managedFolders)) {
            return jsonNoStore(
              { error: "Field 'projectId' must be a non-empty string.", code: "invalid_request" },
              400,
            );
          }
          const scratchResult = yield* managedFolders.value.ensureScratchProject.pipe(
            Effect.result,
          );
          if (scratchResult._tag === "Failure") {
            const isUnavailable = scratchResult.failure._tag === "ScratchUnavailableError";
            return jsonNoStore(
              {
                error: `Failed to resolve scratch project: ${scratchResult.failure.message}`,
                code: isUnavailable ? "invalid_request" : "internal_error",
              },
              isUnavailable ? 400 : 500,
            );
          }
          projectId = scratchResult.success.projectId;
        }
        const projectOptResult = yield* projectService.getById(projectId).pipe(Effect.result);
        if (projectOptResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to resolve project: ${projectOptResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        if (Option.isNone(projectOptResult.success)) {
          return jsonNoStore(
            { error: `Project "${projectId}" was not found.`, code: "not_found" },
            404,
          );
        }
        const project = projectOptResult.success.value;

        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        const rawProviders = yield* providerRegistry.getProviders.pipe(
          Effect.orElseSucceed(() => []),
        );
        const hostCapabilities = computeHostRunnerCapabilities(rawProviders, {
          settings,
          sandboxStoreAvailable: Option.isSome(sandboxStoreOption),
        });

        if (sandboxMode === "workspace_write" || sandboxMode === "full_access") {
          if (!hostCapabilities.sandboxModes.includes(sandboxMode)) {
            return jsonNoStore(
              {
                error: `Host does not support sandboxMode "${sandboxMode}".`,
                code: "sandbox_mode_unsupported",
              },
              400,
            );
          }
        }
        if (
          sandboxMode === "workspace_write" &&
          workspaceStrategy.type !== "worktree" &&
          workspaceStrategy.type !== "existing_worktree"
        ) {
          return jsonNoStore(
            {
              error:
                'sandboxMode "workspace_write" requires an isolated worktree workspaceStrategy ("worktree" or "existing_worktree").',
              code: "invalid_request",
            },
            400,
          );
        }
        if (sandboxMode === "workspace_write" && workspaceStrategy.type === "existing_worktree") {
          const [projectReal, worktreeReal] = yield* Effect.all([
            fs
              .realPath(project.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => pathService.resolve(project.workspaceRoot))),
            fs.realPath(workspaceStrategy.worktreePath).pipe(Effect.orElseSucceed(() => null)),
          ]);
          if (worktreeReal === null || worktreeReal === projectReal) {
            return jsonNoStore(
              {
                error:
                  'sandboxMode "workspace_write" requires an existing isolated linked git worktree distinct from the project main checkout.',
                code: "invalid_request",
              },
              400,
            );
          }
          const [worktreeGit, projectGit] = yield* Effect.all([
            inspectGitWorktree(worktreeReal, fs, pathService),
            inspectGitWorktree(projectReal, fs, pathService),
          ]);
          const [worktreeCommonReal, projectCommonReal] = yield* Effect.all([
            worktreeGit.commonDir
              ? fs
                  .realPath(worktreeGit.commonDir)
                  .pipe(Effect.orElseSucceed(() => worktreeGit.commonDir))
              : Effect.succeed(null),
            projectGit.commonDir
              ? fs
                  .realPath(projectGit.commonDir)
                  .pipe(Effect.orElseSucceed(() => projectGit.commonDir))
              : Effect.succeed(null),
          ]);
          if (
            !worktreeGit.isLinkedWorktree ||
            projectCommonReal === null ||
            worktreeCommonReal !== projectCommonReal
          ) {
            return jsonNoStore(
              {
                error:
                  "workspaceStrategy.worktreePath must be an isolated linked git worktree belonging to this project, not the main checkout.",
                code: "invalid_request",
              },
              400,
            );
          }
        }

        let modelSelection: ModelSelection | null = null;
        if (body.modelSelection !== undefined) {
          const decoded = decodeModelSelection(body.modelSelection);
          if (Option.isNone(decoded)) {
            return jsonNoStore(
              {
                error: "Field 'modelSelection' must specify valid provider and model.",
                code: "invalid_request",
              },
              400,
            );
          }
          modelSelection = decoded.value;
        } else {
          if (settings) {
            const projectDefault =
              resolveProjectSettings(settings, project.id, project).settings
                .defaultModelSelection ?? null;
            if (projectDefault) {
              if (sandboxMode === "read_only") {
                const defaultProvider = rawProviders.find(
                  (provider) => provider.instanceId === projectDefault.instanceId,
                );
                if (
                  defaultProvider !== undefined &&
                  isPluginHostProviderAvailable(defaultProvider) &&
                  supportsReadOnlySandboxDriver(
                    defaultProvider.driver,
                    defaultProvider.instanceId,
                    settings,
                  )
                ) {
                  modelSelection = stripUnsafeReadOnlyModelOptions(projectDefault);
                }
              } else if (sandboxMode === "workspace_write") {
                const defaultProvider = rawProviders.find(
                  (provider) => provider.instanceId === projectDefault.instanceId,
                );
                if (
                  defaultProvider !== undefined &&
                  isPluginHostProviderAvailable(defaultProvider) &&
                  supportsWorkspaceWriteSandboxDriver(defaultProvider.driver)
                ) {
                  modelSelection = projectDefault;
                }
              } else {
                modelSelection = projectDefault;
              }
            }
          }
          if (!modelSelection) {
            const firstReady =
              sandboxMode === "read_only"
                ? (rawProviders.find(
                    (p) =>
                      p.enabled &&
                      p.models.length > 0 &&
                      isPluginHostProviderAvailable(p) &&
                      supportsReadOnlySandboxDriver(p.driver, p.instanceId, settings),
                  ) ?? rawProviders.find((p) => p.enabled && p.models.length > 0))
                : sandboxMode === "workspace_write"
                  ? (rawProviders.find(
                      (p) =>
                        p.enabled &&
                        p.models.length > 0 &&
                        isPluginHostProviderAvailable(p) &&
                        supportsWorkspaceWriteSandboxDriver(p.driver),
                    ) ?? rawProviders.find((p) => p.enabled && p.models.length > 0))
                  : rawProviders.find((p) => p.enabled && p.models.length > 0);
            if (firstReady && firstReady.models[0]) {
              modelSelection = {
                instanceId: firstReady.instanceId,
                model: firstReady.models[0].slug,
              };
            }
          }
        }

        if (!modelSelection) {
          return jsonNoStore(
            {
              error: "No modelSelection provided and no default provider/model is available.",
              code: "invalid_request",
            },
            400,
          );
        }

        if (sandboxMode === "read_only") {
          const selectedProvider = rawProviders.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          );
          const unsafeOptionIds = findUnsafeReadOnlyModelOptionIds(modelSelection.options);
          const supported =
            Option.isSome(sandboxStoreOption) &&
            selectedProvider !== undefined &&
            isPluginHostProviderAvailable(selectedProvider) &&
            supportsReadOnlySandboxDriver(
              selectedProvider.driver,
              selectedProvider.instanceId,
              settings,
            ) &&
            unsafeOptionIds.length === 0;
          if (!supported) {
            return jsonNoStore(
              {
                error:
                  selectedProvider === undefined
                    ? `Provider "${modelSelection.instanceId}" is unavailable and cannot enforce sandboxMode "read_only".`
                    : unsafeOptionIds.length > 0
                      ? `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") cannot enforce sandboxMode "read_only" with unsafe model options: ${unsafeOptionIds.join(", ")}.`
                      : `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") does not support enforced sandboxMode "read_only" with the requested options.`,
                code: "read_only_sandbox_unsupported",
              },
              400,
            );
          }
          runtimeMode = "approval-required";
        } else if (sandboxMode === "workspace_write") {
          const selectedProvider = rawProviders.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          );
          const supported =
            Option.isSome(sandboxStoreOption) &&
            selectedProvider !== undefined &&
            isPluginHostProviderAvailable(selectedProvider) &&
            supportsWorkspaceWriteSandboxDriver(selectedProvider.driver);
          if (!supported) {
            return jsonNoStore(
              {
                error:
                  selectedProvider === undefined
                    ? `Provider "${modelSelection.instanceId}" is unavailable and cannot enforce sandboxMode "workspace_write".`
                    : `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") does not support enforced sandboxMode "workspace_write".`,
                code: "workspace_write_sandbox_unsupported",
              },
              400,
            );
          }
          runtimeMode = workspaceWriteInitialRuntimeMode(selectedProvider.driver);
        }

        const threadId = ThreadId.make(yield* randomUuidV4);
        const launchUuid = yield* randomUuidV4;
        const msgUuid = yield* randomUuidV4;
        const externalProxy = body.externalProxy === true;
        const skipPersonalContext = externalProxy || body.skipPersonalContext !== false;
        const { commandId, messageId } = buildIds(
          pluginId,
          "launch",
          launchUuid,
          msgUuid,
          skipPersonalContext,
          externalProxy,
        );

        const persistedResult = yield* persistImageAttachments(
          fs,
          serverConfig.attachmentsDir,
          threadId,
          parsedAttachments.items,
        ).pipe(Effect.result);
        if (persistedResult._tag === "Failure") {
          return pluginErrorResponse(persistedResult.failure);
        }
        const { attachments, savedPaths } = persistedResult.success;

        const persistedSandboxMode =
          sandboxMode === "read_only" || sandboxMode === "workspace_write"
            ? sandboxMode
            : undefined;
        if (persistedSandboxMode !== undefined && Option.isSome(sandboxStoreOption)) {
          const sandboxPersistResult = yield* sandboxStoreOption.value
            .set(threadId, persistedSandboxMode)
            .pipe(Effect.result);
          if (sandboxPersistResult._tag === "Failure") {
            yield* Effect.forEach(
              savedPaths,
              (filePath) => fs.remove(filePath, { force: true }).pipe(Effect.ignore),
              { discard: true },
            );
            return jsonNoStore(
              {
                error: `Failed to persist ${persistedSandboxMode} sandbox state: ${sandboxPersistResult.failure.message}`,
                code: "internal_error",
              },
              500,
            );
          }
        }

        const trimmedTitle = body.title?.trim() ?? "";
        const launchResult = yield* threadLaunch
          .launch({
            commandId,
            threadId,
            projectId: project.id,
            title: trimmedTitle.length > 0 ? trimmedTitle : `Plugin: ${pluginId}`,
            titleRenamed: trimmedTitle.length > 0,
            ...(isBackgroundVisibility ? { tags: [CT_BACKGROUND_THREAD_TAG] } : {}),
            modelSelection,
            runtimeMode,
            interactionMode,
            workspaceStrategy,
            initialMessage: {
              messageId,
              text: body.prompt,
              attachments,
            },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);

        if (launchResult._tag === "Failure") {
          if (persistedSandboxMode !== undefined && Option.isSome(sandboxStoreOption)) {
            yield* sandboxStoreOption.value.remove(threadId).pipe(Effect.ignore);
          }
          yield* Effect.forEach(
            savedPaths,
            (filePath) => fs.remove(filePath, { force: true }).pipe(Effect.ignore),
            { discard: true },
          );
          return jsonNoStore(
            {
              error: `Failed to launch thread: ${launchResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        const launchedThreadId = launchResult.success.threadId;
        if (
          persistedSandboxMode !== undefined &&
          Option.isSome(sandboxStoreOption) &&
          launchedThreadId !== threadId
        ) {
          yield* sandboxStoreOption.value
            .set(launchedThreadId, persistedSandboxMode)
            .pipe(Effect.ignore);
          yield* sandboxStoreOption.value.remove(threadId).pipe(Effect.ignore);
        }
        if (body.groupTag !== undefined && body.groupTag.trim().length > 0) {
          yield* resolveAndApplyThreadGroup(threadManagement, {
            commandId: CommandId.make(`${commandId}:group`),
            threadId: launchedThreadId,
            groupName: body.groupTag,
          }).pipe(Effect.ignore);
        }

        const launchedShell = yield* threadManagement
          .getThreadShell(launchedThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        const projectedThread = launchResult.success.projection?.thread;
        const worktreePath =
          typeof launchedShell?.worktreePath === "string"
            ? launchedShell.worktreePath
            : typeof projectedThread?.worktreePath === "string"
              ? projectedThread.worktreePath
              : null;
        const branch =
          typeof launchedShell?.branch === "string"
            ? launchedShell.branch
            : typeof projectedThread?.branch === "string"
              ? projectedThread.branch
              : null;

        const launchedRunId =
          launchResult.success.projection?.runs.find((run) => run.userMessageId === messageId)
            ?.id ?? null;

        return jsonNoStore({
          threadId: launchedThreadId,
          commandId,
          messageId,
          ...(launchedRunId !== null ? { runId: launchedRunId } : {}),
          worktreePath,
          branch,
        });
      }),
    );

    const sendMessageRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/threads/:threadId/messages`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        const pluginId = auth.success;

        const params = yield* HttpRouter.params;
        const rawThreadId = params.threadId?.trim() ?? "";
        if (rawThreadId.length === 0) {
          return jsonNoStore(
            { error: "Missing threadId parameter.", code: "invalid_request" },
            400,
          );
        }
        const threadId = ThreadId.make(rawThreadId);

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
          return jsonNoStore(
            { error: "Field 'prompt' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.skipPersonalContext !== undefined &&
          typeof body.skipPersonalContext !== "boolean"
        ) {
          return jsonNoStore(
            { error: "Field 'skipPersonalContext' must be a boolean.", code: "invalid_request" },
            400,
          );
        }
        if (body.externalProxy !== undefined && typeof body.externalProxy !== "boolean") {
          return jsonNoStore(
            { error: "Field 'externalProxy' must be a boolean.", code: "invalid_request" },
            400,
          );
        }

        let modelSelection: ModelSelection | undefined;
        if (body.modelSelection !== undefined) {
          const decoded = decodeModelSelection(body.modelSelection);
          if (Option.isNone(decoded)) {
            return jsonNoStore(
              {
                error: "Field 'modelSelection' must specify valid provider and model.",
                code: "invalid_request",
              },
              400,
            );
          }
          modelSelection = decoded.value;
        }

        const parsedAttachments = parseAttachmentsInput(body.attachments);
        if (!parsedAttachments.ok) {
          return jsonNoStore({ error: parsedAttachments.error, code: "invalid_request" }, 400);
        }

        const shellResult = yield* threadManagement.getThreadShell(threadId).pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to look up thread: ${shellResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const shell = shellResult.success;
        if (shell === null) {
          return jsonNoStore(
            { error: `Thread "${threadId}" was not found.`, code: "not_found" },
            404,
          );
        }

        const existingSandboxMode = Option.isSome(sandboxStoreOption)
          ? yield* sandboxStoreOption.value.get(threadId)
          : undefined;
        if (existingSandboxMode === "read_only") {
          const effectiveSelection = modelSelection ?? shell.modelSelection;
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          const rawProviders = yield* providerRegistry.getProviders.pipe(
            Effect.orElseSucceed(() => []),
          );
          const selectedProvider = rawProviders.find(
            (provider) => provider.instanceId === effectiveSelection.instanceId,
          );
          const unsafeOptionIds = findUnsafeReadOnlyModelOptionIds(effectiveSelection.options);
          const supported =
            selectedProvider !== undefined &&
            isPluginHostProviderAvailable(selectedProvider) &&
            supportsReadOnlySandboxDriver(
              selectedProvider.driver,
              selectedProvider.instanceId,
              settings,
            ) &&
            unsafeOptionIds.length === 0;
          if (!supported) {
            return jsonNoStore(
              {
                error:
                  selectedProvider === undefined
                    ? `Provider "${effectiveSelection.instanceId}" is unavailable and cannot preserve sandboxMode "read_only" for thread "${threadId}".`
                    : unsafeOptionIds.length > 0
                      ? `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") cannot preserve sandboxMode "read_only" for thread "${threadId}" with unsafe model options: ${unsafeOptionIds.join(", ")}.`
                      : `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") does not support enforced sandboxMode "read_only" for thread "${threadId}".`,
                code: "read_only_sandbox_unsupported",
              },
              400,
            );
          }
        } else if (existingSandboxMode === "workspace_write") {
          const effectiveSelection = modelSelection ?? shell.modelSelection;
          const rawProviders = yield* providerRegistry.getProviders.pipe(
            Effect.orElseSucceed(() => []),
          );
          const selectedProvider = rawProviders.find(
            (provider) => provider.instanceId === effectiveSelection.instanceId,
          );
          const supported =
            selectedProvider !== undefined &&
            isPluginHostProviderAvailable(selectedProvider) &&
            supportsWorkspaceWriteSandboxDriver(selectedProvider.driver);
          if (!supported) {
            return jsonNoStore(
              {
                error:
                  selectedProvider === undefined
                    ? `Provider "${effectiveSelection.instanceId}" is unavailable and cannot preserve sandboxMode "workspace_write" for thread "${threadId}".`
                    : `Provider "${selectedProvider.instanceId}" (driver "${selectedProvider.driver}") does not support enforced sandboxMode "workspace_write" for thread "${threadId}".`,
                code: "workspace_write_sandbox_unsupported",
              },
              400,
            );
          }
        }

        const sendUuid = yield* randomUuidV4;
        const msgUuid = yield* randomUuidV4;
        const externalProxy = body.externalProxy === true;
        const skipPersonalContext = externalProxy || body.skipPersonalContext !== false;
        const { commandId, messageId } = buildIds(
          pluginId,
          "send",
          sendUuid,
          msgUuid,
          skipPersonalContext,
          externalProxy,
        );

        const persistedResult = yield* persistImageAttachments(
          fs,
          serverConfig.attachmentsDir,
          threadId,
          parsedAttachments.items,
        ).pipe(Effect.result);
        if (persistedResult._tag === "Failure") {
          return pluginErrorResponse(persistedResult.failure);
        }
        const { attachments, savedPaths } = persistedResult.success;

        const sendResult = yield* threadManagement
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: body.prompt,
            attachments,
            ...(modelSelection !== undefined ? { modelSelection } : {}),
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);

        if (sendResult._tag === "Failure") {
          yield* Effect.forEach(
            savedPaths,
            (filePath) => fs.remove(filePath, { force: true }).pipe(Effect.ignore),
            { discard: true },
          );
          const status =
            sendResult.failure._tag === "ThreadManagementThreadNotFoundError"
              ? 404
              : sendResult.failure._tag === "ThreadManagementThreadArchivedError"
                ? 409
                : 500;
          return jsonNoStore(
            {
              error: `Failed to send message to thread: ${sendResult.failure.message}`,
              code: status === 404 ? "not_found" : status === 409 ? "conflict" : "internal_error",
            },
            status,
          );
        }

        return jsonNoStore({
          threadId,
          commandId,
          messageId,
          ...(sendResult.success.run?.id ? { runId: sendResult.success.run.id } : {}),
        });
      }),
    );

    const waitForRunRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/threads/:threadId/runs/wait`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const params = yield* HttpRouter.params;
        const rawThreadId = params.threadId?.trim() ?? "";
        if (rawThreadId.length === 0) {
          return jsonNoStore(
            { error: "Missing threadId parameter.", code: "invalid_request" },
            400,
          );
        }
        const threadId = ThreadId.make(rawThreadId);

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.afterMessageId !== undefined &&
          (typeof body.afterMessageId !== "string" || body.afterMessageId.trim().length === 0)
        ) {
          return jsonNoStore(
            {
              error: "Field 'afterMessageId' must be a non-empty string.",
              code: "invalid_request",
            },
            400,
          );
        }
        if (
          body.runId !== undefined &&
          (typeof body.runId !== "string" || body.runId.trim().length === 0)
        ) {
          return jsonNoStore(
            { error: "Field 'runId' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
        if (body.timeoutMs !== undefined) {
          if (
            typeof body.timeoutMs !== "number" ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0
          ) {
            return jsonNoStore(
              { error: "Field 'timeoutMs' must be a positive number.", code: "invalid_request" },
              400,
            );
          }
          timeoutMs = Math.min(Math.floor(body.timeoutMs), MAX_WAIT_TIMEOUT_MS);
        }

        const shellResult = yield* threadManagement.getThreadShell(threadId).pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to look up thread: ${shellResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        if (shellResult.success === null) {
          return jsonNoStore(
            { error: `Thread "${threadId}" was not found.`, code: "not_found" },
            404,
          );
        }

        const requestedRunId = body.runId?.trim();
        const afterMessageId = body.afterMessageId?.trim();
        const startMs = yield* Clock.currentTimeMillis;
        const deadlineMs = startMs + timeoutMs;

        const buildTimeoutResponse = Effect.fn("PluginHostCallbackHttp.waitForRunTimeoutResponse")(
          function* (lastSeenRunId: string | null) {
            const latestShell = yield* threadManagement
              .getThreadShell(threadId)
              .pipe(Effect.orElseSucceed(() => shellResult.success));
            const activityRecords = yield* threadManagement
              .getThreadRecords(threadId, ["messages", "subagents"])
              .pipe(Effect.orElseSucceed(() => null));
            const subagents = activityRecords?.subagents ?? [];
            const activeSubagents = subagents.filter((subagent) =>
              subagentHoldsCompletion(subagent),
            );
            const activeChildThreadIds = activeSubagents.flatMap((subagent) =>
              subagent.childThreadId !== null ? [subagent.childThreadId] : [],
            );
            const childShells =
              activeChildThreadIds.length === 0
                ? []
                : yield* Effect.forEach(
                    activeChildThreadIds,
                    (childThreadId) =>
                      threadManagement
                        .getThreadShell(childThreadId)
                        .pipe(Effect.orElseSucceed(() => null)),
                    { concurrency: "unbounded" },
                  );
            const extraActivityTimestamps: Array<DateTime.Utc | string | null | undefined> = [
              ...(activityRecords?.messages.flatMap((msg) => [msg.updatedAt, msg.createdAt]) ?? []),
              ...subagents.flatMap((subagent) => [subagent.updatedAt, subagent.startedAt]),
              ...childShells.flatMap((child) =>
                child
                  ? [
                      child.updatedAt,
                      child.latestVisibleMessage?.updatedAt,
                      child.latestUserMessageAt,
                    ]
                  : [],
              ),
            ];
            const lastActivityAt = resolveThreadLastActivityAt(
              latestShell,
              extraActivityTimestamps,
            );
            const latestRunState = latestShell ? summarizeThreadRunState(latestShell) : null;
            const threadStatus =
              activeSubagents.length > 0 &&
              (latestRunState === null ||
                latestRunState.status === "idle" ||
                latestRunState.status === "done")
                ? "working"
                : (latestRunState?.status ?? null);

            const runIdForUsage = lastSeenRunId ?? requestedRunId ?? null;
            const usageSnapshot = yield* readRunUsageSnapshot({
              threadId,
              anchorRunId: runIdForUsage,
              isTerminal: false,
            });

            return jsonNoStore({
              status: "timeout",
              runId: runIdForUsage,
              ...(usageSnapshot.logicalRunId !== null
                ? { logicalRunId: usageSnapshot.logicalRunId }
                : {}),
              assistantText: null,
              error: "Timed out waiting for run completion.",
              worktreePath: latestShell?.worktreePath ?? null,
              branch: latestShell?.branch ?? null,
              ...(lastActivityAt !== null ? { lastActivityAt } : {}),
              ...(threadStatus !== null ? { threadStatus } : {}),
              ...(usageSnapshot.usage !== null ? { usage: usageSnapshot.usage } : {}),
            });
          },
        );

        let targetRun: OrchestrationV2Run | null = null;
        while (targetRun === null) {
          const recordsResult = yield* threadManagement
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.result);

          if (recordsResult._tag === "Success") {
            const resolved = findTargetRun(recordsResult.success.runs, {
              runId: requestedRunId,
              afterMessageId,
            });
            if (resolved !== null) {
              targetRun = resolved.baseRun;
              break;
            }
          } else if (
            recordsResult.failure._tag === "OrchestratorProjectionError" &&
            isProjectionStoreThreadNotFoundError(recordsResult.failure.cause)
          ) {
            return jsonNoStore(
              { error: `Thread "${threadId}" was not found.`, code: "not_found" },
              404,
            );
          }

          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs >= deadlineMs) {
            return yield* buildTimeoutResponse(null);
          }

          const sleepMs = Math.min(WAIT_POLL_INTERVAL_MS, Math.max(10, deadlineMs - nowMs));
          yield* Effect.sleep(Duration.millis(sleepMs));
        }

        const nowBeforeWait = yield* Clock.currentTimeMillis;
        const remainingMs = Math.max(1, deadlineMs - nowBeforeWait);
        const waitResult = yield* threadManagement
          .waitForThread({
            projectId: shellResult.success.projectId,
            threadId,
            runId: targetRun.id,
            timeoutMs: remainingMs,
            untilDelegatedWorkSettled: true,
          })
          .pipe(Effect.result);

        if (waitResult._tag === "Failure") {
          if (waitResult.failure._tag === "ThreadManagementThreadNotFoundError") {
            return jsonNoStore(
              { error: `Thread "${threadId}" was not found.`, code: "not_found" },
              404,
            );
          }
          return jsonNoStore(
            {
              error: `Failed while waiting for thread run: ${waitResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        const waited = waitResult.success;
        const settledRun = waited.resultRun ?? waited.run;
        if (
          !waited.timedOut &&
          settledRun !== null &&
          TERMINAL_RUN_STATUSES.has(settledRun.status)
        ) {
          const records = yield* threadManagement
            .getThreadRecords(threadId, ["runs", "messages"])
            .pipe(Effect.orElseSucceed(() => null));
          let assistantText: string | null = null;
          if (records !== null) {
            const settledChain = followRestartContinuation(records.runs, settledRun).chainIds;
            assistantText = findAssistantReplyText(records.messages, settledChain);
            if (assistantText === null && waited.run !== null && waited.run.id !== settledRun.id) {
              const initialChain = followRestartContinuation(records.runs, waited.run).chainIds;
              assistantText = findAssistantReplyText(records.messages, initialChain);
            }
          }
          const error =
            settledRun.status === "completed"
              ? null
              : `Run ended with status "${settledRun.status}".`;
          const latestShell = yield* threadManagement
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => shellResult.success));
          const usageSnapshot = yield* readRunUsageSnapshot({
            threadId,
            anchorRunId: settledRun.id,
            isTerminal: true,
          });
          return jsonNoStore({
            status: settledRun.status,
            runId: settledRun.id,
            ...(usageSnapshot.logicalRunId !== null
              ? { logicalRunId: usageSnapshot.logicalRunId }
              : {}),
            assistantText,
            error,
            worktreePath: latestShell?.worktreePath ?? null,
            branch: latestShell?.branch ?? null,
            ...(usageSnapshot.usage !== null ? { usage: usageSnapshot.usage } : {}),
          });
        }

        return yield* buildTimeoutResponse(settledRun?.id ?? targetRun.id);
      }),
    );

    const serveRunUsageLookup = Effect.fn("PluginHostCallbackHttp.serveRunUsageLookup")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly runId?: string | undefined;
        readonly afterMessageId?: string | undefined;
      }) {
        const recordsResult = yield* threadManagement
          .getThreadRecords(input.threadId, [
            "runs",
            "attempts",
            "providerTurns",
            "messages",
            "subagents",
          ])
          .pipe(Effect.result);
        if (recordsResult._tag === "Failure") {
          if (
            recordsResult.failure._tag === "OrchestratorProjectionError" &&
            isProjectionStoreThreadNotFoundError(recordsResult.failure.cause)
          ) {
            return jsonNoStore(
              { error: `Thread "${input.threadId}" was not found.`, code: "not_found" },
              404,
            );
          }
          return jsonNoStore(
            {
              error: `Failed to read run usage: ${recordsResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        const runs = Array.isArray(recordsResult.success.runs) ? recordsResult.success.runs : [];
        const attempts = Array.isArray(recordsResult.success.attempts)
          ? recordsResult.success.attempts
          : [];
        const providerTurns = Array.isArray(recordsResult.success.providerTurns)
          ? recordsResult.success.providerTurns
          : [];
        const messages = Array.isArray(recordsResult.success.messages)
          ? recordsResult.success.messages
          : [];
        const subagents = Array.isArray(recordsResult.success.subagents)
          ? recordsResult.success.subagents
          : [];

        let anchorRun: OrchestrationV2Run | undefined;
        if (input.runId !== undefined) {
          anchorRun = runs.find((run) => run.id === input.runId);
          if (!anchorRun) {
            return jsonNoStore(
              { error: `Run "${input.runId}" was not found.`, code: "not_found" },
              404,
            );
          }
        } else if (input.afterMessageId !== undefined) {
          const matching = runs
            .filter((run) => run.userMessageId === input.afterMessageId)
            .toSorted((left, right) => right.ordinal - left.ordinal);
          anchorRun = matching[0];
          if (!anchorRun) {
            return jsonNoStore(
              {
                error: `Run for message "${input.afterMessageId}" was not found.`,
                code: "not_found",
              },
              404,
            );
          }
        } else {
          return jsonNoStore(
            { error: "Missing runId or afterMessageId.", code: "invalid_request" },
            400,
          );
        }

        const chain = resolveLogicalRunChain(runs, anchorRun, messages);
        const effectiveRun = chain.finalRun;
        const chainSubagents = subagents.filter(
          (subagent) => subagent.runId !== null && chain.chainIds.has(subagent.runId),
        );
        const hasPendingDelegatedWork = chainSubagents.some((subagent) =>
          subagentHoldsCompletion(subagent),
        );
        const isTerminal =
          TERMINAL_RUN_STATUSES.has(effectiveRun.status) && !hasPendingDelegatedWork;
        const childIds = listLogicalChainSubagentThreadIds({
          runs,
          anchorRun,
          messages,
          subagents,
        });
        const childThreads = yield* loadSubagentChildThreads(input.threadId, childIds);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        const { rateTable, priceOverrides } = yield* localRateTableReader.read(
          settings?.usagePriceOverrides,
        );
        const usage = aggregateRunTokenUsage({
          runs,
          attempts,
          providerTurns,
          messages,
          subagents,
          childThreads,
          anchorRun,
          isTerminal,
          rateTable,
          priceOverrides,
        });

        return jsonNoStore({
          status: hasPendingDelegatedWork ? "running" : effectiveRun.status,
          runId: effectiveRun.id,
          logicalRunId: usage.logicalRunId,
          usage,
        });
      },
    );

    const getRunUsageByMessageRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/threads/:threadId/runs/usage`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const params = yield* HttpRouter.params;
        const threadIdRaw = params.threadId?.trim() ?? "";
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://127.0.0.1");
        const afterMessageIdRaw = url.searchParams.get("afterMessageId")?.trim() ?? "";
        const runIdRaw = url.searchParams.get("runId")?.trim() ?? "";
        if (threadIdRaw.length === 0 || (afterMessageIdRaw.length === 0 && runIdRaw.length === 0)) {
          return jsonNoStore(
            { error: "Missing threadId and afterMessageId (or runId).", code: "invalid_request" },
            400,
          );
        }

        return yield* serveRunUsageLookup({
          threadId: ThreadId.make(threadIdRaw),
          ...(runIdRaw.length > 0 ? { runId: runIdRaw } : {}),
          ...(afterMessageIdRaw.length > 0 ? { afterMessageId: afterMessageIdRaw } : {}),
        });
      }),
    );

    const getRunUsageRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/threads/:threadId/runs/:runId/usage`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const params = yield* HttpRouter.params;
        const threadIdRaw = params.threadId?.trim() ?? "";
        const runIdRaw = params.runId?.trim() ?? "";
        if (threadIdRaw.length === 0 || runIdRaw.length === 0) {
          return jsonNoStore({ error: "Missing threadId or runId.", code: "invalid_request" }, 400);
        }

        return yield* serveRunUsageLookup({
          threadId: ThreadId.make(threadIdRaw),
          runId: runIdRaw,
        });
      }),
    );

    const forwardCapabilityRequest = Effect.fn("PluginHostCallbackHttp.forwardCapabilityRequest")(
      function* (input: {
        readonly capability: PluginCapabilityName;
        readonly callerPluginId: string;
        readonly resolved: {
          readonly pluginId: string;
          readonly endpoint: {
            readonly host: string;
            readonly port: number;
            readonly token: string;
          };
          readonly basePath: string;
        };
        readonly method: string;
        readonly subpath: string;
        readonly queryString: string;
        readonly contentType?: string | undefined;
        readonly accept?: string | undefined;
        readonly body?: Uint8Array | undefined;
      }) {
        if (input.resolved.pluginId === input.callerPluginId) {
          return jsonNoStore(
            {
              error: "Plugin cannot invoke its own capability via host callback.",
              code: "invalid_request",
            },
            400,
          );
        }

        const basePath = input.resolved.basePath === "/" ? "" : input.resolved.basePath;
        const normalizedSubpath = input.subpath.replace(/^\/+/, "");
        const targetUrl = `http://${input.resolved.endpoint.host}:${input.resolved.endpoint.port}${basePath}/${normalizedSubpath}${input.queryString}`;

        const forwardHeaders: Record<string, string> = {
          "x-ct-plugin-id": input.resolved.pluginId,
          "x-ct-plugin-token": input.resolved.endpoint.token,
          "x-ct-caller-plugin-id": input.callerPluginId,
        };
        if (typeof input.contentType === "string" && input.contentType.trim().length > 0) {
          forwardHeaders["content-type"] = input.contentType;
        }
        if (typeof input.accept === "string" && input.accept.trim().length > 0) {
          forwardHeaders["accept"] = input.accept;
        }

        const fetchResult = yield* Effect.tryPromise({
          try: async () => {
            // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- loopback plugin capability proxy keeps PluginHostCallbackHttp free of an extra HttpClient layer requirement.
            const upstream = await globalThis.fetch(targetUrl, {
              method: input.method,
              headers: forwardHeaders,
              ...(input.body !== undefined ? { body: input.body } : {}),
              signal: AbortSignal.timeout(CAPABILITY_FORWARD_TIMEOUT_MS),
            });
            const bytes = new Uint8Array(await upstream.arrayBuffer());
            return {
              status: upstream.status,
              contentType: upstream.headers.get("content-type"),
              bytes,
            };
          },
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result);

        if (fetchResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to forward capability "${input.capability}" request: ${fetchResult.failure}`,
              code: "backend_error",
            },
            502,
          );
        }

        const { status, contentType: upstreamContentType, bytes } = fetchResult.success;
        const responseHeaders = {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        };
        if (status === 204 || status === 304) {
          return HttpServerResponse.empty({ status, headers: responseHeaders });
        }
        return HttpServerResponse.uint8Array(bytes, {
          status,
          ...(upstreamContentType ? { contentType: upstreamContentType } : {}),
          headers: responseHeaders,
        });
      },
    );

    const listThreadsRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/threads`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = parseQueryParams(request);

        const rawProjectId = query.get("projectId")?.trim() ?? "";
        const filterProjectId = rawProjectId.length > 0 ? ProjectId.make(rawProjectId) : undefined;

        const rawIncludeArchived = query.get("includeArchived");
        let includeArchived = false;
        if (rawIncludeArchived !== null && rawIncludeArchived !== "") {
          if (rawIncludeArchived === "true") {
            includeArchived = true;
          } else if (rawIncludeArchived === "false") {
            includeArchived = false;
          } else {
            return jsonNoStore(
              {
                error: "Query parameter 'includeArchived' must be 'true' or 'false'.",
                code: "invalid_request",
              },
              400,
            );
          }
        }

        let limit = DEFAULT_LIST_THREADS_LIMIT;
        const rawLimit = query.get("limit");
        if (rawLimit !== null && rawLimit.trim() !== "") {
          const parsedLimit = Number(rawLimit);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || !Number.isInteger(parsedLimit)) {
            return jsonNoStore(
              {
                error: `Query parameter 'limit' must be an integer between 1 and ${MAX_LIST_THREADS_LIMIT}.`,
                code: "invalid_request",
              },
              400,
            );
          }
          limit = Math.min(parsedLimit, MAX_LIST_THREADS_LIMIT);
        }

        const projectSnapshotResult = yield* projectService.snapshot.pipe(Effect.result);
        if (projectSnapshotResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to list projects: ${projectSnapshotResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const projectById = new Map(
          projectSnapshotResult.success.projects.map((project) => [project.id, project] as const),
        );

        if (typeof threadManagement.getShellSnapshot === "function") {
          const snapshotResult = yield* threadManagement
            .getShellSnapshot({
              ...(includeArchived ? {} : { location: "active" }),
              ...(filterProjectId !== undefined ? { projectId: filterProjectId } : {}),
            })
            .pipe(Effect.result);
          if (snapshotResult._tag === "Failure") {
            return jsonNoStore(
              {
                error: `Failed to list threads: ${snapshotResult.failure.message}`,
                code: "internal_error",
              },
              500,
            );
          }

          const combined = includeArchived
            ? [...snapshotResult.success.threads, ...snapshotResult.success.archivedThreads]
            : snapshotResult.success.threads;

          const filtered = combined
            .filter((shell) => {
              if (shell.deletedAt !== null) return false;
              if (!includeArchived && shell.archivedAt !== null) return false;
              if (filterProjectId !== undefined && shell.projectId !== filterProjectId) {
                return false;
              }
              return isListedThreadLineage(shell.lineage) && !isDelegatedAppThread(shell);
            })
            .toSorted(
              (left, right) =>
                toEpochMillis(right.updatedAt) - toEpochMillis(left.updatedAt) ||
                right.id.localeCompare(left.id),
            )
            .slice(0, limit);

          const earliestUserMessages = Option.isSome(sqlOption)
            ? yield* loadEarliestUserMessagesByThreadIds(
                sqlOption.value,
                filtered.map((shell) => shell.id),
              )
            : new Map<string, CtOriginMessageFields>();

          return jsonNoStore({
            threads: filtered.map((shell) => {
              const project = projectById.get(shell.projectId);
              const origin = classifyThreadOrigin({
                shell,
                firstUserMessage: earliestUserMessages.get(shell.id),
              });
              return {
                threadId: shell.id,
                projectId: shell.projectId,
                projectTitle: project?.title ?? "",
                workspaceRoot: project?.workspaceRoot ?? "",
                title: shell.title,
                createdAt: toIsoString(shell.createdAt),
                updatedAt: toIsoString(shell.updatedAt),
                archivedAt: toIsoString(shell.archivedAt),
                lineage: shell.lineage,
                worktreePath: shell.worktreePath ?? null,
                branch: shell.branch ?? null,
                ...buildThreadSummaryExtensions(shell, summarizeThreadRunState(shell), origin),
              };
            }),
          });
        }

        const listedResult = yield* threadManagement
          .listProjectThreads({
            ...(filterProjectId !== undefined ? { projectId: filterProjectId } : {}),
            includeSubagents: false,
          })
          .pipe(Effect.result);
        if (listedResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to list threads: ${listedResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        const sorted = listedResult.success
          .filter(
            (entry) =>
              (filterProjectId === undefined || entry.projectId === filterProjectId) &&
              isListedThreadLineage(entry.lineage) &&
              !isDelegatedAppThread(entry),
          )
          .toSorted(
            (left, right) =>
              toEpochMillis(right.updatedAt) - toEpochMillis(left.updatedAt) ||
              right.id.localeCompare(left.id),
          )
          .slice(0, limit);

        return jsonNoStore({
          threads: sorted.map((entry) => {
            const project = projectById.get(entry.projectId);
            return {
              threadId: entry.id,
              projectId: entry.projectId,
              projectTitle: project?.title ?? "",
              workspaceRoot: project?.workspaceRoot ?? "",
              title: entry.title,
              createdAt: null,
              updatedAt: toIsoString(entry.updatedAt),
              archivedAt: null,
              lineage: entry.lineage,
              worktreePath: null,
              branch: null,
            };
          }),
        });
      }),
    );

    const getThreadRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/threads/:threadId`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const params = yield* HttpRouter.params;
        const rawThreadId = params.threadId?.trim() ?? "";
        if (rawThreadId.length === 0) {
          return jsonNoStore(
            { error: "Missing threadId parameter.", code: "invalid_request" },
            400,
          );
        }
        const threadId = ThreadId.make(rawThreadId);

        const shellResult = yield* threadManagement.getThreadShell(threadId).pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to look up thread: ${shellResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const shell = shellResult.success;
        if (shell === null) {
          return jsonNoStore(
            { error: `Thread "${threadId}" was not found.`, code: "not_found" },
            404,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = parseQueryParams(request);
        const detailQuery = parseThreadDetailQuery(query);
        if (!detailQuery.ok) {
          return jsonNoStore({ error: detailQuery.error, code: "invalid_request" }, 400);
        }
        const includeTokens = new Set(
          (query.get("include") ?? "")
            .split(",")
            .map((part) => part.trim().toLowerCase())
            .filter((part) => part.length > 0),
        );

        let serializedMessages:
          | ReadonlyArray<ReturnType<typeof serializeThreadMessage>>
          | undefined;
        let fullMessagesForOrigin: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined;
        let afterMessageIdMatched: boolean | undefined;
        if (includeTokens.has("messages")) {
          const messageFilter = buildThreadMessagesRecordFilter(detailQuery);
          const recordsResult = yield* threadManagement
            .getThreadRecords(threadId, ["messages"], messageFilter)
            .pipe(Effect.result);
          if (recordsResult._tag === "Failure") {
            if (
              recordsResult.failure._tag === "OrchestratorProjectionError" &&
              isProjectionStoreThreadNotFoundError(recordsResult.failure.cause)
            ) {
              return jsonNoStore(
                { error: `Thread "${threadId}" was not found.`, code: "not_found" },
                404,
              );
            }
            return jsonNoStore(
              {
                error: `Failed to read thread messages: ${recordsResult.failure.message}`,
                code: "internal_error",
              },
              500,
            );
          }
          const cursorOrderedMessages = sortMessagesByCursorOrder(recordsResult.success.messages);
          serializedMessages = cursorOrderedMessages.map(serializeThreadMessage);
          if (detailQuery.afterMessageId === undefined) {
            fullMessagesForOrigin = cursorOrderedMessages;
          }
          if (
            detailQuery.afterMessageId !== undefined &&
            typeof recordsResult.success.cursorFound === "boolean"
          ) {
            afterMessageIdMatched = recordsResult.success.cursorFound;
          }
        }

        let earliestUserMessage: CtOriginMessageFields | undefined;
        if (Option.isSome(sqlOption)) {
          const byThread = yield* loadEarliestUserMessagesByThreadIds(sqlOption.value, [threadId]);
          earliestUserMessage = byThread.get(threadId);
        } else if (fullMessagesForOrigin !== undefined) {
          earliestUserMessage = fullMessagesForOrigin
            .filter((msg) => msg.role === "user")
            .toSorted((a, b) => {
              const ta = toIsoString(a.createdAt) ?? "";
              const tb = toIsoString(b.createdAt) ?? "";
              if (ta !== tb) return ta < tb ? -1 : 1;
              return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            })[0];
        }

        const origin = classifyThreadOrigin({
          shell,
          firstUserMessage: earliestUserMessage,
        });
        const runState = summarizeThreadRunState(shell);
        const lastActivityAt = resolveThreadLastActivityAt(shell);

        return jsonNoStore({
          threadId: shell.id,
          projectId: shell.projectId,
          title: shell.title,
          status: runState.status,
          isRunning: runState.isRunning,
          activeRunId: runState.activeRunId,
          worktreePath: shell.worktreePath ?? null,
          branch: shell.branch ?? null,
          ...buildThreadDetailExtensions(shell, origin),
          ...(lastActivityAt !== null ? { lastActivityAt } : {}),
          ...(shell.createdAt !== undefined ? { createdAt: toIsoString(shell.createdAt) } : {}),
          ...(shell.updatedAt !== undefined ? { updatedAt: toIsoString(shell.updatedAt) } : {}),
          ...(shell.archivedAt !== undefined ? { archivedAt: toIsoString(shell.archivedAt) } : {}),
          ...(shell.lineage !== undefined ? { lineage: shell.lineage } : {}),
          ...(serializedMessages !== undefined ? { messages: serializedMessages } : {}),
          ...(afterMessageIdMatched !== undefined ? { afterMessageIdMatched } : {}),
        });
      }),
    );

    const stopThreadRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/threads/:threadId/stop`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        const pluginId = auth.success;

        const params = yield* HttpRouter.params;
        const rawThreadId = params.threadId?.trim() ?? "";
        if (rawThreadId.length === 0) {
          return jsonNoStore(
            { error: "Missing threadId parameter.", code: "invalid_request" },
            400,
          );
        }
        const threadId = ThreadId.make(rawThreadId);

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (
          body.runId !== undefined &&
          (typeof body.runId !== "string" || body.runId.trim().length === 0)
        ) {
          return jsonNoStore(
            { error: "Field 'runId' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (body.reason !== undefined && typeof body.reason !== "string") {
          return jsonNoStore(
            { error: "Field 'reason' must be a string.", code: "invalid_request" },
            400,
          );
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          return jsonNoStore(
            { error: "Field 'force' must be a boolean.", code: "invalid_request" },
            400,
          );
        }

        const shellResult = yield* threadManagement.getThreadShell(threadId).pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to look up thread: ${shellResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const shell = shellResult.success;
        if (shell === null) {
          return jsonNoStore(
            { error: `Thread "${threadId}" was not found.`, code: "not_found" },
            404,
          );
        }

        const force = body.force === true;
        const requestedRunId =
          typeof body.runId === "string" ? RunId.make(body.runId.trim()) : undefined;
        const reason = typeof body.reason === "string" ? body.reason : undefined;

        if (!force && typeof threadManagement.interruptThread === "function") {
          const interruptUuid = yield* randomUuidV4;
          const interruptRes = yield* threadManagement
            .interruptThread({
              projectId: shell.projectId,
              commandId: CommandId.make(`plugin:${pluginId}:stop:${interruptUuid}`),
              threadId,
              ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
              ...(reason !== undefined ? { reason } : {}),
            })
            .pipe(Effect.result);

          if (interruptRes._tag === "Success") {
            const resultType = interruptRes.success?.type;
            if (resultType === "already_terminal" || resultType === "no_active_run") {
              return jsonNoStore({ ok: true, outcome: "noop" });
            }
            return jsonNoStore({ ok: true, outcome: "interrupted" });
          }

          yield* Effect.logWarning(
            "Failed to interrupt thread via host callback; falling back to forceStopThread.",
            {
              pluginId,
              threadId,
              ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
              cause: interruptRes.failure,
            },
          );
        }

        if (typeof threadManagement.forceStopThread === "function") {
          const forceRes = yield* threadManagement
            .forceStopThread({
              threadId,
              ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
              ...(reason !== undefined ? { reason } : {}),
            })
            .pipe(Effect.result);
          if (forceRes._tag === "Success") {
            return jsonNoStore({ ok: true, outcome: "force_stopped" });
          }
          return jsonNoStore(
            {
              error: `Failed to stop thread "${threadId}": ${forceRes.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        return jsonNoStore(
          {
            error: `Failed to stop thread "${threadId}": thread stop is unavailable.`,
            code: "internal_error",
          },
          500,
        );
      }),
    );

    const archiveThreadRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/threads/:threadId/archive`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        const pluginId = auth.success;

        const params = yield* HttpRouter.params;
        const rawThreadId = params.threadId?.trim() ?? "";
        if (rawThreadId.length === 0) {
          return jsonNoStore(
            { error: "Missing threadId parameter.", code: "invalid_request" },
            400,
          );
        }
        const threadId = ThreadId.make(rawThreadId);

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (body.reason !== undefined && typeof body.reason !== "string") {
          return jsonNoStore(
            { error: "Field 'reason' must be a string.", code: "invalid_request" },
            400,
          );
        }

        const shellResult = yield* threadManagement.getThreadShell(threadId).pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return jsonNoStore(
            {
              error: `Failed to look up thread: ${shellResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const shell = shellResult.success;
        if (shell === null) {
          return jsonNoStore(
            { error: `Thread "${threadId}" was not found.`, code: "not_found" },
            404,
          );
        }

        // Strict ownership guard: plugins may only archive threads created by themselves
        // (verified against the earliest user message, never later injected follow-up messages).
        const recordsResult = yield* threadManagement
          .getThreadRecords(threadId, ["messages"])
          .pipe(Effect.result);
        if (recordsResult._tag === "Failure") {
          if (
            recordsResult.failure._tag === "OrchestratorProjectionError" &&
            isProjectionStoreThreadNotFoundError(recordsResult.failure.cause)
          ) {
            return jsonNoStore(
              { error: `Thread "${threadId}" was not found.`, code: "not_found" },
              404,
            );
          }
          return jsonNoStore(
            {
              error: `Failed to verify thread ownership: ${recordsResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }
        const ownMsgPrefix = `plugin:${pluginId}:msg:`;
        const ownProxyMsgPrefix = `plugin-proxy:${pluginId}:msg:`;
        const ownCtxMsgPrefix = `plugin-ctx:${pluginId}:msg:`;
        const userMessages = recordsResult.success.messages
          .filter((msg) => msg.role === "user")
          .toSorted((a, b) => {
            const ta = toIsoString(a.createdAt) ?? "";
            const tb = toIsoString(b.createdAt) ?? "";
            return ta < tb ? -1 : ta > tb ? 1 : 0;
          });
        const earliestUserMessage = userMessages[0];
        const ownedByPlugin =
          earliestUserMessage !== undefined &&
          typeof earliestUserMessage.id === "string" &&
          (earliestUserMessage.id.startsWith(ownMsgPrefix) ||
            earliestUserMessage.id.startsWith(ownProxyMsgPrefix) ||
            earliestUserMessage.id.startsWith(ownCtxMsgPrefix));
        if (!ownedByPlugin) {
          return jsonNoStore(
            {
              error: `Plugin "${pluginId}" can only archive threads it created.`,
              code: "forbidden",
            },
            403,
          );
        }

        if (shell.archivedAt !== null && shell.archivedAt !== undefined) {
          return jsonNoStore({ ok: true, archived: true, alreadyArchived: true });
        }

        const runState = summarizeThreadRunState(shell);
        if (runState.isRunning) {
          return jsonNoStore(
            {
              error: `Thread "${threadId}" has an active run; stop it before archiving.`,
              code: "thread_running",
            },
            409,
          );
        }

        const archiveUuid = yield* randomUuidV4;
        const dispatchRes = yield* threadManagement
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`plugin:${pluginId}:archive:${archiveUuid}`),
            threadId,
          })
          .pipe(Effect.result);
        if (dispatchRes._tag === "Failure") {
          const errMsg = dispatchRes.failure.message;
          if (/already archived/i.test(errMsg)) {
            return jsonNoStore({ ok: true, archived: true, alreadyArchived: true });
          }
          if (/delegated|active run|still running/i.test(errMsg)) {
            return jsonNoStore(
              {
                error: `Thread "${threadId}" cannot be archived while active work is running: ${errMsg}`,
                code: "thread_running",
              },
              409,
            );
          }
          return jsonNoStore(
            {
              error: `Failed to archive thread "${threadId}": ${errMsg}`,
              code: "internal_error",
            },
            500,
          );
        }

        return jsonNoStore({ ok: true, archived: true, alreadyArchived: false });
      }),
    );

    const textGenerationRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/text-generation`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback("threads").pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        const pluginId = auth.success;

        if (Option.isNone(textGeneration)) {
          return jsonNoStore(
            {
              error: "Text generation service is unavailable.",
              code: "service_unavailable",
            },
            503,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }
        if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
          return jsonNoStore(
            { error: "Field 'prompt' must be a non-empty string.", code: "invalid_request" },
            400,
          );
        }
        if (body.operation !== undefined && typeof body.operation !== "string") {
          return jsonNoStore(
            { error: "Field 'operation' must be a string.", code: "invalid_request" },
            400,
          );
        }

        let resolvedModelSelection: ModelSelection | null = null;
        if (body.modelSelection !== undefined) {
          const decoded = decodeModelSelection(body.modelSelection);
          if (Option.isNone(decoded)) {
            return jsonNoStore(
              {
                error: "Field 'modelSelection' must specify valid provider and model.",
                code: "invalid_request",
              },
              400,
            );
          }
          resolvedModelSelection = decoded.value;
        } else {
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          resolvedModelSelection =
            settings?.defaultModelSelection ?? settings?.textGenerationModelSelection ?? null;
          if (resolvedModelSelection === null) {
            const providers = yield* providerRegistry.getProviders.pipe(
              Effect.orElseSucceed(() => []),
            );
            const candidate = providers.find(
              (provider) =>
                provider.enabled &&
                provider.status !== "disabled" &&
                provider.availability !== "unavailable" &&
                isProviderTextGenerationCapable(provider) &&
                provider.models.some((model) => model.supportsTextGeneration !== false),
            );
            const candidateModel =
              candidate?.models.find(
                (model) => model.isDefault && model.supportsTextGeneration !== false,
              ) ?? candidate?.models.find((model) => model.supportsTextGeneration !== false);
            if (candidate && candidateModel) {
              resolvedModelSelection = {
                instanceId: candidate.instanceId,
                model: candidateModel.slug,
              };
            }
          }
        }

        if (resolvedModelSelection === null) {
          return jsonNoStore(
            {
              error: "No modelSelection provided and no text-generation model is available.",
              code: "invalid_request",
            },
            400,
          );
        }

        const modelSelection = resolvedModelSelection;
        const modelUsed = `${modelSelection.instanceId}/${modelSelection.model}`;
        const operation = typeof body.operation === "string" ? body.operation : undefined;

        const wrappedPrompt = wrapPluginTextGenerationPrompt(body.prompt as string);
        const generatedResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-textgen-" });
            return yield* textGeneration.value.generateTranscriptionPostProcessing({
              cwd,
              prompt: wrappedPrompt,
              modelSelection,
            });
          }),
        ).pipe(Effect.result);

        if (generatedResult._tag === "Failure") {
          yield* Effect.logWarning("Host callback text generation failed.", {
            pluginId,
            ...(operation !== undefined ? { operation } : {}),
            modelUsed,
            error: generatedResult.failure.message,
          });
          return jsonNoStore(
            {
              error: `Text generation failed: ${generatedResult.failure.message}`,
              code: "internal_error",
            },
            500,
          );
        }

        return jsonNoStore({
          text: generatedResult.success.transcription,
          modelSelection,
          modelUsed,
        });
      }),
    );

    const capabilityProbeRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/capabilities/:capability`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const { pathname: rawPathname } = extractRawPathnameAndQuery(request);
        if (
          rawPathname.includes("\0") ||
          /%00|%2e|%2f|%5c/i.test(rawPathname) ||
          rawPathname.split("/").some((segment) => segment === "." || segment === "..")
        ) {
          return jsonNoStore(
            { error: "Invalid capability probe path.", code: "invalid_request" },
            400,
          );
        }

        const params = yield* HttpRouter.params;
        const rawCapability = params.capability?.trim() ?? "";
        if (!isPluginCapabilityName(rawCapability)) {
          return jsonNoStore(
            { error: `Unsupported capability "${rawCapability}".`, code: "invalid_request" },
            400,
          );
        }

        const resolved = yield* pluginService.resolveCapabilityBackend(rawCapability);
        if (resolved === null) {
          return jsonNoStore({ available: false, pluginId: null });
        }
        return jsonNoStore({
          available: true,
          pluginId: resolved.pluginId,
          basePath: resolved.basePath,
        });
      }),
    );

    const capabilityForwardHandler = Effect.gen(function* () {
      const auth = yield* authenticateHostCallback().pipe(Effect.result);
      if (auth._tag === "Failure") {
        return pluginErrorResponse(auth.failure);
      }
      const callerPluginId = auth.success;

      const params = yield* HttpRouter.params;
      const rawCapability = params.capability?.trim() ?? "";
      if (!isPluginCapabilityName(rawCapability)) {
        return jsonNoStore(
          { error: `Unsupported capability "${rawCapability}".`, code: "invalid_request" },
          400,
        );
      }

      const request = yield* HttpServerRequest.HttpServerRequest;
      const extracted = extractCapabilitySubpath(request, rawCapability);
      if (!extracted.ok) {
        return jsonNoStore({ error: extracted.error, code: "invalid_request" }, 400);
      }

      const resolved = yield* pluginService.resolveCapabilityBackend(rawCapability);
      if (resolved === null) {
        return jsonNoStore(
          {
            error: `Capability "${rawCapability}" is not available.`,
            code: "capability_unavailable",
          },
          404,
        );
      }

      let forwardBody: Uint8Array | undefined;
      if (request.method !== "GET" && request.method !== "HEAD") {
        const bodyBuffer = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => null));
        if (bodyBuffer !== null && bodyBuffer.byteLength > 0) {
          forwardBody = new Uint8Array(bodyBuffer);
        }
      }

      return yield* forwardCapabilityRequest({
        capability: rawCapability,
        callerPluginId,
        resolved,
        method: request.method,
        subpath: extracted.subpath,
        queryString: extracted.queryString,
        contentType: request.headers["content-type"],
        accept: request.headers["accept"],
        body: forwardBody,
      });
    });

    const capabilityForwardMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
    const capabilityForwardRoutes = capabilityForwardMethods.map((method) =>
      HttpRouter.add(
        method,
        `${ROUTE_PREFIX}/capabilities/:capability/*`,
        capabilityForwardHandler,
      ),
    );

    const authBrowserRunRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/auth-browser/run`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }
        if (Option.isNone(serverBrowserOption)) {
          return jsonNoStore(
            {
              error: "Host server browser is unavailable on this environment.",
              code: "auth_browser_unavailable",
            },
            501,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          return jsonNoStore(
            { error: "Expected a JSON object body.", code: "invalid_request" },
            400,
          );
        }
        const validated = validateSilentAuthInput(body);
        if (!validated.ok) {
          return jsonNoStore({ error: validated.error, code: "invalid_request" }, 400);
        }

        const result = yield* serverBrowserOption.value.runSilentAuth(validated.value);
        if (result.reason === "browser_unavailable") {
          return jsonNoStore(
            {
              error: "Host server browser failed to launch on this environment.",
              code: "auth_browser_unavailable",
            },
            501,
          );
        }
        return jsonNoStore(result, 200);
      }),
    );

    return Layer.mergeAll(
      projectsRoute,
      providersRoute,
      capabilityProbeRoute,
      ...capabilityForwardRoutes,
      listThreadsRoute,
      createThreadRoute,
      getThreadRoute,
      stopThreadRoute,
      archiveThreadRoute,
      sendMessageRoute,
      waitForRunRoute,
      getRunUsageByMessageRoute,
      getRunUsageRoute,
      textGenerationRoute,
      authBrowserRunRoute,
    );
  }),
);
