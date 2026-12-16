import {
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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

export function hasUnsafeReadOnlyModelOptions(
  options:
    | ReadonlyArray<{ readonly id: string; readonly value: unknown }>
    | Record<string, unknown>
    | undefined,
): boolean {
  if (!options) return false;
  if (Array.isArray(options)) {
    return options.some((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return false;
      if (entry.id.trim().toLowerCase() !== "mode") return false;
      if (typeof entry.value === "string") return entry.value.trim().length > 0;
      return entry.value !== undefined && entry.value !== null && entry.value !== false;
    });
  }
  for (const [key, value] of Object.entries(options)) {
    if (key.trim().toLowerCase() !== "mode") continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
    if (typeof value === "boolean" && value) return true;
  }
  return false;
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
  return {
    readOnlySandbox,
    sandboxModes: readOnlySandbox ? ["read_only"] : [],
  };
}

export function applyReadOnlySandboxPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): ProviderAdapter.ProviderAdapterRuntimePolicy {
  return {
    ...policy,
    runtimeMode: "approval-required",
    approvalPolicy: "never",
    sandboxPolicy: READ_ONLY_SANDBOX_POLICY,
  };
}

/**
 * Wraps `RuntimePolicyV2` so every turn on a thread recorded as `read_only` in
 * `PluginThreadSandboxStore` receives `READ_ONLY_SANDBOX_POLICY` and fails closed if
 * switched to a provider driver or model option that cannot guarantee read-only execution.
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
    if (Option.isNone(sandboxStoreOption)) {
      return base;
    }
    const sandboxStore = sandboxStoreOption.value;
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithPluginSandbox")(function* (input) {
        const sandboxMode = yield* sandboxStore.get(input.thread.id);
        if (sandboxMode !== "read_only") {
          return yield* base.resolve(input);
        }
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (
          instance === undefined ||
          !supportsReadOnlySandboxDriver(
            instance.driverKind,
            input.modelSelection.instanceId,
            settings,
          ) ||
          hasUnsafeReadOnlyModelOptions(input.modelSelection.options)
        ) {
          return yield* new RuntimePolicy.RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: new Error(
              `read_only_sandbox_unsupported: provider instance "${input.modelSelection.instanceId}"${instance ? ` (driver "${instance.driverKind}")` : ""} cannot enforce read_only sandbox.`,
            ),
          });
        }
        const resolved = yield* base.resolve(input);
        return applyReadOnlySandboxPolicy(resolved);
      }),
    });
  }),
);
