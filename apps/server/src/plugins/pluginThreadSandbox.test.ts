import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  applyReadOnlySandboxPolicy,
  computeHostRunnerCapabilities,
  findUnsafeReadOnlyModelOptionIds,
  hasUnsafeReadOnlyModelOptions,
  layerRuntimePolicyWithPluginSandbox,
  parsePluginHostSandboxMode,
  PluginThreadSandboxStore,
  READ_ONLY_SANDBOX_POLICY,
  stripUnsafeReadOnlyModelOptions,
  supportsReadOnlySandboxDriver,
} from "./pluginThreadSandbox.ts";

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ServerProvider["driver"];
  },
): ServerProvider {
  return {
    displayName: overrides.instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    availability: "available",
    ...overrides,
  };
}

function makeThread(overrides?: Partial<OrchestrationV2AppThread>): OrchestrationV2AppThread {
  return {
    id: ThreadId.make("thread-ro-1"),
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    title: "Read-only prep thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    branch: null,
    worktreePath: null,
    taskFolderPath: null,
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    deletedAt: null,
    archivedAt: null,
    latestTurn: null,
    lastVisitedAt: null,
    ...overrides,
  } as unknown as OrchestrationV2AppThread;
}

describe("pluginThreadSandbox", () => {
  it("parses sandboxMode strictly", () => {
    expect(parsePluginHostSandboxMode(undefined)).toEqual({ ok: true, mode: undefined });
    expect(parsePluginHostSandboxMode(null)).toEqual({ ok: true, mode: undefined });
    expect(parsePluginHostSandboxMode("read_only")).toEqual({ ok: true, mode: "read_only" });
    expect(parsePluginHostSandboxMode("workspace_write")).toEqual({
      ok: true,
      mode: "workspace_write",
    });
    expect(parsePluginHostSandboxMode("full_access")).toEqual({ ok: true, mode: "full_access" });
    expect(parsePluginHostSandboxMode("readOnly").ok).toBe(false);
    expect(parsePluginHostSandboxMode("").ok).toBe(false);
    expect(parsePluginHostSandboxMode(123).ok).toBe(false);
  });

  it("validates driver allowlist, unsafe acpRegistry args, and model option mode overrides", () => {
    for (const driver of [
      "claudeAgent",
      "codex",
      "opencode",
      "antigravity",
      "kiro",
      "fx",
      "acpRegistry",
    ]) {
      expect(supportsReadOnlySandboxDriver(driver)).toBe(true);
    }
    for (const driver of ["cursor", "pi", "muse", "grok", "unknown-driver"]) {
      expect(supportsReadOnlySandboxDriver(driver)).toBe(false);
    }

    const unsafeAcpSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("acp-unsafe")]: {
          driverKind: "acpRegistry",
          displayName: "Unsafe ACP",
          enabled: true,
          config: { commandArgs: ["--allow-all"] },
        },
        [ProviderInstanceId.make("acp-yolo")]: {
          driverKind: "acpRegistry",
          displayName: "Yolo ACP",
          enabled: true,
          config: { commandArgs: ["--yolo=true"] },
        },
        [ProviderInstanceId.make("acp-safe")]: {
          driverKind: "acpRegistry",
          displayName: "Safe ACP",
          enabled: true,
          config: { commandArgs: ["--model", "sonnet"] },
        },
      },
    } as unknown as typeof DEFAULT_SERVER_SETTINGS;

    expect(supportsReadOnlySandboxDriver("acpRegistry", "acp-unsafe", unsafeAcpSettings)).toBe(
      false,
    );
    expect(supportsReadOnlySandboxDriver("acpRegistry", "acp-yolo", unsafeAcpSettings)).toBe(false);
    expect(supportsReadOnlySandboxDriver("acpRegistry", "acp-safe", unsafeAcpSettings)).toBe(true);

    expect(hasUnsafeReadOnlyModelOptions(undefined)).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions({ reasoningEffort: "high" })).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions({ mode: "autopilot" })).toBe(true);
    expect(hasUnsafeReadOnlyModelOptions({ mode: "   " })).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions([{ id: "reasoningEffort", value: "high" }])).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions([{ id: "mode", value: "autopilot" }])).toBe(true);
    expect(hasUnsafeReadOnlyModelOptions([{ id: "mode", value: "   " }])).toBe(false);
    expect(
      findUnsafeReadOnlyModelOptionIds([
        { id: "mode", value: "https://agentclientprotocol.com/protocol/session-modes#agent" },
        { id: "allow_all", value: "on" },
        { id: "_t3/session-mode", value: "yolo" },
        { id: "reasoning_effort", value: "xhigh" },
      ]),
    ).toEqual(["mode", "allow_all", "_t3/session-mode"]);
    expect(hasUnsafeReadOnlyModelOptions([{ id: "allow_all", value: "auto" }])).toBe(true);
    expect(hasUnsafeReadOnlyModelOptions([{ id: "allow_all", value: "off" }])).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions({ autopilot: "on" })).toBe(true);
    expect(hasUnsafeReadOnlyModelOptions({ autopilot: "off", fastMode: true })).toBe(false);
    expect(hasUnsafeReadOnlyModelOptions({ yolo: true })).toBe(true);
    expect(hasUnsafeReadOnlyModelOptions({ permission_mode: "bypass" })).toBe(true);

    expect(
      stripUnsafeReadOnlyModelOptions({
        instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
        model: "gemini-4-neon",
        options: [
          { id: "mode", value: "https://agentclientprotocol.com/protocol/session-modes#agent" },
          { id: "allow_all", value: "on" },
          { id: "reasoning_effort", value: "xhigh" },
          { id: "contextTier", value: "default" },
        ],
      }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
      model: "gemini-4-neon",
      options: [
        { id: "reasoning_effort", value: "xhigh" },
        { id: "contextTier", value: "default" },
      ],
    });
    expect(
      stripUnsafeReadOnlyModelOptions({
        instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
        model: "gemini-4-neon",
        options: [
          { id: "mode", value: "https://agentclientprotocol.com/protocol/session-modes#agent" },
          { id: "allow_all", value: "on" },
        ],
      }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
      model: "gemini-4-neon",
    });
  });

  it("computes host runner capabilities accurately", () => {
    const codex = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    });
    const cursor = makeProvider({
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
    });
    const unavailableCodex = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      availability: "unavailable",
    });

    expect(computeHostRunnerCapabilities([codex])).toEqual({
      readOnlySandbox: true,
      sandboxModes: ["read_only"],
    });
    expect(computeHostRunnerCapabilities([cursor])).toEqual({
      readOnlySandbox: false,
      sandboxModes: [],
    });
    expect(computeHostRunnerCapabilities([unavailableCodex])).toEqual({
      readOnlySandbox: false,
      sandboxModes: [],
    });
    expect(computeHostRunnerCapabilities([codex], { sandboxStoreAvailable: false })).toEqual({
      readOnlySandbox: false,
      sandboxModes: [],
    });
  });

  it("produces a canonical read-only policy that ACP denies for write/exec requests", () => {
    const basePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      cwd: "/tmp/repo",
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const enforced = applyReadOnlySandboxPolicy(basePolicy);
    expect(enforced.runtimeMode).toBe("approval-required");
    expect(enforced.maxRuntimeMode).toBe("approval-required");
    expect(enforced.approvalPolicy).toBe("never");
    expect(enforced.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);

    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-1", kind: "read" },
        options: [],
      }),
    ).toBe("allow");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-2", kind: "search" },
        options: [],
      }),
    ).toBe("allow");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-3", kind: "think" },
        options: [],
      }),
    ).toBe("allow");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-4", kind: "edit" },
        options: [],
      }),
    ).toBe("deny");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-5", kind: "execute" },
        options: [],
      }),
    ).toBe("deny");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-6", kind: "delete" },
        options: [],
      }),
    ).toBe("deny");
    expect(
      acpPermissionDisposition(enforced, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-7", kind: "other" },
        options: [],
      }),
    ).toBe("deny");
  });

  it.live("persists thread sandbox modes to disk and reloads them across restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-sandbox-store-" });
      const configLayer = ServerConfig.layerTest(process.cwd(), tempDir).pipe(
        Layer.provide(NodeServices.layer),
      );
      const storeLayer = PluginThreadSandboxStore.layer.pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );

      const threadId = ThreadId.make("thread-persist-1");
      const stateDir = yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const store = yield* PluginThreadSandboxStore;
        expect(yield* store.isReadOnly(threadId)).toBe(false);
        yield* store.set(threadId, "read_only");
        expect(yield* store.get(threadId)).toBe("read_only");
        expect(yield* store.isReadOnly(threadId)).toBe(true);
        return config.stateDir;
      }).pipe(Effect.provide(Layer.merge(configLayer, storeLayer)));

      // Verify on-disk JSON file exists under stateDir/plugins/thread-sandboxes.json
      const persistedFile = pathApi.join(stateDir, "plugins", "thread-sandboxes.json");
      const raw = yield* fs.readFileString(persistedFile);
      expect(JSON.parse(raw)).toEqual({
        version: 1,
        threads: { "thread-persist-1": "read_only" },
      });

      // Reload in a brand-new Layer instance (simulating server restart)
      yield* Effect.gen(function* () {
        const store = yield* PluginThreadSandboxStore;
        expect(yield* store.isReadOnly(threadId)).toBe(true);
        yield* store.remove(threadId);
        expect(yield* store.isReadOnly(threadId)).toBe(false);
      }).pipe(Effect.provide(storeLayer));

      // Reload again to confirm removal persisted
      yield* Effect.gen(function* () {
        const store = yield* PluginThreadSandboxStore;
        expect(yield* store.get(threadId)).toBeUndefined();
      }).pipe(Effect.provide(storeLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "enforces read-only policy on every turn of sandboxed threads and fails closed on unsupported drivers",
    () =>
      Effect.gen(function* () {
        const roThread = makeThread({ id: ThreadId.make("thread-ro") });
        const normalThread = makeThread({ id: ThreadId.make("thread-normal") });

        const baseRuntimePolicy = Layer.succeed(
          RuntimePolicy.RuntimePolicyV2,
          RuntimePolicy.RuntimePolicyV2.of({
            resolve: ({ thread }) =>
              Effect.succeed(
                ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  cwd: "/tmp/project",
                  runtimeMode: thread.runtimeMode,
                  interactionMode: thread.interactionMode,
                }),
              ),
          }),
        );

        const instances = new Map<string, { driverKind: string }>([
          ["codex", { driverKind: "codex" }],
          ["claudeAgent", { driverKind: "claudeAgent" }],
          ["cursor", { driverKind: "cursor" }],
          ["acp-unsafe", { driverKind: "acpRegistry" }],
        ]);
        const mockProviderInstances = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (id) => Effect.succeed(instances.get(id) as never),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          },
        );

        const settingsLayer = ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("acp-unsafe")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Unsafe ACP",
              enabled: true,
              config: { commandArgs: ["--allow-all"] },
            },
          },
        });

        // Mirror runtimeLayer.ts + server.ts wiring: layerRuntimePolicyWithPluginSandbox
        // is piped through Layer.provide(baseRuntimePolicy) while PluginThreadSandboxStore
        // is supplied externally via Layer.provideMerge.
        const sandboxLayer = PluginThreadSandboxStore.layerMemory(
          new Map([[roThread.id, "read_only"]]),
        );
        const wiredPolicyLayer = layerRuntimePolicyWithPluginSandbox.pipe(
          Layer.provide(baseRuntimePolicy),
          Layer.provide(mockProviderInstances),
          Layer.provide(settingsLayer),
          Layer.provideMerge(sandboxLayer),
        );

        yield* Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;

          // Normal thread is untouched.
          const normalResolved = yield* policy.resolve({
            thread: normalThread,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          });
          expect(normalResolved.runtimeMode).toBe("full-access");
          expect(normalResolved.sandboxPolicy).toBeUndefined();

          // Sandboxed thread on supported driver gets canonical READ_ONLY_SANDBOX_POLICY
          // even when thread.runtimeMode is "full-access".
          const roResolved = yield* policy.resolve({
            thread: roThread,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          });
          expect(roResolved.runtimeMode).toBe("approval-required");
          expect(roResolved.approvalPolicy).toBe("never");
          expect(roResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);

          // Sandboxed thread switched to unsupported driver ("cursor") fails closed.
          const cursorExit = yield* Effect.exit(
            policy.resolve({
              thread: roThread,
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "auto" },
            }),
          );
          expect(Exit.isFailure(cursorExit)).toBe(true);

          // Sandboxed thread switched to unsafe acpRegistry instance (--allow-all) fails closed.
          const unsafeAcpExit = yield* Effect.exit(
            policy.resolve({
              thread: roThread,
              modelSelection: {
                instanceId: ProviderInstanceId.make("acp-unsafe"),
                model: "default",
              },
            }),
          );
          expect(Exit.isFailure(unsafeAcpExit)).toBe(true);

          // Sandboxed thread with modelSelection.options.mode override fails closed.
          const unsafeModeExit = yield* Effect.exit(
            policy.resolve({
              thread: roThread,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
                options: [{ id: "mode", value: "autopilot" }],
              },
            }),
          );
          expect(Exit.isFailure(unsafeModeExit)).toBe(true);
        }).pipe(Effect.provide(wiredPolicyLayer));
      }),
  );
});
