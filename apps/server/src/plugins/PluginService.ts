import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as Mime from "effect/http/Mime";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { loopbackUrlHostForAddress, resolveLocalOrigin } from "../startupAccess.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "../worktreesDirectory.ts";
import {
  type CtPluginManifest,
  type CtPluginMcpConfig,
  type CtPluginRepoManifest,
  type CtPluginTurnContextConfig,
  DEFAULT_TURN_CONTEXT_TIMEOUT_MS,
  defaultCapabilityBasePath,
  isPathWithinRoot,
  isValidPluginId,
  MAX_TURN_CONTEXT_TIMEOUT_MS,
  MIN_TURN_CONTEXT_TIMEOUT_MS,
  parsePluginManifestJson,
  parsePluginRepoManifestJson,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_REPO_MANIFEST_FILENAME,
  type PluginAssetPayload,
  type PluginBackendEndpoint,
  type PluginCapabilityName,
  PluginError,
  type PluginInspectItem,
  type PluginInspectRequest,
  type PluginInspectResult,
  type PluginInstallRequest,
  type PluginPermission,
  type PluginRecordView,
  type PluginRegistryFile,
  type PluginRegistryRecord,
  type PluginSource,
  type PluginUninstallRequest,
  type PluginUpdateRequest,
  type PluginUpdateResult,
  type PluginWorkspaceBindingRecord,
  type PluginWorkspaceBindingView,
  type PluginWorkspaceClonePreview,
  type PluginWorkspaceCloneResult,
  type PluginWorkspaceDetectResult,
  resolveSafePluginSubpath,
  safeParseJson,
  safeStringifyJson,
  validatePluginRelativePath,
} from "./pluginContract.ts";
import {
  cloneGitPlugin,
  computeGitRepoKey,
  getGitHeadCommit,
  resetGitHead,
  runPluginBuild,
  updateGitPlugin,
  validateAndNormalizeGitUrl,
  validateGitRef,
  validateLocalDirectory,
} from "./pluginGitInstaller.ts";
import {
  makePluginProcessManager,
  type PluginBackendLaunchSpec,
  type PluginProcessManagerOptions,
} from "./pluginProcessManager.ts";
import {
  compileReadOnlyPolicySnapshot,
  EMPTY_READ_ONLY_POLICY_SNAPSHOT,
  type ReadOnlyPolicySourceRecord,
  setReadOnlyPolicySnapshot,
} from "../policy/readOnlyPolicyRegistry.ts";
import {
  buildWorkspaceCloneArgs,
  cloneWorkspaceRepository,
  DEFAULT_WORKSPACE_SEARCH_DIRS,
  describeWorkspaceRemote,
  detectWorkspaceCandidates,
  type EffectiveWorkspaceBinding,
  expandWorkspaceHomePath,
  findMissingWorkspaceMarkers,
  resolveEffectiveWorkspaceBinding,
  resolveWorkspaceBindingScope,
  suggestWorkspaceClone,
} from "./pluginWorkspaceBinding.ts";

export interface EnabledMcpPlugin {
  readonly pluginId: string;
  readonly manifest: CtPluginManifest;
  readonly mcp: CtPluginMcpConfig;
}

export interface PluginMcpInvocationContext {
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly environmentId?: string | undefined;
}

export interface PluginTurnContextRequest {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly projectSlug: string;
  readonly workspaceRoot: string;
  readonly userMessage: string;
  readonly nowIso: string;
  readonly isFollowUpTurn?: boolean | undefined;
}

export interface PluginServiceOptions extends PluginProcessManagerOptions {
  readonly resolveHostCallbackUrl?: (() => string) | undefined;
  /** Overrides the common code roots scanned for workspace bindings (defaults under $HOME). */
  readonly workspaceSearchRoots?: ReadonlyArray<string> | undefined;
}

export interface PluginWorkspaceCloneRequest {
  readonly url?: string | undefined;
  readonly targetDir?: string | undefined;
}

export interface PluginServiceShape {
  readonly list: () => Effect.Effect<ReadonlyArray<PluginRecordView>>;
  readonly inspect: (
    input: PluginInspectRequest,
  ) => Effect.Effect<PluginInspectResult, PluginError>;
  readonly install: (input: PluginInstallRequest) => Effect.Effect<PluginRecordView, PluginError>;
  readonly installMany: (
    input: PluginInstallRequest,
  ) => Effect.Effect<ReadonlyArray<PluginRecordView>, PluginError>;
  readonly setEnabled: (
    pluginId: string,
    enabled: boolean,
  ) => Effect.Effect<PluginRecordView, PluginError>;
  readonly update: (
    pluginId: string,
    options?: PluginUpdateRequest,
  ) => Effect.Effect<PluginUpdateResult, PluginError>;
  readonly reload: (pluginId: string) => Effect.Effect<PluginRecordView, PluginError>;
  readonly uninstall: (
    pluginId: string,
    options?: PluginUninstallRequest,
  ) => Effect.Effect<{ readonly uninstalled: string }, PluginError>;
  readonly readAsset: (
    pluginId: string,
    assetPath: string,
  ) => Effect.Effect<PluginAssetPayload, PluginError>;
  readonly ensureBackendReady: (
    pluginId: string,
  ) => Effect.Effect<PluginBackendEndpoint, PluginError>;
  readonly resolveCapabilityBackend: (capability: PluginCapabilityName) => Effect.Effect<{
    readonly pluginId: string;
    readonly endpoint: PluginBackendEndpoint;
    readonly basePath: string;
  } | null>;
  readonly verifyHostCallback: (
    pluginId: string,
    token: string,
    requiredPermission?: PluginPermission,
  ) => Effect.Effect<void, PluginError>;
  readonly listEnabledMcpPlugins: () => Effect.Effect<ReadonlyArray<EnabledMcpPlugin>>;
  readonly callPluginMcpTool: (
    pluginId: string,
    toolName: string,
    args: Record<string, unknown>,
    context?: PluginMcpInvocationContext,
  ) => Effect.Effect<unknown, PluginError>;
  readonly hasEnabledTurnContextPlugins: (options?: {
    readonly followUpOnly?: boolean | undefined;
  }) => Effect.Effect<boolean>;
  readonly collectTurnContexts: (
    input: PluginTurnContextRequest,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly detectWorkspace: (
    pluginId: string,
    options?: { readonly projectDirs?: ReadonlyArray<string> | undefined },
  ) => Effect.Effect<PluginWorkspaceDetectResult, PluginError>;
  readonly bindWorkspace: (
    pluginId: string,
    root: string,
  ) => Effect.Effect<PluginRecordView, PluginError>;
  readonly unbindWorkspace: (pluginId: string) => Effect.Effect<PluginRecordView, PluginError>;
  readonly previewWorkspaceClone: (
    pluginId: string,
    request?: PluginWorkspaceCloneRequest,
  ) => Effect.Effect<PluginWorkspaceClonePreview, PluginError>;
  readonly cloneWorkspace: (
    pluginId: string,
    request: PluginWorkspaceCloneRequest,
  ) => Effect.Effect<PluginWorkspaceCloneResult, PluginError>;
  readonly subscribe: (listener: () => void) => () => void;
}

interface WorkspaceBindingContext {
  readonly scope: "collection" | "plugin";
  readonly scopeKey: string;
  readonly binding: EffectiveWorkspaceBinding;
  readonly localInstallDir: string | null;
  readonly sourceUrl: string | undefined;
}

const WORKSPACE_BINDING_KEY_PATTERN = /^(?:repo|local|plugin):.+/;
const WORKSPACE_BINDING_SOURCES = new Set(["auto", "manual", "clone"]);

function normalizeWorkspaceBindings(raw: unknown): Map<string, PluginWorkspaceBindingRecord> {
  const bindings = new Map<string, PluginWorkspaceBindingRecord>();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bindings;
  const value = (raw as Partial<PluginRegistryFile>).workspaceBindings;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bindings;
  for (const [key, entry] of Object.entries(value)) {
    if (!WORKSPACE_BINDING_KEY_PATTERN.test(key)) continue;
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Partial<PluginWorkspaceBindingRecord>;
    if (
      typeof record.root !== "string" ||
      record.root.length === 0 ||
      typeof record.boundAt !== "string" ||
      typeof record.source !== "string" ||
      !WORKSPACE_BINDING_SOURCES.has(record.source)
    ) {
      continue;
    }
    bindings.set(key, {
      root: record.root,
      boundAt: record.boundAt,
      source: record.source,
      ...(typeof record.matchedRemote === "string" ? { matchedRemote: record.matchedRemote } : {}),
    });
  }
  return bindings;
}

interface LoadedManifestState {
  readonly manifest: CtPluginManifest | null;
  readonly manifestError: string | null;
}

const EXPLICIT_ASSET_MIME_TYPES: Readonly<Record<string, string>> = {
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function resolveAssetContentType(filePath: string, pathApi: Path.Path): string {
  const ext = pathApi.extname(filePath).toLowerCase();
  const explicit = EXPLICIT_ASSET_MIME_TYPES[ext];
  if (explicit !== undefined) {
    return explicit;
  }
  return Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
}

function normalizeRegistryFile(raw: unknown): PluginRegistryRecord[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [];
  }
  const candidate = raw as Partial<PluginRegistryFile>;
  if (!Array.isArray(candidate.plugins)) {
    return [];
  }
  const records: PluginRegistryRecord[] = [];
  const seen = new Set<string>();
  for (const item of candidate.plugins) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Partial<PluginRegistryRecord>;
    if (
      typeof record.id !== "string" ||
      !isValidPluginId(record.id) ||
      seen.has(record.id) ||
      typeof record.rootDir !== "string" ||
      record.rootDir.length === 0 ||
      typeof record.enabled !== "boolean" ||
      typeof record.installedAt !== "string" ||
      typeof record.updatedAt !== "string" ||
      typeof record.reloadNonce !== "number" ||
      !Number.isInteger(record.reloadNonce) ||
      record.reloadNonce < 0 ||
      typeof record.source !== "object" ||
      record.source === null
    ) {
      continue;
    }
    // Rebuild persisted records from supported fields so older extra fields are ignored.
    if (record.source.kind === "git" && typeof record.source.url === "string") {
      seen.add(record.id);
      records.push({
        id: record.id,
        source: {
          kind: "git",
          url: record.source.url,
          ...(typeof record.source.ref === "string" ? { ref: record.source.ref } : {}),
          ...(typeof record.source.commit === "string" ? { commit: record.source.commit } : {}),
          ...(typeof record.source.subpath === "string" ? { subpath: record.source.subpath } : {}),
          ...(typeof record.source.repoKey === "string" ? { repoKey: record.source.repoKey } : {}),
        },
        rootDir: record.rootDir,
        enabled: record.enabled,
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        reloadNonce: record.reloadNonce,
      });
    } else if (record.source.kind === "local" && typeof record.source.path === "string") {
      seen.add(record.id);
      records.push({
        id: record.id,
        source: {
          kind: "local",
          path: record.source.path,
          ...(typeof record.source.subpath === "string" ? { subpath: record.source.subpath } : {}),
        },
        rootDir: record.rootDir,
        enabled: record.enabled,
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        reloadNonce: record.reloadNonce,
      });
    }
  }
  return records;
}

const PLUGIN_MCP_CALL_TIMEOUT = Duration.seconds(60);

const makePluginService = Effect.fn("PluginService.make")(function* (
  processOptions?: PluginServiceOptions,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const httpServerOption = yield* Effect.serviceOption(HttpServer.HttpServer);
  const secureRandom = yield* SecureRandom.SecureRandom;
  const processManager = yield* makePluginProcessManager(processOptions);
  const runtimeContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const withRuntime = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner>,
  ): Effect.Effect<A, E> => Effect.provideContext(effect, runtimeContext);

  const pluginsDir = pathApi.join(serverConfig.stateDir, "plugins");
  const registryPath = pathApi.join(pluginsDir, "registry.json");
  const installedDir = pathApi.join(pluginsDir, "installed");
  const reposDir = pathApi.join(pluginsDir, "repos");
  const stagingDir = pathApi.join(pluginsDir, ".staging");
  const pluginDataBaseDir = pathApi.join(serverConfig.stateDir, "plugin-data");

  yield* Effect.all(
    [
      fs.makeDirectory(pluginsDir, { recursive: true, mode: 0o700 }),
      fs.makeDirectory(installedDir, { recursive: true, mode: 0o700 }),
      fs.makeDirectory(reposDir, { recursive: true, mode: 0o700 }),
      fs.makeDirectory(pluginDataBaseDir, { recursive: true, mode: 0o700 }),
    ],
    { concurrency: "unbounded", discard: true },
  ).pipe(Effect.ignore);

  const homeDir = yield* HostProcess.HomeDirectory;
  const workspaceSearchRoots =
    processOptions?.workspaceSearchRoots ??
    DEFAULT_WORKSPACE_SEARCH_DIRS.map((name) => pathApi.join(homeDir, name));

  const mutationLock = Semaphore.makeUnsafe(1);
  const records = new Map<string, PluginRegistryRecord>();
  const manifestCache = new Map<string, LoadedManifestState>();
  const workspaceBindings = new Map<string, PluginWorkspaceBindingRecord>();
  const repoManifestCache = new Map<string, CtPluginRepoManifest | null>();
  const changeListeners = new Set<() => void>();

  const notifyChanged = (): void => {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // Listener failures must never disrupt plugin lifecycle mutations.
      }
    }
  };

  const subscribe: PluginServiceShape["subscribe"] = (listener) => {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  };

  const pluginDataDirFor = (pluginId: string): string => pathApi.join(pluginDataBaseDir, pluginId);

  const resolveHostCallbackUrl = (): string => {
    if (processOptions?.resolveHostCallbackUrl) {
      return processOptions.resolveHostCallbackUrl();
    }
    if (Option.isSome(httpServerOption)) {
      const address = httpServerOption.value.address;
      if (typeof address !== "string" && "port" in address) {
        return `http://${loopbackUrlHostForAddress(address)}:${address.port}/api/plugins/_host`;
      }
    }
    return `${resolveLocalOrigin(serverConfig.host, serverConfig.port)}/api/plugins/_host`;
  };

  const readManifestFromDisk = Effect.fn("PluginService.readManifestFromDisk")(function* (
    rootDir: string,
    expectedId?: string,
  ): Effect.fn.Return<LoadedManifestState> {
    const manifestPath = pathApi.join(rootDir, PLUGIN_MANIFEST_FILENAME);
    const exists = yield* fs.exists(manifestPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return {
        manifest: null,
        manifestError: `Missing ${PLUGIN_MANIFEST_FILENAME} in ${rootDir}`,
      };
    }
    const rawText = yield* fs.readFileString(manifestPath).pipe(
      Effect.map((content) => ({ ok: true as const, content })),
      Effect.catch((cause) =>
        Effect.succeed({
          ok: false as const,
          error: `Failed to read ${PLUGIN_MANIFEST_FILENAME}: ${cause.message}`,
        }),
      ),
    );
    if (!rawText.ok) {
      return { manifest: null, manifestError: rawText.error };
    }

    const parsed = parsePluginManifestJson(rawText.content);
    if (!parsed.ok) {
      return { manifest: null, manifestError: parsed.error };
    }
    if (expectedId !== undefined && parsed.manifest.id !== expectedId) {
      return {
        manifest: null,
        manifestError: `Manifest id "${parsed.manifest.id}" does not match installed plugin id "${expectedId}".`,
      };
    }
    return { manifest: parsed.manifest, manifestError: null };
  });

  const checkUiReady = Effect.fn("PluginService.checkUiReady")(function* (
    rootDir: string,
    manifest: CtPluginManifest | null,
  ) {
    if (!manifest?.ui) {
      return false;
    }
    const entryResolved = yield* resolveSafePluginSubpath(
      rootDir,
      manifest.ui.entry,
      "ui.entry",
      fs,
      pathApi,
      { requireExisting: true },
    ).pipe(Effect.option);
    if (Option.isNone(entryResolved)) {
      return false;
    }
    const entryStat = yield* fs
      .stat(entryResolved.value.resolvedPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (!entryStat || entryStat.type !== "File") {
      return false;
    }

    if (manifest.ui.css !== undefined) {
      const cssResolved = yield* resolveSafePluginSubpath(
        rootDir,
        manifest.ui.css,
        "ui.css",
        fs,
        pathApi,
        { requireExisting: true },
      ).pipe(Effect.option);
      if (Option.isNone(cssResolved)) {
        return false;
      }
      const cssStat = yield* fs
        .stat(cssResolved.value.resolvedPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!cssStat || cssStat.type !== "File") {
        return false;
      }
    }

    return true;
  });

  const persistRegistry = Effect.fn("PluginService.persistRegistry")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const randomSuffix = Buffer.from(yield* secureRandom.randomBytes(4)).toString("hex");
    const payload: PluginRegistryFile = {
      version: 1,
      plugins: [...records.values()],
      ...(workspaceBindings.size > 0
        ? { workspaceBindings: Object.fromEntries(workspaceBindings) }
        : {}),
    };
    yield* fs.makeDirectory(pluginsDir, { recursive: true, mode: 0o700 }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginError({
            code: "internal_error",
            message: `Failed to create plugins directory: ${cause.message}`,
            status: 500,
          }),
      ),
    );
    const tmpPath = `${registryPath}.${nowMs}.${randomSuffix}.tmp`;
    yield* fs.writeFileString(tmpPath, safeStringifyJson(payload), { mode: 0o600 }).pipe(
      Effect.andThen(fs.rename(tmpPath, registryPath)),
      Effect.mapError(
        (cause) =>
          new PluginError({
            code: "internal_error",
            message: `Failed to persist plugin registry: ${cause.message}`,
            status: 500,
          }),
      ),
    );
  });

  const toRecordView = Effect.fn("PluginService.toRecordView")(function* (
    record: PluginRegistryRecord,
  ): Effect.fn.Return<PluginRecordView> {
    const cached =
      manifestCache.get(record.id) ?? (yield* readManifestFromDisk(record.rootDir, record.id));
    manifestCache.set(record.id, cached);

    const uiReady = yield* checkUiReady(record.rootDir, cached.manifest);
    const backend = processManager.getStatus(record.id, cached.manifest?.backend);
    return {
      id: record.id,
      source: record.source,
      rootDir: record.rootDir,
      enabled: record.enabled,
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      reloadNonce: record.reloadNonce,
      manifest: cached.manifest,
      manifestError: cached.manifestError,
      uiReady,
      backend,
      workspaceBinding: yield* buildWorkspaceBindingView(record, cached.manifest),
    };
  });

  const collectionRootFor = (record: PluginRegistryRecord): string | null => {
    if (record.source.kind === "git") {
      return record.source.repoKey !== undefined
        ? pathApi.join(reposDir, record.source.repoKey)
        : null;
    }
    return record.source.subpath !== undefined ? record.source.path : null;
  };

  const collectionScopeKeyFor = (record: PluginRegistryRecord): string | null => {
    if (record.source.kind === "git") {
      return record.source.repoKey !== undefined ? `repo:${record.source.repoKey}` : null;
    }
    return record.source.subpath !== undefined ? `local:${record.source.path}` : null;
  };

  const loadCollectionManifest = Effect.fn("PluginService.loadCollectionManifest")(function* (
    collectionRoot: string,
  ) {
    if (repoManifestCache.has(collectionRoot)) {
      return repoManifestCache.get(collectionRoot) ?? null;
    }
    const result = yield* readRepoManifestFromDisk(collectionRoot);
    const manifest = result.exists && result.ok ? result.manifest : null;
    repoManifestCache.set(collectionRoot, manifest);
    return manifest;
  });

  const resolveWorkspaceContext = Effect.fn("PluginService.resolveWorkspaceContext")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
  ): Effect.fn.Return<WorkspaceBindingContext | null> {
    const pluginDeclaration = manifest?.workspaceBinding;
    if (pluginDeclaration === false) return null;
    const collectionRoot = collectionRootFor(record);
    const collectionManifest =
      collectionRoot !== null ? yield* loadCollectionManifest(collectionRoot) : null;
    const sourceUrl = record.source.kind === "git" ? record.source.url : undefined;
    const binding = resolveEffectiveWorkspaceBinding({
      collection: collectionManifest?.workspaceBinding,
      plugin: pluginDeclaration,
      fallbackRepoUrl: sourceUrl,
      fallbackLabel: collectionManifest?.name ?? manifest?.name ?? record.id,
    });
    if (binding === null) return null;
    return {
      ...resolveWorkspaceBindingScope({
        collection: collectionManifest?.workspaceBinding,
        plugin: pluginDeclaration,
        collectionScopeKey: collectionScopeKeyFor(record),
        pluginId: record.id,
      }),
      binding,
      localInstallDir: record.source.kind === "local" ? record.source.path : null,
      sourceUrl,
    };
  });

  const manifestFor = Effect.fn("PluginService.manifestFor")(function* (
    record: PluginRegistryRecord,
  ) {
    const cached =
      manifestCache.get(record.id) ?? (yield* readManifestFromDisk(record.rootDir, record.id));
    manifestCache.set(record.id, cached);
    return cached.manifest;
  });

  const evaluateWorkspaceBinding = Effect.fn("PluginService.evaluateWorkspaceBinding")(function* (
    context: WorkspaceBindingContext,
  ) {
    const stored = workspaceBindings.get(context.scopeKey) ?? null;
    if (stored === null) {
      return { status: "unbound" as const, stored, invalidReason: null };
    }
    const info = yield* fs.stat(stored.root).pipe(Effect.orElseSucceed(() => null));
    if (!info || info.type !== "Directory") {
      return {
        status: "invalid" as const,
        stored,
        invalidReason: `Directory not found: ${stored.root}`,
      };
    }
    const missing = yield* withRuntime(
      findMissingWorkspaceMarkers(stored.root, context.binding.markers),
    );
    if (missing.length > 0) {
      return {
        status: "invalid" as const,
        stored,
        invalidReason: `Missing required paths: ${missing.join(", ")}`,
      };
    }
    return { status: "bound" as const, stored, invalidReason: null };
  });

  const pluginIdsInWorkspaceScope = Effect.fn("PluginService.pluginIdsInWorkspaceScope")(function* (
    scopeKey: string,
  ) {
    const ids: string[] = [];
    for (const record of records.values()) {
      const context = yield* resolveWorkspaceContext(record, yield* manifestFor(record));
      if (context?.scopeKey === scopeKey) ids.push(record.id);
    }
    return ids;
  });

  const buildWorkspaceBindingView = Effect.fn("PluginService.buildWorkspaceBindingView")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
  ): Effect.fn.Return<PluginWorkspaceBindingView | null> {
    const context = yield* resolveWorkspaceContext(record, manifest);
    if (context === null) return null;
    const evaluation = yield* evaluateWorkspaceBinding(context);
    let onboardingAvailable = false;
    if (evaluation.status === "bound" && context.binding.onboarding !== null) {
      const resolved = yield* resolveSafePluginSubpath(
        evaluation.stored.root,
        context.binding.onboarding,
        "workspaceBinding.onboarding",
        fs,
        pathApi,
        { requireExisting: true },
      ).pipe(Effect.option);
      if (Option.isSome(resolved)) {
        onboardingAvailable = yield* isExistingFile(resolved.value.resolvedPath);
      }
    }
    const suggestion = suggestWorkspaceClone({
      binding: context.binding,
      collectionSourceUrl: context.sourceUrl,
      homeDir,
      joinPath: (...segments) => pathApi.join(...segments),
    });
    return {
      declared: true,
      required: context.binding.required,
      label: context.binding.label,
      scope: context.scope,
      scopeKey: context.scopeKey,
      status: evaluation.status,
      root: evaluation.stored?.root ?? null,
      matchedRemote: evaluation.stored?.matchedRemote ?? null,
      bindingSource: evaluation.stored?.source ?? null,
      invalidReason: evaluation.invalidReason,
      repos: context.binding.repos,
      markers: context.binding.markers,
      onboarding: context.binding.onboarding,
      onboardingAvailable,
      suggestedCloneUrl: suggestion.url,
      suggestedCloneDir: suggestion.targetDir,
      affectedPluginIds: yield* pluginIdsInWorkspaceScope(context.scopeKey),
    };
  });

  const resolveHostWorktreeRoots = Effect.fn("PluginService.resolveHostWorktreeRoots")(
    function* (): Effect.fn.Return<ReadonlyArray<string>> {
      const settings = Option.isSome(serverSettingsOption)
        ? yield* serverSettingsOption.value.getSettings.pipe(
            Effect.orElseSucceed(() => ({
              worktreesDirectory: "",
              previousWorktreesDirectories: [] as ReadonlyArray<string>,
            })),
          )
        : {
            worktreesDirectory: "",
            previousWorktreesDirectories: [] as ReadonlyArray<string>,
          };
      const candidates = managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        pathApi,
        homeDir,
      );
      const resolvedStateDir = pathApi.resolve(serverConfig.stateDir);
      const realStateDir = yield* fs
        .realPath(resolvedStateDir)
        .pipe(Effect.orElseSucceed(() => resolvedStateDir));

      const allowed: string[] = [];
      const seen = new Set<string>();
      for (const candidate of candidates) {
        const resolved = pathApi.resolve(candidate);
        if (isFilesystemRoot(resolved, pathApi)) continue;
        // Never allow host userdata/stateDir or any ancestor/descendant of it into worktree roots.
        if (
          isPathWithinRoot(resolvedStateDir, resolved, pathApi.sep) ||
          isPathWithinRoot(resolved, resolvedStateDir, pathApi.sep)
        ) {
          continue;
        }
        const realCandidate = yield* fs
          .realPath(resolved)
          .pipe(Effect.orElseSucceed(() => resolved));
        if (
          isFilesystemRoot(realCandidate, pathApi) ||
          isPathWithinRoot(realStateDir, realCandidate, pathApi.sep) ||
          isPathWithinRoot(realCandidate, realStateDir, pathApi.sep)
        ) {
          continue;
        }
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        allowed.push(resolved);
      }
      return allowed;
    },
  );

  const resolveLaunchSpec = Effect.fn("PluginService.resolveLaunchSpec")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest,
  ): Effect.fn.Return<PluginBackendLaunchSpec, PluginError> {
    let workspaceRoot: string | undefined;
    const context = yield* resolveWorkspaceContext(record, manifest);
    if (context !== null) {
      const evaluation = yield* evaluateWorkspaceBinding(context);
      if (evaluation.status === "bound") {
        workspaceRoot = evaluation.stored.root;
      } else if (context.binding.required) {
        return yield* new PluginError({
          code: "workspace_required",
          message:
            evaluation.status === "invalid"
              ? `Plugin "${record.id}" needs a valid ${context.binding.label} workspace before its backend can start (${evaluation.invalidReason}).`
              : `Plugin "${record.id}" needs a bound ${context.binding.label} workspace before its backend can start.`,
          status: 409,
        });
      }
    }
    const hostWorktreeRoots = yield* resolveHostWorktreeRoots();
    return {
      pluginId: record.id,
      rootDir: record.rootDir,
      dataDir: pluginDataDirFor(record.id),
      backend: manifest.backend!,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(hostWorktreeRoots.length > 0 ? { hostWorktreeRoots } : {}),
      ...(manifest.permissions?.includes("host-callback")
        ? { hostCallback: { url: resolveHostCallbackUrl() } }
        : {}),
    };
  });

  const maybeStartStartupBackend = Effect.fn("PluginService.maybeStartStartupBackend")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
  ) {
    if (!record.enabled || !manifest?.backend || manifest.backend.activation !== "startup") {
      return;
    }
    yield* resolveLaunchSpec(record, manifest).pipe(
      Effect.flatMap((spec) => processManager.ensureRunning(spec)),
      Effect.catch((error) =>
        error.code === "workspace_required"
          ? Effect.logInfo(`Skipping startup backend for plugin "${record.id}".`, {
              pluginId: record.id,
              reason: error.message,
            })
          : Effect.logWarning(`Failed to start startup backend for plugin "${record.id}".`, {
              pluginId: record.id,
              error: error.message,
            }),
      ),
    );
  });

  /** Restarts a backend that is running (or should run at startup) so it picks up new state. */
  const refreshBackend = Effect.fn("PluginService.refreshBackend")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
    wasActive: boolean,
    reason: string,
  ) {
    if (!record.enabled || !manifest?.backend) {
      yield* processManager.stop(record.id);
      return;
    }
    if (!wasActive && manifest.backend.activation !== "startup") {
      return;
    }
    const spec = yield* resolveLaunchSpec(record, manifest).pipe(Effect.result);
    if (spec._tag === "Failure") {
      yield* processManager.stop(record.id);
      yield* Effect.logInfo(`Backend for plugin "${record.id}" stays stopped ${reason}.`, {
        pluginId: record.id,
        reason: spec.failure.message,
      });
      return;
    }
    yield* processManager.restart(spec.success).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Failed to restart backend for plugin "${record.id}" ${reason}.`, {
          pluginId: record.id,
          error: error.message,
        }),
      ),
    );
  });

  const storeWorkspaceBinding = Effect.fn("PluginService.storeWorkspaceBinding")(function* (
    scopeKey: string,
    next: Omit<PluginWorkspaceBindingRecord, "boundAt"> | null,
  ) {
    const previous = workspaceBindings.get(scopeKey);
    if (next === null) {
      workspaceBindings.delete(scopeKey);
    } else {
      workspaceBindings.set(scopeKey, {
        root: next.root,
        boundAt: DateTime.formatIso(yield* DateTime.now),
        source: next.source,
        ...(next.matchedRemote ? { matchedRemote: next.matchedRemote } : {}),
      });
    }
    yield* persistRegistry().pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (previous) workspaceBindings.set(scopeKey, previous);
          else workspaceBindings.delete(scopeKey);
        }),
      ),
    );
    for (const record of records.values()) {
      const manifest = yield* manifestFor(record);
      const context = yield* resolveWorkspaceContext(record, manifest);
      if (context?.scopeKey !== scopeKey) continue;
      yield* refreshBackend(
        record,
        manifest,
        processManager.isActive(record.id),
        "after workspace binding change",
      );
    }
    yield* syncReadOnlyPolicySnapshot();
  });

  const syncReadOnlyPolicySnapshot = Effect.fn("PluginService.syncReadOnlyPolicySnapshot")(
    function* () {
      const sources: ReadOnlyPolicySourceRecord[] = [];
      for (const record of records.values()) {
        const manifest = yield* manifestFor(record);
        sources.push({
          id: record.id,
          enabled: record.enabled,
          manifest,
        });
      }
      setReadOnlyPolicySnapshot(compileReadOnlyPolicySnapshot(sources));
    },
  );

  const runWorkspaceDetection = Effect.fn("PluginService.runWorkspaceDetection")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
    options: { readonly projectDirs: ReadonlyArray<string>; readonly onlyIfUnbound: boolean },
  ) {
    const context = yield* resolveWorkspaceContext(record, manifest);
    if (context === null) return null;
    const evaluation = yield* evaluateWorkspaceBinding(context);
    if (evaluation.status === "bound" && options.onlyIfUnbound) {
      return { context, candidates: [], autoBound: false };
    }
    const preferredDirs: Array<{ dir: string; origin: "install" | "binding" }> = [];
    if (context.localInstallDir !== null) {
      preferredDirs.push({ dir: context.localInstallDir, origin: "install" });
    }
    for (const [key, stored] of workspaceBindings) {
      if (key !== context.scopeKey) preferredDirs.push({ dir: stored.root, origin: "binding" });
    }
    const detection = yield* withRuntime(
      detectWorkspaceCandidates({
        binding: context.binding,
        preferredDirs,
        projectDirs: options.projectDirs,
        searchRoots: workspaceSearchRoots,
      }),
    );
    if (evaluation.status === "bound") {
      return { context, candidates: detection.candidates, autoBound: false };
    }
    const pick =
      detection.preferred ?? (detection.candidates.length === 1 ? detection.candidates[0]! : null);
    if (pick === null) {
      return { context, candidates: detection.candidates, autoBound: false };
    }
    yield* storeWorkspaceBinding(context.scopeKey, {
      root: pick.root,
      source: "auto",
      matchedRemote: pick.matchedRemote ?? undefined,
    });
    return { context, candidates: detection.candidates, autoBound: true };
  });

  /** Install/enable/boot path: bind an unbound workspace when detection is unambiguous. */
  const activatePluginRecord = Effect.fn("PluginService.activatePluginRecord")(function* (
    record: PluginRegistryRecord,
    manifest: CtPluginManifest | null,
  ) {
    if (record.enabled) {
      yield* runWorkspaceDetection(record, manifest, { projectDirs: [], onlyIfUnbound: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Workspace auto-detection failed for plugin "${record.id}".`, {
            pluginId: record.id,
            error: error.message,
          }),
        ),
      );
    }
    yield* maybeStartStartupBackend(record, manifest);
  });

  const requireRecord = Effect.fn("PluginService.requireRecord")(function* (pluginId: string) {
    if (!isValidPluginId(pluginId)) {
      return yield* new PluginError({
        code: "invalid_request",
        message: `Invalid plugin id "${pluginId}".`,
        status: 400,
      });
    }
    const record = records.get(pluginId);
    if (!record) {
      return yield* new PluginError({
        code: "not_found",
        message: `Plugin "${pluginId}" is not installed.`,
        status: 404,
      });
    }
    return record;
  });

  // Hydrate persisted registry on service startup.
  const registryExists = yield* fs.exists(registryPath).pipe(Effect.orElseSucceed(() => false));
  if (registryExists) {
    const rawRegistry = yield* fs.readFileString(registryPath).pipe(Effect.orElseSucceed(() => ""));
    const parsedRegistry = safeParseJson<unknown>(rawRegistry, {});
    const loadedRecords = normalizeRegistryFile(parsedRegistry);
    for (const record of loadedRecords) {
      records.set(record.id, record);
      const manifestState = yield* readManifestFromDisk(record.rootDir, record.id);
      manifestCache.set(record.id, manifestState);
    }
    for (const [key, binding] of normalizeWorkspaceBindings(parsedRegistry)) {
      workspaceBindings.set(key, binding);
    }
  }

  // Ensure every plugin backend child process stops gracefully when CT Code server shuts down.
  yield* Effect.addFinalizer(() =>
    processManager
      .stopAll()
      .pipe(
        Effect.andThen(
          Effect.sync(() => setReadOnlyPolicySnapshot(EMPTY_READ_ONLY_POLICY_SNAPSHOT)),
        ),
      ),
  );

  const list: PluginServiceShape["list"] = Effect.fn("PluginService.list")(function* () {
    const current = [...records.values()];
    return yield* Effect.forEach(current, (record) => toRecordView(record), {
      concurrency: 4,
    });
  });

  const hasInstalledPluginWithRepoKey = (repoKey: string): boolean => {
    for (const record of records.values()) {
      if (record.source.kind === "git" && record.source.repoKey === repoKey) {
        return true;
      }
    }
    return false;
  };

  const isExistingFile = Effect.fn("PluginService.isExistingFile")(function* (filePath: string) {
    const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
    return stat !== null && stat.type === "File";
  });

  const readRepoManifestFromDisk = Effect.fn("PluginService.readRepoManifestFromDisk")(function* (
    rootDir: string,
  ): Effect.fn.Return<
    | { readonly exists: false }
    | { readonly exists: true; readonly ok: true; readonly manifest: CtPluginRepoManifest }
    | { readonly exists: true; readonly ok: false; readonly error: string }
  > {
    const manifestPath = pathApi.join(rootDir, PLUGIN_REPO_MANIFEST_FILENAME);
    const exists = yield* isExistingFile(manifestPath);
    if (!exists) {
      return { exists: false };
    }
    const rawText = yield* fs.readFileString(manifestPath).pipe(
      Effect.map((content) => ({ ok: true as const, content })),
      Effect.catch((cause) =>
        Effect.succeed({
          ok: false as const,
          error: `Failed to read ${PLUGIN_REPO_MANIFEST_FILENAME}: ${cause.message}`,
        }),
      ),
    );
    if (!rawText.ok) {
      return { exists: true, ok: false, error: rawText.error };
    }
    const parsed = parsePluginRepoManifestJson(rawText.content);
    if (!parsed.ok) {
      return { exists: true, ok: false, error: parsed.error };
    }
    return { exists: true, ok: true, manifest: parsed.manifest };
  });

  const inspectDirectory = Effect.fn("PluginService.inspectDirectory")(function* (
    repoRootDir: string,
    sourceKind: "git" | "local",
  ): Effect.fn.Return<PluginInspectResult, PluginError> {
    const hasSingleManifest = yield* isExistingFile(
      pathApi.join(repoRootDir, PLUGIN_MANIFEST_FILENAME),
    );
    if (hasSingleManifest) {
      const loaded = yield* readManifestFromDisk(repoRootDir);
      if (!loaded.manifest) {
        return yield* new PluginError({
          code: "invalid_manifest",
          message: loaded.manifestError ?? `Invalid ${PLUGIN_MANIFEST_FILENAME}.`,
          status: 400,
        });
      }
      const pluginId = loaded.manifest.id;
      const item: PluginInspectItem = {
        id: pluginId,
        path: ".",
        manifest: loaded.manifest,
        manifestError: null,
        installed: records.has(pluginId),
      };
      return {
        kind: "single",
        source: sourceKind,
        name: loaded.manifest.name,
        ...(loaded.manifest.description !== undefined
          ? { description: loaded.manifest.description }
          : {}),
        plugin: item,
      };
    }

    const repoManifestResult = yield* readRepoManifestFromDisk(repoRootDir);
    if (repoManifestResult.exists) {
      if (!repoManifestResult.ok) {
        return yield* new PluginError({
          code: "invalid_manifest",
          message: repoManifestResult.error,
          status: 400,
        });
      }
      const repoManifest = repoManifestResult.manifest;
      const items: PluginInspectItem[] = [];
      for (const entry of repoManifest.plugins) {
        const resolvedResult = yield* resolveSafePluginSubpath(
          repoRootDir,
          entry.path,
          `plugins[${entry.id}].path`,
          fs,
          pathApi,
          { requireExisting: true },
        ).pipe(Effect.result);
        if (resolvedResult._tag === "Failure") {
          items.push({
            id: entry.id,
            path: entry.path,
            manifest: null,
            manifestError: resolvedResult.failure.message,
            installed: records.has(entry.id),
          });
          continue;
        }
        const entryStat = yield* fs
          .stat(resolvedResult.success.resolvedPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (!entryStat || entryStat.type !== "Directory") {
          items.push({
            id: entry.id,
            path: entry.path,
            manifest: null,
            manifestError: `Plugin path "${entry.path}" is not a directory.`,
            installed: records.has(entry.id),
          });
          continue;
        }
        const loaded = yield* readManifestFromDisk(resolvedResult.success.resolvedPath, entry.id);
        items.push({
          id: entry.id,
          path: entry.path,
          manifest: loaded.manifest,
          manifestError: loaded.manifestError,
          installed: records.has(entry.id),
        });
      }

      return {
        kind: "collection",
        source: sourceKind,
        name: repoManifest.name,
        ...(repoManifest.description !== undefined
          ? { description: repoManifest.description }
          : {}),
        hasSetupCommand: Boolean(repoManifest.setup?.command?.length),
        plugins: items,
      };
    }

    return yield* new PluginError({
      code: "invalid_manifest",
      message: `Directory does not contain ${PLUGIN_MANIFEST_FILENAME} or ${PLUGIN_REPO_MANIFEST_FILENAME}: ${repoRootDir}`,
      status: 400,
    });
  });

  const validateGitSourceInputs = Effect.fn("PluginService.validateGitSourceInputs")(function* (
    rawUrl: string,
    rawRef?: string,
  ) {
    const urlCheck = validateAndNormalizeGitUrl(rawUrl);
    if (!urlCheck.ok) {
      return yield* new PluginError({
        code: "invalid_request",
        message: urlCheck.error,
        status: 400,
      });
    }
    let validatedRef: string | undefined;
    if (rawRef !== undefined) {
      const refCheck = validateGitRef(rawRef);
      if (!refCheck.ok) {
        return yield* new PluginError({
          code: "invalid_request",
          message: refCheck.error,
          status: 400,
        });
      }
      validatedRef = refCheck.ref;
    }
    const repoKey = computeGitRepoKey(urlCheck.url, validatedRef);
    return { url: urlCheck.url, ref: validatedRef, repoKey };
  });

  const cloneIntoSharedGitRepo = Effect.fn("PluginService.cloneIntoSharedGitRepo")(
    function* (input: {
      readonly url: string;
      readonly ref?: string | undefined;
      readonly repoKey: string;
    }) {
      yield* Effect.all(
        [
          fs.makeDirectory(reposDir, { recursive: true, mode: 0o700 }),
          fs.makeDirectory(stagingDir, { recursive: true, mode: 0o700 }),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new PluginError({
              code: "internal_error",
              message: `Failed to prepare plugin repository directory: ${cause.message}`,
              status: 500,
            }),
        ),
      );

      const sharedRepoDir = pathApi.join(reposDir, input.repoKey);
      const stagingName = `repo-${Buffer.from(yield* secureRandom.randomBytes(8)).toString("hex")}`;
      const tempDir = pathApi.join(stagingDir, stagingName);
      const cleanupTemp = fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore);

      const cloned = yield* withRuntime(
        cloneGitPlugin({
          url: input.url,
          ref: input.ref,
          destinationDir: tempDir,
          shallow: true,
        }),
      ).pipe(Effect.tapError(() => cleanupTemp));

      yield* fs.remove(sharedRepoDir, { recursive: true, force: true }).pipe(Effect.ignore);
      yield* fs.rename(tempDir, sharedRepoDir).pipe(
        Effect.tapError(() => cleanupTemp),
        Effect.mapError(
          (cause) =>
            new PluginError({
              code: "internal_error",
              message: `Failed to move cloned plugin repository into place: ${cause.message}`,
              status: 500,
            }),
        ),
      );

      const realRepoDir = yield* fs
        .realPath(sharedRepoDir)
        .pipe(Effect.orElseSucceed(() => sharedRepoDir));

      return {
        repoDir: realRepoDir,
        url: cloned.url,
        ref: cloned.ref,
        commit: cloned.commit,
        createdFresh: true,
        updated: false,
      };
    },
  );

  const ensureSharedGitRepo = Effect.fn("PluginService.ensureSharedGitRepo")(function* (input: {
    readonly url: string;
    readonly ref?: string | undefined;
    readonly repoKey: string;
  }) {
    const sharedRepoDir = pathApi.join(reposDir, input.repoKey);
    const exists = yield* fs.exists(sharedRepoDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return yield* cloneIntoSharedGitRepo(input);
    }

    // Installing another plugin from a shared checkout leaves its current revision in place.
    if (hasInstalledPluginWithRepoKey(input.repoKey)) {
      const realRepoDir = yield* fs
        .realPath(sharedRepoDir)
        .pipe(Effect.orElseSucceed(() => sharedRepoDir));
      const commit = yield* withRuntime(getGitHeadCommit(realRepoDir));
      return {
        repoDir: realRepoDir,
        url: input.url,
        ref: input.ref,
        commit,
        createdFresh: false,
        updated: false,
      };
    }

    const updateResult = yield* withRuntime(
      updateGitPlugin({
        repoDir: sharedRepoDir,
        ref: input.ref,
      }),
    ).pipe(Effect.result);

    if (updateResult._tag === "Success") {
      const realRepoDir = yield* fs
        .realPath(sharedRepoDir)
        .pipe(Effect.orElseSucceed(() => sharedRepoDir));
      return {
        repoDir: realRepoDir,
        url: input.url,
        ref: input.ref,
        commit: updateResult.success.commit,
        createdFresh: false,
        updated: updateResult.success.updated,
      };
    }

    return yield* cloneIntoSharedGitRepo(input);
  });

  const syncSiblingCommits = Effect.fn("PluginService.syncSiblingCommits")(function* (
    repoKey: string,
    commit: string | undefined,
    updatedAt: string,
    excludePluginId?: string,
    resolvedRoots?: ReadonlyMap<string, string>,
  ) {
    if (commit === undefined) {
      return;
    }
    for (const [id, record] of records.entries()) {
      if (id === excludePluginId) continue;
      if (record.source.kind !== "git" || record.source.repoKey !== repoKey) continue;
      const updatedSibling: PluginRegistryRecord = {
        ...record,
        rootDir: resolvedRoots?.get(id) ?? record.rootDir,
        source: {
          ...record.source,
          commit,
        },
        updatedAt,
      };
      records.set(id, updatedSibling);
      const refreshedSibling = yield* readManifestFromDisk(updatedSibling.rootDir, id);
      manifestCache.set(id, refreshedSibling);
    }
  });

  const normalizeRequestedSubpaths = Effect.fn("PluginService.normalizeRequestedSubpaths")(
    function* (
      input: PluginInstallRequest,
    ): Effect.fn.Return<ReadonlyArray<string> | null, PluginError> {
      if (input.subpath !== undefined && input.subpaths !== undefined) {
        return yield* new PluginError({
          code: "invalid_request",
          message: "Specify either 'subpath' or 'subpaths', not both.",
          status: 400,
        });
      }

      const rawList =
        input.subpaths !== undefined
          ? input.subpaths
          : input.subpath !== undefined
            ? [input.subpath]
            : null;
      if (rawList === null) {
        return null;
      }
      if (rawList.length === 0) {
        return yield* new PluginError({
          code: "invalid_request",
          message: "Field 'subpaths' must contain at least one plugin path.",
          status: 400,
        });
      }

      const normalized: string[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < rawList.length; i += 1) {
        const fieldName = input.subpaths !== undefined ? `subpaths[${i}]` : "subpath";
        const check = validatePluginRelativePath(rawList[i], fieldName);
        if (!check.ok) {
          return yield* new PluginError({
            code: "invalid_request",
            message: check.error,
            status: 400,
          });
        }
        if (!seen.has(check.normalized)) {
          seen.add(check.normalized);
          normalized.push(check.normalized);
        }
      }
      return normalized;
    },
  );

  const installSubpathsFromRoot = Effect.fn("PluginService.installSubpathsFromRoot")(
    function* (params: {
      readonly repoRootDir: string;
      readonly requestedSubpaths: ReadonlyArray<string>;
      readonly runBuild?: boolean | undefined;
      readonly nowIso: string;
      readonly buildSource: (subpath: string) => PluginSource;
      readonly onBeforePersist?: () => Effect.Effect<void>;
    }): Effect.fn.Return<ReadonlyArray<PluginRecordView>, PluginError> {
      const repoManifestResult = yield* readRepoManifestFromDisk(params.repoRootDir);
      if (repoManifestResult.exists && !repoManifestResult.ok) {
        return yield* new PluginError({
          code: "invalid_manifest",
          message: repoManifestResult.error,
          status: 400,
        });
      }
      const repoManifest =
        repoManifestResult.exists && repoManifestResult.ok ? repoManifestResult.manifest : null;

      const repoEntryByPath = new Map(
        repoManifest ? repoManifest.plugins.map((entry) => [entry.path, entry] as const) : [],
      );

      const targets: Array<{
        readonly subpath: string;
        readonly rootDir: string;
        readonly manifest: CtPluginManifest;
      }> = [];
      const batchIds = new Set<string>();

      for (const subpath of params.requestedSubpaths) {
        const declaredEntry = repoEntryByPath.get(subpath);
        if (repoManifest && !declaredEntry) {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Plugin subpath "${subpath}" is not listed in ${PLUGIN_REPO_MANIFEST_FILENAME}.`,
            status: 400,
          });
        }

        const resolved = yield* resolveSafePluginSubpath(
          params.repoRootDir,
          subpath,
          "subpath",
          fs,
          pathApi,
          { requireExisting: true },
        );
        const stat = yield* fs.stat(resolved.resolvedPath).pipe(Effect.orElseSucceed(() => null));
        if (!stat || stat.type !== "Directory") {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Plugin subpath "${subpath}" is not a directory.`,
            status: 400,
          });
        }

        const loaded = yield* readManifestFromDisk(resolved.resolvedPath, declaredEntry?.id);
        if (!loaded.manifest) {
          return yield* new PluginError({
            code: "invalid_manifest",
            message:
              loaded.manifestError ??
              `Invalid ${PLUGIN_MANIFEST_FILENAME} in subpath "${subpath}".`,
            status: 400,
          });
        }

        const pluginId = loaded.manifest.id;
        if (records.has(pluginId)) {
          return yield* new PluginError({
            code: "conflict",
            message: `Plugin "${pluginId}" is already installed.`,
            status: 409,
          });
        }
        if (batchIds.has(pluginId)) {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Duplicate plugin id "${pluginId}" in batch install request.`,
            status: 400,
          });
        }

        batchIds.add(pluginId);
        targets.push({
          subpath: resolved.normalized,
          rootDir: resolved.resolvedPath,
          manifest: loaded.manifest,
        });
      }

      const shouldBuild = params.runBuild !== false;
      if (shouldBuild && repoManifest?.setup?.command?.length) {
        yield* withRuntime(
          runPluginBuild({
            rootDir: params.repoRootDir,
            command: repoManifest.setup.command,
          }),
        );
      }

      for (const target of targets) {
        if (shouldBuild && target.manifest.build?.command?.length) {
          yield* withRuntime(
            runPluginBuild({
              rootDir: target.rootDir,
              command: target.manifest.build.command,
            }),
          );
        }
      }

      const created: Array<{
        readonly record: PluginRegistryRecord;
        readonly manifest: CtPluginManifest | null;
      }> = [];

      for (const target of targets) {
        const pluginId = target.manifest.id;
        yield* fs
          .makeDirectory(pluginDataDirFor(pluginId), { recursive: true, mode: 0o700 })
          .pipe(Effect.ignore);
        const refreshed = yield* readManifestFromDisk(target.rootDir, pluginId);
        const record: PluginRegistryRecord = {
          id: pluginId,
          source: params.buildSource(target.subpath),
          rootDir: target.rootDir,
          enabled: true,
          installedAt: params.nowIso,
          updatedAt: params.nowIso,
          reloadNonce: 0,
        };
        records.set(pluginId, record);
        manifestCache.set(pluginId, refreshed);
        created.push({ record, manifest: refreshed.manifest });
      }

      if (params.onBeforePersist) {
        yield* params.onBeforePersist();
      }

      yield* persistRegistry().pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            for (const entry of created) {
              records.delete(entry.record.id);
              manifestCache.delete(entry.record.id);
            }
          }),
        ),
      );

      for (const entry of created) {
        yield* activatePluginRecord(entry.record, entry.manifest);
      }

      yield* syncReadOnlyPolicySnapshot();
      notifyChanged();
      return yield* Effect.forEach(created, (entry) => toRecordView(entry.record), {
        concurrency: 4,
      });
    },
  );

  const inspect: PluginServiceShape["inspect"] = Effect.fn("PluginService.inspect")(function* (
    input: PluginInspectRequest,
  ) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        if (input.source === "local") {
          const realDir = yield* withRuntime(validateLocalDirectory(input.path));
          return yield* inspectDirectory(realDir, "local");
        }

        if (input.source === "git") {
          const validated = yield* validateGitSourceInputs(input.url, input.ref);
          yield* fs.makeDirectory(stagingDir, { recursive: true, mode: 0o700 }).pipe(
            Effect.mapError(
              (cause) =>
                new PluginError({
                  code: "internal_error",
                  message: `Failed to create plugin staging directory: ${cause.message}`,
                  status: 500,
                }),
            ),
          );
          const tempDir = pathApi.join(
            stagingDir,
            `inspect-${Buffer.from(yield* secureRandom.randomBytes(8)).toString("hex")}`,
          );
          const cleanupTemp = fs
            .remove(tempDir, { recursive: true, force: true })
            .pipe(Effect.ignore);

          // Always inspect Git sources in an isolated temporary clone so active shared checkouts are never modified.
          return yield* Effect.gen(function* () {
            yield* withRuntime(
              cloneGitPlugin({
                url: validated.url,
                ref: validated.ref,
                destinationDir: tempDir,
                shallow: true,
              }),
            );
            return yield* inspectDirectory(tempDir, "git");
          }).pipe(Effect.ensuring(cleanupTemp));
        }

        return yield* new PluginError({
          code: "invalid_request",
          message: 'Inspect request must specify source "git" or "local".',
          status: 400,
        });
      }),
    );
  });

  const installMany: PluginServiceShape["installMany"] = Effect.fn("PluginService.installMany")(
    function* (input: PluginInstallRequest) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const requestedSubpaths = yield* normalizeRequestedSubpaths(input);
          repoManifestCache.clear();

          if (input.source === "local") {
            const baseDir = yield* withRuntime(validateLocalDirectory(input.path));

            if (requestedSubpaths !== null) {
              return yield* installSubpathsFromRoot({
                repoRootDir: baseDir,
                requestedSubpaths,
                runBuild: input.runBuild,
                nowIso,
                buildSource: (subpath) => ({
                  kind: "local",
                  path: baseDir,
                  subpath,
                }),
              });
            }

            const hasSingleManifest = yield* isExistingFile(
              pathApi.join(baseDir, PLUGIN_MANIFEST_FILENAME),
            );
            if (!hasSingleManifest) {
              const hasRepoManifest = yield* isExistingFile(
                pathApi.join(baseDir, PLUGIN_REPO_MANIFEST_FILENAME),
              );
              if (hasRepoManifest) {
                return yield* new PluginError({
                  code: "invalid_request",
                  message: `Directory "${baseDir}" is a plugin collection (${PLUGIN_REPO_MANIFEST_FILENAME}). Inspect it first and specify 'subpath' or 'subpaths' to install.`,
                  status: 400,
                });
              }
              return yield* new PluginError({
                code: "invalid_manifest",
                message: `Missing ${PLUGIN_MANIFEST_FILENAME} in local plugin directory: ${baseDir}`,
                status: 400,
              });
            }

            const loaded = yield* readManifestFromDisk(baseDir);
            if (!loaded.manifest) {
              return yield* new PluginError({
                code: "invalid_manifest",
                message: loaded.manifestError ?? `Invalid ${PLUGIN_MANIFEST_FILENAME}.`,
                status: 400,
              });
            }
            const pluginId = loaded.manifest.id;
            if (records.has(pluginId)) {
              return yield* new PluginError({
                code: "conflict",
                message: `Plugin "${pluginId}" is already installed.`,
                status: 409,
              });
            }

            yield* fs
              .makeDirectory(pluginDataDirFor(pluginId), { recursive: true, mode: 0o700 })
              .pipe(Effect.ignore);

            if (input.runBuild === true && loaded.manifest.build?.command) {
              yield* withRuntime(
                runPluginBuild({
                  rootDir: baseDir,
                  command: loaded.manifest.build.command,
                }),
              );
            }

            const refreshed = yield* readManifestFromDisk(baseDir, pluginId);
            const record: PluginRegistryRecord = {
              id: pluginId,
              source: { kind: "local", path: baseDir },
              rootDir: baseDir,
              enabled: true,
              installedAt: nowIso,
              updatedAt: nowIso,
              reloadNonce: 0,
            };
            records.set(pluginId, record);
            manifestCache.set(pluginId, refreshed);
            yield* persistRegistry().pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  records.delete(pluginId);
                  manifestCache.delete(pluginId);
                }),
              ),
            );
            yield* activatePluginRecord(record, refreshed.manifest);
            yield* syncReadOnlyPolicySnapshot();
            notifyChanged();
            return [yield* toRecordView(record)];
          }

          if (input.source === "git") {
            const validated = yield* validateGitSourceInputs(input.url, input.ref);

            if (requestedSubpaths !== null) {
              const checkout = yield* ensureSharedGitRepo(validated);
              const cleanupFreshRepo = () =>
                checkout.createdFresh && !hasInstalledPluginWithRepoKey(validated.repoKey)
                  ? fs
                      .remove(checkout.repoDir, { recursive: true, force: true })
                      .pipe(Effect.ignore)
                  : Effect.void;

              return yield* installSubpathsFromRoot({
                repoRootDir: checkout.repoDir,
                requestedSubpaths,
                runBuild: input.runBuild,
                nowIso,
                buildSource: (subpath) => ({
                  kind: "git",
                  url: checkout.url,
                  ...(checkout.ref !== undefined ? { ref: checkout.ref } : {}),
                  ...(checkout.commit !== undefined ? { commit: checkout.commit } : {}),
                  subpath,
                  repoKey: validated.repoKey,
                }),
                onBeforePersist: () =>
                  checkout.updated
                    ? syncSiblingCommits(validated.repoKey, checkout.commit, nowIso)
                    : Effect.void,
              }).pipe(Effect.tapError(cleanupFreshRepo));
            }

            // Single-plugin Git install (no subpath/subpaths):
            // Reuse an unreferenced shared checkout if present, otherwise clone into staging.
            const cachedRepoDir = pathApi.join(reposDir, validated.repoKey);
            const hasCachedRepo = yield* fs
              .exists(cachedRepoDir)
              .pipe(Effect.orElseSucceed(() => false));

            if (hasCachedRepo && hasInstalledPluginWithRepoKey(validated.repoKey)) {
              const hasRepoManifest = yield* isExistingFile(
                pathApi.join(cachedRepoDir, PLUGIN_REPO_MANIFEST_FILENAME),
              );
              if (hasRepoManifest) {
                return yield* new PluginError({
                  code: "invalid_request",
                  message: `Repository "${validated.url}" is a plugin collection (${PLUGIN_REPO_MANIFEST_FILENAME}). Inspect it first and specify 'subpath' or 'subpaths' to install.`,
                  status: 400,
                });
              }
            }

            let sourceDir: string;
            let clonedUrl: string;
            let clonedRef: string | undefined;
            let clonedCommit: string | undefined;
            let cleanupSourceDir: Effect.Effect<void>;

            if (hasCachedRepo && !hasInstalledPluginWithRepoKey(validated.repoKey)) {
              const refreshedCache = yield* ensureSharedGitRepo(validated);
              sourceDir = refreshedCache.repoDir;
              clonedUrl = refreshedCache.url;
              clonedRef = refreshedCache.ref;
              clonedCommit = refreshedCache.commit;
              cleanupSourceDir = fs
                .remove(sourceDir, { recursive: true, force: true })
                .pipe(Effect.ignore);
            } else {
              yield* fs.makeDirectory(stagingDir, { recursive: true, mode: 0o700 }).pipe(
                Effect.mapError(
                  (cause) =>
                    new PluginError({
                      code: "internal_error",
                      message: `Failed to create plugin staging directory: ${cause.message}`,
                      status: 500,
                    }),
                ),
              );
              const stagingName = `clone-${Buffer.from(yield* secureRandom.randomBytes(8)).toString("hex")}`;
              const tempDir = pathApi.join(stagingDir, stagingName);
              cleanupSourceDir = fs
                .remove(tempDir, { recursive: true, force: true })
                .pipe(Effect.ignore);

              const cloned = yield* withRuntime(
                cloneGitPlugin({
                  url: validated.url,
                  ref: validated.ref,
                  destinationDir: tempDir,
                }),
              ).pipe(Effect.tapError(() => cleanupSourceDir));

              sourceDir = tempDir;
              clonedUrl = cloned.url;
              clonedRef = cloned.ref;
              clonedCommit = cloned.commit;
            }

            const hasSingleManifest = yield* isExistingFile(
              pathApi.join(sourceDir, PLUGIN_MANIFEST_FILENAME),
            );
            if (!hasSingleManifest) {
              const hasRepoManifest = yield* isExistingFile(
                pathApi.join(sourceDir, PLUGIN_REPO_MANIFEST_FILENAME),
              );
              if (hasRepoManifest) {
                if (sourceDir !== cachedRepoDir) {
                  yield* cleanupSourceDir;
                }
                return yield* new PluginError({
                  code: "invalid_request",
                  message: `Repository "${validated.url}" is a plugin collection (${PLUGIN_REPO_MANIFEST_FILENAME}). Inspect it first and specify 'subpath' or 'subpaths' to install.`,
                  status: 400,
                });
              }
              yield* cleanupSourceDir;
              return yield* new PluginError({
                code: "invalid_manifest",
                message: `Missing ${PLUGIN_MANIFEST_FILENAME} in cloned repository.`,
                status: 400,
              });
            }

            const loaded = yield* readManifestFromDisk(sourceDir);
            if (!loaded.manifest) {
              yield* cleanupSourceDir;
              return yield* new PluginError({
                code: "invalid_manifest",
                message: loaded.manifestError ?? `Invalid ${PLUGIN_MANIFEST_FILENAME}.`,
                status: 400,
              });
            }

            const pluginId = loaded.manifest.id;
            if (records.has(pluginId)) {
              yield* cleanupSourceDir;
              return yield* new PluginError({
                code: "conflict",
                message: `Plugin "${pluginId}" is already installed.`,
                status: 409,
              });
            }

            const targetDir = pathApi.join(installedDir, pluginId);
            yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
            yield* fs.rename(sourceDir, targetDir).pipe(
              Effect.tapError(() => cleanupSourceDir),
              Effect.mapError(
                (cause) =>
                  new PluginError({
                    code: "internal_error",
                    message: `Failed to move cloned plugin into place: ${cause.message}`,
                    status: 500,
                  }),
              ),
            );

            const realTargetDir = yield* fs
              .realPath(targetDir)
              .pipe(Effect.orElseSucceed(() => targetDir));

            if (input.runBuild === true && loaded.manifest.build?.command) {
              yield* withRuntime(
                runPluginBuild({
                  rootDir: realTargetDir,
                  command: loaded.manifest.build.command,
                }),
              ).pipe(
                Effect.tapError(() =>
                  fs.remove(realTargetDir, { recursive: true, force: true }).pipe(Effect.ignore),
                ),
              );
            }

            yield* fs
              .makeDirectory(pluginDataDirFor(pluginId), { recursive: true, mode: 0o700 })
              .pipe(Effect.ignore);

            const refreshed = yield* readManifestFromDisk(realTargetDir, pluginId);
            const record: PluginRegistryRecord = {
              id: pluginId,
              source: {
                kind: "git",
                url: clonedUrl,
                ...(clonedRef !== undefined ? { ref: clonedRef } : {}),
                ...(clonedCommit !== undefined ? { commit: clonedCommit } : {}),
              },
              rootDir: realTargetDir,
              enabled: true,
              installedAt: nowIso,
              updatedAt: nowIso,
              reloadNonce: 0,
            };
            records.set(pluginId, record);
            manifestCache.set(pluginId, refreshed);
            yield* persistRegistry().pipe(
              Effect.tapError(() =>
                Effect.gen(function* () {
                  records.delete(pluginId);
                  manifestCache.delete(pluginId);
                  yield* fs
                    .remove(realTargetDir, { recursive: true, force: true })
                    .pipe(Effect.ignore);
                }),
              ),
            );
            yield* activatePluginRecord(record, refreshed.manifest);
            yield* syncReadOnlyPolicySnapshot();
            notifyChanged();
            return [yield* toRecordView(record)];
          }

          return yield* new PluginError({
            code: "invalid_request",
            message: 'Install request must specify source "git" or "local".',
            status: 400,
          });
        }),
      );
    },
  );

  const install: PluginServiceShape["install"] = Effect.fn("PluginService.install")(function* (
    input: PluginInstallRequest,
  ) {
    const installed = yield* installMany(input);
    const first = installed[0];
    if (!first) {
      return yield* new PluginError({
        code: "internal_error",
        message: "No plugins were installed.",
        status: 500,
      });
    }
    return first;
  });

  const setEnabled: PluginServiceShape["setEnabled"] = Effect.fn("PluginService.setEnabled")(
    function* (pluginId: string, enabled: boolean) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* requireRecord(pluginId);
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const updatedRecord: PluginRegistryRecord = {
            ...existing,
            enabled,
            updatedAt: nowIso,
          };
          records.set(pluginId, updatedRecord);
          yield* persistRegistry().pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                records.set(pluginId, existing);
              }),
            ),
          );

          if (!enabled) {
            yield* processManager.stop(pluginId);
          } else {
            const cached =
              manifestCache.get(pluginId) ??
              (yield* readManifestFromDisk(updatedRecord.rootDir, pluginId));
            manifestCache.set(pluginId, cached);
            yield* activatePluginRecord(updatedRecord, cached.manifest);
          }

          yield* syncReadOnlyPolicySnapshot();
          notifyChanged();
          return yield* toRecordView(updatedRecord);
        }),
      );
    },
  );

  const update: PluginServiceShape["update"] = Effect.fn("PluginService.update")(function* (
    pluginId: string,
    options?: PluginUpdateRequest,
  ) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* requireRecord(pluginId);
        if (existing.source.kind !== "git") {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Plugin "${pluginId}" is installed from a local directory and cannot be git-updated.`,
            status: 400,
          });
        }

        const wasActive = processManager.isActive(pluginId);
        const repoKey = existing.source.repoKey;
        const isSharedRepo = repoKey !== undefined || existing.source.subpath !== undefined;
        const repoDir = repoKey !== undefined ? pathApi.join(reposDir, repoKey) : existing.rootDir;
        const previousCommit = isSharedRepo
          ? yield* withRuntime(getGitHeadCommit(repoDir))
          : undefined;

        const gitResult = yield* withRuntime(
          updateGitPlugin({
            repoDir,
            ref: existing.source.ref,
          }),
        );

        const resolvedRoots = new Map<string, string>();
        for (const record of records.values()) {
          if (record.source.kind !== "git" || record.source.subpath === undefined) continue;
          if (
            record.id !== pluginId &&
            (repoKey === undefined || record.source.repoKey !== repoKey)
          ) {
            continue;
          }
          const resolved = yield* resolveSafePluginSubpath(
            repoDir,
            record.source.subpath,
            `plugin(${record.id}).subpath`,
            fs,
            pathApi,
            { requireExisting: true },
          ).pipe(Effect.result);
          if (resolved._tag === "Failure") {
            if (gitResult.updated && previousCommit !== undefined) {
              const rollback = yield* withRuntime(resetGitHead(repoDir, previousCommit)).pipe(
                Effect.result,
              );
              if (rollback._tag === "Failure") {
                return yield* new PluginError({
                  code: resolved.failure.code,
                  status: resolved.failure.status,
                  message: `${resolved.failure.message} ${rollback.failure.message}`,
                });
              }
            }
            return yield* resolved.failure;
          }
          resolvedRoots.set(record.id, resolved.success.resolvedPath);
        }

        const rootDir = resolvedRoots.get(pluginId) ?? existing.rootDir;
        const shouldBuild = isSharedRepo ? options?.runBuild !== false : options?.runBuild === true;
        let ranBuild = false;

        if (isSharedRepo && shouldBuild) {
          const repoManifestResult = yield* readRepoManifestFromDisk(repoDir);
          if (
            repoManifestResult.exists &&
            repoManifestResult.ok &&
            repoManifestResult.manifest.setup?.command?.length
          ) {
            yield* withRuntime(
              runPluginBuild({
                rootDir: repoDir,
                command: repoManifestResult.manifest.setup.command,
              }),
            );
            ranBuild = true;
          }
        }

        const loaded = yield* readManifestFromDisk(rootDir, pluginId);
        if (shouldBuild && loaded.manifest?.build?.command) {
          yield* withRuntime(
            runPluginBuild({
              rootDir,
              command: loaded.manifest.build.command,
            }),
          );
          ranBuild = true;
        }

        const refreshed = yield* readManifestFromDisk(rootDir, pluginId);
        manifestCache.set(pluginId, refreshed);

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updatedRecord: PluginRegistryRecord = {
          ...existing,
          rootDir,
          source: {
            ...existing.source,
            ...(gitResult.commit !== undefined ? { commit: gitResult.commit } : {}),
          },
          updatedAt: nowIso,
          reloadNonce:
            gitResult.updated || ranBuild || options?.runBuild === true
              ? existing.reloadNonce + 1
              : existing.reloadNonce,
        };
        records.set(pluginId, updatedRecord);
        if (repoKey !== undefined) {
          yield* syncSiblingCommits(repoKey, gitResult.commit, nowIso, pluginId, resolvedRoots);
        }
        yield* persistRegistry();
        repoManifestCache.clear();

        yield* refreshBackend(updatedRecord, refreshed.manifest, wasActive, "after update");

        yield* syncReadOnlyPolicySnapshot();
        notifyChanged();
        const view = yield* toRecordView(updatedRecord);
        return {
          plugin: view,
          updated: gitResult.updated,
          ...(gitResult.commit !== undefined ? { commit: gitResult.commit } : {}),
        } satisfies PluginUpdateResult;
      }),
    );
  });

  const reload: PluginServiceShape["reload"] = Effect.fn("PluginService.reload")(function* (
    pluginId: string,
  ) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* requireRecord(pluginId);
        const wasActive = processManager.isActive(pluginId);

        let effectiveRootDir = existing.rootDir;
        if (existing.source.subpath !== undefined) {
          const baseRepoDir =
            existing.source.kind === "git"
              ? existing.source.repoKey !== undefined
                ? pathApi.join(reposDir, existing.source.repoKey)
                : null
              : existing.source.path;
          if (baseRepoDir !== null) {
            const resolvedSubpath = yield* resolveSafePluginSubpath(
              baseRepoDir,
              existing.source.subpath,
              `plugin(${existing.id}).subpath`,
              fs,
              pathApi,
              { requireExisting: true },
            );
            effectiveRootDir = resolvedSubpath.resolvedPath;
          }
        }

        const refreshed = yield* readManifestFromDisk(effectiveRootDir, pluginId);
        manifestCache.set(pluginId, refreshed);

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updatedRecord: PluginRegistryRecord = {
          ...existing,
          rootDir: effectiveRootDir,
          updatedAt: nowIso,
          reloadNonce: existing.reloadNonce + 1,
        };
        records.set(pluginId, updatedRecord);
        yield* persistRegistry();
        repoManifestCache.clear();

        yield* refreshBackend(updatedRecord, refreshed.manifest, wasActive, "on reload");

        yield* syncReadOnlyPolicySnapshot();
        notifyChanged();
        return yield* toRecordView(updatedRecord);
      }),
    );
  });

  const uninstall: PluginServiceShape["uninstall"] = Effect.fn("PluginService.uninstall")(
    function* (pluginId: string, options?: PluginUninstallRequest) {
      return yield* mutationLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* requireRecord(pluginId);
          yield* processManager.stop(pluginId);

          records.delete(pluginId);
          manifestCache.delete(pluginId);
          const scopesInUse = new Set<string>();
          for (const record of records.values()) {
            const context = yield* resolveWorkspaceContext(record, yield* manifestFor(record));
            if (context !== null) scopesInUse.add(context.scopeKey);
          }
          for (const scopeKey of workspaceBindings.keys()) {
            if (!scopesInUse.has(scopeKey)) workspaceBindings.delete(scopeKey);
          }
          yield* persistRegistry();

          if (existing.source.kind === "git") {
            if (existing.source.repoKey !== undefined) {
              if (!hasInstalledPluginWithRepoKey(existing.source.repoKey)) {
                const realReposBase = yield* fs
                  .realPath(reposDir)
                  .pipe(Effect.orElseSucceed(() => reposDir));
                const resolvedRepoTarget = pathApi.resolve(realReposBase, existing.source.repoKey);
                if (
                  resolvedRepoTarget !== realReposBase &&
                  isPathWithinRoot(realReposBase, resolvedRepoTarget, pathApi.sep)
                ) {
                  yield* fs
                    .remove(resolvedRepoTarget, { recursive: true, force: true })
                    .pipe(Effect.ignore);
                }
              }
            } else {
              const realInstalledBase = yield* fs
                .realPath(installedDir)
                .pipe(Effect.orElseSucceed(() => installedDir));
              const resolvedTarget = pathApi.resolve(realInstalledBase, pluginId);
              if (
                resolvedTarget !== realInstalledBase &&
                isPathWithinRoot(realInstalledBase, resolvedTarget, pathApi.sep)
              ) {
                yield* fs
                  .remove(resolvedTarget, { recursive: true, force: true })
                  .pipe(Effect.ignore);
              }
            }
          }

          if (options?.removeData === true) {
            const realDataBase = yield* fs
              .realPath(pluginDataBaseDir)
              .pipe(Effect.orElseSucceed(() => pluginDataBaseDir));
            const resolvedDataDir = pathApi.resolve(realDataBase, pluginId);
            if (
              resolvedDataDir !== realDataBase &&
              isPathWithinRoot(realDataBase, resolvedDataDir, pathApi.sep)
            ) {
              yield* fs
                .remove(resolvedDataDir, { recursive: true, force: true })
                .pipe(Effect.ignore);
            }
          }

          yield* syncReadOnlyPolicySnapshot();
          notifyChanged();
          return { uninstalled: pluginId };
        }),
      );
    },
  );

  const readAsset: PluginServiceShape["readAsset"] = Effect.fn("PluginService.readAsset")(
    function* (pluginId: string, rawAssetPath: string) {
      const record = yield* requireRecord(pluginId);
      let decodedPath: string;
      const decodeResult = yield* Effect.try({
        try: () => decodeURIComponent(rawAssetPath),
        catch: () =>
          new PluginError({
            code: "invalid_request",
            message: "Malformed URL encoding in plugin asset path.",
            status: 400,
          }),
      });
      decodedPath = decodeResult;

      const resolved = yield* resolveSafePluginSubpath(
        record.rootDir,
        decodedPath,
        "asset path",
        fs,
        pathApi,
        { requireExisting: true },
      );

      const info = yield* fs.stat(resolved.resolvedPath).pipe(
        Effect.mapError(
          (cause) =>
            new PluginError({
              code: "not_found",
              message: `Plugin asset not found: ${resolved.normalized}`,
              status: 404,
              cause,
            }),
        ),
      );
      if (info.type !== "File") {
        return yield* new PluginError({
          code: "not_found",
          message: `Plugin asset is not a file: ${resolved.normalized}`,
          status: 404,
        });
      }

      const bytes = yield* fs.readFile(resolved.resolvedPath).pipe(
        Effect.mapError(
          (cause) =>
            new PluginError({
              code: "internal_error",
              message: `Failed to read plugin asset: ${cause.message}`,
              status: 500,
            }),
        ),
      );

      return {
        bytes,
        contentType: resolveAssetContentType(resolved.resolvedPath, pathApi),
        filePath: resolved.resolvedPath,
      } satisfies PluginAssetPayload;
    },
  );

  const ensureBackendReady: PluginServiceShape["ensureBackendReady"] = Effect.fn(
    "PluginService.ensureBackendReady",
  )(function* (pluginId: string) {
    const record = yield* requireRecord(pluginId);
    if (!record.enabled) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" is disabled.`,
        status: 403,
      });
    }

    const cached =
      manifestCache.get(pluginId) ?? (yield* readManifestFromDisk(record.rootDir, pluginId));
    manifestCache.set(pluginId, cached);

    if (!cached.manifest) {
      return yield* new PluginError({
        code: "invalid_manifest",
        message: cached.manifestError ?? `Plugin "${pluginId}" has an invalid manifest.`,
        status: 400,
      });
    }
    if (!cached.manifest.backend) {
      return yield* new PluginError({
        code: "not_found",
        message: `Plugin "${pluginId}" does not configure a backend.`,
        status: 404,
      });
    }

    return yield* processManager.ensureRunning(yield* resolveLaunchSpec(record, cached.manifest));
  });

  const resolveCapabilityBackend: PluginServiceShape["resolveCapabilityBackend"] = Effect.fn(
    "PluginService.resolveCapabilityBackend",
  )(function* (capability) {
    const candidates: Array<{
      readonly record: PluginRegistryRecord;
      readonly basePath: string;
    }> = [];
    for (const record of records.values()) {
      if (!record.enabled) continue;
      const manifest = yield* manifestFor(record);
      const cap = manifest?.capabilities?.[capability];
      if (!cap || !manifest?.backend) continue;
      candidates.push({
        record,
        basePath: cap.basePath ?? defaultCapabilityBasePath(capability),
      });
    }
    if (candidates.length === 0) {
      return null;
    }
    candidates.sort((left, right) => {
      if (left.record.installedAt !== right.record.installedAt) {
        return left.record.installedAt < right.record.installedAt ? -1 : 1;
      }
      if (left.record.id !== right.record.id) {
        return left.record.id < right.record.id ? -1 : 1;
      }
      return 0;
    });
    for (const candidate of candidates) {
      const endpoint = yield* ensureBackendReady(candidate.record.id).pipe(
        Effect.catch((error) =>
          Effect.logDebug(
            `Capability "${capability}" backend unavailable on plugin "${candidate.record.id}".`,
            { pluginId: candidate.record.id, error: error.message },
          ).pipe(Effect.as(null)),
        ),
      );
      if (endpoint !== null) {
        return {
          pluginId: candidate.record.id,
          endpoint,
          basePath: candidate.basePath,
        };
      }
    }
    return null;
  });

  const verifyHostCallback: PluginServiceShape["verifyHostCallback"] = Effect.fn(
    "PluginService.verifyHostCallback",
  )(function* (pluginId: string, token: string, requiredPermission?: PluginPermission) {
    if (!isValidPluginId(pluginId)) {
      return yield* new PluginError({
        code: "forbidden",
        message: "Invalid host callback credentials.",
        status: 401,
      });
    }
    const record = records.get(pluginId);
    if (!record) {
      return yield* new PluginError({
        code: "forbidden",
        message: "Invalid host callback credentials.",
        status: 401,
      });
    }
    if (!record.enabled) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" is disabled.`,
        status: 403,
      });
    }
    if (!token || !processManager.verifyHostCallbackToken(pluginId, token)) {
      return yield* new PluginError({
        code: "forbidden",
        message: "Invalid host callback token.",
        status: 401,
      });
    }

    const cached =
      manifestCache.get(pluginId) ?? (yield* readManifestFromDisk(record.rootDir, pluginId));
    manifestCache.set(pluginId, cached);
    if (!cached.manifest) {
      return yield* new PluginError({
        code: "invalid_manifest",
        message: cached.manifestError ?? `Plugin "${pluginId}" has an invalid manifest.`,
        status: 403,
      });
    }
    const permissions = cached.manifest.permissions ?? [];
    if (!permissions.includes("host-callback")) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" does not declare the "host-callback" permission.`,
        status: 403,
      });
    }
    if (requiredPermission !== undefined && !permissions.includes(requiredPermission)) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" does not declare the "${requiredPermission}" permission.`,
        status: 403,
      });
    }
  });

  const listEnabledMcpPlugins: PluginServiceShape["listEnabledMcpPlugins"] = Effect.fn(
    "PluginService.listEnabledMcpPlugins",
  )(function* () {
    const enabled: EnabledMcpPlugin[] = [];
    for (const record of records.values()) {
      if (!record.enabled) continue;
      const cached =
        manifestCache.get(record.id) ?? (yield* readManifestFromDisk(record.rootDir, record.id));
      manifestCache.set(record.id, cached);
      const manifest = cached.manifest;
      if (manifest?.backend && manifest.mcp && manifest.permissions?.includes("mcp")) {
        enabled.push({
          pluginId: record.id,
          manifest,
          mcp: manifest.mcp,
        });
      }
    }
    return enabled;
  });

  const callPluginMcpTool: PluginServiceShape["callPluginMcpTool"] = Effect.fn(
    "PluginService.callPluginMcpTool",
  )(function* (
    pluginId: string,
    toolName: string,
    args: Record<string, unknown>,
    invocationContext?: PluginMcpInvocationContext,
  ) {
    const record = yield* requireRecord(pluginId);
    if (!record.enabled) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" is disabled.`,
        status: 403,
      });
    }
    const cached =
      manifestCache.get(pluginId) ?? (yield* readManifestFromDisk(record.rootDir, pluginId));
    manifestCache.set(pluginId, cached);
    const manifest = cached.manifest;
    if (!manifest) {
      return yield* new PluginError({
        code: "invalid_manifest",
        message: cached.manifestError ?? `Plugin "${pluginId}" has an invalid manifest.`,
        status: 400,
      });
    }
    if (!manifest.permissions?.includes("mcp")) {
      return yield* new PluginError({
        code: "forbidden",
        message: `Plugin "${pluginId}" does not declare the "mcp" permission.`,
        status: 403,
      });
    }
    if (!manifest.mcp) {
      return yield* new PluginError({
        code: "not_found",
        message: `Plugin "${pluginId}" does not configure MCP tools.`,
        status: 404,
      });
    }
    if (!manifest.mcp.tools.some((tool) => tool.name === toolName)) {
      return yield* new PluginError({
        code: "not_found",
        message: `Plugin "${pluginId}" does not declare MCP tool "${toolName}".`,
        status: 404,
      });
    }

    const endpoint = yield* ensureBackendReady(pluginId);
    const url = `http://${endpoint.host}:${endpoint.port}${manifest.mcp.callPath}`;
    const normalizedContext =
      invocationContext === undefined
        ? undefined
        : {
            ...(invocationContext.threadId !== undefined
              ? { threadId: invocationContext.threadId }
              : {}),
            ...(invocationContext.projectId !== undefined
              ? { projectId: invocationContext.projectId }
              : {}),
            ...(invocationContext.environmentId !== undefined
              ? { environmentId: invocationContext.environmentId }
              : {}),
          };
    const hasContext = normalizedContext !== undefined && Object.keys(normalizedContext).length > 0;
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({
        "x-ct-plugin-token": endpoint.token,
        "x-ct-plugin-id": pluginId,
      }),
      HttpClientRequest.bodyJsonUnsafe({
        name: toolName,
        arguments: args,
        ...(hasContext ? { context: normalizedContext } : {}),
      }),
    );

    const responseResult = yield* httpClient
      .execute(request)
      .pipe(Effect.timeoutOption(PLUGIN_MCP_CALL_TIMEOUT), Effect.result);
    if (responseResult._tag === "Failure") {
      return yield* new PluginError({
        code: "backend_error",
        message: `Failed to call MCP tool "${toolName}" on plugin "${pluginId}": ${String(responseResult.failure)}`,
        status: 502,
      });
    }
    if (Option.isNone(responseResult.success)) {
      return yield* new PluginError({
        code: "backend_error",
        message: `Timed out calling MCP tool "${toolName}" on plugin "${pluginId}".`,
        status: 504,
      });
    }

    const response = responseResult.success.value;
    const bodyResult = yield* response.json.pipe(Effect.result);
    if (bodyResult._tag === "Failure") {
      return yield* new PluginError({
        code: "backend_error",
        message: `Plugin "${pluginId}" MCP endpoint returned non-JSON response (HTTP ${response.status}).`,
        status: 502,
      });
    }

    const body = bodyResult.success;
    const isObj = typeof body === "object" && body !== null && !Array.isArray(body);
    if (isObj && (body as Record<string, unknown>).ok === false) {
      const errField = (body as Record<string, unknown>).error;
      const errMsg =
        typeof errField === "string" && errField.trim().length > 0
          ? errField
          : `Plugin "${pluginId}" MCP tool "${toolName}" failed.`;
      return yield* new PluginError({
        code: "backend_error",
        message: errMsg,
        status: response.status >= 400 ? response.status : 502,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new PluginError({
        code: "backend_error",
        message: `Plugin "${pluginId}" MCP endpoint failed with HTTP ${response.status}.`,
        status: 502,
      });
    }
    if (!isObj || (body as Record<string, unknown>).ok !== true) {
      return yield* new PluginError({
        code: "backend_error",
        message: `Plugin "${pluginId}" MCP endpoint returned an invalid response envelope (expected { ok: true, result } or { ok: false, error }).`,
        status: 502,
      });
    }
    return (body as Record<string, unknown>).result;
  });

  const listEnabledTurnContextPlugins = Effect.fn("PluginService.listEnabledTurnContextPlugins")(
    function* () {
      const providers: Array<{
        readonly pluginId: string;
        readonly turnContext: CtPluginTurnContextConfig;
      }> = [];
      for (const record of records.values()) {
        if (!record.enabled) continue;
        const manifest = yield* manifestFor(record);
        if (
          manifest?.backend &&
          manifest.contributes?.turnContext &&
          manifest.permissions?.includes("backend") &&
          manifest.permissions?.includes("threads")
        ) {
          providers.push({
            pluginId: record.id,
            turnContext: manifest.contributes.turnContext,
          });
        }
      }
      return providers;
    },
  );

  const hasEnabledTurnContextPlugins: PluginServiceShape["hasEnabledTurnContextPlugins"] =
    Effect.fn("PluginService.hasEnabledTurnContextPlugins")(function* (options?: {
      readonly followUpOnly?: boolean | undefined;
    }) {
      const providers = yield* listEnabledTurnContextPlugins();
      if (options?.followUpOnly === true) {
        return providers.some((provider) => provider.turnContext.includeFollowUpTurns === true);
      }
      return providers.length > 0;
    });

  const collectTurnContexts: PluginServiceShape["collectTurnContexts"] = Effect.fn(
    "PluginService.collectTurnContexts",
  )(function* (input: PluginTurnContextRequest) {
    const allProviders = yield* listEnabledTurnContextPlugins();
    const providers =
      input.isFollowUpTurn === true
        ? allProviders.filter((provider) => provider.turnContext.includeFollowUpTurns === true)
        : allProviders;
    if (providers.length === 0) {
      return [];
    }

    const results = yield* Effect.forEach(
      providers,
      (provider) => {
        const timeoutMs = Math.min(
          Math.max(
            Math.trunc(provider.turnContext.timeoutMs ?? DEFAULT_TURN_CONTEXT_TIMEOUT_MS),
            MIN_TURN_CONTEXT_TIMEOUT_MS,
          ),
          MAX_TURN_CONTEXT_TIMEOUT_MS,
        );
        return Effect.gen(function* () {
          const endpoint = yield* ensureBackendReady(provider.pluginId);
          const url = `http://${endpoint.host}:${endpoint.port}${provider.turnContext.path}`;
          const request = HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders({
              "x-ct-plugin-token": endpoint.token,
              "x-ct-plugin-id": provider.pluginId,
              authorization: `Bearer ${endpoint.token}`,
            }),
            HttpClientRequest.bodyJsonUnsafe(input),
          );
          const response = yield* httpClient.execute(request);
          if (response.status < 200 || response.status >= 300) {
            yield* response.arrayBuffer.pipe(Effect.ignore);
            yield* Effect.logDebug(
              `Turn context plugin "${provider.pluginId}" returned HTTP ${response.status}; skipping.`,
              { pluginId: provider.pluginId, status: response.status },
            );
            return null;
          }
          const body = yield* response.json;
          if (
            typeof body !== "object" ||
            body === null ||
            Array.isArray(body) ||
            typeof (body as Record<string, unknown>).context !== "string"
          ) {
            yield* Effect.logDebug(
              `Turn context plugin "${provider.pluginId}" returned invalid response payload; skipping.`,
              { pluginId: provider.pluginId },
            );
            return null;
          }
          const trimmed = ((body as Record<string, unknown>).context as string).trim();
          return trimmed.length > 0 ? trimmed : null;
        }).pipe(
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.flatMap((timed) => {
            if (Option.isNone(timed)) {
              return Effect.logWarning(
                `Turn context plugin "${provider.pluginId}" timed out after ${timeoutMs}ms; skipping.`,
                { pluginId: provider.pluginId, timeoutMs },
              ).pipe(Effect.as(null));
            }
            return Effect.succeed(timed.value);
          }),
          Effect.catchCause((cause) =>
            Effect.logDebug(`Turn context plugin "${provider.pluginId}" failed; skipping.`, {
              pluginId: provider.pluginId,
              cause: String(cause),
            }).pipe(Effect.as(null)),
          ),
        );
      },
      { concurrency: "unbounded" },
    );

    return results.filter((entry): entry is string => entry !== null);
  });

  const requireWorkspaceContext = Effect.fn("PluginService.requireWorkspaceContext")(function* (
    pluginId: string,
  ) {
    const record = yield* requireRecord(pluginId);
    const manifest = yield* manifestFor(record);
    const context = yield* resolveWorkspaceContext(record, manifest);
    if (context === null) {
      return yield* new PluginError({
        code: "invalid_request",
        message: `Plugin "${pluginId}" does not declare a workspaceBinding.`,
        status: 400,
      });
    }
    return { record, manifest, context };
  });

  const resolveUserDirectory = Effect.fn("PluginService.resolveUserDirectory")(function* (
    raw: string,
    fieldName: string,
  ) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.includes("\0")) {
      return yield* new PluginError({
        code: "invalid_request",
        message: `Field '${fieldName}' must be a non-empty path.`,
        status: 400,
      });
    }
    const expanded = expandWorkspaceHomePath(trimmed, homeDir, pathApi);
    if (!pathApi.isAbsolute(expanded)) {
      return yield* new PluginError({
        code: "invalid_request",
        message: `Field '${fieldName}' must be an absolute path or start with '~/'.`,
        status: 400,
      });
    }
    return pathApi.resolve(expanded);
  });

  const detectWorkspace: PluginServiceShape["detectWorkspace"] = Effect.fn(
    "PluginService.detectWorkspace",
  )(function* (pluginId, options) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const { record, manifest } = yield* requireWorkspaceContext(pluginId);
        const result = yield* runWorkspaceDetection(record, manifest, {
          projectDirs: options?.projectDirs ?? [],
          onlyIfUnbound: false,
        });
        if (result?.autoBound) notifyChanged();
        return {
          plugin: yield* toRecordView(record),
          candidates: result?.candidates ?? [],
          autoBound: result?.autoBound ?? false,
        } satisfies PluginWorkspaceDetectResult;
      }),
    );
  });

  const bindWorkspace: PluginServiceShape["bindWorkspace"] = Effect.fn(
    "PluginService.bindWorkspace",
  )(function* (pluginId, rawRoot) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const { record, context } = yield* requireWorkspaceContext(pluginId);
        const requested = yield* resolveUserDirectory(rawRoot, "root");
        const info = yield* fs.stat(requested).pipe(Effect.orElseSucceed(() => null));
        if (!info || info.type !== "Directory") {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Directory does not exist: ${requested}`,
            status: 400,
          });
        }
        const root = yield* fs.realPath(requested).pipe(Effect.orElseSucceed(() => requested));
        const missing = yield* withRuntime(
          findMissingWorkspaceMarkers(root, context.binding.markers),
        );
        if (missing.length > 0) {
          return yield* new PluginError({
            code: "invalid_request",
            message: `${root} is not a ${context.binding.label} workspace: missing ${missing.join(", ")}.`,
            status: 400,
          });
        }
        const matchedRemote = yield* withRuntime(describeWorkspaceRemote(root, context.binding));
        yield* storeWorkspaceBinding(context.scopeKey, {
          root,
          source: "manual",
          matchedRemote: matchedRemote ?? undefined,
        });
        notifyChanged();
        return yield* toRecordView(record);
      }),
    );
  });

  const unbindWorkspace: PluginServiceShape["unbindWorkspace"] = Effect.fn(
    "PluginService.unbindWorkspace",
  )(function* (pluginId) {
    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const { record, context } = yield* requireWorkspaceContext(pluginId);
        if (workspaceBindings.has(context.scopeKey)) {
          yield* storeWorkspaceBinding(context.scopeKey, null);
          notifyChanged();
        }
        return yield* toRecordView(record);
      }),
    );
  });

  const previewWorkspaceClone: PluginServiceShape["previewWorkspaceClone"] = Effect.fn(
    "PluginService.previewWorkspaceClone",
  )(function* (pluginId, request) {
    const { context } = yield* requireWorkspaceContext(pluginId);
    const suggestion = suggestWorkspaceClone({
      binding: context.binding,
      collectionSourceUrl: context.sourceUrl,
      homeDir,
      joinPath: (...segments) => pathApi.join(...segments),
    });
    const rawUrl = request?.url?.trim() || suggestion.url;
    if (!rawUrl) {
      return yield* new PluginError({
        code: "invalid_request",
        message: `No repository URL is known for ${context.binding.label}; enter one to clone.`,
        status: 400,
      });
    }
    const urlCheck = validateAndNormalizeGitUrl(rawUrl);
    if (!urlCheck.ok) {
      return yield* new PluginError({
        code: "invalid_request",
        message: urlCheck.error,
        status: 400,
      });
    }
    const rawTarget = request?.targetDir?.trim() || suggestion.targetDir;
    if (!rawTarget) {
      return yield* new PluginError({
        code: "invalid_request",
        message: "Enter a target directory to clone into.",
        status: 400,
      });
    }
    const targetDir = yield* resolveUserDirectory(rawTarget, "targetDir");
    const existing = yield* fs.readDirectory(targetDir).pipe(Effect.option);
    const targetIsFile = yield* isExistingFile(targetDir);
    const targetExists = targetIsFile || (Option.isSome(existing) && existing.value.length > 0);
    return {
      url: urlCheck.url,
      targetDir,
      command: ["git", ...buildWorkspaceCloneArgs(urlCheck.url, targetDir)],
      targetExists,
    } satisfies PluginWorkspaceClonePreview;
  });

  const cloneWorkspace: PluginServiceShape["cloneWorkspace"] = Effect.fn(
    "PluginService.cloneWorkspace",
  )(function* (pluginId, request) {
    const preview = yield* previewWorkspaceClone(pluginId, request);
    if (preview.targetExists) {
      return yield* new PluginError({
        code: "conflict",
        message: `Target directory already exists and is not empty: ${preview.targetDir}. Choose it as an existing workspace or pick another directory.`,
        status: 409,
      });
    }
    yield* fs.makeDirectory(pathApi.dirname(preview.targetDir), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginError({
            code: "internal_error",
            message: `Failed to create parent directory: ${cause.message}`,
            status: 500,
          }),
      ),
    );
    // Cloning can take minutes; only the binding step takes the mutation lock.
    yield* withRuntime(
      cloneWorkspaceRepository({ url: preview.url, targetDir: preview.targetDir }),
    );

    return yield* mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const { record, context } = yield* requireWorkspaceContext(pluginId);
        const root = yield* fs
          .realPath(preview.targetDir)
          .pipe(Effect.orElseSucceed(() => preview.targetDir));
        const missing = yield* withRuntime(
          findMissingWorkspaceMarkers(root, context.binding.markers),
        );
        if (missing.length > 0) {
          return yield* new PluginError({
            code: "invalid_request",
            message: `Cloned into ${root}, but it is missing ${missing.join(", ")}; it was not bound.`,
            status: 400,
          });
        }
        yield* storeWorkspaceBinding(context.scopeKey, {
          root,
          source: "clone",
          matchedRemote: preview.url,
        });
        notifyChanged();
        return { plugin: yield* toRecordView(record), root } satisfies PluginWorkspaceCloneResult;
      }),
    );
  });

  // Earlier builds gave any plugin-level declaration its own `plugin:<id>` scope; plugins that now
  // share the collection scope hand a legacy binding to it (if still unbound) and drop their own.
  let migratedWorkspaceBindings = false;
  for (const record of records.values()) {
    const legacyKey = `plugin:${record.id}`;
    const legacy = workspaceBindings.get(legacyKey);
    const manifest = manifestCache.get(record.id)?.manifest ?? null;
    if (legacy === undefined || manifest === null) continue;
    const context = yield* resolveWorkspaceContext(record, manifest);
    if (context?.scope !== "collection") continue;
    if (!workspaceBindings.has(context.scopeKey)) workspaceBindings.set(context.scopeKey, legacy);
    workspaceBindings.delete(legacyKey);
    migratedWorkspaceBindings = true;
  }
  if (migratedWorkspaceBindings) {
    yield* persistRegistry().pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to persist migrated plugin workspace bindings.", {
          error: error.message,
        }),
      ),
    );
  }

  yield* syncReadOnlyPolicySnapshot();

  // Launch enabled `startup` plugin backends in the background so server boot is never blocked.
  // Unambiguous workspace bindings are detected first so required bindings can start too.
  yield* Effect.gen(function* () {
    yield* mutationLock.withPermits(1)(
      Effect.forEach(
        [...records.values()],
        (record) =>
          Effect.gen(function* () {
            if (!record.enabled) return;
            yield* runWorkspaceDetection(record, yield* manifestFor(record), {
              projectDirs: [],
              onlyIfUnbound: true,
            });
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`Workspace auto-detection failed for plugin "${record.id}".`, {
                pluginId: record.id,
                error: error.message,
              }),
            ),
          ),
        { discard: true },
      ),
    );
    yield* Effect.forEach(
      [...records.values()],
      (record) => maybeStartStartupBackend(record, manifestCache.get(record.id)?.manifest ?? null),
      { concurrency: "unbounded", discard: true },
    );
  }).pipe(Effect.forkScoped);

  return PluginService.of({
    list,
    inspect,
    install,
    installMany,
    setEnabled,
    update,
    reload,
    uninstall,
    readAsset,
    ensureBackendReady,
    resolveCapabilityBackend,
    verifyHostCallback,
    listEnabledMcpPlugins,
    callPluginMcpTool,
    hasEnabledTurnContextPlugins,
    collectTurnContexts,
    detectWorkspace,
    bindWorkspace,
    unbindWorkspace,
    previewWorkspaceClone,
    cloneWorkspace,
    subscribe,
  });
});

export class PluginService extends Context.Service<PluginService, PluginServiceShape>()(
  "t3/plugins/PluginService",
) {
  static readonly layer = Layer.effect(PluginService, makePluginService());

  static readonly layerWithOptions = (options?: PluginServiceOptions) =>
    Layer.effect(PluginService, makePluginService(options));
}

export type PluginServiceRequirements =
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | ProcessRunner.ProcessRunner
  | NetService.NetService
  | SecureRandom.SecureRandom;
