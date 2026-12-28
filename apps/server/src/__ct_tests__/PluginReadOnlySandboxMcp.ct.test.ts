import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { type CtPluginManifest } from "../plugins/pluginContract.ts";
import * as PluginMcpBridge from "../plugins/pluginMcpBridge.ts";
import * as PluginService from "../plugins/PluginService.ts";
import { PluginThreadSandboxStore } from "../plugins/pluginThreadSandbox.ts";
import * as ServerSettings from "../serverSettings.ts";

const ProbeToolkit = Toolkit.make(
  Tool.make("probe_read", {
    description: "Read-only built-in probe tool",
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  Tool.make("probe_write", {
    description: "Mutating built-in probe tool",
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  Tool.make("probe_act", {
    description: "Caller-acting mutating probe tool",
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);

function makePluginManifest(): CtPluginManifest {
  return {
    id: "ct-sandbox-test",
    name: "Sandbox Test Plugin",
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
      tools: [
        {
          name: "plugin_ro_query",
          description: "Read-only plugin query",
          inputSchema: { type: "object" },
          readOnly: true,
        },
        {
          name: "plugin_mutating",
          description: "Explicitly non-read-only plugin tool",
          inputSchema: { type: "object" },
          readOnly: false,
        },
        {
          name: "plugin_unspecified",
          description: "Plugin tool without readOnly annotation",
          inputSchema: { type: "object" },
        },
        {
          name: "plugin_destructive",
          description: "Contradictory readOnly + destructive plugin tool",
          inputSchema: { type: "object" },
          readOnly: true,
          destructive: true,
        },
      ],
    },
  };
}

it.live(
  "blocks mutating built-in and non-readOnly plugin MCP tools on read_only sandbox threads while allowing read-only tools and normal threads (CT)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const roThreadId = ThreadId.make("thread-ro-sandbox");
        const normalThreadId = ThreadId.make("thread-normal");

        const manifest = makePluginManifest();
        const pluginCallLog: string[] = [];
        const builtinCallLog: string[] = [];

        const fakePluginService: PluginService.PluginServiceShape = {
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
          listEnabledMcpPlugins: () =>
            Effect.succeed([{ pluginId: manifest.id, manifest, mcp: manifest.mcp! }]),
          callPluginMcpTool: (_pluginId, toolName) =>
            Effect.sync(() => {
              pluginCallLog.push(toolName);
              return { ok: true, toolName };
            }),
          hasEnabledTurnContextPlugins: () => Effect.succeed(false),
          collectTurnContexts: () => Effect.succeed([]),
          subscribe: () => () => {},
        };

        const roScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId: EnvironmentId.make("env-sandbox-ct"),
          requestNamespace: "roToken",
          thread: {
            threadId: roThreadId,
            providerSessionId: "session-ro",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const normalScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId: EnvironmentId.make("env-sandbox-ct"),
          requestNamespace: "normalToken",
          thread: {
            threadId: normalThreadId,
            providerSessionId: "session-normal",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const baseInfra = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-ro-sandbox-ct-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        );
        const probeRegistration = McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe_read: McpToolAccess.reads(() =>
              Effect.sync(() => {
                builtinCallLog.push("probe_read");
                return { ok: true };
              }),
            ),
            probe_write: McpToolAccess.writes(() =>
              Effect.sync(() => {
                builtinCallLog.push("probe_write");
                return { ok: true };
              }),
            ),
            probe_act: McpToolAccess.writesThreads(
              () => [],
              () =>
                Effect.sync(() => {
                  builtinCallLog.push("probe_act");
                  return { ok: true };
                }),
            ),
          }),
        );

        const serverLayer = McpHttpServer.layerMcpTransport(
          probeRegistration.pipe(
            Layer.merge(McpHttpServer.layerToolSearch),
            Layer.tap(() => PluginMcpBridge.attach),
            Layer.merge(PluginMcpBridge.layerVisibility),
            Layer.provide(ToolFailures.layer),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(PluginThreadSandboxStore.layerMemory(new Map([[roThreadId, "read_only"]]))),
          Layer.provide(Layer.succeed(PluginService.PluginService, fakePluginService)),
          Layer.provide(Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
              issue: () => Effect.die("unused in test"),
              resolve: (token) =>
                Effect.succeed(
                  token === "roToken" ? roScope : token === "normalToken" ? normalScope : undefined,
                ),
              touch: () => Effect.void,
              revokeProviderSession: () => Effect.void,
              revokeThread: () => Effect.void,
              revokeAll: Effect.void,
            }),
          ),
          Layer.provide(baseInfra),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(serverLayer, {
          disableLogger: true,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

        const connect = async (token: string, extraHeaders?: Readonly<Record<string, string>>) => {
          const baseHeaders = {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...extraHeaders,
          };
          const initRes = await handler(
            new Request("http://127.0.0.1/mcp", {
              method: "POST",
              headers: baseHeaders,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  clientInfo: { name: "sandbox-ct", version: "1.0.0" },
                },
              }),
            }),
          );
          expect(initRes.status).toBe(200);
          const sessionId = initRes.headers.get("mcp-session-id")!;
          let nextId = 2;
          const rpc = async <T>(method: string, params: Record<string, unknown>) => {
            const response = await handler(
              new Request("http://127.0.0.1/mcp", {
                method: "POST",
                headers: {
                  ...baseHeaders,
                  "mcp-session-id": sessionId,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: nextId++,
                  method,
                  params,
                }),
              }),
            );
            expect(response.status).toBe(200);
            const text = await response.text();
            const lines = text
              .split("\n")
              .filter((line) => line.startsWith("data: ") || line.startsWith("{"));
            const payloads = lines.map(
              (line) =>
                JSON.parse(line.replace(/^data: /u, "")) as {
                  id?: number;
                  result?: T;
                },
            );
            return payloads.find((entry) => typeof entry.id === "number")?.result;
          };
          return {
            call: (toolName: string, args: Record<string, unknown> = {}) =>
              rpc<{
                isError?: boolean;
                content?: ReadonlyArray<{ text?: string }>;
              }>("tools/call", { name: toolName, arguments: args }),
            list: () => rpc<{ tools?: ReadonlyArray<{ name: string }> }>("tools/list", {}),
          };
        };

        yield* Effect.promise(async () => {
          const roClient = await connect("roToken");
          const roDeferredClient = await connect("roToken", {
            "t3-tool-exposure": "deferred",
          });
          const normalClient = await connect("normalToken");

          // tools/list on read_only thread hides mutating/unannotated/destructive plugin tools
          const roListedNames = (await roClient.list())?.tools?.map((t) => t.name) ?? [];
          expect(roListedNames).toContain("plugin_ro_query");
          expect(roListedNames).not.toContain("plugin_mutating");
          expect(roListedNames).not.toContain("plugin_unspecified");
          expect(roListedNames).not.toContain("plugin_destructive");
          expect(roListedNames).not.toContain("probe_write");

          // deferred tools/list + tool_search on read_only thread exposes tool_search and returns only read-only tools
          const roDeferredNames = (await roDeferredClient.list())?.tools?.map((t) => t.name) ?? [];
          expect(roDeferredNames).toContain("tool_search");
          expect(roDeferredNames).not.toContain("delegate_task");
          const searchRes = await roDeferredClient.call("tool_search", { query: "plugin" });
          expect(searchRes?.isError).toBe(false);
          const searchText = JSON.stringify(searchRes?.content ?? []);
          expect(searchText).toContain("plugin_ro_query");
          expect(searchText).not.toContain("plugin_mutating");
          expect(searchText).not.toContain("plugin_destructive");
          expect(searchText).not.toContain("plugin_unspecified");

          // tool_call proxy blocks mutating tools on read_only threads and allows read-only plugin tools
          const proxyBlocked = await roClient.call("tool_call", {
            name: "plugin_mutating",
            arguments: {},
          });
          expect(proxyBlocked?.isError).toBe(true);
          expect(JSON.stringify(proxyBlocked?.content ?? [])).toContain(
            "restricted plugin sandbox",
          );

          const proxyAllowed = await roClient.call("tool_call", {
            name: "plugin_ro_query",
            arguments: {},
          });
          expect(proxyAllowed?.isError).toBe(false);

          // Built-in tools from read_only thread: reads allowed, writes & actsAsCaller blocked
          const roRead = await roClient.call("probe_read");
          expect(roRead?.isError).toBe(false);

          const roWrite = await roClient.call("probe_write");
          expect(roWrite?.isError).toBe(true);
          expect(JSON.stringify(roWrite?.content ?? [])).toContain("restricted plugin sandbox");

          const roAct = await roClient.call("probe_act");
          expect(roAct?.isError).toBe(true);
          expect(JSON.stringify(roAct?.content ?? [])).toContain("restricted plugin sandbox");

          // Plugin MCP tools from read_only thread: only readOnly: true && !destructive allowed
          const roPluginOk = await roClient.call("plugin_ro_query");
          expect(roPluginOk?.isError).toBe(false);

          for (const blockedTool of [
            "plugin_mutating",
            "plugin_unspecified",
            "plugin_destructive",
          ]) {
            const res = await roClient.call(blockedTool);
            expect(res?.isError).toBe(true);
            expect(JSON.stringify(res?.content ?? [])).toContain("restricted plugin sandbox");
          }

          expect(builtinCallLog).toEqual(["probe_read"]);
          expect(pluginCallLog).toEqual(["plugin_ro_query", "plugin_ro_query"]);

          // Normal thread can call mutating built-in and plugin tools without restriction
          const normalWrite = await normalClient.call("probe_write");
          expect(normalWrite?.isError).toBe(false);

          const normalAct = await normalClient.call("probe_act");
          expect(normalAct?.isError).toBe(false);

          const normalPluginWrite = await normalClient.call("plugin_mutating");
          expect(normalPluginWrite?.isError).toBe(false);

          expect(builtinCallLog).toEqual(["probe_read", "probe_write", "probe_act"]);
          expect(pluginCallLog).toEqual(["plugin_ro_query", "plugin_ro_query", "plugin_mutating"]);
        });
      }),
    ).pipe(Effect.provide(McpProviderSessions.layer)),
);
