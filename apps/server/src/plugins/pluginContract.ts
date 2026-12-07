import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const PLUGIN_API_VERSION = 1 as const;
export const PLUGIN_MANIFEST_FILENAME = "ct-plugin.json";
export const PLUGIN_REPO_MANIFEST_FILENAME = "ct-plugin-repo.json";
export const PLUGIN_MCP_MAX_TOOLS = 32;
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PLUGIN_MCP_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

const PLUGIN_PERMISSIONS = [
  "threads",
  "workspace",
  "backend",
  "network",
  "mcp",
  "host-callback",
  "read-only-policy",
] as const;
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

const PLUGIN_SLOTS = [
  "tab",
  "mainView",
  "search",
  "settings",
  "threadPanel",
  "threadBanner",
  "commands",
  "rightDrawer",
  "headerAction",
  "sidebarFooter",
  "sidebarUtility",
  "composerAction",
] as const;
export type PluginSlot = (typeof PLUGIN_SLOTS)[number];

const PLUGIN_VIEW_CONTAINERS = ["mainView", "rightDrawer", "modal"] as const;
type PluginViewContainer = (typeof PLUGIN_VIEW_CONTAINERS)[number];

const PLUGIN_BACKEND_ACTIVATIONS = ["startup", "lazy"] as const;
export type PluginBackendActivation = (typeof PLUGIN_BACKEND_ACTIVATIONS)[number];

export type PluginBackendStatus = "none" | "stopped" | "starting" | "running" | "error";

export interface CtPluginUiConfig {
  readonly entry: string;
  readonly css?: string | undefined;
}

export interface CtPluginBackendConfig {
  readonly activation: PluginBackendActivation;
  readonly command: ReadonlyArray<string>;
  readonly healthcheck: string;
  readonly cwd?: string | undefined;
}

export interface CtPluginBuildConfig {
  readonly command?: ReadonlyArray<string> | undefined;
}

const PLUGIN_RIGHT_DRAWER_MIN_WIDTH = 280;
const PLUGIN_RIGHT_DRAWER_MAX_WIDTH = 720;

export interface CtPluginTabConfig {
  readonly label: string;
  readonly icon?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly defaultOrder?: number | undefined;
}

export interface CtPluginRightDrawerConfig {
  readonly label?: string | undefined;
  readonly icon?: string | undefined;
  readonly defaultWidth?: number | undefined;
  readonly shortcut?: string | undefined;
}

export interface CtPluginSidebarUtilityConfig {
  readonly label?: string | undefined;
  readonly icon?: string | undefined;
  readonly defaultOrder?: number | undefined;
}

export type CtPluginReadOnlyScriptRuntime = "node" | "python" | "shell";

export interface CtPluginReadOnlyScriptRule {
  readonly runtime: CtPluginReadOnlyScriptRuntime;
  readonly path: string;
  readonly subcommands?: ReadonlyArray<string> | undefined;
  readonly leadingValueFlags?: ReadonlyArray<string> | undefined;
  readonly disallowedFlags?: ReadonlyArray<string> | undefined;
  readonly exactArgSequences?: ReadonlyArray<ReadonlyArray<string>> | undefined;
}

export interface CtPluginReadOnlyMcpRule {
  readonly servers: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<string> | undefined;
  readonly toolPrefixes?: ReadonlyArray<string> | undefined;
}

export interface CtPluginReadOnlyPolicyConfig {
  readonly workspace: {
    readonly matchBoundWorkspace?: boolean | undefined;
    readonly markers?: ReadonlyArray<string> | undefined;
  };
  readonly allowBuiltInReadOnlyCommands?: boolean | undefined;
  readonly scripts?: ReadonlyArray<CtPluginReadOnlyScriptRule> | undefined;
  readonly mcpTools?: ReadonlyArray<CtPluginReadOnlyMcpRule> | undefined;
  readonly sensitivePathNames?: ReadonlyArray<string> | undefined;
}

export interface CtPluginCodeExplorerRepoCollection {
  readonly matchBoundWorkspace?: boolean | undefined;
  readonly markers?: ReadonlyArray<string> | undefined;
  readonly subdir: string;
  readonly originLabel?: string | undefined;
  readonly rootWarning?: string | undefined;
  readonly deprioritizeRoot?: boolean | undefined;
}

export interface CtPluginCodeExplorerConfig {
  readonly repoCollections?: ReadonlyArray<CtPluginCodeExplorerRepoCollection> | undefined;
}

export const PLUGIN_CAPABILITY_NAMES = ["inbox", "ops", "personal"] as const;
export type PluginCapabilityName = (typeof PLUGIN_CAPABILITY_NAMES)[number];

export const DEFAULT_INBOX_CAPABILITY_BASE_PATH = "/api/items";
export const DEFAULT_OPS_CAPABILITY_BASE_PATH = "/api/capabilities/ops";
export const DEFAULT_PERSONAL_CAPABILITY_BASE_PATH = "/api/capabilities/personal";

export function defaultCapabilityBasePath(capability: PluginCapabilityName): string {
  switch (capability) {
    case "inbox":
      return DEFAULT_INBOX_CAPABILITY_BASE_PATH;
    case "ops":
      return DEFAULT_OPS_CAPABILITY_BASE_PATH;
    case "personal":
      return DEFAULT_PERSONAL_CAPABILITY_BASE_PATH;
  }
}

export interface CtPluginCapabilityDeclaration {
  readonly apiVersion: 1;
  readonly basePath?: string | undefined;
}

export type CtPluginInboxCapability = CtPluginCapabilityDeclaration;
export type CtPluginOpsCapability = CtPluginCapabilityDeclaration;
export type CtPluginPersonalCapability = CtPluginCapabilityDeclaration;

export interface CtPluginCapabilities {
  readonly inbox?: CtPluginInboxCapability | undefined;
  readonly ops?: CtPluginOpsCapability | undefined;
  readonly personal?: CtPluginPersonalCapability | undefined;
}

export const DEFAULT_TURN_CONTEXT_TIMEOUT_MS = 1_500;
export const MIN_TURN_CONTEXT_TIMEOUT_MS = 100;
export const MAX_TURN_CONTEXT_TIMEOUT_MS = 3_000;

export interface CtPluginTurnContextConfig {
  readonly path: string;
  readonly timeoutMs?: number | undefined;
  readonly includeFollowUpTurns?: boolean | undefined;
}

export interface CtPluginContributes {
  readonly tab?: CtPluginTabConfig | undefined;
  readonly rightDrawer?: CtPluginRightDrawerConfig | undefined;
  readonly sidebarUtility?: CtPluginSidebarUtilityConfig | undefined;
  readonly slots?: ReadonlyArray<PluginSlot> | undefined;
  readonly supportedContainers?: ReadonlyArray<PluginViewContainer> | undefined;
  readonly readOnlyPolicy?: CtPluginReadOnlyPolicyConfig | undefined;
  readonly codeExplorer?: CtPluginCodeExplorerConfig | undefined;
  readonly turnContext?: CtPluginTurnContextConfig | undefined;
}

export interface CtPluginMcpToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnly?: boolean | undefined;
  readonly destructive?: boolean | undefined;
}

export interface CtPluginMcpConfig {
  readonly callPath: string;
  readonly hint?: string | undefined;
  readonly tools: ReadonlyArray<CtPluginMcpToolDeclaration>;
}

/**
 * A local checkout the plugin backend needs (exposed as `CT_PLUGIN_WORKSPACE_ROOT`).
 * Fields stay optional here so a plugin-level declaration can override a collection-level one.
 */
export interface CtPluginWorkspaceBindingDeclaration {
  readonly required?: boolean | undefined;
  readonly label?: string | undefined;
  readonly repo?: ReadonlyArray<string> | undefined;
  readonly markers?: ReadonlyArray<string> | undefined;
  readonly onboarding?: string | undefined;
  readonly cloneDefaultDir?: string | undefined;
}

export interface CtPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string | undefined;
  readonly icon?: string | undefined;
  readonly apiVersion: 1;
  readonly ui?: CtPluginUiConfig | undefined;
  readonly backend?: CtPluginBackendConfig | undefined;
  readonly build?: CtPluginBuildConfig | undefined;
  readonly permissions?: ReadonlyArray<PluginPermission> | undefined;
  readonly contributes?: CtPluginContributes | undefined;
  readonly capabilities?: CtPluginCapabilities | undefined;
  readonly mcp?: CtPluginMcpConfig | undefined;
  readonly workspaceBinding?: CtPluginWorkspaceBindingDeclaration | false | undefined;
}

export interface CtPluginRepoEntry {
  readonly id: string;
  readonly path: string;
}

export interface CtPluginRepoManifest {
  readonly apiVersion: 1;
  readonly name: string;
  readonly description?: string | undefined;
  readonly setup?: { readonly command?: ReadonlyArray<string> | undefined } | undefined;
  readonly plugins: ReadonlyArray<CtPluginRepoEntry>;
  readonly workspaceBinding?: CtPluginWorkspaceBindingDeclaration | undefined;
}

export type PluginSource =
  | {
      readonly kind: "git";
      readonly url: string;
      readonly ref?: string | undefined;
      readonly commit?: string | undefined;
      readonly subpath?: string | undefined;
      readonly repoKey?: string | undefined;
    }
  | {
      readonly kind: "local";
      readonly path: string;
      readonly subpath?: string | undefined;
    };

export interface PluginRegistryRecord {
  readonly id: string;
  readonly source: PluginSource;
  readonly rootDir: string;
  readonly enabled: boolean;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly reloadNonce: number;
}

export type PluginWorkspaceBindingSource = "auto" | "manual" | "clone";

export interface PluginWorkspaceBindingRecord {
  readonly root: string;
  readonly boundAt: string;
  readonly source: PluginWorkspaceBindingSource;
  readonly matchedRemote?: string | undefined;
}

export interface PluginRegistryFile {
  readonly version: 1;
  readonly plugins: ReadonlyArray<PluginRegistryRecord>;
  /** Keyed by binding scope: `repo:<repoKey>`, `local:<collection path>`, or `plugin:<id>`. */
  readonly workspaceBindings?: Readonly<Record<string, PluginWorkspaceBindingRecord>> | undefined;
}

export type PluginWorkspaceBindingStatus = "bound" | "unbound" | "invalid";

export interface PluginWorkspaceBindingView {
  readonly declared: true;
  readonly required: boolean;
  readonly label: string;
  readonly scope: "collection" | "plugin";
  readonly scopeKey: string;
  readonly status: PluginWorkspaceBindingStatus;
  readonly root: string | null;
  readonly matchedRemote: string | null;
  readonly bindingSource: PluginWorkspaceBindingSource | null;
  readonly invalidReason: string | null;
  readonly repos: ReadonlyArray<string>;
  readonly markers: ReadonlyArray<string>;
  readonly onboarding: string | null;
  readonly onboardingAvailable: boolean;
  readonly suggestedCloneUrl: string | null;
  readonly suggestedCloneDir: string | null;
  /** Installed plugin ids sharing this binding scope (including this plugin). */
  readonly affectedPluginIds: ReadonlyArray<string>;
}

export interface PluginWorkspaceCandidate {
  readonly root: string;
  readonly matchedRemote: string | null;
  readonly rank: "exact" | "name" | "markers";
  readonly origin: "install" | "binding" | "project" | "scan";
}

export interface PluginWorkspaceDetectResult {
  readonly plugin: PluginRecordView;
  readonly candidates: ReadonlyArray<PluginWorkspaceCandidate>;
  readonly autoBound: boolean;
}

export interface PluginWorkspaceClonePreview {
  readonly url: string;
  readonly targetDir: string;
  readonly command: ReadonlyArray<string>;
  readonly targetExists: boolean;
}

export interface PluginWorkspaceCloneResult {
  readonly plugin: PluginRecordView;
  readonly root: string;
}

export interface PluginBackendStateView {
  readonly configured: boolean;
  readonly activation: PluginBackendActivation | null;
  readonly status: PluginBackendStatus;
  readonly error: string | null;
  readonly startedAt: string | null;
}

export interface PluginRecordView {
  readonly id: string;
  readonly source: PluginSource;
  readonly rootDir: string;
  readonly enabled: boolean;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly reloadNonce: number;
  readonly manifest: CtPluginManifest | null;
  readonly manifestError: string | null;
  readonly uiReady: boolean;
  readonly backend: PluginBackendStateView;
  readonly workspaceBinding: PluginWorkspaceBindingView | null;
}

export type PluginInstallRequest =
  | {
      readonly source: "git";
      readonly url: string;
      readonly ref?: string | undefined;
      readonly subpath?: string | undefined;
      readonly subpaths?: ReadonlyArray<string> | undefined;
      readonly runBuild?: boolean | undefined;
    }
  | {
      readonly source: "local";
      readonly path: string;
      readonly subpath?: string | undefined;
      readonly subpaths?: ReadonlyArray<string> | undefined;
      readonly runBuild?: boolean | undefined;
    };

export type PluginInspectRequest =
  | {
      readonly source: "git";
      readonly url: string;
      readonly ref?: string | undefined;
    }
  | {
      readonly source: "local";
      readonly path: string;
    };

export interface PluginInspectItem {
  readonly id: string;
  readonly path: string;
  readonly manifest: CtPluginManifest | null;
  readonly manifestError: string | null;
  readonly installed: boolean;
}

export type PluginInspectResult =
  | {
      readonly kind: "single";
      readonly source: "git" | "local";
      readonly name: string;
      readonly description?: string | undefined;
      readonly plugin: PluginInspectItem;
    }
  | {
      readonly kind: "collection";
      readonly source: "git" | "local";
      readonly name: string;
      readonly description?: string | undefined;
      readonly hasSetupCommand: boolean;
      readonly plugins: ReadonlyArray<PluginInspectItem>;
    };

export interface PluginEnableRequest {
  readonly enabled: boolean;
}

export interface PluginUpdateRequest {
  readonly runBuild?: boolean | undefined;
}

export interface PluginUninstallRequest {
  readonly removeData?: boolean | undefined;
}

export interface PluginUpdateResult {
  readonly plugin: PluginRecordView;
  readonly updated: boolean;
  readonly commit?: string | undefined;
}

export interface PluginAssetPayload {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly filePath: string;
}

export interface PluginBackendEndpoint {
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

export const PluginErrorCode = Schema.Literals([
  "invalid_request",
  "invalid_manifest",
  "not_found",
  "conflict",
  "forbidden",
  "git_error",
  "build_error",
  "backend_error",
  "workspace_required",
  "internal_error",
]);
export type PluginErrorCode = typeof PluginErrorCode.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  code: PluginErrorCode,
  message: Schema.String,
  status: Schema.optional(Schema.Number),
}) {}

export function pluginErrorHttpStatus(error: PluginError): number {
  if (error.status !== undefined) {
    return error.status;
  }
  switch (error.code) {
    case "invalid_request":
    case "invalid_manifest":
      return 400;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "workspace_required":
      return 409;
    case "backend_error":
      return 502;
    case "git_error":
    case "build_error":
    case "internal_error":
      return 500;
  }
}

const PLUGIN_PERMISSION_SET = new Set<string>(PLUGIN_PERMISSIONS);
const PLUGIN_SLOT_SET = new Set<string>(PLUGIN_SLOTS);
const PLUGIN_VIEW_CONTAINER_SET = new Set<string>(PLUGIN_VIEW_CONTAINERS);
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_PATTERN.test(id);
}

export type RelativePathValidationResult =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly error: string };

export function validatePluginRelativePath(
  rawPath: unknown,
  fieldName: string,
  options?: { readonly allowRootDot?: boolean | undefined },
): RelativePathValidationResult {
  if (typeof rawPath !== "string") {
    return { ok: false, error: `${fieldName} must be a string.` };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: `${fieldName} must not be empty.` };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, error: `${fieldName} contains an invalid null byte.` };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, error: `${fieldName} must use forward slashes ('/').` };
  }
  if (trimmed.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    return { ok: false, error: `${fieldName} must be a relative path within the plugin root.` };
  }

  const rawSegments = trimmed.split("/");
  const normalizedSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return { ok: false, error: `${fieldName} must not traverse outside the plugin root ('..').` };
    }
    normalizedSegments.push(segment);
  }

  if (normalizedSegments.length === 0) {
    if (options?.allowRootDot === true) {
      return { ok: true, normalized: "." };
    }
    return { ok: false, error: `${fieldName} must point to a file within the plugin root.` };
  }

  return { ok: true, normalized: normalizedSegments.join("/") };
}

export function isPathWithinRoot(rootDir: string, candidatePath: string, sep = "/"): boolean {
  const normalizedRoot =
    rootDir.length > 1 && rootDir.endsWith(sep) ? rootDir.slice(0, -sep.length) : rootDir;
  if (candidatePath === normalizedRoot) {
    return true;
  }
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  return candidatePath.startsWith(prefix);
}

export const resolveSafePluginSubpath = Effect.fn("plugins.resolveSafePluginSubpath")(function* (
  rootDir: string,
  relativePath: string,
  fieldName: string,
  fs: FileSystem.FileSystem,
  pathApi: Path.Path,
  options?: {
    readonly allowRootDot?: boolean | undefined;
    readonly requireExisting?: boolean | undefined;
  },
) {
  const validated = validatePluginRelativePath(relativePath, fieldName, {
    allowRootDot: options?.allowRootDot,
  });
  if (!validated.ok) {
    return yield* new PluginError({
      code: "forbidden",
      message: validated.error,
      status: 400,
    });
  }

  const realRoot = yield* fs.realPath(rootDir).pipe(
    Effect.mapError(
      () =>
        new PluginError({
          code: "not_found",
          message: `Plugin root directory does not exist: ${rootDir}`,
          status: 404,
        }),
    ),
  );

  const candidate =
    validated.normalized === "." ? realRoot : pathApi.resolve(realRoot, validated.normalized);

  if (!isPathWithinRoot(realRoot, candidate, pathApi.sep)) {
    return yield* new PluginError({
      code: "forbidden",
      message: `${fieldName} escapes the plugin root directory.`,
      status: 403,
    });
  }

  const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    if (options?.requireExisting) {
      return yield* new PluginError({
        code: "not_found",
        message: `${fieldName} not found: ${validated.normalized}`,
        status: 404,
      });
    }
    return { realRoot, resolvedPath: candidate, normalized: validated.normalized };
  }

  const realCandidate = yield* fs.realPath(candidate).pipe(
    Effect.mapError(
      () =>
        new PluginError({
          code: "not_found",
          message: `${fieldName} could not be resolved: ${validated.normalized}`,
          status: 404,
        }),
    ),
  );

  if (!isPathWithinRoot(realRoot, realCandidate, pathApi.sep)) {
    return yield* new PluginError({
      code: "forbidden",
      message: `${fieldName} resolves via symlink outside the plugin root directory.`,
      status: 403,
    });
  }

  return { realRoot, resolvedPath: realCandidate, normalized: validated.normalized };
});

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: CtPluginManifest }
  | { readonly ok: false; readonly error: string };

function validateCommandArray(
  raw: unknown,
  fieldName: string,
):
  | { readonly ok: true; readonly command: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: `${fieldName} must be a non-empty array of strings.` };
  }
  const command: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string") {
      return { ok: false, error: `${fieldName}[${i}] must be a string.` };
    }
    if (i === 0 && item.trim().length === 0) {
      return { ok: false, error: `${fieldName}[0] must be a non-empty executable name.` };
    }
    if (item.includes("\0")) {
      return { ok: false, error: `${fieldName}[${i}] contains an invalid null byte.` };
    }
    command.push(item);
  }
  return { ok: true, command };
}

export interface GitRepoIdentity {
  readonly host: string | null;
  readonly owner: string | null;
  readonly name: string;
}

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const CONTROL_OR_SPACE_PATTERN = /[\s\0\p{Cc}]/u;
const SCP_REMOTE_PATTERN = /^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(?!\/\/)(.+)$/;

/**
 * Normalizes remotes and declared repo ids (`git@alias:owner/name.git`, https/ssh URLs,
 * `host/owner/name`, `owner/name`, `name`) to lowercase owner/name. Hosts are kept only for
 * display: SSH host aliases make them unreliable for matching.
 */
export function parseGitRepoIdentifier(raw: string): GitRepoIdentity | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || CONTROL_OR_SPACE_PATTERN.test(trimmed)) {
    return null;
  }

  let host: string | null = null;
  let repoPath: string;
  if (URL_SCHEME_PATTERN.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.protocol === "file:" ? null : parsed.hostname.toLowerCase() || null;
      repoPath = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else {
    const scp = SCP_REMOTE_PATTERN.exec(trimmed);
    if (scp && !WINDOWS_DRIVE_PREFIX.test(trimmed)) {
      host = scp[1]!.toLowerCase();
      repoPath = scp[2]!;
    } else {
      repoPath = trimmed;
    }
  }

  const segments = repoPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) {
    return null;
  }
  if (host === null && !URL_SCHEME_PATTERN.test(trimmed) && segments.length >= 3) {
    if (segments[0]!.includes(".")) {
      host = segments.shift()!.toLowerCase();
    }
  }
  const name = segments
    .pop()!
    .replace(/\.git$/i, "")
    .toLowerCase();
  if (name.length === 0) {
    return null;
  }
  const owner = segments.length > 0 ? segments.join("/").toLowerCase() : null;
  return { host, owner, name };
}

/** Same repo name matches regardless of owner/host (forks); owner/name equality ranks higher. */
export function matchGitRepoIdentity(
  declared: ReadonlyArray<GitRepoIdentity>,
  remote: GitRepoIdentity,
): "exact" | "name" | null {
  let best: "exact" | "name" | null = null;
  for (const candidate of declared) {
    if (candidate.name !== remote.name) continue;
    if (candidate.owner !== null && remote.owner !== null && candidate.owner === remote.owner) {
      return "exact";
    }
    best = "name";
  }
  return best;
}

const WORKSPACE_BINDING_MAX_MARKERS = 16;
const WORKSPACE_BINDING_MAX_REPOS = 8;
const WORKSPACE_BINDING_MAX_LABEL = 80;

export type WorkspaceBindingParseResult =
  | { readonly ok: true; readonly workspaceBinding: CtPluginWorkspaceBindingDeclaration }
  | { readonly ok: false; readonly error: string };

export function parseWorkspaceBindingDeclaration(
  raw: unknown,
  fieldPrefix = "workspaceBinding",
): WorkspaceBindingParseResult {
  if (!isRecord(raw)) {
    return { ok: false, error: `Manifest field '${fieldPrefix}' must be an object.` };
  }

  if (raw.required !== undefined && typeof raw.required !== "boolean") {
    return { ok: false, error: `Manifest field '${fieldPrefix}.required' must be a boolean.` };
  }

  let label: string | undefined;
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string" || raw.label.trim().length === 0) {
      return {
        ok: false,
        error: `Manifest field '${fieldPrefix}.label' must be a non-empty string.`,
      };
    }
    label = raw.label.trim().slice(0, WORKSPACE_BINDING_MAX_LABEL);
  }

  let repo: ReadonlyArray<string> | undefined;
  if (raw.repo !== undefined) {
    const rawRepos = typeof raw.repo === "string" ? [raw.repo] : raw.repo;
    if (!Array.isArray(rawRepos) || rawRepos.length === 0) {
      return {
        ok: false,
        error: `Manifest field '${fieldPrefix}.repo' must be a string or a non-empty array of strings.`,
      };
    }
    if (rawRepos.length > WORKSPACE_BINDING_MAX_REPOS) {
      return {
        ok: false,
        error: `Manifest field '${fieldPrefix}.repo' accepts at most ${WORKSPACE_BINDING_MAX_REPOS} entries.`,
      };
    }
    const repos: string[] = [];
    for (let i = 0; i < rawRepos.length; i += 1) {
      const item: unknown = rawRepos[i];
      if (typeof item !== "string" || parseGitRepoIdentifier(item) === null) {
        return {
          ok: false,
          error: `Manifest field '${fieldPrefix}.repo[${i}]' must be a repository identifier such as "owner/name" or a Git URL.`,
        };
      }
      repos.push(item.trim());
    }
    repo = repos;
  }

  let markers: ReadonlyArray<string> | undefined;
  if (raw.markers !== undefined) {
    if (!Array.isArray(raw.markers)) {
      return { ok: false, error: `Manifest field '${fieldPrefix}.markers' must be an array.` };
    }
    if (raw.markers.length > WORKSPACE_BINDING_MAX_MARKERS) {
      return {
        ok: false,
        error: `Manifest field '${fieldPrefix}.markers' accepts at most ${WORKSPACE_BINDING_MAX_MARKERS} entries.`,
      };
    }
    const deduped = new Set<string>();
    for (let i = 0; i < raw.markers.length; i += 1) {
      const check = validatePluginRelativePath(raw.markers[i], `${fieldPrefix}.markers[${i}]`);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
      deduped.add(check.normalized);
    }
    markers = [...deduped];
  }

  let onboarding: string | undefined;
  if (raw.onboarding !== undefined) {
    const check = validatePluginRelativePath(raw.onboarding, `${fieldPrefix}.onboarding`);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    onboarding = check.normalized;
  }

  let cloneDefaultDir: string | undefined;
  if (raw.cloneDefaultDir !== undefined) {
    const value = raw.cloneDefaultDir;
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.includes("\0") ||
      !(
        value.trim() === "~" ||
        value.trim().startsWith("~/") ||
        value.trim().startsWith("/") ||
        WINDOWS_DRIVE_PREFIX.test(value.trim())
      )
    ) {
      return {
        ok: false,
        error: `Manifest field '${fieldPrefix}.cloneDefaultDir' must be an absolute path or start with '~/'.`,
      };
    }
    cloneDefaultDir = value.trim();
  }

  return {
    ok: true,
    workspaceBinding: {
      ...(raw.required !== undefined ? { required: raw.required } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(repo !== undefined ? { repo } : {}),
      ...(markers !== undefined ? { markers } : {}),
      ...(onboarding !== undefined ? { onboarding } : {}),
      ...(cloneDefaultDir !== undefined ? { cloneDefaultDir } : {}),
    },
  };
}

export function parsePluginManifest(raw: unknown): ManifestParseResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest must be a JSON object." };
  }

  if (typeof raw.apiVersion !== "number" || !Number.isInteger(raw.apiVersion)) {
    return {
      ok: false,
      error: `Invalid or missing apiVersion (expected ${PLUGIN_API_VERSION}).`,
    };
  }
  if (raw.apiVersion !== PLUGIN_API_VERSION) {
    return {
      ok: false,
      error: `Unsupported plugin apiVersion ${raw.apiVersion}; this host only supports apiVersion ${PLUGIN_API_VERSION}.`,
    };
  }

  if (typeof raw.id !== "string" || !isValidPluginId(raw.id)) {
    return {
      ok: false,
      error: `Invalid plugin id "${String(raw.id ?? "")}": must match ${PLUGIN_ID_PATTERN.source}.`,
    };
  }

  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    return { ok: false, error: "Manifest field 'name' must be a non-empty string." };
  }

  if (typeof raw.version !== "string" || raw.version.trim().length === 0) {
    return { ok: false, error: "Manifest field 'version' must be a non-empty string." };
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      return { ok: false, error: "Manifest field 'description' must be a string." };
    }
    description = raw.description;
  }

  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || raw.icon.trim().length === 0) {
      return { ok: false, error: "Manifest field 'icon' must be a non-empty string." };
    }
    icon = raw.icon.trim();
  }

  let ui: CtPluginUiConfig | undefined;
  if (raw.ui !== undefined) {
    if (!isRecord(raw.ui)) {
      return { ok: false, error: "Manifest field 'ui' must be an object." };
    }
    const entryCheck = validatePluginRelativePath(raw.ui.entry, "ui.entry");
    if (!entryCheck.ok) {
      return { ok: false, error: entryCheck.error };
    }
    let css: string | undefined;
    if (raw.ui.css !== undefined) {
      const cssCheck = validatePluginRelativePath(raw.ui.css, "ui.css");
      if (!cssCheck.ok) {
        return { ok: false, error: cssCheck.error };
      }
      css = cssCheck.normalized;
    }
    ui = {
      entry: entryCheck.normalized,
      ...(css !== undefined ? { css } : {}),
    };
  }

  let backend: CtPluginBackendConfig | undefined;
  if (raw.backend !== undefined) {
    if (!isRecord(raw.backend)) {
      return { ok: false, error: "Manifest field 'backend' must be an object." };
    }
    let activation: PluginBackendActivation = "lazy";
    if (raw.backend.activation !== undefined) {
      if (raw.backend.activation !== "startup" && raw.backend.activation !== "lazy") {
        return {
          ok: false,
          error: `Invalid backend.activation "${String(raw.backend.activation)}": expected "startup" or "lazy".`,
        };
      }
      activation = raw.backend.activation;
    }
    const commandCheck = validateCommandArray(raw.backend.command, "backend.command");
    if (!commandCheck.ok) {
      return { ok: false, error: commandCheck.error };
    }
    let healthcheck = "/api/health";
    if (raw.backend.healthcheck !== undefined) {
      if (
        typeof raw.backend.healthcheck !== "string" ||
        !raw.backend.healthcheck.startsWith("/") ||
        raw.backend.healthcheck.startsWith("//") ||
        /[\r\n\0]/.test(raw.backend.healthcheck)
      ) {
        return {
          ok: false,
          error: "Manifest field 'backend.healthcheck' must be a relative path starting with '/'.",
        };
      }
      healthcheck = raw.backend.healthcheck;
    }
    let cwd: string | undefined;
    if (raw.backend.cwd !== undefined) {
      const cwdCheck = validatePluginRelativePath(raw.backend.cwd, "backend.cwd", {
        allowRootDot: true,
      });
      if (!cwdCheck.ok) {
        return { ok: false, error: cwdCheck.error };
      }
      cwd = cwdCheck.normalized;
    }
    backend = {
      activation,
      command: commandCheck.command,
      healthcheck,
      ...(cwd !== undefined ? { cwd } : {}),
    };
  }

  let build: CtPluginBuildConfig | undefined;
  if (raw.build !== undefined) {
    if (!isRecord(raw.build)) {
      return { ok: false, error: "Manifest field 'build' must be an object." };
    }
    if (raw.build.command !== undefined) {
      const buildCommandCheck = validateCommandArray(raw.build.command, "build.command");
      if (!buildCommandCheck.ok) {
        return { ok: false, error: buildCommandCheck.error };
      }
      build = { command: buildCommandCheck.command };
    } else {
      build = {};
    }
  }

  let permissions: ReadonlyArray<PluginPermission> | undefined;
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      return { ok: false, error: "Manifest field 'permissions' must be an array." };
    }
    const deduped = new Set<PluginPermission>();
    for (const item of raw.permissions) {
      if (typeof item !== "string" || !PLUGIN_PERMISSION_SET.has(item)) {
        return {
          ok: false,
          error: `Unsupported plugin permission "${String(item)}".`,
        };
      }
      deduped.add(item as PluginPermission);
    }
    permissions = [...deduped];
  }

  let contributes: CtPluginContributes | undefined;
  if (raw.contributes !== undefined) {
    if (!isRecord(raw.contributes)) {
      return { ok: false, error: "Manifest field 'contributes' must be an object." };
    }
    let tab: CtPluginTabConfig | undefined;
    if (raw.contributes.tab !== undefined) {
      if (!isRecord(raw.contributes.tab)) {
        return { ok: false, error: "Manifest field 'contributes.tab' must be an object." };
      }
      if (
        typeof raw.contributes.tab.label !== "string" ||
        raw.contributes.tab.label.trim().length === 0
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.tab.label' must be a non-empty string.",
        };
      }
      if (raw.contributes.tab.icon !== undefined && typeof raw.contributes.tab.icon !== "string") {
        return {
          ok: false,
          error: "Manifest field 'contributes.tab.icon' must be a string.",
        };
      }
      if (
        raw.contributes.tab.shortcut !== undefined &&
        typeof raw.contributes.tab.shortcut !== "string"
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.tab.shortcut' must be a string.",
        };
      }
      let defaultOrder: number | undefined;
      if (raw.contributes.tab.defaultOrder !== undefined) {
        if (
          typeof raw.contributes.tab.defaultOrder !== "number" ||
          !Number.isFinite(raw.contributes.tab.defaultOrder)
        ) {
          return {
            ok: false,
            error: "Manifest field 'contributes.tab.defaultOrder' must be a finite number.",
          };
        }
        defaultOrder = raw.contributes.tab.defaultOrder;
      }
      tab = {
        label: raw.contributes.tab.label.trim(),
        ...(raw.contributes.tab.icon !== undefined ? { icon: raw.contributes.tab.icon } : {}),
        ...(raw.contributes.tab.shortcut !== undefined
          ? { shortcut: raw.contributes.tab.shortcut }
          : {}),
        ...(defaultOrder !== undefined ? { defaultOrder } : {}),
      };
    }

    let rightDrawer: CtPluginRightDrawerConfig | undefined;
    if (raw.contributes.rightDrawer !== undefined) {
      if (!isRecord(raw.contributes.rightDrawer)) {
        return {
          ok: false,
          error: "Manifest field 'contributes.rightDrawer' must be an object.",
        };
      }
      if (
        raw.contributes.rightDrawer.label !== undefined &&
        typeof raw.contributes.rightDrawer.label !== "string"
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.rightDrawer.label' must be a string.",
        };
      }
      if (
        raw.contributes.rightDrawer.icon !== undefined &&
        typeof raw.contributes.rightDrawer.icon !== "string"
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.rightDrawer.icon' must be a string.",
        };
      }
      if (
        raw.contributes.rightDrawer.shortcut !== undefined &&
        typeof raw.contributes.rightDrawer.shortcut !== "string"
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.rightDrawer.shortcut' must be a string.",
        };
      }
      let defaultWidth: number | undefined;
      if (raw.contributes.rightDrawer.defaultWidth !== undefined) {
        const width = raw.contributes.rightDrawer.defaultWidth;
        if (
          typeof width !== "number" ||
          !Number.isFinite(width) ||
          width < PLUGIN_RIGHT_DRAWER_MIN_WIDTH ||
          width > PLUGIN_RIGHT_DRAWER_MAX_WIDTH
        ) {
          return {
            ok: false,
            error: `Manifest field 'contributes.rightDrawer.defaultWidth' must be a finite number between ${PLUGIN_RIGHT_DRAWER_MIN_WIDTH} and ${PLUGIN_RIGHT_DRAWER_MAX_WIDTH}.`,
          };
        }
        defaultWidth = width;
      }
      const trimmedLabel =
        typeof raw.contributes.rightDrawer.label === "string"
          ? raw.contributes.rightDrawer.label.trim()
          : undefined;
      rightDrawer = {
        ...(trimmedLabel !== undefined ? { label: trimmedLabel } : {}),
        ...(raw.contributes.rightDrawer.icon !== undefined
          ? { icon: raw.contributes.rightDrawer.icon }
          : {}),
        ...(defaultWidth !== undefined ? { defaultWidth } : {}),
        ...(raw.contributes.rightDrawer.shortcut !== undefined
          ? { shortcut: raw.contributes.rightDrawer.shortcut }
          : {}),
      };
    }

    let sidebarUtility: CtPluginSidebarUtilityConfig | undefined;
    if (raw.contributes.sidebarUtility !== undefined) {
      if (!isRecord(raw.contributes.sidebarUtility)) {
        return {
          ok: false,
          error: "Manifest field 'contributes.sidebarUtility' must be an object.",
        };
      }
      if (
        raw.contributes.sidebarUtility.label !== undefined &&
        (typeof raw.contributes.sidebarUtility.label !== "string" ||
          raw.contributes.sidebarUtility.label.trim().length === 0)
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.sidebarUtility.label' must be a non-empty string.",
        };
      }
      if (
        raw.contributes.sidebarUtility.icon !== undefined &&
        typeof raw.contributes.sidebarUtility.icon !== "string"
      ) {
        return {
          ok: false,
          error: "Manifest field 'contributes.sidebarUtility.icon' must be a string.",
        };
      }
      let defaultOrder: number | undefined;
      if (raw.contributes.sidebarUtility.defaultOrder !== undefined) {
        if (
          typeof raw.contributes.sidebarUtility.defaultOrder !== "number" ||
          !Number.isFinite(raw.contributes.sidebarUtility.defaultOrder)
        ) {
          return {
            ok: false,
            error:
              "Manifest field 'contributes.sidebarUtility.defaultOrder' must be a finite number.",
          };
        }
        defaultOrder = raw.contributes.sidebarUtility.defaultOrder;
      }
      const trimmedLabel =
        typeof raw.contributes.sidebarUtility.label === "string"
          ? raw.contributes.sidebarUtility.label.trim()
          : undefined;
      sidebarUtility = {
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        ...(raw.contributes.sidebarUtility.icon !== undefined
          ? { icon: raw.contributes.sidebarUtility.icon }
          : {}),
        ...(defaultOrder !== undefined ? { defaultOrder } : {}),
      };
    }

    let slots: ReadonlyArray<PluginSlot> | undefined;
    if (raw.contributes.slots !== undefined) {
      if (!Array.isArray(raw.contributes.slots)) {
        return { ok: false, error: "Manifest field 'contributes.slots' must be an array." };
      }
      const dedupedSlots = new Set<PluginSlot>();
      for (const slot of raw.contributes.slots) {
        if (typeof slot !== "string" || !PLUGIN_SLOT_SET.has(slot)) {
          return { ok: false, error: `Unsupported plugin slot "${String(slot)}".` };
        }
        dedupedSlots.add(slot as PluginSlot);
      }
      slots = [...dedupedSlots];
    }

    let supportedContainers: ReadonlyArray<PluginViewContainer> | undefined;
    if (raw.contributes.supportedContainers !== undefined) {
      if (!Array.isArray(raw.contributes.supportedContainers)) {
        return {
          ok: false,
          error: "Manifest field 'contributes.supportedContainers' must be an array.",
        };
      }
      const dedupedContainers = new Set<PluginViewContainer>();
      for (const container of raw.contributes.supportedContainers) {
        if (typeof container !== "string" || !PLUGIN_VIEW_CONTAINER_SET.has(container)) {
          return {
            ok: false,
            error: `Unsupported plugin view container "${String(container)}" in 'contributes.supportedContainers' (expected "mainView", "rightDrawer", or "modal").`,
          };
        }
        dedupedContainers.add(container as PluginViewContainer);
      }
      supportedContainers = [...dedupedContainers];
    }

    let readOnlyPolicy: CtPluginReadOnlyPolicyConfig | undefined;
    if (raw.contributes.readOnlyPolicy !== undefined) {
      if (!permissions?.includes("read-only-policy")) {
        return {
          ok: false,
          error:
            "Manifest field 'contributes.readOnlyPolicy' requires the \"read-only-policy\" permission.",
        };
      }
      const policyResult = parseReadOnlyPolicyConfig(raw.contributes.readOnlyPolicy);
      if (!policyResult.ok) {
        return { ok: false, error: policyResult.error };
      }
      readOnlyPolicy = policyResult.readOnlyPolicy;
    }

    let codeExplorer: CtPluginCodeExplorerConfig | undefined;
    if (raw.contributes.codeExplorer !== undefined) {
      const explorerResult = parseCodeExplorerConfig(raw.contributes.codeExplorer);
      if (!explorerResult.ok) {
        return { ok: false, error: explorerResult.error };
      }
      codeExplorer = explorerResult.codeExplorer;
    }

    let turnContext: CtPluginTurnContextConfig | undefined;
    if (raw.contributes.turnContext !== undefined) {
      const turnContextResult = parseTurnContextConfig(
        raw.contributes.turnContext,
        backend !== undefined,
        permissions,
      );
      if (!turnContextResult.ok) {
        return { ok: false, error: turnContextResult.error };
      }
      turnContext = turnContextResult.turnContext;
    }

    contributes = {
      ...(tab !== undefined ? { tab } : {}),
      ...(rightDrawer !== undefined ? { rightDrawer } : {}),
      ...(sidebarUtility !== undefined ? { sidebarUtility } : {}),
      ...(slots !== undefined ? { slots } : {}),
      ...(supportedContainers !== undefined ? { supportedContainers } : {}),
      ...(readOnlyPolicy !== undefined ? { readOnlyPolicy } : {}),
      ...(codeExplorer !== undefined ? { codeExplorer } : {}),
      ...(turnContext !== undefined ? { turnContext } : {}),
    };
  }

  let capabilities: CtPluginCapabilities | undefined;
  if (raw.capabilities !== undefined) {
    const capResult = parsePluginCapabilities(raw.capabilities, backend !== undefined);
    if (!capResult.ok) {
      return { ok: false, error: capResult.error };
    }
    capabilities = capResult.capabilities;
  }

  let mcp: CtPluginMcpConfig | undefined;
  if (raw.mcp !== undefined) {
    const mcpResult = parsePluginMcpConfig(raw.mcp, backend !== undefined);
    if (!mcpResult.ok) {
      return { ok: false, error: mcpResult.error };
    }
    mcp = mcpResult.mcp;
  }

  let workspaceBinding: CtPluginWorkspaceBindingDeclaration | false | undefined;
  if (raw.workspaceBinding !== undefined) {
    if (raw.workspaceBinding === false) {
      workspaceBinding = false;
    } else {
      const bindingResult = parseWorkspaceBindingDeclaration(raw.workspaceBinding);
      if (!bindingResult.ok) {
        return { ok: false, error: bindingResult.error };
      }
      workspaceBinding = bindingResult.workspaceBinding;
    }
  }

  return {
    ok: true,
    manifest: {
      id: raw.id,
      name: raw.name.trim(),
      version: raw.version.trim(),
      ...(description !== undefined ? { description } : {}),
      ...(icon !== undefined ? { icon } : {}),
      apiVersion: PLUGIN_API_VERSION,
      ...(ui !== undefined ? { ui } : {}),
      ...(backend !== undefined ? { backend } : {}),
      ...(build !== undefined ? { build } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(contributes !== undefined ? { contributes } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
      ...(workspaceBinding !== undefined ? { workspaceBinding } : {}),
    },
  };
}

const CONTROL_CHAR_PATTERN = /[\r\n\0\p{Cc}]/u;
const READ_ONLY_POLICY_MAX_MARKERS = 16;
const READ_ONLY_POLICY_MAX_SCRIPTS = 64;
const READ_ONLY_POLICY_MAX_SUBCOMMANDS = 64;
const READ_ONLY_POLICY_MAX_LEADING_FLAGS = 16;
const READ_ONLY_POLICY_MAX_DISALLOWED_FLAGS = 32;
const READ_ONLY_POLICY_MAX_ARG_SEQUENCES = 32;
const READ_ONLY_POLICY_MAX_ARG_SEQ_LENGTH = 16;
const READ_ONLY_POLICY_MAX_MCP_RULES = 32;
const READ_ONLY_POLICY_MAX_MCP_SERVERS = 16;
const READ_ONLY_POLICY_MAX_MCP_TOOLS = 128;
const READ_ONLY_POLICY_MAX_MCP_PREFIXES = 32;
const READ_ONLY_POLICY_MAX_SENSITIVE_NAMES = 64;
const READ_ONLY_MCP_SERVER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const READ_ONLY_MCP_TOOL_PATTERN = /^[A-Za-z0-9_]{1,96}$/;
const READ_ONLY_MCP_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const READ_ONLY_FLAG_PATTERN = /^--?[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const READ_ONLY_SENSITIVE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CODE_EXPLORER_MAX_COLLECTIONS = 8;
const CODE_EXPLORER_MAX_MARKERS = 16;
const CODE_EXPLORER_MARKER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CODE_EXPLORER_MAX_ORIGIN_LABEL = 40;
const CODE_EXPLORER_MAX_ROOT_WARNING = 200;
const PLUGIN_MCP_MAX_HINT_LENGTH = 160;

function parseReadOnlyPolicyConfig(
  raw: unknown,
):
  | { readonly ok: true; readonly readOnlyPolicy: CtPluginReadOnlyPolicyConfig }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'contributes.readOnlyPolicy' must be an object." };
  }
  if (!isRecord(raw.workspace)) {
    return {
      ok: false,
      error: "Manifest field 'contributes.readOnlyPolicy.workspace' must be an object.",
    };
  }
  if (
    raw.workspace.matchBoundWorkspace !== undefined &&
    typeof raw.workspace.matchBoundWorkspace !== "boolean"
  ) {
    return {
      ok: false,
      error:
        "Manifest field 'contributes.readOnlyPolicy.workspace.matchBoundWorkspace' must be a boolean.",
    };
  }

  let markers: ReadonlyArray<string> | undefined;
  if (raw.workspace.markers !== undefined) {
    if (!Array.isArray(raw.workspace.markers)) {
      return {
        ok: false,
        error: "Manifest field 'contributes.readOnlyPolicy.workspace.markers' must be an array.",
      };
    }
    if (raw.workspace.markers.length > READ_ONLY_POLICY_MAX_MARKERS) {
      return {
        ok: false,
        error: `Manifest field 'contributes.readOnlyPolicy.workspace.markers' accepts at most ${READ_ONLY_POLICY_MAX_MARKERS} entries.`,
      };
    }
    const deduped = new Set<string>();
    for (let i = 0; i < raw.workspace.markers.length; i += 1) {
      const rawMarker = raw.workspace.markers[i];
      if (typeof rawMarker === "string" && CONTROL_CHAR_PATTERN.test(rawMarker)) {
        return {
          ok: false,
          error: `Manifest field 'contributes.readOnlyPolicy.workspace.markers[${i}]' must not contain control characters.`,
        };
      }
      const check = validatePluginRelativePath(
        rawMarker,
        `contributes.readOnlyPolicy.workspace.markers[${i}]`,
      );
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
      deduped.add(check.normalized);
    }
    markers = [...deduped];
  }

  if (
    raw.allowBuiltInReadOnlyCommands !== undefined &&
    typeof raw.allowBuiltInReadOnlyCommands !== "boolean"
  ) {
    return {
      ok: false,
      error:
        "Manifest field 'contributes.readOnlyPolicy.allowBuiltInReadOnlyCommands' must be a boolean.",
    };
  }

  let scripts: ReadonlyArray<CtPluginReadOnlyScriptRule> | undefined;
  if (raw.scripts !== undefined) {
    if (!Array.isArray(raw.scripts)) {
      return {
        ok: false,
        error: "Manifest field 'contributes.readOnlyPolicy.scripts' must be an array.",
      };
    }
    if (raw.scripts.length > READ_ONLY_POLICY_MAX_SCRIPTS) {
      return {
        ok: false,
        error: `Manifest field 'contributes.readOnlyPolicy.scripts' accepts at most ${READ_ONLY_POLICY_MAX_SCRIPTS} entries.`,
      };
    }
    const parsedScripts: CtPluginReadOnlyScriptRule[] = [];
    for (let i = 0; i < raw.scripts.length; i += 1) {
      const item = raw.scripts[i];
      const prefix = `contributes.readOnlyPolicy.scripts[${i}]`;
      if (!isRecord(item)) {
        return { ok: false, error: `Manifest field '${prefix}' must be an object.` };
      }
      if (item.runtime !== "node" && item.runtime !== "python" && item.runtime !== "shell") {
        return {
          ok: false,
          error: `Manifest field '${prefix}.runtime' must be "node", "python", or "shell".`,
        };
      }
      if (typeof item.path === "string" && CONTROL_CHAR_PATTERN.test(item.path)) {
        return {
          ok: false,
          error: `Manifest field '${prefix}.path' must not contain control characters.`,
        };
      }
      const pathCheck = validatePluginRelativePath(item.path, `${prefix}.path`);
      if (!pathCheck.ok) {
        return { ok: false, error: pathCheck.error };
      }

      let subcommands: ReadonlyArray<string> | undefined;
      if (item.subcommands !== undefined) {
        if (!Array.isArray(item.subcommands) || item.subcommands.length === 0) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.subcommands' must be a non-empty array.`,
          };
        }
        if (item.subcommands.length > READ_ONLY_POLICY_MAX_SUBCOMMANDS) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.subcommands' accepts at most ${READ_ONLY_POLICY_MAX_SUBCOMMANDS} entries.`,
          };
        }
        const deduped = new Set<string>();
        for (let j = 0; j < item.subcommands.length; j += 1) {
          const sub = item.subcommands[j];
          if (
            typeof sub !== "string" ||
            sub.length === 0 ||
            sub.length > 64 ||
            /[\s\0\p{Cc}]/u.test(sub)
          ) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.subcommands[${j}]' must be a non-empty token without whitespace or control characters.`,
            };
          }
          deduped.add(sub);
        }
        subcommands = [...deduped];
      }

      let leadingValueFlags: ReadonlyArray<string> | undefined;
      if (item.leadingValueFlags !== undefined) {
        if (!Array.isArray(item.leadingValueFlags)) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.leadingValueFlags' must be an array.`,
          };
        }
        if (item.leadingValueFlags.length > READ_ONLY_POLICY_MAX_LEADING_FLAGS) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.leadingValueFlags' accepts at most ${READ_ONLY_POLICY_MAX_LEADING_FLAGS} entries.`,
          };
        }
        const deduped = new Set<string>();
        for (let j = 0; j < item.leadingValueFlags.length; j += 1) {
          const flag = item.leadingValueFlags[j];
          if (typeof flag !== "string" || !READ_ONLY_FLAG_PATTERN.test(flag)) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.leadingValueFlags[${j}]' must be a valid CLI flag (e.g. "--target").`,
            };
          }
          deduped.add(flag);
        }
        leadingValueFlags = [...deduped];
      }

      let disallowedFlags: ReadonlyArray<string> | undefined;
      if (item.disallowedFlags !== undefined) {
        if (!Array.isArray(item.disallowedFlags)) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.disallowedFlags' must be an array.`,
          };
        }
        if (item.disallowedFlags.length > READ_ONLY_POLICY_MAX_DISALLOWED_FLAGS) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.disallowedFlags' accepts at most ${READ_ONLY_POLICY_MAX_DISALLOWED_FLAGS} entries.`,
          };
        }
        const deduped = new Set<string>();
        for (let j = 0; j < item.disallowedFlags.length; j += 1) {
          const flag = item.disallowedFlags[j];
          if (typeof flag !== "string" || !READ_ONLY_FLAG_PATTERN.test(flag)) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.disallowedFlags[${j}]' must be a valid CLI flag (e.g. "--no-limit").`,
            };
          }
          deduped.add(flag);
        }
        disallowedFlags = [...deduped];
      }

      let exactArgSequences: ReadonlyArray<ReadonlyArray<string>> | undefined;
      if (item.exactArgSequences !== undefined) {
        if (!Array.isArray(item.exactArgSequences) || item.exactArgSequences.length === 0) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.exactArgSequences' must be a non-empty array.`,
          };
        }
        if (item.exactArgSequences.length > READ_ONLY_POLICY_MAX_ARG_SEQUENCES) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.exactArgSequences' accepts at most ${READ_ONLY_POLICY_MAX_ARG_SEQUENCES} entries.`,
          };
        }
        const sequences: Array<ReadonlyArray<string>> = [];
        for (let j = 0; j < item.exactArgSequences.length; j += 1) {
          const seq = item.exactArgSequences[j];
          if (
            !Array.isArray(seq) ||
            seq.length === 0 ||
            seq.length > READ_ONLY_POLICY_MAX_ARG_SEQ_LENGTH
          ) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.exactArgSequences[${j}]' must be a non-empty array of 1..${READ_ONLY_POLICY_MAX_ARG_SEQ_LENGTH} tokens.`,
            };
          }
          const tokens: string[] = [];
          for (let k = 0; k < seq.length; k += 1) {
            const tok = seq[k];
            if (
              typeof tok !== "string" ||
              tok.length === 0 ||
              tok.length > 128 ||
              /[\s\0\p{Cc}]/u.test(tok)
            ) {
              return {
                ok: false,
                error: `Manifest field '${prefix}.exactArgSequences[${j}][${k}]' must be a non-empty token without whitespace or control characters.`,
              };
            }
            tokens.push(tok);
          }
          sequences.push(tokens);
        }
        exactArgSequences = sequences;
      }

      parsedScripts.push({
        runtime: item.runtime,
        path: pathCheck.normalized,
        ...(subcommands !== undefined ? { subcommands } : {}),
        ...(leadingValueFlags !== undefined ? { leadingValueFlags } : {}),
        ...(disallowedFlags !== undefined ? { disallowedFlags } : {}),
        ...(exactArgSequences !== undefined ? { exactArgSequences } : {}),
      });
    }
    scripts = parsedScripts;
  }

  let mcpTools: ReadonlyArray<CtPluginReadOnlyMcpRule> | undefined;
  if (raw.mcpTools !== undefined) {
    if (!Array.isArray(raw.mcpTools)) {
      return {
        ok: false,
        error: "Manifest field 'contributes.readOnlyPolicy.mcpTools' must be an array.",
      };
    }
    if (raw.mcpTools.length > READ_ONLY_POLICY_MAX_MCP_RULES) {
      return {
        ok: false,
        error: `Manifest field 'contributes.readOnlyPolicy.mcpTools' accepts at most ${READ_ONLY_POLICY_MAX_MCP_RULES} entries.`,
      };
    }
    const parsedMcpRules: CtPluginReadOnlyMcpRule[] = [];
    for (let i = 0; i < raw.mcpTools.length; i += 1) {
      const item = raw.mcpTools[i];
      const prefix = `contributes.readOnlyPolicy.mcpTools[${i}]`;
      if (!isRecord(item)) {
        return { ok: false, error: `Manifest field '${prefix}' must be an object.` };
      }
      if (!Array.isArray(item.servers) || item.servers.length === 0) {
        return {
          ok: false,
          error: `Manifest field '${prefix}.servers' must be a non-empty array.`,
        };
      }
      if (item.servers.length > READ_ONLY_POLICY_MAX_MCP_SERVERS) {
        return {
          ok: false,
          error: `Manifest field '${prefix}.servers' accepts at most ${READ_ONLY_POLICY_MAX_MCP_SERVERS} entries.`,
        };
      }
      const dedupedServers = new Set<string>();
      for (let j = 0; j < item.servers.length; j += 1) {
        const server = item.servers[j];
        if (typeof server !== "string" || !READ_ONLY_MCP_SERVER_PATTERN.test(server)) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.servers[${j}]' must match ${READ_ONLY_MCP_SERVER_PATTERN.source}.`,
          };
        }
        const lowerServer = server.toLowerCase();
        if (lowerServer === "t3-code" || lowerServer.startsWith("t3-code_")) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.servers[${j}]' cannot declare reserved host server "${server}".`,
          };
        }
        dedupedServers.add(server);
      }

      let tools: ReadonlyArray<string> | undefined;
      if (item.tools !== undefined) {
        if (!Array.isArray(item.tools)) {
          return { ok: false, error: `Manifest field '${prefix}.tools' must be an array.` };
        }
        if (item.tools.length > READ_ONLY_POLICY_MAX_MCP_TOOLS) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.tools' accepts at most ${READ_ONLY_POLICY_MAX_MCP_TOOLS} entries.`,
          };
        }
        const dedupedTools = new Set<string>();
        for (let j = 0; j < item.tools.length; j += 1) {
          const tool = item.tools[j];
          if (typeof tool !== "string" || !READ_ONLY_MCP_TOOL_PATTERN.test(tool)) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.tools[${j}]' must match ${READ_ONLY_MCP_TOOL_PATTERN.source}.`,
            };
          }
          dedupedTools.add(tool);
        }
        tools = [...dedupedTools];
      }

      let toolPrefixes: ReadonlyArray<string> | undefined;
      if (item.toolPrefixes !== undefined) {
        if (!Array.isArray(item.toolPrefixes)) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.toolPrefixes' must be an array.`,
          };
        }
        if (item.toolPrefixes.length > READ_ONLY_POLICY_MAX_MCP_PREFIXES) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.toolPrefixes' accepts at most ${READ_ONLY_POLICY_MAX_MCP_PREFIXES} entries.`,
          };
        }
        const dedupedPrefixes = new Set<string>();
        for (let j = 0; j < item.toolPrefixes.length; j += 1) {
          const p = item.toolPrefixes[j];
          if (typeof p !== "string" || !READ_ONLY_MCP_PREFIX_PATTERN.test(p)) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.toolPrefixes[${j}]' must be a literal prefix matching ${READ_ONLY_MCP_PREFIX_PATTERN.source}.`,
            };
          }
          dedupedPrefixes.add(p);
        }
        toolPrefixes = [...dedupedPrefixes];
      }

      if ((!tools || tools.length === 0) && (!toolPrefixes || toolPrefixes.length === 0)) {
        return {
          ok: false,
          error: `Manifest field '${prefix}' must specify non-empty 'tools' and/or 'toolPrefixes'.`,
        };
      }

      parsedMcpRules.push({
        servers: [...dedupedServers],
        ...(tools !== undefined ? { tools } : {}),
        ...(toolPrefixes !== undefined ? { toolPrefixes } : {}),
      });
    }
    mcpTools = parsedMcpRules;
  }

  let sensitivePathNames: ReadonlyArray<string> | undefined;
  if (raw.sensitivePathNames !== undefined) {
    if (!Array.isArray(raw.sensitivePathNames)) {
      return {
        ok: false,
        error: "Manifest field 'contributes.readOnlyPolicy.sensitivePathNames' must be an array.",
      };
    }
    if (raw.sensitivePathNames.length > READ_ONLY_POLICY_MAX_SENSITIVE_NAMES) {
      return {
        ok: false,
        error: `Manifest field 'contributes.readOnlyPolicy.sensitivePathNames' accepts at most ${READ_ONLY_POLICY_MAX_SENSITIVE_NAMES} entries.`,
      };
    }
    const deduped = new Set<string>();
    for (let i = 0; i < raw.sensitivePathNames.length; i += 1) {
      const name = raw.sensitivePathNames[i];
      if (
        typeof name !== "string" ||
        name === "." ||
        name === ".." ||
        !READ_ONLY_SENSITIVE_NAME_PATTERN.test(name)
      ) {
        return {
          ok: false,
          error: `Manifest field 'contributes.readOnlyPolicy.sensitivePathNames[${i}]' must be a safe filename or segment (${READ_ONLY_SENSITIVE_NAME_PATTERN.source}).`,
        };
      }
      deduped.add(name);
    }
    sensitivePathNames = [...deduped];
  }

  return {
    ok: true,
    readOnlyPolicy: {
      workspace: {
        ...(raw.workspace.matchBoundWorkspace !== undefined
          ? { matchBoundWorkspace: raw.workspace.matchBoundWorkspace }
          : {}),
        ...(markers !== undefined ? { markers } : {}),
      },
      ...(raw.allowBuiltInReadOnlyCommands !== undefined
        ? { allowBuiltInReadOnlyCommands: raw.allowBuiltInReadOnlyCommands }
        : {}),
      ...(scripts !== undefined ? { scripts } : {}),
      ...(mcpTools !== undefined ? { mcpTools } : {}),
      ...(sensitivePathNames !== undefined ? { sensitivePathNames } : {}),
    },
  };
}

function parseCodeExplorerConfig(
  raw: unknown,
):
  | { readonly ok: true; readonly codeExplorer: CtPluginCodeExplorerConfig }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'contributes.codeExplorer' must be an object." };
  }
  let repoCollections: ReadonlyArray<CtPluginCodeExplorerRepoCollection> | undefined;
  if (raw.repoCollections !== undefined) {
    if (!Array.isArray(raw.repoCollections)) {
      return {
        ok: false,
        error: "Manifest field 'contributes.codeExplorer.repoCollections' must be an array.",
      };
    }
    if (raw.repoCollections.length > CODE_EXPLORER_MAX_COLLECTIONS) {
      return {
        ok: false,
        error: `Manifest field 'contributes.codeExplorer.repoCollections' accepts at most ${CODE_EXPLORER_MAX_COLLECTIONS} entries.`,
      };
    }
    const collections: CtPluginCodeExplorerRepoCollection[] = [];
    for (let i = 0; i < raw.repoCollections.length; i += 1) {
      const item = raw.repoCollections[i];
      const prefix = `contributes.codeExplorer.repoCollections[${i}]`;
      if (!isRecord(item)) {
        return { ok: false, error: `Manifest field '${prefix}' must be an object.` };
      }
      if (item.matchBoundWorkspace !== undefined && typeof item.matchBoundWorkspace !== "boolean") {
        return {
          ok: false,
          error: `Manifest field '${prefix}.matchBoundWorkspace' must be a boolean.`,
        };
      }
      let markers: ReadonlyArray<string> | undefined;
      if (item.markers !== undefined) {
        if (!Array.isArray(item.markers)) {
          return { ok: false, error: `Manifest field '${prefix}.markers' must be an array.` };
        }
        if (item.markers.length > CODE_EXPLORER_MAX_MARKERS) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.markers' accepts at most ${CODE_EXPLORER_MAX_MARKERS} entries.`,
          };
        }
        const deduped = new Set<string>();
        for (let j = 0; j < item.markers.length; j += 1) {
          const marker = item.markers[j];
          if (
            typeof marker !== "string" ||
            marker === "." ||
            marker === ".." ||
            !CODE_EXPLORER_MARKER_PATTERN.test(marker)
          ) {
            return {
              ok: false,
              error: `Manifest field '${prefix}.markers[${j}]' must be a safe single-segment name.`,
            };
          }
          deduped.add(marker);
        }
        markers = [...deduped];
      }
      if (typeof item.subdir === "string" && CONTROL_CHAR_PATTERN.test(item.subdir)) {
        return {
          ok: false,
          error: `Manifest field '${prefix}.subdir' must not contain control characters.`,
        };
      }
      const subdirCheck = validatePluginRelativePath(item.subdir, `${prefix}.subdir`);
      if (!subdirCheck.ok) {
        return { ok: false, error: subdirCheck.error };
      }

      let originLabel: string | undefined;
      if (item.originLabel !== undefined) {
        if (
          typeof item.originLabel !== "string" ||
          CONTROL_CHAR_PATTERN.test(item.originLabel) ||
          item.originLabel.trim().length === 0 ||
          item.originLabel.trim().length > CODE_EXPLORER_MAX_ORIGIN_LABEL
        ) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.originLabel' must be a non-empty string of at most ${CODE_EXPLORER_MAX_ORIGIN_LABEL} characters.`,
          };
        }
        originLabel = item.originLabel.trim();
      }

      let rootWarning: string | undefined;
      if (item.rootWarning !== undefined) {
        if (
          typeof item.rootWarning !== "string" ||
          CONTROL_CHAR_PATTERN.test(item.rootWarning) ||
          item.rootWarning.trim().length === 0 ||
          item.rootWarning.trim().length > CODE_EXPLORER_MAX_ROOT_WARNING
        ) {
          return {
            ok: false,
            error: `Manifest field '${prefix}.rootWarning' must be a non-empty string of at most ${CODE_EXPLORER_MAX_ROOT_WARNING} characters.`,
          };
        }
        rootWarning = item.rootWarning.trim();
      }

      if (item.deprioritizeRoot !== undefined && typeof item.deprioritizeRoot !== "boolean") {
        return {
          ok: false,
          error: `Manifest field '${prefix}.deprioritizeRoot' must be a boolean.`,
        };
      }

      collections.push({
        ...(item.matchBoundWorkspace !== undefined
          ? { matchBoundWorkspace: item.matchBoundWorkspace }
          : {}),
        ...(markers !== undefined ? { markers } : {}),
        subdir: subdirCheck.normalized,
        ...(originLabel !== undefined ? { originLabel } : {}),
        ...(rootWarning !== undefined ? { rootWarning } : {}),
        ...(item.deprioritizeRoot !== undefined ? { deprioritizeRoot: item.deprioritizeRoot } : {}),
      });
    }
    repoCollections = collections;
  }

  return {
    ok: true,
    codeExplorer: repoCollections !== undefined ? { repoCollections } : {},
  };
}

function parseCapabilityDeclaration(
  raw: unknown,
  capability: PluginCapabilityName,
  hasBackend: boolean,
):
  | { readonly ok: true; readonly declaration: CtPluginCapabilityDeclaration }
  | { readonly ok: false; readonly error: string } {
  const field = `capabilities.${capability}`;
  if (!hasBackend) {
    return {
      ok: false,
      error: `Manifest field '${field}' requires 'backend' to be declared.`,
    };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: `Manifest field '${field}' must be an object.` };
  }
  if (
    typeof raw.apiVersion !== "number" ||
    !Number.isInteger(raw.apiVersion) ||
    raw.apiVersion !== 1
  ) {
    return {
      ok: false,
      error: `Manifest field '${field}.apiVersion' must be 1.`,
    };
  }
  let basePath = defaultCapabilityBasePath(capability);
  if (raw.basePath !== undefined) {
    const pathCheck = validateHttpRelativePath(raw.basePath, `${field}.basePath`);
    if (!pathCheck.ok) {
      return { ok: false, error: pathCheck.error };
    }
    basePath =
      pathCheck.path.length > 1 && pathCheck.path.endsWith("/")
        ? pathCheck.path.slice(0, -1)
        : pathCheck.path;
  }
  return {
    ok: true,
    declaration: {
      apiVersion: 1,
      basePath,
    },
  };
}

function parsePluginCapabilities(
  raw: unknown,
  hasBackend: boolean,
):
  | { readonly ok: true; readonly capabilities: CtPluginCapabilities }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'capabilities' must be an object." };
  }

  let inbox: CtPluginInboxCapability | undefined;
  if (raw.inbox !== undefined) {
    const parsed = parseCapabilityDeclaration(raw.inbox, "inbox", hasBackend);
    if (!parsed.ok) return parsed;
    inbox = parsed.declaration;
  }

  let ops: CtPluginOpsCapability | undefined;
  if (raw.ops !== undefined) {
    const parsed = parseCapabilityDeclaration(raw.ops, "ops", hasBackend);
    if (!parsed.ok) return parsed;
    ops = parsed.declaration;
  }

  let personal: CtPluginPersonalCapability | undefined;
  if (raw.personal !== undefined) {
    const parsed = parseCapabilityDeclaration(raw.personal, "personal", hasBackend);
    if (!parsed.ok) return parsed;
    personal = parsed.declaration;
  }

  return {
    ok: true,
    capabilities: {
      ...(inbox !== undefined ? { inbox } : {}),
      ...(ops !== undefined ? { ops } : {}),
      ...(personal !== undefined ? { personal } : {}),
    },
  };
}

function parseTurnContextConfig(
  raw: unknown,
  hasBackend: boolean,
  permissions: ReadonlyArray<PluginPermission> | undefined,
):
  | { readonly ok: true; readonly turnContext: CtPluginTurnContextConfig }
  | { readonly ok: false; readonly error: string } {
  if (!hasBackend) {
    return {
      ok: false,
      error: "Manifest field 'contributes.turnContext' requires 'backend' to be declared.",
    };
  }
  if (!permissions?.includes("backend")) {
    return {
      ok: false,
      error: "Manifest field 'contributes.turnContext' requires the \"backend\" permission.",
    };
  }
  if (!permissions.includes("threads")) {
    return {
      ok: false,
      error: "Manifest field 'contributes.turnContext' requires the \"threads\" permission.",
    };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'contributes.turnContext' must be an object." };
  }
  const pathCheck = validateHttpRelativePath(raw.path, "contributes.turnContext.path");
  if (!pathCheck.ok) {
    return { ok: false, error: pathCheck.error };
  }
  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isFinite(raw.timeoutMs) ||
      raw.timeoutMs < MIN_TURN_CONTEXT_TIMEOUT_MS ||
      raw.timeoutMs > MAX_TURN_CONTEXT_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `Manifest field 'contributes.turnContext.timeoutMs' must be a finite number between ${MIN_TURN_CONTEXT_TIMEOUT_MS} and ${MAX_TURN_CONTEXT_TIMEOUT_MS}.`,
      };
    }
    timeoutMs = raw.timeoutMs;
  }
  let includeFollowUpTurns: boolean | undefined;
  if (raw.includeFollowUpTurns !== undefined) {
    if (typeof raw.includeFollowUpTurns !== "boolean") {
      return {
        ok: false,
        error: "Manifest field 'contributes.turnContext.includeFollowUpTurns' must be a boolean.",
      };
    }
    includeFollowUpTurns = raw.includeFollowUpTurns;
  }
  return {
    ok: true,
    turnContext: {
      path: pathCheck.path,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(includeFollowUpTurns !== undefined ? { includeFollowUpTurns } : {}),
    },
  };
}

function validateHttpRelativePath(
  rawPath: unknown,
  fieldName: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, error: `Manifest field '${fieldName}' must be a string.` };
  }
  if (
    rawPath.length === 0 ||
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    /[\r\n\0\s?#\\]/.test(rawPath)
  ) {
    return {
      ok: false,
      error: `Manifest field '${fieldName}' must be a relative path starting with '/'.`,
    };
  }
  if (/%2e|%2f|%5c/i.test(rawPath)) {
    return {
      ok: false,
      error: `Manifest field '${fieldName}' must not contain encoded path traversal sequences.`,
    };
  }
  const segments = rawPath.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return {
      ok: false,
      error: `Manifest field '${fieldName}' must not contain path traversal segments ('.' or '..').`,
    };
  }
  return { ok: true, path: rawPath };
}

function parsePluginMcpConfig(
  raw: unknown,
  hasBackend: boolean,
):
  | { readonly ok: true; readonly mcp: CtPluginMcpConfig }
  | { readonly ok: false; readonly error: string } {
  if (!hasBackend) {
    return {
      ok: false,
      error: "Manifest field 'mcp' requires 'backend' to be declared.",
    };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'mcp' must be an object." };
  }
  const callPathCheck = validateHttpRelativePath(raw.callPath, "mcp.callPath");
  if (!callPathCheck.ok) {
    return { ok: false, error: callPathCheck.error };
  }
  let hint: string | undefined;
  if (raw.hint !== undefined) {
    if (
      typeof raw.hint !== "string" ||
      CONTROL_CHAR_PATTERN.test(raw.hint) ||
      raw.hint.trim().length === 0 ||
      raw.hint.trim().length > PLUGIN_MCP_MAX_HINT_LENGTH
    ) {
      return {
        ok: false,
        error: `Manifest field 'mcp.hint' must be a single-line non-empty string of at most ${PLUGIN_MCP_MAX_HINT_LENGTH} characters.`,
      };
    }
    hint = raw.hint.trim();
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    return {
      ok: false,
      error: "Manifest field 'mcp.tools' must be a non-empty array of tool declarations.",
    };
  }
  if (raw.tools.length > PLUGIN_MCP_MAX_TOOLS) {
    return {
      ok: false,
      error: `Manifest field 'mcp.tools' exceeds the maximum of ${PLUGIN_MCP_MAX_TOOLS} tools per plugin.`,
    };
  }

  const tools: CtPluginMcpToolDeclaration[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < raw.tools.length; i += 1) {
    const item = raw.tools[i];
    if (!isRecord(item)) {
      return { ok: false, error: `Manifest field 'mcp.tools[${i}]' must be an object.` };
    }
    if (typeof item.name !== "string" || !PLUGIN_MCP_TOOL_NAME_PATTERN.test(item.name)) {
      return {
        ok: false,
        error: `Invalid MCP tool name "${String(item.name ?? "")}" at mcp.tools[${i}]: must match ${PLUGIN_MCP_TOOL_NAME_PATTERN.source}.`,
      };
    }
    if (seenNames.has(item.name)) {
      return {
        ok: false,
        error: `Duplicate MCP tool name "${item.name}" in manifest 'mcp.tools'.`,
      };
    }
    if (typeof item.description !== "string" || item.description.trim().length === 0) {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].description' must be a non-empty string.`,
      };
    }
    if (!isRecord(item.inputSchema) || item.inputSchema.type !== "object") {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].inputSchema' must be a JSON Schema object with type "object".`,
      };
    }
    if (item.inputSchema.properties !== undefined && !isRecord(item.inputSchema.properties)) {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].inputSchema.properties' must be an object.`,
      };
    }
    if (
      item.inputSchema.required !== undefined &&
      (!Array.isArray(item.inputSchema.required) ||
        item.inputSchema.required.some((entry) => typeof entry !== "string"))
    ) {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].inputSchema.required' must be an array of strings.`,
      };
    }
    if (item.readOnly !== undefined && typeof item.readOnly !== "boolean") {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].readOnly' must be a boolean.`,
      };
    }
    if (item.destructive !== undefined && typeof item.destructive !== "boolean") {
      return {
        ok: false,
        error: `Manifest field 'mcp.tools[${i}].destructive' must be a boolean.`,
      };
    }

    seenNames.add(item.name);
    tools.push({
      name: item.name,
      description: item.description.trim(),
      inputSchema: item.inputSchema,
      ...(item.readOnly !== undefined ? { readOnly: item.readOnly } : {}),
      ...(item.destructive !== undefined ? { destructive: item.destructive } : {}),
    });
  }

  return {
    ok: true,
    mcp: {
      callPath: callPathCheck.path,
      ...(hint !== undefined ? { hint } : {}),
      tools,
    },
  };
}

export function parsePluginManifestJson(rawJson: string): ManifestParseResult {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return parsePluginManifest(parsed);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: `Invalid JSON in ${PLUGIN_MANIFEST_FILENAME}: ${detail}` };
  }
}

export type RepoManifestParseResult =
  | { readonly ok: true; readonly manifest: CtPluginRepoManifest }
  | { readonly ok: false; readonly error: string };

export function parsePluginRepoManifest(raw: unknown): RepoManifestParseResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "Repository manifest must be a JSON object." };
  }

  if (typeof raw.apiVersion !== "number" || !Number.isInteger(raw.apiVersion)) {
    return {
      ok: false,
      error: `Invalid or missing apiVersion (expected ${PLUGIN_API_VERSION}).`,
    };
  }
  if (raw.apiVersion !== PLUGIN_API_VERSION) {
    return {
      ok: false,
      error: `Unsupported plugin repository apiVersion ${raw.apiVersion}; this host only supports apiVersion ${PLUGIN_API_VERSION}.`,
    };
  }

  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    return { ok: false, error: "Repository manifest field 'name' must be a non-empty string." };
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      return { ok: false, error: "Repository manifest field 'description' must be a string." };
    }
    description = raw.description;
  }

  let setup: { readonly command?: ReadonlyArray<string> | undefined } | undefined;
  if (raw.setup !== undefined) {
    if (!isRecord(raw.setup)) {
      return { ok: false, error: "Repository manifest field 'setup' must be an object." };
    }
    if (raw.setup.command !== undefined) {
      const setupCommandCheck = validateCommandArray(raw.setup.command, "setup.command");
      if (!setupCommandCheck.ok) {
        return { ok: false, error: setupCommandCheck.error };
      }
      setup = { command: setupCommandCheck.command };
    } else {
      setup = {};
    }
  }

  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) {
    return {
      ok: false,
      error: "Repository manifest field 'plugins' must be a non-empty array.",
    };
  }

  const entries: CtPluginRepoEntry[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (let i = 0; i < raw.plugins.length; i += 1) {
    const item = raw.plugins[i];
    if (!isRecord(item)) {
      return {
        ok: false,
        error: `Repository manifest field 'plugins[${i}]' must be an object.`,
      };
    }
    if (typeof item.id !== "string" || !isValidPluginId(item.id)) {
      return {
        ok: false,
        error: `Invalid plugin id "${String(item.id ?? "")}" at plugins[${i}]: must match ${PLUGIN_ID_PATTERN.source}.`,
      };
    }
    if (seenIds.has(item.id)) {
      return {
        ok: false,
        error: `Duplicate plugin id "${item.id}" in repository manifest 'plugins'.`,
      };
    }
    const pathCheck = validatePluginRelativePath(item.path, `plugins[${i}].path`);
    if (!pathCheck.ok) {
      return { ok: false, error: pathCheck.error };
    }
    if (seenPaths.has(pathCheck.normalized)) {
      return {
        ok: false,
        error: `Duplicate plugin path "${pathCheck.normalized}" in repository manifest 'plugins'.`,
      };
    }
    seenIds.add(item.id);
    seenPaths.add(pathCheck.normalized);
    entries.push({
      id: item.id,
      path: pathCheck.normalized,
    });
  }

  let workspaceBinding: CtPluginWorkspaceBindingDeclaration | undefined;
  if (raw.workspaceBinding !== undefined) {
    const bindingResult = parseWorkspaceBindingDeclaration(raw.workspaceBinding);
    if (!bindingResult.ok) {
      return { ok: false, error: bindingResult.error.replace(/^Manifest/, "Repository manifest") };
    }
    workspaceBinding = bindingResult.workspaceBinding;
  }

  return {
    ok: true,
    manifest: {
      apiVersion: PLUGIN_API_VERSION,
      name: raw.name.trim(),
      ...(description !== undefined ? { description } : {}),
      ...(setup !== undefined ? { setup } : {}),
      plugins: entries,
      ...(workspaceBinding !== undefined ? { workspaceBinding } : {}),
    },
  };
}

export function parsePluginRepoManifestJson(rawJson: string): RepoManifestParseResult {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return parsePluginRepoManifest(parsed);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: `Invalid JSON in ${PLUGIN_REPO_MANIFEST_FILENAME}: ${detail}` };
  }
}

export function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function safeStringifyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
