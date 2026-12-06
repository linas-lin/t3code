import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- dynamic plugin MCP bridge registers manifest-declared tools at runtime with live PluginService permission checks.
import { McpSchema, McpServer } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { registerReservedBuiltInMcpTools } from "../policy/readOnlyPolicyRegistry.ts";
import type { CtPluginMcpToolDeclaration } from "./pluginContract.ts";
import * as PluginService from "./PluginService.ts";

type AddToolOptions = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];

interface CapturedToolSearchRegistration {
  readonly options: AddToolOptions;
  readonly baseDescription: string;
}

interface PluginMcpBridgeState {
  readonly reservedBuiltInToolNames: ReadonlySet<string>;
  readonly registeredPluginToolNames: Set<string>;
  activeToolOwners: Map<string, string>;
  activeToolFingerprints: Map<string, string>;
  lastToolSearchDescription: string | null;
}

const PLUGIN_MCP_SUMMARY_MAX_CHARS = 600;
const PLUGIN_MCP_AUTO_HINT_MAX_ITEMS = 5;

const bridgeStates = new WeakMap<McpServer.McpServer["Service"], PluginMcpBridgeState>();
const capturedToolSearchRegistrations = new WeakMap<
  McpServer.McpServer["Service"],
  CapturedToolSearchRegistration
>();
const originalServerByWrapper = new WeakMap<
  McpServer.McpServer["Service"],
  McpServer.McpServer["Service"]
>();

function unwrapServer(server: McpServer.McpServer["Service"]): McpServer.McpServer["Service"] {
  let current = server;
  const visited = new Set<McpServer.McpServer["Service"]>();
  while (!visited.has(current)) {
    visited.add(current);
    const parent = originalServerByWrapper.get(current);
    if (!parent) break;
    current = parent;
  }
  return current;
}

function summarizeToolNames(toolNames: ReadonlyArray<string>): string {
  if (toolNames.length === 0) return "";
  const prefixCounts = new Map<string, number>();
  const prefixByTool = new Map<string, string>();
  for (const name of toolNames) {
    const parts = name.split("_").filter((segment) => segment.length > 0);
    let prefix: string | null = null;
    if (parts.length >= 3) {
      prefix = `${parts[0]}_${parts[1]}_`;
    } else if (parts.length === 2) {
      prefix = `${parts[0]}_`;
    }
    if (prefix !== null) {
      prefixByTool.set(name, prefix);
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
  }

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const name of toolNames) {
    const prefix = prefixByTool.get(name);
    const label =
      prefix !== undefined && (prefixCounts.get(prefix) ?? 0) >= 2 ? `${prefix}*` : name;
    if (seen.has(label)) continue;
    seen.add(label);
    tokens.push(label);
  }
  if (tokens.length <= PLUGIN_MCP_AUTO_HINT_MAX_ITEMS) {
    return tokens.join(", ");
  }
  const head = tokens.slice(0, PLUGIN_MCP_AUTO_HINT_MAX_ITEMS).join(", ");
  return `${head}, +${tokens.length - PLUGIN_MCP_AUTO_HINT_MAX_ITEMS} more`;
}

function sanitizeSingleLineLabel(raw: string): string {
  return raw
    .replace(/[\r\n\0\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatEnabledPluginMcpSummary(
  enabledPlugins: ReadonlyArray<PluginService.EnabledMcpPlugin>,
  activeToolOwners: ReadonlyMap<string, string>,
): string {
  const entries: string[] = [];
  for (const plugin of enabledPlugins) {
    const ownedTools = plugin.mcp.tools
      .filter((tool) => activeToolOwners.get(tool.name) === plugin.pluginId)
      .map((tool) => tool.name);
    if (ownedTools.length === 0) continue;
    const detail = sanitizeSingleLineLabel(plugin.mcp.hint ?? summarizeToolNames(ownedTools));
    if (detail.length === 0) continue;
    const label = sanitizeSingleLineLabel(plugin.manifest.name) || plugin.pluginId;
    entries.push(`${label} (${detail})`);
  }
  if (entries.length === 0) {
    return "";
  }
  const joined = entries.join("; ");
  if (joined.length <= PLUGIN_MCP_SUMMARY_MAX_CHARS) {
    return joined;
  }
  const truncated = joined.slice(0, PLUGIN_MCP_SUMMARY_MAX_CHARS - 3).replace(/[\s.]+$/, "");
  return `${truncated}...`;
}

function buildToolSearchDescription(
  baseDescription: string,
  enabledPlugins: ReadonlyArray<PluginService.EnabledMcpPlugin>,
  activeToolOwners: ReadonlyMap<string, string>,
): string {
  const summary = formatEnabledPluginMcpSummary(enabledPlugins, activeToolOwners);
  if (summary.length === 0) {
    return baseDescription;
  }
  const trimmedBase = baseDescription.trimEnd();
  const separator = trimmedBase.length > 0 ? " " : "";
  const trailingPeriod = summary.endsWith(".") ? "" : ".";
  return `${trimmedBase}${separator}Installed plugin tools: ${summary}${trailingPeriod}`;
}

/**
 * Creates a descriptor-preserving `McpServer` wrapper that captures `tool_search` registration
 * while keeping all own getters (such as `tools`) and internal symbol state intact across object spreads.
 */
export function wrapMcpServerForToolSearchCapture(
  server: McpServer.McpServer["Service"],
): McpServer.McpServer["Service"] {
  const rootServer = unwrapServer(server);
  const wrapped = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(server),
      addTool: {
        value: (options: AddToolOptions) => {
          if (options.tool.name === McpToolExposure.TOOL_SEARCH) {
            capturedToolSearchRegistrations.set(rootServer, {
              options,
              baseDescription: options.tool.description ?? "",
            });
          }
          // oxlint-disable-next-line t3code/no-raw-mcp-registration -- forwards toolkitRegistration's tool_search addTool call untouched while capturing its descriptor.
          return server.addTool(options);
        },
        enumerable: true,
        configurable: true,
        writable: true,
      },
    },
  ) as McpServer.McpServer["Service"];
  originalServerByWrapper.set(wrapped, rootServer);
  return wrapped;
}

/**
 * Wraps a layer registering `tool_search` so `PluginMcpBridge` can dynamically append enabled
 * MCP plugin discovery hints to `tool_search`'s description while preserving its exact handler,
 * annotations, and services.
 */
export function wrapToolSearchLayer<A, E, R>(
  layer: Layer.Layer<A, E, R>,
): Layer.Layer<A, E, R | McpServer.McpServer> {
  return layer.pipe(
    Layer.provide(
      Layer.effect(
        McpServer.McpServer,
        Effect.map(McpServer.McpServer, wrapMcpServerForToolSearchCapture),
      ),
    ),
  );
}

/**
 * Reports whether a registered tool is currently searchable via `tool_search`.
 * Built-in tools always return `true`; plugin tools return `true` only while their plugin is enabled.
 */
export function isPluginToolSearchable(
  server: McpServer.McpServer["Service"],
  toolName: string,
): boolean {
  const state = bridgeStates.get(unwrapServer(server));
  if (!state || !state.registeredPluginToolNames.has(toolName)) {
    return true;
  }
  return state.activeToolOwners.has(toolName);
}

function stringifyMcpValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return String(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const invokePluginMcpTool = Effect.fn("PluginMcpBridge.invoke")(function* (
  pluginService: PluginService.PluginServiceShape,
  threadManagementOption: Option.Option<ThreadManagementService.ThreadManagementServiceShape>,
  toolName: string,
  payload: unknown,
) {
  const enabledPlugins = yield* pluginService.listEnabledMcpPlugins();
  const owner = enabledPlugins.find((plugin) =>
    plugin.mcp.tools.some((tool) => tool.name === toolName),
  );
  if (!owner) {
    return new McpSchema.CallToolResult({
      isError: true,
      content: [
        {
          type: "text",
          text: `MCP tool "${toolName}" is unavailable because its plugin is disabled, uninstalled, or does not grant the "mcp" permission.`,
        },
      ],
    });
  }

  if (payload !== null && payload !== undefined && !isPlainObject(payload)) {
    return new McpSchema.CallToolResult({
      isError: true,
      content: [
        {
          type: "text",
          text: `Invalid arguments for MCP tool "${toolName}": expected a JSON object.`,
        },
      ],
    });
  }

  const invocationOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  let invocationContext: PluginService.PluginMcpInvocationContext | undefined;
  if (Option.isSome(invocationOption)) {
    const scope = invocationOption.value;
    const threadId = scope.thread?.threadId;
    const environmentId = scope.environmentId;
    let projectId: string | undefined;
    if (threadId !== undefined && Option.isSome(threadManagementOption)) {
      projectId = yield* threadManagementOption.value.getThreadShell(threadId).pipe(
        Effect.map((shell) => shell?.projectId),
        Effect.catchCause(() => Effect.undefined),
      );
    }
    if (threadId !== undefined || projectId !== undefined || environmentId !== undefined) {
      invocationContext = {
        ...(threadId !== undefined ? { threadId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(environmentId !== undefined ? { environmentId } : {}),
      };
    }
  }

  const args: Record<string, unknown> = payload ?? {};
  const callResult = yield* pluginService
    .callPluginMcpTool(owner.pluginId, toolName, args, invocationContext)
    .pipe(Effect.result);

  if (callResult._tag === "Failure") {
    return new McpSchema.CallToolResult({
      isError: true,
      content: [
        {
          type: "text",
          text: callResult.failure.message,
        },
      ],
    });
  }

  const value = callResult.success;
  const text = stringifyMcpValue(value);
  const structuredContent = isPlainObject(value) ? value : undefined;

  return new McpSchema.CallToolResult({
    isError: false,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    content: [{ type: "text", text }],
  });
});

function buildMcpToolDescriptor(declaration: CtPluginMcpToolDeclaration): McpSchema.Tool {
  const hasAnnotations =
    declaration.readOnly !== undefined || declaration.destructive !== undefined;
  return new McpSchema.Tool({
    name: declaration.name,
    description: declaration.description,
    inputSchema: declaration.inputSchema as McpSchema.Tool["inputSchema"],
    ...(hasAnnotations
      ? {
          annotations: {
            ...(declaration.readOnly !== undefined ? { readOnlyHint: declaration.readOnly } : {}),
            ...(declaration.destructive !== undefined
              ? { destructiveHint: declaration.destructive }
              : {}),
          },
        }
      : {}),
  });
}

function buildToolFingerprint(pluginId: string, descriptor: McpSchema.Tool): string {
  return JSON.stringify({
    pluginId,
    name: descriptor.name,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
    annotations: descriptor.annotations,
  });
}

/**
 * Attaches dynamic plugin MCP tool registration to an `McpServer` after built-in tools
 * have been registered. No-ops cleanly when `PluginService` is absent or no MCP plugins
 * are enabled, preserving the exact built-in tool list.
 */
export const attach = Effect.gen(function* () {
  const pluginServiceOption = yield* Effect.serviceOption(PluginService.PluginService);
  if (Option.isNone(pluginServiceOption)) {
    return;
  }

  const pluginService = pluginServiceOption.value;
  const threadManagementOption = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const server = unwrapServer(yield* McpServer.McpServer);

  const reservedBuiltInToolNames = new Set(server.tools.map(({ tool }) => tool.name));
  registerReservedBuiltInMcpTools(reservedBuiltInToolNames);

  const initialToolSearch = capturedToolSearchRegistrations.get(server);
  const state: PluginMcpBridgeState = {
    reservedBuiltInToolNames,
    registeredPluginToolNames: new Set<string>(),
    activeToolOwners: new Map<string, string>(),
    activeToolFingerprints: new Map<string, string>(),
    lastToolSearchDescription: initialToolSearch?.baseDescription ?? null,
  };
  bridgeStates.set(server, state);

  const syncLock = Semaphore.makeUnsafe(1);

  const syncTools = Effect.fn("PluginMcpBridge.syncTools")(function* () {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const enabledPlugins = yield* pluginService.listEnabledMcpPlugins();
        const nextDeclarations = new Map<
          string,
          { readonly pluginId: string; readonly declaration: CtPluginMcpToolDeclaration }
        >();

        for (const plugin of enabledPlugins) {
          for (const declaration of plugin.mcp.tools) {
            if (state.reservedBuiltInToolNames.has(declaration.name)) {
              yield* Effect.logWarning(
                `Skipping plugin MCP tool "${declaration.name}" from plugin "${plugin.pluginId}": conflicts with a built-in host tool.`,
                { pluginId: plugin.pluginId, toolName: declaration.name },
              );
              continue;
            }
            const existingOwner = nextDeclarations.get(declaration.name);
            if (existingOwner !== undefined) {
              yield* Effect.logWarning(
                `Skipping duplicate plugin MCP tool "${declaration.name}" from plugin "${plugin.pluginId}": already declared by plugin "${existingOwner.pluginId}".`,
                {
                  pluginId: plugin.pluginId,
                  ownerPluginId: existingOwner.pluginId,
                  toolName: declaration.name,
                },
              );
              continue;
            }
            nextDeclarations.set(declaration.name, {
              pluginId: plugin.pluginId,
              declaration,
            });
          }
        }

        const nextOwners = new Map<string, string>();
        const nextFingerprints = new Map<string, string>();
        let removedAny = false;
        for (const previousName of state.activeToolOwners.keys()) {
          if (!nextDeclarations.has(previousName)) {
            removedAny = true;
          }
        }

        let addedOrUpdatedAny = false;
        for (const [name, entry] of nextDeclarations) {
          const descriptor = buildMcpToolDescriptor(entry.declaration);
          const fingerprint = buildToolFingerprint(entry.pluginId, descriptor);
          nextOwners.set(name, entry.pluginId);
          nextFingerprints.set(name, fingerprint);
          state.registeredPluginToolNames.add(name);
          if (state.activeToolFingerprints.get(name) === fingerprint) {
            continue;
          }
          addedOrUpdatedAny = true;
          // oxlint-disable-next-line t3code/no-raw-mcp-registration -- dynamic plugin tools come from ct-plugin.json and perform live enabled + "mcp" permission checks inside invokePluginMcpTool.
          yield* server.addTool({
            tool: descriptor,
            annotations: Context.empty(),
            handle: (payload) =>
              invokePluginMcpTool(pluginService, threadManagementOption, name, payload),
          });
        }

        state.activeToolOwners = nextOwners;
        state.activeToolFingerprints = nextFingerprints;

        let toolSearchUpdated = false;
        const capturedToolSearch = capturedToolSearchRegistrations.get(server);
        if (capturedToolSearch !== undefined) {
          const nextDescription = buildToolSearchDescription(
            capturedToolSearch.baseDescription,
            enabledPlugins,
            nextOwners,
          );
          if (nextDescription !== state.lastToolSearchDescription) {
            state.lastToolSearchDescription = nextDescription;
            toolSearchUpdated = true;
            // oxlint-disable-next-line t3code/no-raw-mcp-registration -- refreshes the captured built-in tool_search description with enabled plugin hints while preserving its handler and annotations.
            yield* server.addTool({
              ...capturedToolSearch.options,
              tool: new McpSchema.Tool({
                ...capturedToolSearch.options.tool,
                description: nextDescription,
              }),
            });
          }
        }

        if (removedAny && !addedOrUpdatedAny && !toolSearchUpdated) {
          yield* server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore);
        }
      }),
    );
  });

  const changeQueue = yield* Queue.unbounded<void>();
  const unsubscribe = pluginService.subscribe(() => {
    Queue.offerUnsafe(changeQueue, undefined);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribe();
    }).pipe(Effect.andThen(Queue.shutdown(changeQueue).pipe(Effect.ignore))),
  );

  // Initial sync after subscribing so mutations during boot are queued rather than missed.
  yield* syncTools();

  yield* Queue.take(changeQueue).pipe(
    Effect.andThen(syncTools().pipe(Effect.ignoreCause)),
    Effect.forever,
    Effect.ignore,
    Effect.forkScoped,
  );
});

/**
 * Hides disabled, uninstalled, or removed plugin tools from `tools/list` immediately
 * while allowing `tools/call` to reach the handler for live secondary verification.
 */
export const layerVisibility = McpServer.visibility(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const pluginServiceOption = yield* Effect.serviceOption(PluginService.PluginService);
    return Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") {
        return true;
      }
      const state = bridgeStates.get(unwrapServer(server));
      if (!state || !state.registeredPluginToolNames.has(target)) {
        return true;
      }
      if (Option.isNone(pluginServiceOption)) {
        return false;
      }
      const enabled = yield* pluginServiceOption.value.listEnabledMcpPlugins();
      return enabled.some((plugin) => plugin.mcp.tools.some((tool) => tool.name === target));
    });
  }),
  { global: true },
);
