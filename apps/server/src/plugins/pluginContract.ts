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

export interface CtPluginContributes {
  readonly tab?: CtPluginTabConfig | undefined;
  readonly rightDrawer?: CtPluginRightDrawerConfig | undefined;
  readonly slots?: ReadonlyArray<PluginSlot> | undefined;
  readonly supportedContainers?: ReadonlyArray<PluginViewContainer> | undefined;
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
  readonly tools: ReadonlyArray<CtPluginMcpToolDeclaration>;
}

export interface CtPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string | undefined;
  readonly apiVersion: 1;
  readonly ui?: CtPluginUiConfig | undefined;
  readonly backend?: CtPluginBackendConfig | undefined;
  readonly build?: CtPluginBuildConfig | undefined;
  readonly permissions?: ReadonlyArray<PluginPermission> | undefined;
  readonly contributes?: CtPluginContributes | undefined;
  readonly mcp?: CtPluginMcpConfig | undefined;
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

export interface PluginRegistryFile {
  readonly version: 1;
  readonly plugins: ReadonlyArray<PluginRegistryRecord>;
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

    contributes = {
      ...(tab !== undefined ? { tab } : {}),
      ...(rightDrawer !== undefined ? { rightDrawer } : {}),
      ...(slots !== undefined ? { slots } : {}),
      ...(supportedContainers !== undefined ? { supportedContainers } : {}),
    };
  }

  let mcp: CtPluginMcpConfig | undefined;
  if (raw.mcp !== undefined) {
    const mcpResult = parsePluginMcpConfig(raw.mcp);
    if (!mcpResult.ok) {
      return { ok: false, error: mcpResult.error };
    }
    mcp = mcpResult.mcp;
  }

  return {
    ok: true,
    manifest: {
      id: raw.id,
      name: raw.name.trim(),
      version: raw.version.trim(),
      ...(description !== undefined ? { description } : {}),
      apiVersion: PLUGIN_API_VERSION,
      ...(ui !== undefined ? { ui } : {}),
      ...(backend !== undefined ? { backend } : {}),
      ...(build !== undefined ? { build } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(contributes !== undefined ? { contributes } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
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
):
  | { readonly ok: true; readonly mcp: CtPluginMcpConfig }
  | { readonly ok: false; readonly error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Manifest field 'mcp' must be an object." };
  }
  const callPathCheck = validateHttpRelativePath(raw.callPath, "mcp.callPath");
  if (!callPathCheck.ok) {
    return { ok: false, error: callPathCheck.error };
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

  return {
    ok: true,
    manifest: {
      apiVersion: PLUGIN_API_VERSION,
      name: raw.name.trim(),
      ...(description !== undefined ? { description } : {}),
      ...(setup !== undefined ? { setup } : {}),
      plugins: entries,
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
