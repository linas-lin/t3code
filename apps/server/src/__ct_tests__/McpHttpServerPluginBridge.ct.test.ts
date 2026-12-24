import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { ToolSearchToolkit } from "../mcp/toolkits/toolSearch/tools.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import { PluginError, type CtPluginManifest } from "../plugins/pluginContract.ts";
import * as PluginMcpBridge from "../plugins/pluginMcpBridge.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ServerSettings from "../serverSettings.ts";

function makeMcpManifest(options: {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
  readonly toolName: string;
  readonly keywords?: ReadonlyArray<string>;
}): CtPluginManifest {
  return {
    id: options.id,
    name: options.name,
    version: "1.0.0",
    apiVersion: 1,
    backend: {
      activation: "lazy",
      command: ["node", "server.mjs"],
      healthcheck: "/api/health",
    },
    permissions: ["backend", "mcp"],
    mcp: {
      callPath: "/api/mcp/call",
      hint: options.hint,
      tools: [
        {
          name: options.toolName,
          description: `Tool ${options.toolName}`,
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          ...(options.keywords !== undefined ? { keywords: options.keywords } : {}),
          readOnly: true,
        },
      ],
    },
  };
}

function makeFakePluginService(initial: PluginService.EnabledMcpPlugin[] = []) {
  let enabledPlugins: PluginService.EnabledMcpPlugin[] = [...initial];
  const listeners = new Set<() => void>();

  const service: PluginService.PluginServiceShape = {
    list: () => Effect.succeed([]),
    inspect: () => Effect.die("unused"),
    install: () => Effect.die("unused"),
    installMany: () => Effect.die("unused"),
    setEnabled: () => Effect.die("unused"),
    update: () => Effect.die("unused"),
    reload: () => Effect.die("unused"),
    uninstall: () => Effect.die("unused"),
    readAsset: () => Effect.die("unused"),
    ensureBackendReady: () => Effect.die("unused"),
    resolveCapabilityBackend: () => Effect.succeed(null),
    detectWorkspace: () => Effect.die("unused"),
    bindWorkspace: () => Effect.die("unused"),
    unbindWorkspace: () => Effect.die("unused"),
    previewWorkspaceClone: () => Effect.die("unused"),
    cloneWorkspace: () => Effect.die("unused"),
    verifyHostCallback: () => Effect.void,
    listEnabledMcpPlugins: () => Effect.sync(() => [...enabledPlugins]),
    callPluginMcpTool: (pluginId) =>
      Effect.fail(
        new PluginError({
          code: "not_found",
          message: `Unused in HTTP bridge test: ${pluginId}`,
          status: 404,
        }),
      ),
    hasEnabledTurnContextPlugins: () => Effect.succeed(false),
    collectTurnContexts: () => Effect.succeed([]),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    service,
    setEnabledPlugins(next: PluginService.EnabledMcpPlugin[]) {
      enabledPlugins = [...next];
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

it.live(
  "captures real McpHttpServer.layerToolSearch tool_search description, updates over HTTP tools/list on plugin enable/reload, and restores base description on disable (CT)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeFakePluginService([]);
        const baseDescription = ToolSearchToolkit.tools.tool_search.description ?? "";
        expect(baseDescription.length).toBeGreaterThan(0);

        const proxyScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId: EnvironmentId.make("env-bridge-ct"),
          requestNamespace: "proxyToken",
          thread: {
            threadId: ThreadId.make("thread-bridge-ct"),
            providerSessionId: "proxy-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: proxyScope.environmentId,
          threadId: proxyScope.thread.threadId,
          providerSessionId: proxyScope.thread.providerSessionId,
          providerInstanceId: proxyScope.thread.providerInstanceId,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer proxyToken",
          browserToolsAvailable: true,
        });

        const baseInfra = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-plugin-bridge-ct-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          PluginMcpBridge.wrapToolSearchLayer(McpHttpServer.layerToolSearch).pipe(
            Layer.tap(() => PluginMcpBridge.attach),
            Layer.merge(PluginMcpBridge.layerVisibility),
            Layer.provide(ToolFailures.layer),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.succeed(PluginService.PluginService, fake.service)),
          Layer.provide(Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "proxyToken" ? proxyScope : undefined),
            }),
          ),
          Layer.provide(baseInfra),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(serverLayer, {
          disableLogger: true,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

        const headers = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer proxyToken",
          [MCP_TOOL_EXPOSURE_HEADER]: "deferred-proxy",
        };
        const initResponse = yield* Effect.promise(() =>
          handler(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  clientInfo: { name: "bridge-ct", version: "1.0.0" },
                },
              }),
            }),
          ),
        );
        expect(initResponse.status).toBe(200);
        const sessionId = initResponse.headers.get("mcp-session-id")!;

        let nextId = 2;
        const rpc = async (method: string, params: object) => {
          const response = await handler(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: {
                ...headers,
                "mcp-session-id": sessionId,
                "mcp-protocol-version": "2025-06-18",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
            }),
          );
          expect(response.status).toBe(200);
          const text = await response.text();
          const lines = text
            .split("\n")
            .filter((line) => line.startsWith("data: ") || line.startsWith("{"));
          const payloads = lines.map(
            (line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number },
          );
          return payloads.find((entry) => typeof entry.id === "number");
        };

        const fetchToolSearchDescription = async () => {
          const body = (await rpc("tools/list", {})) as {
            result: { tools: ReadonlyArray<{ name: string; description?: string }> };
          };
          return body.result.tools.find((tool) => tool.name === McpToolExposure.TOOL_SEARCH)
            ?.description;
        };

        // Initially no plugins enabled -> exact base description.
        expect(yield* Effect.promise(() => fetchToolSearchDescription())).toBe(baseDescription);

        // Enable MCP plugin with hint -> HTTP tools/list reflects hint on tool_search.
        const opsV1 = makeMcpManifest({
          id: "ct-ops",
          name: "CT Ops",
          hint: "VPN (ct_vpn_*), SQL (query_data_*)",
          toolName: "query_data_run",
        });
        fake.setEnabledPlugins([{ pluginId: "ct-ops", manifest: opsV1, mcp: opsV1.mcp! }]);

        const expectedV1 = `${baseDescription.trimEnd()} Installed plugin tools: CT Ops (VPN (ct_vpn_*), SQL (query_data_*)). Query "*" or "plugins" to list all plugin tools.`;
        yield* Effect.promise(() =>
          expect
            .poll(() => fetchToolSearchDescription(), {
              timeout: 2_000,
              interval: 20,
            })
            .toBe(expectedV1),
        );

        // Reload plugin with updated hint + keywords -> HTTP tools/list and McpProviderSessions update.
        const opsV2 = makeMcpManifest({
          id: "ct-ops",
          name: "CT Ops",
          hint: "Logs (query_logs_*)",
          toolName: "query_logs_search",
          keywords: ["kibana", "es", "日志", "报错"],
        });
        fake.setEnabledPlugins([{ pluginId: "ct-ops", manifest: opsV2, mcp: opsV2.mcp! }]);

        const expectedV2 = `${baseDescription.trimEnd()} Installed plugin tools: CT Ops (Logs (query_logs_*)). Query "*" or "plugins" to list all plugin tools.`;
        yield* Effect.promise(() =>
          expect
            .poll(() => fetchToolSearchDescription(), {
              timeout: 2_000,
              interval: 20,
            })
            .toBe(expectedV2),
        );
        const sessionWithOps = yield* mcpSessions.read(proxyScope.thread.threadId);
        expect(sessionWithOps?.installedPluginsSummary).toBe("CT Ops (Logs (query_logs_*))");

        // CJK compound query matches CJK keyword ("日志" inside "查日志") and English keyword ("kibana").
        const cjkSearch = (yield* Effect.promise(() =>
          rpc("tools/call", {
            name: McpToolExposure.TOOL_SEARCH,
            arguments: { query: "查日志" },
          }),
        )) as {
          result?: {
            isError?: boolean;
            structuredContent?: { tools?: ReadonlyArray<{ name: string }> };
          };
        };
        expect(cjkSearch.result?.isError).toBe(false);
        expect(cjkSearch.result?.structuredContent?.tools?.map((t) => t.name)).toContain(
          "query_logs_search",
        );

        // Short ASCII keyword ("es") must not false-match unrelated Latin words ("messages").
        const falsePositiveSearch = (yield* Effect.promise(() =>
          rpc("tools/call", {
            name: McpToolExposure.TOOL_SEARCH,
            arguments: { query: "messages" },
          }),
        )) as {
          result?: {
            isError?: boolean;
            structuredContent?: { tools?: ReadonlyArray<{ name: string }> };
          };
        };
        expect(falsePositiveSearch.result?.isError).toBe(false);
        expect(
          falsePositiveSearch.result?.structuredContent?.tools?.map((t) => t.name) ?? [],
        ).not.toContain("query_logs_search");

        // Calling tool_search through the real wrapped toolkit handler finds the plugin tool.
        const searchCall = (yield* Effect.promise(() =>
          rpc("tools/call", {
            name: McpToolExposure.TOOL_SEARCH,
            arguments: { query: "query_logs" },
          }),
        )) as {
          result?: { isError?: boolean; content?: ReadonlyArray<{ text?: string }> };
        };
        expect(searchCall.result?.isError).toBe(false);
        expect(JSON.stringify(searchCall.result?.content ?? [])).toContain("query_logs_search");

        // Searching by plugin name / hint keyword finds the plugin tool via searchContext.
        const hintSearch = (yield* Effect.promise(() =>
          rpc("tools/call", {
            name: McpToolExposure.TOOL_SEARCH,
            arguments: { query: "CT Ops" },
          }),
        )) as {
          result?: {
            isError?: boolean;
            structuredContent?: { tools?: ReadonlyArray<{ name: string; inputSchema?: unknown }> };
          };
        };
        expect(hintSearch.result?.isError).toBe(false);
        expect(hintSearch.result?.structuredContent?.tools?.map((t) => t.name)).toContain(
          "query_logs_search",
        );

        // Catalog query ("plugins" / "*") returns compact plugin tool directory without schemas.
        const catalogCall = (yield* Effect.promise(() =>
          rpc("tools/call", {
            name: McpToolExposure.TOOL_SEARCH,
            arguments: { query: "plugins" },
          }),
        )) as {
          result?: {
            isError?: boolean;
            structuredContent?: {
              tools?: ReadonlyArray<{ name: string; description: string; inputSchema?: unknown }>;
            };
          };
        };
        expect(catalogCall.result?.isError).toBe(false);
        const catalogTools = catalogCall.result?.structuredContent?.tools ?? [];
        expect(catalogTools.map((t) => t.name)).toEqual(["query_logs_search"]);
        expect(catalogTools[0]?.description).toContain("[CT Ops]");
        expect(catalogTools[0]?.inputSchema).toBeUndefined();

        // Disable plugin -> exact base description is restored and session summary is cleared.
        fake.setEnabledPlugins([]);
        yield* Effect.promise(() =>
          expect
            .poll(() => fetchToolSearchDescription(), {
              timeout: 2_000,
              interval: 20,
            })
            .toBe(baseDescription),
        );
        const sessionAfterDisable = yield* mcpSessions.read(proxyScope.thread.threadId);
        expect(sessionAfterDisable?.installedPluginsSummary).toBeUndefined();
      }),
    ).pipe(Effect.provide(McpProviderSessions.layer)),
);
