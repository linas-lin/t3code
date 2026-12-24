import { it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CT_HOST_WORKTREE_ROOTS_ENV,
  makePluginProcessManager,
  type PluginBackendLaunchSpec,
} from "./pluginProcessManager.ts";
import * as PluginService from "./PluginService.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

describe("pluginProcessManager", () => {
  it.live(
    "starts demo-plugin backend, injects CT_PLUGIN_* env vars, single-flights concurrent starts, restarts, and stops cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const httpClient = yield* HttpClient.HttpClient;

          const demoRoot = pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin");
          const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-proc-data-" });

          const manager = yield* makePluginProcessManager({
            startupTimeoutMs: 10_000,
            pollIntervalMs: 50,
          });
          yield* Effect.addFinalizer(() => manager.stopAll());

          const spec: PluginBackendLaunchSpec = {
            pluginId: "demo-plugin",
            rootDir: demoRoot,
            dataDir,
            backend: {
              activation: "lazy",
              command: ["node", "server.mjs"],
              healthcheck: "/api/health",
            },
          };

          expect(manager.getStatus("demo-plugin", spec.backend).status).toBe("stopped");

          const [first, second] = yield* Effect.all(
            [manager.ensureRunning(spec), manager.ensureRunning(spec)],
            { concurrency: 2 },
          );
          expect(first.port).toBe(second.port);
          expect(first.token).toBe(second.token);
          expect(first.host).toBe("127.0.0.1");
          expect(first.token).toMatch(/^[a-f0-9]{64}$/);

          const runningStatus = manager.getStatus("demo-plugin", spec.backend);
          expect(runningStatus.status).toBe("running");
          expect(runningStatus.startedAt).toBeTruthy();
          expect(runningStatus.error).toBeNull();

          const pingResponse = yield* httpClient.execute(
            HttpClientRequest.get(`http://${first.host}:${first.port}/api/ping?hello=world`).pipe(
              HttpClientRequest.setHeaders({
                "x-ct-plugin-token": first.token,
              }),
            ),
          );
          expect(pingResponse.status).toBe(200);
          const pingJson = (yield* pingResponse.json) as {
            pong: boolean;
            pluginId: string;
            dataDir: string;
            rootDir: string;
            tokens: { hasPluginToken: boolean };
          };
          expect(pingJson.pong).toBe(true);
          expect(pingJson.pluginId).toBe("demo-plugin");
          expect(pingJson.dataDir).toBe(dataDir);
          expect(pingJson.rootDir).toBe(yield* fs.realPath(demoRoot));
          expect(pingJson.tokens.hasPluginToken).toBe(true);

          const unauthResponse = yield* httpClient.execute(
            HttpClientRequest.get(`http://${first.host}:${first.port}/api/ping`),
          );
          expect(unauthResponse.status).toBe(401);

          const restarted = yield* manager.restart(spec);
          expect(restarted.token).not.toBe(first.token);
          expect(restarted.token).toMatch(/^[a-f0-9]{64}$/);
          expect(manager.getStatus("demo-plugin", spec.backend).status).toBe("running");

          yield* manager.stop("demo-plugin");
          const stoppedStatus = manager.getStatus("demo-plugin", spec.backend);
          expect(stoppedStatus.status).toBe("stopped");
          expect(stoppedStatus.startedAt).toBeNull();
          expect(stoppedStatus.error).toBeNull();
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.live("records crash status and stderr diagnostics when backend exits during startup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathApi = yield* Path.Path;
        const pluginRoot = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-crash-test-" });
        const dataDir = pathApi.join(pluginRoot, "data");
        yield* fs.writeFileString(
          pathApi.join(pluginRoot, "crash.mjs"),
          'console.error("fatal-startup-boom"); process.exit(42);\n',
        );

        const manager = yield* makePluginProcessManager({
          startupTimeoutMs: 5_000,
          pollIntervalMs: 30,
        });
        yield* Effect.addFinalizer(() => manager.stopAll());

        const spec: PluginBackendLaunchSpec = {
          pluginId: "crash-plugin",
          rootDir: pluginRoot,
          dataDir,
          backend: {
            activation: "lazy",
            command: ["node", "crash.mjs"],
            healthcheck: "/api/health",
          },
        };

        const result = yield* manager.ensureRunning(spec).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toContain("42");
          expect(result.failure.message).toContain("fatal-startup-boom");
        }

        const status = manager.getStatus("crash-plugin", spec.backend);
        expect(status.status).toBe("error");
        expect(status.error).toContain("fatal-startup-boom");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live(
    "records error state if a running backend crashes unexpectedly after becoming healthy",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const httpClient = yield* HttpClient.HttpClient;
          const pluginRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "plugin-die-after-ready-",
          });
          const dataDir = pathApi.join(pluginRoot, "data");
          yield* fs.writeFileString(
            pathApi.join(pluginRoot, "fragile.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              '  if (req.url === "/crash") { res.writeHead(200); res.end("bye"); console.error("unexpected-runtime-crash"); setTimeout(() => process.exit(7), 10); return; }',
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
              "",
            ].join("\n"),
          );

          const manager = yield* makePluginProcessManager({
            startupTimeoutMs: 5_000,
            pollIntervalMs: 30,
          });
          yield* Effect.addFinalizer(() => manager.stopAll());

          const spec: PluginBackendLaunchSpec = {
            pluginId: "fragile-plugin",
            rootDir: pluginRoot,
            dataDir,
            backend: {
              activation: "lazy",
              command: ["node", "fragile.mjs"],
              healthcheck: "/api/health",
            },
          };

          const endpoint = yield* manager.ensureRunning(spec);
          expect(manager.getStatus("fragile-plugin", spec.backend).status).toBe("running");

          yield* httpClient.execute(
            HttpClientRequest.get(`http://${endpoint.host}:${endpoint.port}/crash`),
          );

          yield* Effect.promise(() =>
            expect
              .poll(() => manager.getStatus("fragile-plugin", spec.backend).status, {
                timeout: 5_000,
                interval: 50,
              })
              .toBe("error"),
          );

          const crashedStatus = manager.getStatus("fragile-plugin", spec.backend);
          expect(crashedStatus.status).toBe("error");
          expect(crashedStatus.error).toContain("unexpected-runtime-crash");
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.live(
    "injects CT_HOST_CALLBACK_URL and CT_HOST_CALLBACK_TOKEN only when hostCallback is configured and rotates/invalidates tokens across restart/stop",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const httpClient = yield* HttpClient.HttpClient;
          const pluginRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "plugin-host-callback-env-",
          });
          const dataDir = pathApi.join(pluginRoot, "data");
          yield* fs.writeFileString(
            pathApi.join(pluginRoot, "env-server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              '  if (req.url === "/api/env") {',
              '    res.writeHead(200, { "content-type": "application/json" });',
              "    res.end(JSON.stringify({",
              "      pluginId: process.env.CT_PLUGIN_ID ?? null,",
              "      pluginToken: process.env.CT_PLUGIN_TOKEN ?? null,",
              "      hostCallbackUrl: process.env.CT_HOST_CALLBACK_URL ?? null,",
              "      hostCallbackToken: process.env.CT_HOST_CALLBACK_TOKEN ?? null,",
              "    }));",
              "    return;",
              "  }",
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
              "",
            ].join("\n"),
          );

          const manager = yield* makePluginProcessManager({
            startupTimeoutMs: 5_000,
            pollIntervalMs: 30,
          });
          yield* Effect.addFinalizer(() => manager.stopAll());

          const baseSpec: PluginBackendLaunchSpec = {
            pluginId: "cb-plugin",
            rootDir: pluginRoot,
            dataDir,
            backend: {
              activation: "lazy",
              command: ["node", "env-server.mjs"],
              healthcheck: "/api/health",
            },
          };

          // Without hostCallback: env vars absent and verification returns false
          const withoutCb = yield* manager.ensureRunning(baseSpec);
          const envWithout = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${withoutCb.host}:${withoutCb.port}/api/env`),
          )).json) as {
            pluginId: string | null;
            hostCallbackUrl: string | null;
            hostCallbackToken: string | null;
          };
          expect(envWithout.pluginId).toBe("cb-plugin");
          expect(envWithout.hostCallbackUrl).toBeNull();
          expect(envWithout.hostCallbackToken).toBeNull();
          expect(manager.verifyHostCallbackToken("cb-plugin", "anything")).toBe(false);

          // Restart with hostCallback enabled
          const withCbSpec: PluginBackendLaunchSpec = {
            ...baseSpec,
            hostCallback: {
              url: "http://127.0.0.1:4321/api/plugins/_host",
            },
          };
          const first = yield* manager.restart(withCbSpec);
          const envFirst = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${first.host}:${first.port}/api/env`),
          )).json) as {
            pluginId: string | null;
            pluginToken: string | null;
            hostCallbackUrl: string | null;
            hostCallbackToken: string | null;
          };
          expect(envFirst.hostCallbackUrl).toBe("http://127.0.0.1:4321/api/plugins/_host");
          expect(envFirst.hostCallbackToken).toMatch(/^[a-f0-9]{64}$/);
          expect(envFirst.hostCallbackToken).not.toBe(envFirst.pluginToken);
          expect(manager.verifyHostCallbackToken("cb-plugin", envFirst.hostCallbackToken!)).toBe(
            true,
          );
          expect(manager.verifyHostCallbackToken("cb-plugin", "wrong-token")).toBe(false);
          expect(manager.verifyHostCallbackToken("other-plugin", envFirst.hostCallbackToken!)).toBe(
            false,
          );

          // Restart rotates host callback token and invalidates the old one
          const second = yield* manager.restart(withCbSpec);
          const envSecond = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${second.host}:${second.port}/api/env`),
          )).json) as {
            hostCallbackToken: string | null;
          };
          expect(envSecond.hostCallbackToken).toMatch(/^[a-f0-9]{64}$/);
          expect(envSecond.hostCallbackToken).not.toBe(envFirst.hostCallbackToken);
          expect(manager.verifyHostCallbackToken("cb-plugin", envFirst.hostCallbackToken!)).toBe(
            false,
          );
          expect(manager.verifyHostCallbackToken("cb-plugin", envSecond.hostCallbackToken!)).toBe(
            true,
          );

          // Stop invalidates the token
          yield* manager.stop("cb-plugin");
          expect(manager.verifyHostCallbackToken("cb-plugin", envSecond.hostCallbackToken!)).toBe(
            false,
          );
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.live(
    "injects normalized CT_HOST_WORKTREE_ROOTS via process manager and excludes host userdata/stateDir in PluginService",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const httpClient = yield* HttpClient.HttpClient;
          const pluginRoot = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-wt-roots-" });
          const customWorktreesDir = yield* fs.makeTempDirectoryScoped({
            prefix: "custom-wt-root-",
          });

          yield* fs.writeFileString(
            pathApi.join(pluginRoot, "ct-plugin.json"),
            JSON.stringify({
              id: "wt-env-plugin",
              name: "WT Env Plugin",
              version: "1.0.0",
              apiVersion: 1,
              workspaceBinding: false,
              permissions: ["backend"],
              backend: {
                activation: "lazy",
                command: ["node", "server.mjs"],
                healthcheck: "/api/health",
              },
            }),
          );
          yield* fs.writeFileString(
            pathApi.join(pluginRoot, "server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              '  if (req.url === "/api/env") {',
              '    res.writeHead(200, { "content-type": "application/json" });',
              `    res.end(JSON.stringify({ worktreeRoots: process.env.${CT_HOST_WORKTREE_ROOTS_ENV} ?? null }));`,
              "    return;",
              "  }",
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
              "",
            ].join("\n"),
          );

          // 1. Direct process manager normalization (dedupes, drops relative & filesystem root).
          const manager = yield* makePluginProcessManager({
            startupTimeoutMs: 5_000,
            pollIntervalMs: 30,
          });
          yield* Effect.addFinalizer(() => manager.stopAll());
          const directEndpoint = yield* manager.ensureRunning({
            pluginId: "wt-direct",
            rootDir: pluginRoot,
            dataDir: pathApi.join(pluginRoot, "data"),
            hostWorktreeRoots: [customWorktreesDir, `${customWorktreesDir}/`, "relative/wt", "/"],
            backend: {
              activation: "lazy",
              command: ["node", "server.mjs"],
              healthcheck: "/api/health",
            },
          });
          const directEnv = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${directEndpoint.host}:${directEndpoint.port}/api/env`),
          )).json) as { worktreeRoots: string | null };
          expect(JSON.parse(directEnv.worktreeRoots ?? "[]")).toEqual([
            pathApi.resolve(customWorktreesDir),
          ]);
          yield* manager.stop("wt-direct");

          // 2. Real PluginService injects serverConfig.worktreesDir + safe custom worktreesDirectory,
          //    while refusing baseDir (ancestor of stateDir/userdata) and stateDir itself.
          const serverConfig = yield* ServerConfig.ServerConfig;
          const serverSettings = yield* ServerSettings.ServerSettingsService;
          const configuredSettings = yield* serverSettings.getSettings;
          const pluginService = yield* PluginService.PluginService;
          yield* pluginService.install({
            source: "local",
            path: pluginRoot,
          });
          const endpoint = yield* pluginService.ensureBackendReady("wt-env-plugin");
          const serviceEnv = (yield* (yield* httpClient.execute(
            HttpClientRequest.get(`http://${endpoint.host}:${endpoint.port}/api/env`),
          )).json) as { worktreeRoots: string | null };
          const injected = JSON.parse(serviceEnv.worktreeRoots ?? "[]") as string[];
          expect(injected).toContain(pathApi.resolve(serverConfig.worktreesDir));
          expect(injected).toContain(pathApi.resolve(configuredSettings.worktreesDirectory));
          expect(injected).not.toContain(pathApi.resolve(serverConfig.stateDir));
          expect(injected).not.toContain(pathApi.resolve(serverConfig.baseDir));
          expect(
            injected.some((dir) => dir.startsWith(pathApi.resolve(serverConfig.stateDir))),
          ).toBe(false);
        }),
      ).pipe(
        Effect.provide(
          (() => {
            const base = Layer.mergeAll(
              testLayer,
              ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
            );
            const config = ServerConfig.layerTest(process.cwd(), {
              prefix: "plugin-service-wt-roots-",
            }).pipe(Layer.provide(NodeServices.layer));
            const settings = Layer.effect(
              ServerSettings.ServerSettingsService,
              Effect.gen(function* () {
                const cfg = yield* ServerConfig.ServerConfig;
                const fs = yield* FileSystem.FileSystem;
                const customDir = yield* fs.makeTempDirectoryScoped({
                  prefix: "settings-wt-safe-",
                });
                return {
                  getSettings: Effect.succeed({
                    worktreesDirectory: customDir,
                    previousWorktreesDirectories: [cfg.stateDir, cfg.baseDir],
                  }),
                } as unknown as ServerSettings.ServerSettingsService["Service"];
              }),
            ).pipe(Layer.provide(config), Layer.provide(NodeServices.layer));
            const pluginLayer = PluginService.PluginService.layerWithOptions({
              startupTimeoutMs: 10_000,
              pollIntervalMs: 30,
            }).pipe(Layer.provide(settings), Layer.provide(config), Layer.provide(base));
            return Layer.mergeAll(base, config, settings, pluginLayer);
          })(),
        ),
      ),
  );
});
