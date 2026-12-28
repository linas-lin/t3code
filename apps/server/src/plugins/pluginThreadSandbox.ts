import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";

export const PLUGIN_HOST_SANDBOX_MODES = ["read_only", "workspace_write", "full_access"] as const;
export type PluginHostSandboxMode = (typeof PLUGIN_HOST_SANDBOX_MODES)[number];

export interface PluginHostRunnerCapabilities {
  readonly readOnlySandbox: boolean;
  readonly sandboxModes: ReadonlyArray<PluginHostSandboxMode>;
}

/**
 * Enforced on every turn of a plugin-launched `read_only` thread (`runtimeMode: "approval-required"`,
 * `approvalPolicy: "never"`, `networkAccess: false`).
 */
export const READ_ONLY_SANDBOX_POLICY = {
  type: "readOnly",
  access: { type: "fullAccess" },
  networkAccess: false,
} as const;

/**
 * Provider drivers proven to enforce `READ_ONLY_SANDBOX_POLICY` with `approvalPolicy: "never"`
 * and `runtimeMode: "approval-required"` without silently falling back to write/exec permissions.
 * Drivers outside this allowlist (e.g. `cursor`, `pi`, `muse`, `grok`) are rejected fail-closed.
 */
export const READ_ONLY_SANDBOX_SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "opencode",
  "antigravity",
  "kiro",
  "fx",
  "acpRegistry",
]);

/**
 * Drivers proven to propagate `ProviderAdapterRuntimePolicy.environment` and enforce external MCP
 * isolation under headless `workspace_write` (codex: OS workspaceWrite + user MCP disabled;
 * antigravity: default-mode ACP file-path & external-MCP gate; claudeAgent: --strict-mcp-config).
 */
export const WORKSPACE_WRITE_SANDBOX_SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
]);

const WORKSPACE_WRITE_STRIPPED_ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GL_TOKEN",
] as const;

const WORKSPACE_WRITE_PUSH_INSTEAD_OF_PREFIXES = [
  "",
  "https://",
  "http://",
  "ssh://",
  "git://",
  "git@",
  "file://",
  "https://github.com/",
  "git@github.com:",
] as const;

const WORKSPACE_WRITE_GIT_REMOTE_SECTION_PATTERN = /^\s*\[remote\s+"([^"\r\n]+)"\]\s*$/;
const WORKSPACE_WRITE_GIT_SECTION_PATTERN = /^\s*\[/;
const WORKSPACE_WRITE_BLOCKED_PUSH_BASE = "blocked://sandbox-no-push/";

const UNSAFE_ACP_AUTO_APPROVE_ARG_PATTERN =
  /^--(allow-all|allow-all-tools|yolo|dangerously-skip-permissions|auto-approve|trust-all-tools|bypass-permissions)(?:=|$)/i;

export class PluginThreadSandboxStoreError extends Schema.TaggedError<PluginThreadSandboxStoreError>()(
  "PluginThreadSandboxStoreError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface PluginThreadSandboxStoreShape {
  readonly get: (threadId: ThreadId) => Effect.Effect<PluginHostSandboxMode | undefined>;
  readonly isReadOnly: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** True when the thread runs in a restricted plugin sandbox (`read_only` or `workspace_write`). */
  readonly isRestrictedSandbox: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly set: (
    threadId: ThreadId,
    mode: PluginHostSandboxMode,
  ) => Effect.Effect<void, PluginThreadSandboxStoreError>;
  readonly remove: (threadId: ThreadId) => Effect.Effect<void>;
}

const PersistedSandboxFileJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Number,
    threads: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const decodePersistedSandboxFile = Schema.decodeUnknownEffect(PersistedSandboxFileJson);
const encodePersistedSandboxFile = Schema.encodeEffect(PersistedSandboxFileJson);

export class PluginThreadSandboxStore extends Context.Service<
  PluginThreadSandboxStore,
  PluginThreadSandboxStoreShape
>()("t3/plugins/pluginThreadSandbox/PluginThreadSandboxStore") {
  static readonly layer: Layer.Layer<
    PluginThreadSandboxStore,
    never,
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    PluginThreadSandboxStore,
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const pluginsDir = pathApi.join(serverConfig.stateDir, "plugins");
      const storePath = pathApi.join(pluginsDir, "thread-sandboxes.json");
      const lock = Semaphore.makeUnsafe(1);
      const entries = new Map<string, PluginHostSandboxMode>();
      let tempWriteSeq = 0;

      const raw = yield* fs
        .readFileString(storePath)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (raw !== null) {
        const decoded = yield* decodePersistedSandboxFile(raw).pipe(Effect.result);
        if (decoded._tag === "Success") {
          for (const [threadId, value] of Object.entries(decoded.success.threads)) {
            if (threadId.length > 0 && isPluginHostSandboxMode(value)) {
              entries.set(threadId, value);
            }
          }
        } else {
          yield* Effect.logWarning("Failed to parse plugin thread sandbox state; starting empty.", {
            storePath,
          });
        }
      }

      const persistLocked = Effect.gen(function* () {
        yield* fs.makeDirectory(pluginsDir, { recursive: true, mode: 0o700 }).pipe(
          Effect.mapError(
            (cause) =>
              new PluginThreadSandboxStoreError({
                message: `Failed to create plugins directory for sandbox store: ${cause.message}`,
                cause,
              }),
          ),
        );
        const payload = yield* encodePersistedSandboxFile({
          version: 1,
          threads: Object.fromEntries(entries),
        }).pipe(
          Effect.mapError(
            (cause) =>
              new PluginThreadSandboxStoreError({
                message: `Failed to encode plugin sandbox store payload: ${cause.message}`,
                cause,
              }),
          ),
        );
        const nowMs = yield* Clock.currentTimeMillis;
        tempWriteSeq += 1;
        const tempPath = `${storePath}.${nowMs}.${tempWriteSeq}.tmp`;
        yield* fs.writeFileString(tempPath, `${payload}\n`, { mode: 0o600 }).pipe(
          Effect.mapError(
            (cause) =>
              new PluginThreadSandboxStoreError({
                message: `Failed to write temporary sandbox store file: ${cause.message}`,
                cause,
              }),
          ),
        );
        yield* fs.rename(tempPath, storePath).pipe(
          Effect.tapError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new PluginThreadSandboxStoreError({
                message: `Failed to replace plugin sandbox store file: ${cause.message}`,
                cause,
              }),
          ),
        );
      });

      return PluginThreadSandboxStore.of({
        get: Effect.fn("PluginThreadSandboxStore.get")((threadId) =>
          Effect.sync(() => entries.get(threadId)),
        ),
        isReadOnly: Effect.fn("PluginThreadSandboxStore.isReadOnly")((threadId) =>
          Effect.sync(() => entries.get(threadId) === "read_only"),
        ),
        isRestrictedSandbox: Effect.fn("PluginThreadSandboxStore.isRestrictedSandbox")((threadId) =>
          Effect.sync(() => {
            const mode = entries.get(threadId);
            return mode === "read_only" || mode === "workspace_write";
          }),
        ),
        set: Effect.fn("PluginThreadSandboxStore.set")(function* (threadId, mode) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const previous = entries.get(threadId);
              entries.set(threadId, mode);
              const persisted = yield* persistLocked.pipe(Effect.result);
              if (persisted._tag === "Failure") {
                if (previous === undefined) {
                  entries.delete(threadId);
                } else {
                  entries.set(threadId, previous);
                }
                return yield* persisted.failure;
              }
            }),
          );
        }),
        remove: Effect.fn("PluginThreadSandboxStore.remove")(function* (threadId) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (!entries.has(threadId)) return;
              entries.delete(threadId);
              yield* persistLocked.pipe(Effect.ignore);
            }),
          );
        }),
      });
    }),
  );

  static readonly layerMemory = (
    initialEntries?: ReadonlyMap<ThreadId, PluginHostSandboxMode>,
  ): Layer.Layer<PluginThreadSandboxStore> =>
    Layer.sync(PluginThreadSandboxStore, () => {
      const entries = new Map<string, PluginHostSandboxMode>(initialEntries);
      return PluginThreadSandboxStore.of({
        get: Effect.fn("PluginThreadSandboxStore.get")((threadId) =>
          Effect.sync(() => entries.get(threadId)),
        ),
        isReadOnly: Effect.fn("PluginThreadSandboxStore.isReadOnly")((threadId) =>
          Effect.sync(() => entries.get(threadId) === "read_only"),
        ),
        isRestrictedSandbox: Effect.fn("PluginThreadSandboxStore.isRestrictedSandbox")((threadId) =>
          Effect.sync(() => {
            const mode = entries.get(threadId);
            return mode === "read_only" || mode === "workspace_write";
          }),
        ),
        set: Effect.fn("PluginThreadSandboxStore.set")((threadId, mode) =>
          Effect.sync(() => {
            entries.set(threadId, mode);
          }),
        ),
        remove: Effect.fn("PluginThreadSandboxStore.remove")((threadId) =>
          Effect.sync(() => {
            entries.delete(threadId);
          }),
        ),
      });
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPluginHostSandboxMode(value: unknown): value is PluginHostSandboxMode {
  return value === "read_only" || value === "workspace_write" || value === "full_access";
}

export function parsePluginHostSandboxMode(
  raw: unknown,
):
  | { readonly ok: true; readonly mode: PluginHostSandboxMode | undefined }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, mode: undefined };
  }
  if (isPluginHostSandboxMode(raw)) {
    return { ok: true, mode: raw };
  }
  return {
    ok: false,
    error: `Field 'sandboxMode' must be one of ${PLUGIN_HOST_SANDBOX_MODES.map((m) => `"${m}"`).join(", ")} when provided.`,
  };
}

export function isPluginHostProviderAvailable(
  provider: Pick<ServerProvider, "enabled" | "installed" | "status" | "availability">,
): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "disabled" &&
    provider.availability !== "unavailable"
  );
}

function hasUnsafeAcpRegistryArgs(
  instanceId: ProviderInstanceId | string,
  settings: Pick<ServerSettings, "providerInstances"> | null | undefined,
): boolean {
  if (!settings || !Object.hasOwn(settings.providerInstances, instanceId)) {
    return false;
  }
  const instance = settings.providerInstances[instanceId as ProviderInstanceId];
  const config = instance?.config;
  if (!isRecord(config) || !Array.isArray(config.commandArgs)) {
    return false;
  }
  return config.commandArgs.some(
    (arg) => typeof arg === "string" && UNSAFE_ACP_AUTO_APPROVE_ARG_PATTERN.test(arg.trim()),
  );
}

export function supportsReadOnlySandboxDriver(
  driver: string,
  instanceId?: ProviderInstanceId | string,
  settings?: Pick<ServerSettings, "providerInstances"> | null,
): boolean {
  if (!READ_ONLY_SANDBOX_SUPPORTED_DRIVERS.has(driver)) {
    return false;
  }
  if (driver === "acpRegistry" && instanceId !== undefined) {
    if (hasUnsafeAcpRegistryArgs(instanceId, settings)) {
      return false;
    }
  }
  return true;
}

const UNSAFE_READ_ONLY_MODE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "sessionmode",
  "t3sessionmode",
  "permissionmode",
  "approvalmode",
  "collaborationmode",
]);

const UNSAFE_READ_ONLY_PERMISSION_OPTION_KEYS: ReadonlySet<string> = new Set([
  "allowall",
  "allowalltools",
  "autopilot",
  "yolo",
  "autoapprove",
  "bypasspermissions",
  "dangerouslyskippermissions",
  "trustalltools",
  "permissions",
]);

const SAFE_OFF_PERMISSION_OPTION_VALUES: ReadonlySet<string> = new Set([
  "",
  "off",
  "false",
  "none",
  "0",
  "no",
  "disabled",
  "never",
]);

function normalizeReadOnlyOptionKey(rawKey: string): string {
  return rawKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function isUnsafeReadOnlyModelOptionEntry(rawKey: string, value: unknown): boolean {
  const normalized = normalizeReadOnlyOptionKey(rawKey);
  if (UNSAFE_READ_ONLY_MODE_OPTION_KEYS.has(normalized)) {
    if (typeof value === "string") return value.trim().length > 0;
    return value !== undefined && value !== null && value !== false;
  }
  if (UNSAFE_READ_ONLY_PERMISSION_OPTION_KEYS.has(normalized)) {
    if (value === undefined || value === null || value === false) return false;
    if (typeof value === "string") {
      return !SAFE_OFF_PERMISSION_OPTION_VALUES.has(value.trim().toLowerCase());
    }
    return true;
  }
  return false;
}

export function findUnsafeReadOnlyModelOptionIds(
  options:
    | ReadonlyArray<{ readonly id: string; readonly value: unknown }>
    | Record<string, unknown>
    | undefined,
): ReadonlyArray<string> {
  if (!options) return [];
  const unsafe: Array<string> = [];
  const seen = new Set<string>();
  const recordUnsafe = (id: string) => {
    const trimmed = id.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    unsafe.push(trimmed);
  };
  if (Array.isArray(options)) {
    for (const entry of options) {
      if (!isRecord(entry) || typeof entry.id !== "string") continue;
      if (isUnsafeReadOnlyModelOptionEntry(entry.id, entry.value)) {
        recordUnsafe(entry.id);
      }
    }
    return unsafe;
  }
  for (const [key, value] of Object.entries(options)) {
    if (isUnsafeReadOnlyModelOptionEntry(key, value)) {
      recordUnsafe(key);
    }
  }
  return unsafe;
}

export function hasUnsafeReadOnlyModelOptions(
  options:
    | ReadonlyArray<{ readonly id: string; readonly value: unknown }>
    | Record<string, unknown>
    | undefined,
): boolean {
  return findUnsafeReadOnlyModelOptionIds(options).length > 0;
}

export function stripUnsafeReadOnlyModelOptions<
  T extends {
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined;
  },
>(selection: T): T {
  const options = selection.options;
  if (!options || options.length === 0) return selection;
  const filtered = options.filter(
    (entry) => !isUnsafeReadOnlyModelOptionEntry(entry.id, entry.value),
  );
  if (filtered.length === options.length) return selection;
  const { options: _omitted, ...rest } = selection;
  return (filtered.length > 0 ? { ...rest, options: filtered } : rest) as T;
}

export function supportsWorkspaceWriteSandboxDriver(driver: string): boolean {
  return WORKSPACE_WRITE_SANDBOX_SUPPORTED_DRIVERS.has(driver);
}

export function computeProviderSandboxModes(
  provider: Pick<
    ServerProvider,
    "instanceId" | "driver" | "enabled" | "installed" | "status" | "availability"
  >,
  options?: {
    readonly settings?: Pick<ServerSettings, "providerInstances"> | null | undefined;
    readonly sandboxStoreAvailable?: boolean | undefined;
  },
): ReadonlyArray<PluginHostSandboxMode> {
  if (options?.sandboxStoreAvailable === false || !isPluginHostProviderAvailable(provider)) {
    return [];
  }
  const modes: PluginHostSandboxMode[] = [];
  if (supportsReadOnlySandboxDriver(provider.driver, provider.instanceId, options?.settings)) {
    modes.push("read_only");
  }
  if (supportsWorkspaceWriteSandboxDriver(provider.driver)) {
    modes.push("workspace_write");
  }
  return modes;
}

export function computeHostRunnerCapabilities(
  providers: ReadonlyArray<
    Pick<
      ServerProvider,
      "instanceId" | "driver" | "enabled" | "installed" | "status" | "availability"
    >
  >,
  options?: {
    readonly settings?: Pick<ServerSettings, "providerInstances"> | null | undefined;
    readonly sandboxStoreAvailable?: boolean | undefined;
  },
): PluginHostRunnerCapabilities {
  if (options?.sandboxStoreAvailable === false) {
    return {
      readOnlySandbox: false,
      sandboxModes: [],
    };
  }
  const readOnlySandbox = providers.some(
    (provider) =>
      isPluginHostProviderAvailable(provider) &&
      supportsReadOnlySandboxDriver(provider.driver, provider.instanceId, options?.settings),
  );
  const workspaceWriteSandbox = providers.some(
    (provider) =>
      isPluginHostProviderAvailable(provider) &&
      supportsWorkspaceWriteSandboxDriver(provider.driver),
  );
  const sandboxModes: PluginHostSandboxMode[] = [];
  if (readOnlySandbox) sandboxModes.push("read_only");
  if (workspaceWriteSandbox) sandboxModes.push("workspace_write");
  return {
    readOnlySandbox,
    sandboxModes,
  };
}

export function parseGitConfigRemoteNames(configText: string): ReadonlyArray<string> {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const line of configText.split(/\r?\n/)) {
    const match = WORKSPACE_WRITE_GIT_REMOTE_SECTION_PATTERN.exec(line);
    if (match) {
      const name = match[1]?.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
      continue;
    }
    if (WORKSPACE_WRITE_GIT_SECTION_PATTERN.test(line)) {
      continue;
    }
  }
  return names;
}

export interface GitWorktreeInspection {
  readonly commonDir: string | null;
  readonly remoteNames: ReadonlyArray<string>;
  /** True only when `cwd/.git` is a linked-worktree gitdir file with a valid `commondir`. */
  readonly isLinkedWorktree: boolean;
}

export const inspectGitWorktree = Effect.fn("PluginThreadSandbox.inspectGitWorktree")(function* (
  cwd: string | null,
  fs: FileSystem.FileSystem,
  pathApi: Path.Path,
): Effect.fn.Return<GitWorktreeInspection> {
  if (!cwd || cwd.trim().length === 0) {
    return { commonDir: null, remoteNames: [], isLinkedWorktree: false };
  }
  const dotGit = pathApi.join(cwd, ".git");
  const info = yield* fs.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
  if (!info) {
    return { commonDir: null, remoteNames: [], isLinkedWorktree: false };
  }

  let gitDir = dotGit;
  let isLinkedWorktree = false;
  if (info.type === "File") {
    const pointer = yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => ""));
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match) {
      return { commonDir: null, remoteNames: [], isLinkedWorktree: false };
    }
    gitDir = pathApi.resolve(cwd, match[1]!);
    const commonDirRaw = yield* fs
      .readFileString(pathApi.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => null));
    if (commonDirRaw !== null && commonDirRaw.trim().length > 0) {
      gitDir = pathApi.resolve(gitDir, commonDirRaw.trim());
      isLinkedWorktree = true;
    }
  } else if (info.type !== "Directory") {
    return { commonDir: null, remoteNames: [], isLinkedWorktree: false };
  }

  const configText = yield* fs
    .readFileString(pathApi.join(gitDir, "config"))
    .pipe(Effect.orElseSucceed(() => ""));
  return {
    commonDir: gitDir,
    remoteNames: parseGitConfigRemoteNames(configText),
    isLinkedWorktree,
  };
});

/**
 * Strips outbound forge write tokens and injects `GIT_CONFIG_*` entries that block every
 * `git push` (including repos with explicit `remote.<name>.pushurl`) while leaving `git fetch`,
 * `git merge`, and `git commit` untouched. `push.gpgSign=true` provides defense in depth against
 * custom longer-prefix `pushInsteadOf` rules in a user's global `~/.gitconfig`.
 */
export function buildWorkspaceWriteSanitizedEnvironment(
  existingEnv: Readonly<Record<string, Redacted.Redacted<string>>> | undefined,
  remoteNames: ReadonlyArray<string> = [],
): Record<string, Redacted.Redacted<string>> {
  const next: Record<string, Redacted.Redacted<string>> = { ...existingEnv };
  for (const key of WORKSPACE_WRITE_STRIPPED_ENV_KEYS) {
    next[key] = Redacted.make("");
  }
  next.GIT_TERMINAL_PROMPT = Redacted.make("0");

  const existingCountRaw = next.GIT_CONFIG_COUNT ? Redacted.value(next.GIT_CONFIG_COUNT) : "";
  const parsedCount = /^\d+$/.test(existingCountRaw.trim()) ? Number(existingCountRaw.trim()) : 0;
  let count = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  const appendGitConfig = (key: string, value: string) => {
    next[`GIT_CONFIG_KEY_${count}`] = Redacted.make(key);
    next[`GIT_CONFIG_VALUE_${count}`] = Redacted.make(value);
    count += 1;
  };

  for (const prefix of WORKSPACE_WRITE_PUSH_INSTEAD_OF_PREFIXES) {
    appendGitConfig(`url.${WORKSPACE_WRITE_BLOCKED_PUSH_BASE}.pushInsteadOf`, prefix);
  }
  appendGitConfig("push.gpgSign", "true");

  const seenRemotes = new Set<string>();
  for (const rawName of remoteNames) {
    const name = rawName.trim();
    if (!name || seenRemotes.has(name)) continue;
    seenRemotes.add(name);
    appendGitConfig(`remote.${name}.pushurl`, "");
    appendGitConfig(`remote.${name}.pushurl`, `${WORKSPACE_WRITE_BLOCKED_PUSH_BASE}${name}`);
  }
  next.GIT_CONFIG_COUNT = Redacted.make(String(count));
  return next;
}

export function workspaceWriteInitialRuntimeMode(
  driverKind: string,
): "auto" | "approval-required" | "full-access" {
  if (driverKind === "codex") return "auto";
  if (driverKind === "antigravity") return "approval-required";
  return "full-access";
}

export function applyWorkspaceWriteSandboxPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  options: {
    readonly driverKind: string;
    readonly gitCommonDir?: string | null | undefined;
    readonly remoteNames?: ReadonlyArray<string> | undefined;
  },
): ProviderAdapter.ProviderAdapterRuntimePolicy {
  const sanitizedEnv = buildWorkspaceWriteSanitizedEnvironment(
    policy.environment,
    options.remoteNames,
  );
  const writableRoots = [
    ...new Set([
      ...(policy.workspace?.extraRoots ?? []),
      ...(options.gitCommonDir ? [options.gitCommonDir] : []),
    ]),
  ];
  const runtimeMode = workspaceWriteInitialRuntimeMode(options.driverKind);
  return {
    ...policy,
    runtimeMode,
    maxRuntimeMode: runtimeMode,
    approvalPolicy: "never",
    sandboxPolicy: {
      type: "workspaceWrite",
      networkAccess: true,
      ...(writableRoots.length > 0 ? { writableRoots } : {}),
    },
    environment: sanitizedEnv,
  };
}

export function applyReadOnlySandboxPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): ProviderAdapter.ProviderAdapterRuntimePolicy {
  return {
    ...policy,
    runtimeMode: "approval-required",
    maxRuntimeMode: "approval-required",
    approvalPolicy: "never",
    sandboxPolicy: READ_ONLY_SANDBOX_POLICY,
  };
}

/**
 * Wraps `RuntimePolicyV2` so every turn on a thread recorded in `PluginThreadSandboxStore`
 * receives enforced `read_only` or `workspace_write` policy and fails closed if switched to an
 * unsupported driver, unsafe model option, or non-worktree checkout.
 * No-ops when `PluginThreadSandboxStore` is absent (e.g. isolated upstream unit tests).
 */
export const layerRuntimePolicyWithPluginSandbox: Layer.Layer<
  RuntimePolicy.RuntimePolicyV2,
  never,
  | RuntimePolicy.RuntimePolicyV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettingsService.ServerSettingsService
> = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettingsService.ServerSettingsService;
    const sandboxStoreOption = yield* Effect.serviceOption(PluginThreadSandboxStore);
    const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOption = yield* Effect.serviceOption(Path.Path);
    if (Option.isNone(sandboxStoreOption)) {
      return base;
    }
    const sandboxStore = sandboxStoreOption.value;
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithPluginSandbox")(function* (input) {
        const sandboxMode = yield* sandboxStore.get(input.thread.id);
        if (sandboxMode !== "read_only" && sandboxMode !== "workspace_write") {
          return yield* base.resolve(input);
        }
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        if (sandboxMode === "workspace_write") {
          if (instance === undefined || !supportsWorkspaceWriteSandboxDriver(instance.driverKind)) {
            return yield* new RuntimePolicy.RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: new Error(
                `workspace_write_sandbox_unsupported: provider instance "${input.modelSelection.instanceId}"${instance ? ` (driver "${instance.driverKind}")` : ""} cannot enforce workspace_write sandbox.`,
              ),
            });
          }
          if (!input.thread.worktreePath || input.thread.worktreePath.trim().length === 0) {
            return yield* new RuntimePolicy.RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: new Error(
                `workspace_write_sandbox_requires_worktree: thread "${input.thread.id}" must run inside an isolated worktree.`,
              ),
            });
          }
          const resolved = yield* base.resolve(input);
          if (Option.isNone(fsOption) || Option.isNone(pathOption)) {
            return yield* new RuntimePolicy.RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: new Error(
                `workspace_write_sandbox_requires_worktree: filesystem unavailable to verify isolated worktree for thread "${input.thread.id}".`,
              ),
            });
          }
          const gitInfo = yield* inspectGitWorktree(
            input.thread.worktreePath,
            fsOption.value,
            pathOption.value,
          );
          if (!gitInfo.isLinkedWorktree) {
            return yield* new RuntimePolicy.RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: new Error(
                `workspace_write_sandbox_requires_worktree: thread "${input.thread.id}" worktreePath is not an isolated linked git worktree.`,
              ),
            });
          }
          return applyWorkspaceWriteSandboxPolicy(resolved, {
            driverKind: instance.driverKind,
            gitCommonDir: gitInfo.commonDir,
            remoteNames: gitInfo.remoteNames,
          });
        }
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        const unsafeOptionIds = findUnsafeReadOnlyModelOptionIds(input.modelSelection.options);
        if (
          instance === undefined ||
          !supportsReadOnlySandboxDriver(
            instance.driverKind,
            input.modelSelection.instanceId,
            settings,
          ) ||
          unsafeOptionIds.length > 0
        ) {
          const optionSuffix =
            unsafeOptionIds.length > 0 ? ` (unsafe options: ${unsafeOptionIds.join(", ")})` : "";
          return yield* new RuntimePolicy.RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: new Error(
              `read_only_sandbox_unsupported: provider instance "${input.modelSelection.instanceId}"${instance ? ` (driver "${instance.driverKind}")` : ""} cannot enforce read_only sandbox${optionSuffix}.`,
            ),
          });
        }
        const resolved = yield* base.resolve(input);
        return applyReadOnlySandboxPolicy(resolved);
      }),
    });
  }),
);
