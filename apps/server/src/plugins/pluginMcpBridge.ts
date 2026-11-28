import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- dynamic plugin MCP bridge registers manifest-declared tools at runtime with live PluginService permission checks.
import { McpSchema, McpServer } from "effect/ai";

import type { CtPluginMcpToolDeclaration } from "./pluginContract.ts";
import * as PluginService from "./PluginService.ts";

interface PluginMcpBridgeState {
  readonly reservedBuiltInToolNames: ReadonlySet<string>;
  readonly registeredPluginToolNames: Set<string>;
  readonly activeToolOwners: Map<string, string>;
}

const bridgeStates = new WeakMap<McpServer.McpServer["Service"], PluginMcpBridgeState>();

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

  const args: Record<string, unknown> = payload ?? {};
  const callResult = yield* pluginService
    .callPluginMcpTool(owner.pluginId, toolName, args)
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
  const server = yield* McpServer.McpServer;

  const state: PluginMcpBridgeState = {
    reservedBuiltInToolNames: new Set(server.tools.map(({ tool }) => tool.name)),
    registeredPluginToolNames: new Set<string>(),
    activeToolOwners: new Map<string, string>(),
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

        let removedAny = false;
        for (const previousName of state.activeToolOwners.keys()) {
          if (!nextDeclarations.has(previousName)) {
            removedAny = true;
          }
        }

        state.activeToolOwners.clear();
        for (const [name, entry] of nextDeclarations) {
          state.activeToolOwners.set(name, entry.pluginId);
          state.registeredPluginToolNames.add(name);
          // oxlint-disable-next-line t3code/no-raw-mcp-registration -- dynamic plugin tools come from ct-plugin.json and perform live enabled + "mcp" permission checks inside invokePluginMcpTool.
          yield* server.addTool({
            tool: buildMcpToolDescriptor(entry.declaration),
            annotations: Context.empty(),
            handle: (payload) => invokePluginMcpTool(pluginService, name, payload),
          });
        }

        if (removedAny) {
          yield* server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore);
        }
      }),
    );
  });

  // Initial sync: if no MCP plugins are enabled, zero tools are added to `server`.
  yield* syncTools();

  const changeQueue = yield* Queue.unbounded<void>();
  const unsubscribe = pluginService.subscribe(() => {
    Queue.offerUnsafe(changeQueue, undefined);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribe();
    }).pipe(Effect.andThen(Queue.shutdown(changeQueue).pipe(Effect.ignore))),
  );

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
      const state = bridgeStates.get(server);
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
