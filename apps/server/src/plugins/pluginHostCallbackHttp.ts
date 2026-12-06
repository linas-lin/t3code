import {
  ChatAttachmentId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isProviderSendTurnSupportedImageMimeType,
  MessageId,
  ModelSelection,
  ProjectId,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  toThreadGroupTag,
  type ChatImageAttachment,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PersonalMemoryService from "../personal/PersonalMemoryService.ts";
import { parsePersonalFeedbackRequestBody } from "../personal/personalTypes.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  PLUGIN_CAPABILITY_NAMES,
  PluginError,
  pluginErrorHttpStatus,
  type PluginCapabilityName,
  type PluginPermission,
} from "./pluginContract.ts";
import * as PluginService from "./PluginService.ts";

const ROUTE_PREFIX = "/api/plugins/_host";
const MAX_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_WAIT_TIMEOUT_MS = MAX_WAIT_TIMEOUT_MS;
const WAIT_POLL_INTERVAL_MS = 100;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const CAPABILITY_FORWARD_TIMEOUT_MS = 60_000;
const PLUGIN_CAPABILITY_NAME_SET = new Set<string>(PLUGIN_CAPABILITY_NAMES);

function isPluginCapabilityName(value: string): value is PluginCapabilityName {
  return PLUGIN_CAPABILITY_NAME_SET.has(value);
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
): { readonly finalRun: OrchestrationV2Run; readonly chainIds: ReadonlySet<string> } | null {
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
  return followRestartContinuation(runs, baseRun);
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
    commandId: CommandId.make(`${action}:${commandUuid}`),
    messageId: MessageId.make(messageUuid),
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
    const personalMemory = yield* Effect.serviceOption(PersonalMemoryService.PersonalMemoryService);
    const managedFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);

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
        const providers = rawProviders.map((provider) => ({
          id: provider.instanceId,
          driverKind: provider.driver,
          name: provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
          available:
            provider.enabled &&
            provider.installed &&
            provider.status !== "disabled" &&
            provider.availability !== "unavailable",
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

        return jsonNoStore({ providers });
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
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          if (settings) {
            modelSelection =
              resolveProjectSettings(settings, project.id, project).settings
                .defaultModelSelection ?? null;
          }
          if (!modelSelection) {
            const providers = yield* providerRegistry.getProviders.pipe(
              Effect.orElseSucceed(() => []),
            );
            const firstReady = providers.find((p) => p.enabled && p.models.length > 0);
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

        const trimmedTitle = body.title?.trim() ?? "";
        const launchResult = yield* threadLaunch
          .launch({
            commandId,
            threadId,
            projectId: project.id,
            title: trimmedTitle.length > 0 ? trimmedTitle : `Plugin: ${pluginId}`,
            titleRenamed: trimmedTitle.length > 0,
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
        if (body.groupTag !== undefined && body.groupTag.trim().length > 0) {
          const normalizedTag = toThreadGroupTag(body.groupTag);
          if (normalizedTag !== null) {
            yield* threadManagement
              .dispatch({
                type: "thread.tag.set",
                commandId: CommandId.make(`${commandId}:group`),
                threadId: launchedThreadId,
                tag: normalizedTag,
                tagged: true,
              })
              .pipe(Effect.ignore);
          }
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

        return jsonNoStore({
          threadId: launchedThreadId,
          commandId,
          messageId,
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
        let lastSeenRun: OrchestrationV2Run | null = null;

        while (true) {
          const recordsResult = yield* threadManagement
            .getThreadRecords(threadId, ["runs", "messages"])
            .pipe(Effect.result);

          if (recordsResult._tag === "Success") {
            const { runs, messages } = recordsResult.success;
            const resolved = findTargetRun(runs, {
              runId: requestedRunId,
              afterMessageId,
            });
            if (resolved !== null) {
              lastSeenRun = resolved.finalRun;
              if (TERMINAL_RUN_STATUSES.has(resolved.finalRun.status)) {
                const assistantText = findAssistantReplyText(messages, resolved.chainIds);
                const error =
                  resolved.finalRun.status === "completed"
                    ? null
                    : `Run ended with status "${resolved.finalRun.status}".`;
                const latestShell = yield* threadManagement
                  .getThreadShell(threadId)
                  .pipe(Effect.orElseSucceed(() => shellResult.success));
                return jsonNoStore({
                  status: resolved.finalRun.status,
                  runId: resolved.finalRun.id,
                  assistantText,
                  error,
                  worktreePath: latestShell?.worktreePath ?? null,
                  branch: latestShell?.branch ?? null,
                });
              }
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
            const latestShell = yield* threadManagement
              .getThreadShell(threadId)
              .pipe(Effect.orElseSucceed(() => shellResult.success));
            return jsonNoStore({
              status: "timeout",
              runId: lastSeenRun?.id ?? requestedRunId ?? null,
              assistantText: null,
              error: "Timed out waiting for run completion.",
              worktreePath: latestShell?.worktreePath ?? null,
              branch: latestShell?.branch ?? null,
            });
          }

          const sleepMs = Math.min(WAIT_POLL_INTERVAL_MS, Math.max(10, deadlineMs - nowMs));
          yield* Effect.sleep(Duration.millis(sleepMs));
        }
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

        return jsonNoStore({
          threadId: shell.id,
          projectId: shell.projectId,
          title: shell.title,
          worktreePath: shell.worktreePath ?? null,
          branch: shell.branch ?? null,
        });
      }),
    );

    const personalPreferencesRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/personal/preferences`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        if (Option.isNone(personalMemory)) {
          return jsonNoStore({ enabled: false, preferences: "" });
        }

        const result = yield* personalMemory.value.readReadOnlyPreferences();
        return jsonNoStore(result);
      }),
    );

    const personalFeedbackRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/personal/feedback`,
      Effect.gen(function* () {
        const auth = yield* authenticateHostCallback().pipe(Effect.result);
        if (auth._tag === "Failure") {
          return pluginErrorResponse(auth.failure);
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const parsed = parsePersonalFeedbackRequestBody(body);
        if (!parsed.ok) {
          return jsonNoStore({ error: parsed.error, code: "invalid_request" }, 400);
        }

        if (Option.isNone(personalMemory)) {
          return jsonNoStore({
            ok: true,
            recorded: false,
            reason: "personal_agent_unavailable",
          });
        }

        return yield* personalMemory.value.recordFeedback(parsed.value).pipe(
          Effect.map((result) =>
            jsonNoStore({
              ok: true,
              recorded: result.recorded,
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
              ...(result.feedback !== undefined ? { feedback: result.feedback } : {}),
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to record host plugin personal feedback.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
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

      if (resolved.pluginId === callerPluginId) {
        return jsonNoStore(
          {
            error: "Plugin cannot invoke its own capability via host callback.",
            code: "invalid_request",
          },
          400,
        );
      }

      const basePath = resolved.basePath === "/" ? "" : resolved.basePath;
      const targetUrl = `http://${resolved.endpoint.host}:${resolved.endpoint.port}${basePath}/${extracted.subpath}${extracted.queryString}`;

      const forwardHeaders: Record<string, string> = {
        "x-ct-plugin-id": resolved.pluginId,
        "x-ct-plugin-token": resolved.endpoint.token,
        "x-ct-caller-plugin-id": callerPluginId,
      };
      const contentType = request.headers["content-type"];
      if (typeof contentType === "string" && contentType.trim().length > 0) {
        forwardHeaders["content-type"] = contentType;
      }
      const accept = request.headers["accept"];
      if (typeof accept === "string" && accept.trim().length > 0) {
        forwardHeaders["accept"] = accept;
      }

      let forwardBody: Uint8Array | undefined;
      if (request.method !== "GET" && request.method !== "HEAD") {
        const bodyBuffer = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => null));
        if (bodyBuffer !== null && bodyBuffer.byteLength > 0) {
          forwardBody = new Uint8Array(bodyBuffer);
        }
      }

      const fetchResult = yield* Effect.tryPromise({
        try: async () => {
          // @effect-diagnostics-next-line globalFetchInEffect:off -- loopback plugin capability proxy keeps PluginHostCallbackHttp free of an extra HttpClient layer requirement.
          const upstream = await globalThis.fetch(targetUrl, {
            method: request.method,
            headers: forwardHeaders,
            ...(forwardBody !== undefined ? { body: forwardBody } : {}),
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
            error: `Failed to forward capability "${rawCapability}" request: ${fetchResult.failure}`,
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
    });

    const capabilityForwardMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
    const capabilityForwardRoutes = capabilityForwardMethods.map((method) =>
      HttpRouter.add(
        method,
        `${ROUTE_PREFIX}/capabilities/:capability/*`,
        capabilityForwardHandler,
      ),
    );

    return Layer.mergeAll(
      projectsRoute,
      providersRoute,
      capabilityProbeRoute,
      ...capabilityForwardRoutes,
      personalPreferencesRoute,
      personalFeedbackRoute,
      createThreadRoute,
      getThreadRoute,
      sendMessageRoute,
      waitForRunRoute,
    );
  }),
);
