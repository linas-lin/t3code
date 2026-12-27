import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { PluginInspectResult, PluginRecordView } from "./pluginContract.ts";
import { getReadOnlyPolicySnapshot } from "../policy/readOnlyPolicyRegistry.ts";
import { isSafeReadOnlyMcpTool } from "../policy/readOnlyPermissionPolicy.ts";
import {
  AuthSessionPersistenceError,
  AuthSessionPersistencePolicyError,
  isAuthSessionPersistencePolicyError,
  type PluginAuthSessionSettings,
} from "../preview/AuthSessionCookieStore.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as PluginHttp from "./pluginHttp.ts";
import * as PluginService from "./PluginService.ts";

function makeAuthLayer(scopes: ReadonlyArray<AuthEnvironmentScope>) {
  return Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () => Effect.succeed({ scopes }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);
}

function createTestWebHandler(options?: {
  readonly baseDir?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly workspaceSearchRoots?: ReadonlyArray<string>;
  readonly serverBrowser?: Partial<ServerBrowser.ServerBrowser["Service"]>;
}) {
  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    FetchHttpClient.layer,
    ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  );
  const configLayer = ServerConfig.layerTest(
    process.cwd(),
    options?.baseDir ?? { prefix: "plugin-http-test-" },
  ).pipe(Layer.provide(NodeServices.layer));
  const pluginServiceLayer = PluginService.PluginService.layerWithOptions({
    startupTimeoutMs: 10_000,
    pollIntervalMs: 40,
    workspaceSearchRoots: options?.workspaceSearchRoots ?? [],
  }).pipe(Layer.provide(configLayer), Layer.provide(baseLayer));

  const routesLayer = options?.serverBrowser
    ? PluginHttp.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ServerBrowser.ServerBrowser,
            options.serverBrowser as ServerBrowser.ServerBrowser["Service"],
          ),
        ),
      )
    : PluginHttp.layer;

  const appLayer = Layer.mergeAll(
    routesLayer,
    ServerHttp.layerBrowserApiCors,
    makeAuthLayer(options?.scopes ?? [AuthOrchestrationOperateScope]),
  ).pipe(Layer.provide(pluginServiceLayer), Layer.provide(configLayer), Layer.provide(baseLayer));

  return HttpRouter.toWebHandler(appLayer, { disableLogger: true });
}

const testUtilLayer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

function acquireTestWebHandler(options?: {
  readonly baseDir?: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly workspaceSearchRoots?: ReadonlyArray<string>;
  readonly serverBrowser?: Partial<ServerBrowser.ServerBrowser["Service"]>;
}) {
  return Effect.acquireRelease(
    Effect.sync(() => createTestWebHandler(options)),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
}

describe("pluginHttp", () => {
  it.live("enforces operate scope on plugin routes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler } = yield* acquireTestWebHandler({
          scopes: [AuthOrchestrationReadScope],
        });
        const response = yield* Effect.promise(() =>
          handler(new Request("http://127.0.0.1:3773/api/plugins")),
        );
        expect(response.status).toBe(403);
      }),
    ),
  );

  it.live(
    "installs local demo-plugin, serves assets safely, proxies JSON/binary/SSE and _ct_method overrides, toggles enable/reload/uninstall",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const { handler } = yield* acquireTestWebHandler();
          const demoDir = yield* fs.realPath(
            pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin"),
          );

          yield* Effect.promise(async () => {
            // Desktop CORS preflight
            const preflight = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "OPTIONS",
                headers: {
                  origin: "t3code-dev://app",
                  "access-control-request-method": "POST",
                  "access-control-request-headers": "authorization,content-type",
                },
              }),
            );
            expect(preflight.status).toBe(204);

            // Initially empty
            const initialList = await handler(new Request("http://127.0.0.1:3773/api/plugins"));
            expect(initialList.status).toBe(200);
            expect(await initialList.json()).toEqual({ apiVersion: 1, plugins: [] });

            // Install local demo-plugin
            const installRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: {
                  origin: "t3code-dev://app",
                  authorization: "Bearer ct-code-secret-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ source: "local", path: demoDir }),
              }),
            );
            expect(installRes.status).toBe(200);
            const { plugin } = (await installRes.json()) as { plugin: PluginRecordView };
            expect(plugin.id).toBe("demo-plugin");
            expect(plugin.enabled).toBe(true);
            expect(plugin.uiReady).toBe(true);
            expect(plugin.reloadNonce).toBe(0);
            expect(plugin.backend.configured).toBe(true);
            expect(plugin.backend.activation).toBe("lazy");
            expect(plugin.backend.status).toBe("stopped");

            // Duplicate install conflicts
            const dupRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: demoDir }),
              }),
            );
            expect(dupRes.status).toBe(409);

            // Serve static assets with accurate Content-Type & no-store
            const uiJsRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/assets/ui.mjs"),
            );
            expect(uiJsRes.status).toBe(200);
            expect(uiJsRes.headers.get("content-type")).toContain("javascript");
            expect(uiJsRes.headers.get("cache-control")).toBe("no-store");
            expect(await uiJsRes.text()).toContain("__CT_PLUGIN_RUNTIME__");

            const uiCssRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/assets/ui.css"),
            );
            expect(uiCssRes.status).toBe(200);
            expect(uiCssRes.headers.get("content-type")).toContain("text/css");

            // Path traversal blocked (both URL-normalized and encoded slash forms)
            const normalizedTraversalRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/demo-plugin/assets/%2e%2e/pluginContract.ts",
              ),
            );
            expect(normalizedTraversalRes.status).toBe(404);

            const encodedTraversalRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/demo-plugin/assets/%2e%2e%2fpluginContract.ts",
              ),
            );
            expect(encodedTraversalRes.status).toBe(400);

            const missingAssetRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/demo-plugin/assets/does-not-exist.mjs",
              ),
            );
            expect(missingAssetRes.status).toBe(404);

            // Lazy backend auto-start & token injection & authorization stripping
            const pingRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/ping?a=1&b=two", {
                headers: { authorization: "Bearer host-secret-must-not-leak" },
              }),
            );
            expect(pingRes.status).toBe(200);
            const pingBody = (await pingRes.json()) as {
              pong: boolean;
              pluginId: string;
              query: Record<string, string>;
              tokens: {
                hasPluginToken: boolean;
                hasAuthorization: boolean;
              };
            };
            expect(pingBody.pong).toBe(true);
            expect(pingBody.pluginId).toBe("demo-plugin");
            expect(pingBody.query).toEqual({ a: "1", b: "two" });
            expect(pingBody.tokens).toEqual({
              hasPluginToken: true,
              hasAuthorization: false,
            });

            // Method override via ?_ct_method=PATCH / PUT / DELETE
            for (const override of ["PUT", "PATCH", "DELETE"] as const) {
              const echoRes = await handler(
                new Request(
                  `http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/echo?_ct_method=${override}&keep=ok`,
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ op: override }),
                  },
                ),
              );
              expect(echoRes.status).toBe(200);
              const echoJson = (await echoRes.json()) as {
                method: string;
                path: string;
                query: Record<string, string>;
                body: { op: string };
              };
              expect(echoJson.method).toBe(override);
              expect(echoJson.path).toBe("/api/echo");
              expect(echoJson.query).toEqual({ keep: "ok" });
              expect(echoJson.body).toEqual({ op: override });
            }

            // Invalid _ct_method rejected
            const badMethodRes = await handler(
              new Request(
                "http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/echo?_ct_method=TRACE",
                { method: "POST" },
              ),
            );
            expect(badMethodRes.status).toBe(400);

            // Binary response proxy
            const binRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/binary"),
            );
            expect(binRes.status).toBe(200);
            expect(binRes.headers.get("content-type")).toBe("application/octet-stream");
            expect(new Uint8Array(await binRes.arrayBuffer())).toEqual(
              new Uint8Array([0x00, 0x01, 0x02, 0xfe, 0xff]),
            );

            // SSE streaming response proxy
            const sseRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/sse"),
            );
            expect(sseRes.status).toBe(200);
            expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
            expect(sseRes.headers.get("cache-control")).toBe("no-store, no-transform");
            const sseText = await sseRes.text();
            expect(sseText).toContain('"seq":1');
            expect(sseText).toContain('"seq":2');

            // Reload increments reloadNonce and restarts running backend
            const reloadRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/reload", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(reloadRes.status).toBe(200);
            const reloaded = (await reloadRes.json()) as { plugin: PluginRecordView };
            expect(reloaded.plugin.reloadNonce).toBe(1);
            expect(reloaded.plugin.backend.status).toBe("running");

            // Disable stops backend and blocks API requests
            const disableRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/enable", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ enabled: false }),
              }),
            );
            expect(disableRes.status).toBe(200);
            const disabled = (await disableRes.json()) as { plugin: PluginRecordView };
            expect(disabled.plugin.enabled).toBe(false);
            expect(disabled.plugin.backend.status).toBe("stopped");

            const blockedApi = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/api/api/ping"),
            );
            expect(blockedApi.status).toBe(403);

            // Uninstall local plugin preserves user source directory
            const uninstallRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/demo-plugin/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ removeData: true }),
              }),
            );
            expect(uninstallRes.status).toBe(200);
            expect(await uninstallRes.json()).toEqual({ uninstalled: "demo-plugin" });
          });

          const demoStillExists = yield* fs.exists(demoDir);
          expect(demoStillExists).toBe(true);
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "supports Git install, opt-in runBuild, dirty-worktree rejection, fast-forward update, and uninstall cleanup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const runner = yield* ProcessRunner.ProcessRunner;

          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-git-fixture-" });
          const bareRepo = pathApi.join(tempRoot, "remote.git");
          const workRepo = pathApi.join(tempRoot, "work");
          const serverBaseDir = pathApi.join(tempRoot, "server-home");

          yield* fs.makeDirectory(bareRepo, { recursive: true });
          yield* fs.makeDirectory(workRepo, { recursive: true });
          yield* fs.makeDirectory(serverBaseDir, { recursive: true });

          const gitEnv = {
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          };
          const git = (args: ReadonlyArray<string>, cwd?: string) =>
            runner.run({
              command: "git",
              args,
              ...(cwd ? { cwd } : {}),
              env: gitEnv,
            });

          yield* git(["init", "--bare", bareRepo]);
          yield* git(["init", workRepo]);
          yield* git(["remote", "add", "origin", bareRepo], workRepo);
          yield* fs.writeFileString(
            pathApi.join(workRepo, "ct-plugin.json"),
            JSON.stringify(
              {
                id: "git-sample",
                name: "Git Sample",
                version: "1.0.0",
                apiVersion: 1,
                ui: { entry: "dist/ui.mjs" },
                build: {
                  command: [
                    "node",
                    "-e",
                    'require("node:fs").mkdirSync("dist",{recursive:true}); require("node:fs").writeFileSync("dist/ui.mjs","export default { activate() {} };\\n");',
                  ],
                },
              },
              null,
              2,
            ),
          );
          yield* git(["add", "."], workRepo);
          yield* git(["commit", "-m", "initial"], workRepo);
          yield* git(["push", "-u", "origin", "HEAD"], workRepo);

          const { handler } = yield* acquireTestWebHandler({ baseDir: serverBaseDir });
          const repoUrl = `file://${bareRepo}`;

          // Install WITHOUT runBuild: build.command must NOT execute silently
          const installedNoBuild = yield* Effect.promise(async () => {
            const installNoBuildRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "git", url: repoUrl }),
              }),
            );
            expect(installNoBuildRes.status).toBe(200);
            return (await installNoBuildRes.json()) as { plugin: PluginRecordView };
          });
          expect(installedNoBuild.plugin.id).toBe("git-sample");
          expect(installedNoBuild.plugin.source.kind).toBe("git");
          expect(installedNoBuild.plugin.uiReady).toBe(false);

          // Dirty worktree refuses update with 409
          const dirtyFilePath = `${installedNoBuild.plugin.rootDir}/dirty.txt`;
          yield* fs.writeFileString(dirtyFilePath, "uncommitted");
          const dirtyUpdateRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/git-sample/update", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            ),
          );
          expect(dirtyUpdateRes.status).toBe(409);

          // Clean worktree, push v2 commit to origin, then update with runBuild: true
          yield* fs.remove(dirtyFilePath);
          yield* fs.writeFileString(
            pathApi.join(workRepo, "ct-plugin.json"),
            JSON.stringify(
              {
                id: "git-sample",
                name: "Git Sample",
                version: "1.1.0",
                apiVersion: 1,
                ui: { entry: "dist/ui.mjs" },
                build: {
                  command: [
                    "node",
                    "-e",
                    'require("node:fs").mkdirSync("dist",{recursive:true}); require("node:fs").writeFileSync("dist/ui.mjs","export default { activate() { return {}; } };\\n");',
                  ],
                },
              },
              null,
              2,
            ),
          );
          yield* git(["add", "."], workRepo);
          yield* git(["commit", "-m", "v1.1.0"], workRepo);
          yield* git(["push"], workRepo);

          const updatedBody = yield* Effect.promise(async () => {
            const updateRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/git-sample/update", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ runBuild: true }),
              }),
            );
            expect(updateRes.status).toBe(200);
            return (await updateRes.json()) as {
              plugin: PluginRecordView;
              updated: boolean;
              commit?: string;
            };
          });
          expect(updatedBody.updated).toBe(true);
          expect(updatedBody.commit).toMatch(/^[a-f0-9]{40}$/);
          expect(updatedBody.plugin.manifest?.version).toBe("1.1.0");
          expect(updatedBody.plugin.uiReady).toBe(true);

          // Uninstall removes installed git checkout directory
          const installedRoot = updatedBody.plugin.rootDir;
          const uninstallRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/git-sample/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ removeData: true }),
              }),
            ),
          );
          expect(uninstallRes.status).toBe(200);

          const installedExists = yield* fs.exists(installedRoot);
          expect(installedExists).toBe(false);
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.effect("loads ordinary plugins from a registry with legacy fields", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathApi = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-registry-test-" });
        const registryDir = pathApi.join(baseDir, "userdata", "plugins");
        const rootDir = yield* fs.realPath(
          pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin"),
        );
        const record = {
          id: "demo-plugin",
          source: { kind: "local", path: rootDir },
          rootDir,
          enabled: false,
          installedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          reloadNonce: 2,
        };
        yield* fs.makeDirectory(registryDir, { recursive: true });
        yield* fs.writeFileString(
          pathApi.join(registryDir, "registry.json"),
          JSON.stringify({
            version: 1,
            plugins: [{ ...record, packKind: "standard", legacyMetadata: { obsolete: true } }],
          }),
        );

        const { handler } = yield* acquireTestWebHandler({ baseDir });
        const response = yield* Effect.promise(() =>
          handler(new Request("http://127.0.0.1:3773/api/plugins")),
        );
        expect(response.status).toBe(200);
        const { plugins } = (yield* Effect.promise(() => response.json())) as {
          plugins: PluginRecordView[];
        };
        expect(plugins).toHaveLength(1);
        expect(plugins[0]).toMatchObject({ ...record, manifest: { id: record.id } });
        expect(plugins[0]).not.toHaveProperty("packKind");
        expect(plugins[0]).not.toHaveProperty("legacyMetadata");
      }),
    ).pipe(Effect.provide(testUtilLayer)),
  );

  it.effect(
    "isolates legacy skill-pack registry entries without manifest and allows uninstall",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "plugin-legacy-skill-pack-",
          });
          const registryDir = pathApi.join(baseDir, "userdata", "plugins");
          const demoRootDir = yield* fs.realPath(
            pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin"),
          );
          const legacySkillPackDir = pathApi.join(baseDir, "legacy-skill-pack");
          yield* fs.makeDirectory(legacySkillPackDir, { recursive: true });
          yield* fs.makeDirectory(registryDir, { recursive: true });
          yield* fs.writeFileString(
            pathApi.join(registryDir, "registry.json"),
            JSON.stringify({
              version: 1,
              plugins: [
                {
                  id: "demo-plugin",
                  source: { kind: "local", path: demoRootDir },
                  rootDir: demoRootDir,
                  enabled: false,
                  installedAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  reloadNonce: 0,
                  packKind: "standard",
                },
                {
                  id: "legacy-skills",
                  source: { kind: "local", path: legacySkillPackDir },
                  rootDir: legacySkillPackDir,
                  enabled: true,
                  installedAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  reloadNonce: 0,
                  packKind: "skill-pack",
                  syntheticManifest: {
                    id: "legacy-skills",
                    name: "Legacy Skills",
                    version: "0.0.0",
                    apiVersion: 1,
                  },
                  enabledSkills: ["demo-skill"],
                  approvedSkillDigests: { "demo-skill": "abc123" },
                  skillBindings: [
                    {
                      projectId: "p1",
                      workspaceRoot: "/tmp/p1",
                      targets: ["agents"],
                      projectedPaths: [],
                    },
                  ],
                },
              ],
            }),
          );

          const { handler } = yield* acquireTestWebHandler({ baseDir });
          const listRes = yield* Effect.promise(() =>
            handler(new Request("http://127.0.0.1:3773/api/plugins")),
          );
          expect(listRes.status).toBe(200);
          const { plugins } = (yield* Effect.promise(() => listRes.json())) as {
            plugins: PluginRecordView[];
          };
          expect(plugins).toHaveLength(2);
          const demo = plugins.find((p) => p.id === "demo-plugin");
          const legacy = plugins.find((p) => p.id === "legacy-skills");
          expect(demo?.manifest?.id).toBe("demo-plugin");
          expect(demo?.manifestError).toBeNull();
          expect(legacy?.manifest).toBeNull();
          expect(legacy?.manifestError).toBeTruthy();

          const uninstallRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1:3773/api/plugins/legacy-skills/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            ),
          );
          expect(uninstallRes.status).toBe(200);

          const afterRes = yield* Effect.promise(() =>
            handler(new Request("http://127.0.0.1:3773/api/plugins")),
          );
          const afterData = (yield* Effect.promise(() => afterRes.json())) as {
            plugins: PluginRecordView[];
          };
          expect(afterData.plugins.map((p) => p.id)).toEqual(["demo-plugin"]);
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live("persists registry across restarts and auto-starts startup-activated backends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathApi = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-startup-test-" });
        const serverBaseDir = pathApi.join(tempRoot, "server-home");
        const pluginDir = pathApi.join(tempRoot, "startup-demo");
        yield* fs.makeDirectory(serverBaseDir, { recursive: true });
        yield* fs.makeDirectory(pluginDir, { recursive: true });
        const demoServerPath = pathApi.resolve(
          import.meta.dirname,
          "__fixtures__/demo-plugin/server.mjs",
        );
        const serverSource = yield* fs.readFileString(demoServerPath);
        yield* fs.writeFileString(pathApi.join(pluginDir, "server.mjs"), serverSource);
        yield* fs.writeFileString(
          pathApi.join(pluginDir, "ct-plugin.json"),
          JSON.stringify(
            {
              id: "startup-demo",
              name: "Startup Demo",
              version: "1.0.0",
              apiVersion: 1,
              backend: {
                activation: "startup",
                command: ["node", "server.mjs"],
                healthcheck: "/api/health",
              },
            },
            null,
            2,
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* acquireTestWebHandler({ baseDir: serverBaseDir });
            const installed = yield* Effect.promise(async () => {
              const installRes = await first.handler(
                new Request("http://127.0.0.1:3773/api/plugins/install", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ source: "local", path: pluginDir }),
                }),
              );
              expect(installRes.status).toBe(200);
              return (await installRes.json()) as { plugin: PluginRecordView };
            });
            expect(installed.plugin.backend.activation).toBe("startup");
            expect(installed.plugin.backend.status).toBe("running");
          }),
        );

        // Start a fresh PluginService on the same stateDir: registry is reloaded and startup backend launches automatically.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const second = yield* acquireTestWebHandler({ baseDir: serverBaseDir });
            yield* Effect.promise(() =>
              expect
                .poll(
                  async () => {
                    const listRes = await second.handler(
                      new Request("http://127.0.0.1:3773/api/plugins"),
                    );
                    expect(listRes.status).toBe(200);
                    const body = (await listRes.json()) as {
                      apiVersion: number;
                      plugins: PluginRecordView[];
                    };
                    return body.plugins.find((item) => item.id === "startup-demo")?.backend.status;
                  },
                  { timeout: 5_000, interval: 50 },
                )
                .toBe("running"),
            );
          }),
        );
      }),
    ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "inspects local single vs collection repos, isolates broken entries, and batch-installs selected subpaths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const tempRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "plugin-collection-local-",
          });
          const singleDir = yield* fs.realPath(
            pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin"),
          );
          const emptyDir = pathApi.join(tempRoot, "empty");
          const collectionDir = pathApi.join(tempRoot, "collection");
          const alphaDir = pathApi.join(collectionDir, "plugins/alpha");
          const betaDir = pathApi.join(collectionDir, "plugins/beta");
          const brokenDir = pathApi.join(collectionDir, "plugins/broken");

          yield* fs.makeDirectory(emptyDir, { recursive: true });
          yield* fs.makeDirectory(alphaDir, { recursive: true });
          yield* fs.makeDirectory(betaDir, { recursive: true });
          yield* fs.makeDirectory(brokenDir, { recursive: true });

          yield* fs.writeFileString(
            pathApi.join(collectionDir, "ct-plugin-repo.json"),
            JSON.stringify(
              {
                apiVersion: 1,
                name: "Local Suite",
                description: "Multi-plugin local repository",
                plugins: [
                  { id: "suite-alpha", path: "plugins/alpha" },
                  { id: "suite-beta", path: "plugins/beta" },
                  { id: "suite-broken", path: "plugins/broken" },
                ],
              },
              null,
              2,
            ),
          );
          yield* fs.writeFileString(
            pathApi.join(alphaDir, "ct-plugin.json"),
            JSON.stringify({
              id: "suite-alpha",
              name: "Suite Alpha",
              version: "1.0.0",
              apiVersion: 1,
              ui: { entry: "ui.mjs" },
            }),
          );
          yield* fs.writeFileString(
            pathApi.join(alphaDir, "ui.mjs"),
            "export default { activate() {} };\n",
          );
          yield* fs.writeFileString(
            pathApi.join(betaDir, "ct-plugin.json"),
            JSON.stringify({
              id: "suite-beta",
              name: "Suite Beta",
              version: "2.0.0",
              apiVersion: 1,
              ui: { entry: "ui.mjs" },
            }),
          );
          yield* fs.writeFileString(
            pathApi.join(betaDir, "ui.mjs"),
            "export default { activate() {} };\n",
          );
          yield* fs.writeFileString(pathApi.join(brokenDir, "ct-plugin.json"), "{broken-json");

          const { handler } = yield* acquireTestWebHandler();

          yield* Effect.promise(async () => {
            // Empty directory returns 400
            const emptyInspect = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: emptyDir }),
              }),
            );
            expect(emptyInspect.status).toBe(400);

            // Single plugin directory returns kind: "single"
            const singleInspectRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: singleDir }),
              }),
            );
            expect(singleInspectRes.status).toBe(200);
            const singleInspect = (await singleInspectRes.json()) as PluginInspectResult;
            expect(singleInspect.kind).toBe("single");
            if (singleInspect.kind === "single") {
              expect(singleInspect.plugin.id).toBe("demo-plugin");
              expect(singleInspect.plugin.path).toBe(".");
              expect(singleInspect.plugin.installed).toBe(false);
            }

            // Collection directory returns kind: "collection" with broken entry isolated
            const collectionInspectRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: collectionDir }),
              }),
            );
            expect(collectionInspectRes.status).toBe(200);
            const collectionInspect = (await collectionInspectRes.json()) as PluginInspectResult;
            expect(collectionInspect.kind).toBe("collection");
            if (collectionInspect.kind === "collection") {
              expect(collectionInspect.name).toBe("Local Suite");
              expect(collectionInspect.hasSetupCommand).toBe(false);
              expect(collectionInspect.plugins).toHaveLength(3);
              expect(collectionInspect.plugins[0]?.manifest?.id).toBe("suite-alpha");
              expect(collectionInspect.plugins[1]?.manifest?.id).toBe("suite-beta");
              expect(collectionInspect.plugins[2]?.manifest).toBeNull();
              expect(collectionInspect.plugins[2]?.manifestError).toContain("Invalid JSON");
            }

            // Installing collection without subpath/subpaths returns 400
            const missingSubpathRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: collectionDir }),
              }),
            );
            expect(missingSubpathRes.status).toBe(400);

            // Batch install selected subpaths
            const batchInstallRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  source: "local",
                  path: collectionDir,
                  subpaths: ["plugins/alpha", "plugins/beta"],
                }),
              }),
            );
            expect(batchInstallRes.status).toBe(200);
            const batchPayload = (await batchInstallRes.json()) as {
              plugin: PluginRecordView;
              plugins: PluginRecordView[];
            };
            expect(batchPayload.plugins).toHaveLength(2);
            expect(batchPayload.plugin.id).toBe("suite-alpha");
            expect(batchPayload.plugins[0]?.source).toMatchObject({
              kind: "local",
              subpath: "plugins/alpha",
            });
            expect(batchPayload.plugins[1]?.source).toMatchObject({
              kind: "local",
              subpath: "plugins/beta",
            });

            // Re-inspecting marks installed items
            const reInspectRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "local", path: collectionDir }),
              }),
            );
            const reInspect = (await reInspectRes.json()) as PluginInspectResult;
            expect(reInspect.kind).toBe("collection");
            if (reInspect.kind === "collection") {
              expect(reInspect.plugins[0]?.installed).toBe(true);
              expect(reInspect.plugins[1]?.installed).toBe(true);
              expect(reInspect.plugins[2]?.installed).toBe(false);
            }

            // Uninstall local collection plugins never deletes local source directory
            const uninstallAlpha = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/suite-alpha/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(uninstallAlpha.status).toBe(200);
          });

          expect(yield* fs.exists(alphaDir)).toBe(true);
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "supports Git plugin collections: shared clone, setup + build, commit-synced update, and ref-counted uninstall",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const runner = yield* ProcessRunner.ProcessRunner;

          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-git-collection-" });
          const bareRepo = pathApi.join(tempRoot, "remote-collection.git");
          const workRepo = pathApi.join(tempRoot, "work-collection");
          const serverBaseDir = pathApi.join(tempRoot, "server-home");

          yield* fs.makeDirectory(bareRepo, { recursive: true });
          yield* fs.makeDirectory(workRepo, { recursive: true });
          yield* fs.makeDirectory(serverBaseDir, { recursive: true });

          const gitEnv = {
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          };
          const git = (args: ReadonlyArray<string>, cwd?: string) =>
            runner.run({
              command: "git",
              args,
              ...(cwd ? { cwd } : {}),
              env: gitEnv,
            });

          yield* git(["init", "--bare", bareRepo]);
          yield* git(["init", workRepo]);
          yield* git(["remote", "add", "origin", bareRepo], workRepo);

          const alphaDir = pathApi.join(workRepo, "plugins/alpha");
          const betaDir = pathApi.join(workRepo, "plugins/beta");
          yield* fs.makeDirectory(alphaDir, { recursive: true });
          yield* fs.makeDirectory(betaDir, { recursive: true });

          // Ignore setup/build artifacts so the shared worktree remains clean for git pull updates.
          yield* fs.writeFileString(
            pathApi.join(workRepo, ".gitignore"),
            "setup-count.txt\ndist/\n",
          );
          yield* fs.writeFileString(
            pathApi.join(workRepo, "ct-plugin-repo.json"),
            JSON.stringify(
              {
                apiVersion: 1,
                name: "CT Code Plugins",
                description: "Shared multi-plugin Git repo",
                setup: {
                  command: [
                    "node",
                    "-e",
                    'const fs=require("node:fs"); const n=fs.existsSync("setup-count.txt")?Number(fs.readFileSync("setup-count.txt","utf8")):0; fs.writeFileSync("setup-count.txt", String(n+1));',
                  ],
                },
                plugins: [
                  { id: "col-alpha", path: "plugins/alpha" },
                  { id: "col-beta", path: "plugins/beta" },
                ],
              },
              null,
              2,
            ),
          );

          const makePluginManifest = (id: string, name: string, version: string) =>
            JSON.stringify(
              {
                id,
                name,
                version,
                apiVersion: 1,
                ui: { entry: "dist/ui.mjs" },
                build: {
                  command: [
                    "node",
                    "-e",
                    `require("node:fs").mkdirSync("dist",{recursive:true}); require("node:fs").writeFileSync("dist/ui.mjs","export const version = '${version}'; export default { activate() {} };\\n");`,
                  ],
                },
              },
              null,
              2,
            );

          yield* fs.writeFileString(
            pathApi.join(alphaDir, "ct-plugin.json"),
            makePluginManifest("col-alpha", "Collection Alpha", "1.0.0"),
          );
          yield* fs.writeFileString(
            pathApi.join(betaDir, "ct-plugin.json"),
            makePluginManifest("col-beta", "Collection Beta", "1.0.0"),
          );

          yield* git(["add", "."], workRepo);
          yield* git(["commit", "-m", "initial collection"], workRepo);
          yield* git(["push", "-u", "origin", "HEAD"], workRepo);

          const { handler } = yield* acquireTestWebHandler({ baseDir: serverBaseDir });
          const repoUrl = `file://${bareRepo}`;

          // 1. Inspect Git collection
          const inspected = yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "git", url: repoUrl }),
              }),
            );
            expect(res.status).toBe(200);
            return (await res.json()) as PluginInspectResult;
          });
          expect(inspected.kind).toBe("collection");
          if (inspected.kind === "collection") {
            expect(inspected.hasSetupCommand).toBe(true);
            expect(inspected.plugins.map((item) => item.id)).toEqual(["col-alpha", "col-beta"]);
          }

          // 2. Batch install both plugins from the shared clone (setup runs once + both build)
          const installed = yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/install", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  source: "git",
                  url: repoUrl,
                  subpaths: ["plugins/alpha", "plugins/beta"],
                  runBuild: true,
                }),
              }),
            );
            expect(res.status).toBe(200);
            return (await res.json()) as {
              plugin: PluginRecordView;
              plugins: PluginRecordView[];
            };
          });
          expect(installed.plugins).toHaveLength(2);
          const alpha = installed.plugins[0]!;
          const beta = installed.plugins[1]!;
          expect(alpha.id).toBe("col-alpha");
          expect(beta.id).toBe("col-beta");
          expect(alpha.uiReady).toBe(true);
          expect(beta.uiReady).toBe(true);
          expect(alpha.source.kind).toBe("git");
          expect(beta.source.kind).toBe("git");
          if (alpha.source.kind === "git" && beta.source.kind === "git") {
            expect(alpha.source.repoKey).toBeTruthy();
            expect(alpha.source.repoKey).toBe(beta.source.repoKey);
            expect(alpha.source.subpath).toBe("plugins/alpha");
            expect(beta.source.subpath).toBe("plugins/beta");
          }

          const sharedRepoDir = pathApi.dirname(pathApi.dirname(alpha.rootDir));
          expect(pathApi.dirname(pathApi.dirname(beta.rootDir))).toBe(sharedRepoDir);
          const setupCountAfterInstall = yield* fs.readFileString(
            pathApi.join(sharedRepoDir, "setup-count.txt"),
          );
          expect(setupCountAfterInstall).toBe("1");

          // 3. Push v1.1.0 commit to origin and update col-alpha; col-beta's commit must sync
          yield* fs.writeFileString(
            pathApi.join(alphaDir, "ct-plugin.json"),
            makePluginManifest("col-alpha", "Collection Alpha", "1.1.0"),
          );
          yield* fs.writeFileString(
            pathApi.join(betaDir, "ct-plugin.json"),
            makePluginManifest("col-beta", "Collection Beta", "1.1.0"),
          );
          yield* git(["add", "."], workRepo);
          yield* git(["commit", "-m", "v1.1.0"], workRepo);
          yield* git(["push"], workRepo);

          yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/inspect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ source: "git", url: repoUrl }),
              }),
            );
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({
              kind: "collection",
              plugins: [
                { id: "col-alpha", installed: true, manifest: { version: "1.1.0" } },
                { id: "col-beta", installed: true, manifest: { version: "1.1.0" } },
              ],
            });
          });
          const installedManifest = yield* fs.readFileString(
            pathApi.join(alpha.rootDir, "ct-plugin.json"),
          );
          expect(JSON.parse(installedManifest)).toMatchObject({ version: "1.0.0" });

          const updatePayload = yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/col-alpha/update", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(res.status).toBe(200);
            return (await res.json()) as {
              plugin: PluginRecordView;
              updated: boolean;
              commit?: string;
            };
          });
          expect(updatePayload.updated).toBe(true);
          expect(updatePayload.commit).toMatch(/^[a-f0-9]{40}$/);
          expect(updatePayload.plugin.manifest?.version).toBe("1.1.0");

          const setupCountAfterUpdate = yield* fs.readFileString(
            pathApi.join(sharedRepoDir, "setup-count.txt"),
          );
          expect(setupCountAfterUpdate).toBe("2");

          // Verify sibling col-beta received the synced commit SHA and refreshed manifest version
          const listAfterUpdate = yield* Effect.promise(async () => {
            const res = await handler(new Request("http://127.0.0.1:3773/api/plugins"));
            expect(res.status).toBe(200);
            return (await res.json()) as { plugins: PluginRecordView[] };
          });
          const betaAfterUpdate = listAfterUpdate.plugins.find((item) => item.id === "col-beta");
          expect(betaAfterUpdate?.manifest?.version).toBe("1.1.0");
          expect(
            betaAfterUpdate?.source.kind === "git" ? betaAfterUpdate.source.commit : undefined,
          ).toBe(updatePayload.commit);

          // Git leaves ignored build output behind when deleting the tracked plugin files.
          const betaDistDir = pathApi.join(beta.rootDir, "dist");
          const betaUiPath = pathApi.join(betaDistDir, "ui.mjs");
          const betaUi = yield* fs.readFileString(betaUiPath);
          yield* fs.remove(betaDistDir, { recursive: true });
          yield* git(["rm", "-r", "plugins/beta"], workRepo);
          yield* git(["commit", "-m", "remove sibling plugin"], workRepo);
          yield* git(["push"], workRepo);
          yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/col-alpha/update", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(res.status).toBe(404);
            expect(await res.json()).toMatchObject({
              code: "not_found",
              error: expect.stringContaining("plugin(col-beta).subpath"),
            });
          });
          expect(yield* fs.exists(pathApi.join(beta.rootDir, "ct-plugin.json"))).toBe(true);
          expect(yield* fs.readFileString(pathApi.join(sharedRepoDir, "setup-count.txt"))).toBe(
            "2",
          );
          yield* fs.makeDirectory(betaDistDir);
          yield* fs.writeFileString(betaUiPath, betaUi);

          // 4. Ref-counted uninstall: uninstalling col-alpha MUST keep sharedRepoDir for col-beta
          yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/col-alpha/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(res.status).toBe(200);
          });
          expect(yield* fs.exists(sharedRepoDir)).toBe(true);

          // col-beta asset is still served cleanly from the shared repo
          yield* Effect.promise(async () => {
            const assetRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/col-beta/assets/dist/ui.mjs"),
            );
            expect(assetRes.status).toBe(200);
          });

          // 5. Uninstalling the last plugin (col-beta) deletes sharedRepoDir
          yield* Effect.promise(async () => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/col-beta/uninstall", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            expect(res.status).toBe(200);
          });
          expect(yield* fs.exists(sharedRepoDir)).toBe(false);
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "gates required workspace bindings: blocks backends until bound, injects CT_PLUGIN_WORKSPACE_ROOT, supports unbind/bind/clone and persists",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const runner = yield* ProcessRunner.ProcessRunner;
          const temp = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "plugin-ws-test-" }),
          );
          const serverBaseDir = pathApi.join(temp, "server-home");
          const collectionDir = pathApi.join(temp, "collection");
          const pluginDir = pathApi.join(collectionDir, "plugins", "ws-demo");
          const scanRoot = pathApi.join(temp, "code");
          yield* fs.makeDirectory(serverBaseDir, { recursive: true });
          yield* fs.makeDirectory(pluginDir, { recursive: true });
          yield* fs.makeDirectory(scanRoot, { recursive: true });
          yield* fs.writeFileString(
            pathApi.join(collectionDir, "ct-plugin-repo.json"),
            JSON.stringify({
              apiVersion: 1,
              name: "WS Collection",
              workspaceBinding: {
                label: "Demo WS",
                markers: [".agents/skills"],
                onboarding: "docs/onboarding.md",
              },
              plugins: [{ id: "ws-demo", path: "plugins/ws-demo" }],
            }),
          );
          yield* fs.writeFileString(
            pathApi.join(pluginDir, "server.mjs"),
            yield* fs.readFileString(
              pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin/server.mjs"),
            ),
          );
          yield* fs.writeFileString(
            pathApi.join(pluginDir, "ct-plugin.json"),
            JSON.stringify({
              id: "ws-demo",
              name: "WS Demo",
              version: "1.0.0",
              apiVersion: 1,
              backend: { activation: "startup", command: ["node", "server.mjs"] },
            }),
          );

          const post = (
            handler: (request: Request) => Promise<Response>,
            path: string,
            body = {},
          ) =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins${path}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
          const ping = async (handler: (request: Request) => Promise<Response>) => {
            const res = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/ws-demo/api/api/ping"),
            );
            return { status: res.status, body: (await res.json()) as Record<string, unknown> };
          };

          const workspace = pathApi.join(scanRoot, "demo-ws");
          yield* fs.makeDirectory(pathApi.join(workspace, ".agents", "skills"), {
            recursive: true,
          });
          yield* fs.makeDirectory(pathApi.join(workspace, "docs"), { recursive: true });
          yield* fs.writeFileString(pathApi.join(workspace, "docs", "onboarding.md"), "# Setup\n");

          const cloneSource = pathApi.join(temp, "clone-source");
          yield* fs.makeDirectory(pathApi.join(cloneSource, ".agents", "skills"), {
            recursive: true,
          });
          yield* fs.writeFileString(pathApi.join(cloneSource, ".agents", "skills", "a.md"), "a\n");
          for (const args of [
            ["init", "-q"],
            ["add", "."],
            ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
          ]) {
            yield* runner.run({ command: "git", args: ["-C", cloneSource, ...args] });
          }
          const cloneTarget = pathApi.join(temp, "clones", "demo-ws");

          yield* Effect.scoped(
            Effect.gen(function* () {
              // Scan root is created after install so install-time auto-detection finds nothing.
              const { handler } = yield* acquireTestWebHandler({
                baseDir: serverBaseDir,
                workspaceSearchRoots: [pathApi.join(temp, "not-yet")],
              });
              yield* Effect.promise(async () => {
                const installRes = await post(handler, "/install", {
                  source: "local",
                  path: collectionDir,
                  subpaths: ["plugins/ws-demo"],
                });
                expect(installRes.status).toBe(200);
                const { plugin } = (await installRes.json()) as { plugin: PluginRecordView };
                expect(plugin.backend.status).toBe("stopped");
                expect(plugin.workspaceBinding).toMatchObject({
                  declared: true,
                  required: true,
                  label: "Demo WS",
                  scope: "collection",
                  scopeKey: `local:${collectionDir}`,
                  status: "unbound",
                  root: null,
                  markers: [".agents/skills"],
                  onboarding: "docs/onboarding.md",
                  onboardingAvailable: false,
                  affectedPluginIds: ["ws-demo"],
                });

                const blocked = await ping(handler);
                expect(blocked.status).toBe(409);
                expect(blocked.body.code).toBe("workspace_required");

                const badBind = await post(handler, "/ws-demo/workspace/bind", { root: temp });
                expect(badBind.status).toBe(400);
                expect(((await badBind.json()) as { error: string }).error).toContain(
                  "missing .agents/skills",
                );

                const bindRes = await post(handler, "/ws-demo/workspace/bind", {
                  root: workspace,
                });
                expect(bindRes.status).toBe(200);
                const bound = ((await bindRes.json()) as { plugin: PluginRecordView }).plugin;
                expect(bound.workspaceBinding).toMatchObject({
                  status: "bound",
                  root: workspace,
                  bindingSource: "manual",
                  onboardingAvailable: true,
                });
                expect(bound.backend.status).toBe("running");
                const allowed = await ping(handler);
                expect(allowed.status).toBe(200);
                expect(allowed.body.workspaceRoot).toBe(workspace);

                const unbindRes = await post(handler, "/ws-demo/workspace/unbind");
                const unbound = ((await unbindRes.json()) as { plugin: PluginRecordView }).plugin;
                expect(unbound.workspaceBinding?.status).toBe("unbound");
                expect(unbound.backend.status).toBe("stopped");
                expect((await ping(handler)).status).toBe(409);

                const detectRes = await post(handler, "/ws-demo/workspace/detect", {
                  projectDirs: [workspace],
                });
                expect(detectRes.status).toBe(200);
                const detected = (await detectRes.json()) as {
                  plugin: PluginRecordView;
                  autoBound: boolean;
                  candidates: Array<{ root: string; origin: string }>;
                };
                expect(detected.autoBound).toBe(true);
                expect(detected.candidates).toEqual([
                  { root: workspace, matchedRemote: null, rank: "markers", origin: "project" },
                ]);
                expect(detected.plugin.workspaceBinding?.bindingSource).toBe("auto");
                expect((await ping(handler)).body.workspaceRoot).toBe(workspace);

                const cloneRequest = { url: `file://${cloneSource}`, targetDir: cloneTarget };
                const previewRes = await post(
                  handler,
                  "/ws-demo/workspace/clone/preview",
                  cloneRequest,
                );
                expect(previewRes.status).toBe(200);
                expect(await previewRes.json()).toEqual({
                  url: `file://${cloneSource}`,
                  targetDir: cloneTarget,
                  command: ["git", "clone", "--", `file://${cloneSource}`, cloneTarget],
                  targetExists: false,
                });
                const unconfirmed = await post(handler, "/ws-demo/workspace/clone", cloneRequest);
                expect(unconfirmed.status).toBe(400);
                const badUrl = await post(handler, "/ws-demo/workspace/clone/preview", {
                  url: "--upload-pack=touch",
                  targetDir: cloneTarget,
                });
                expect(badUrl.status).toBe(400);

                const cloneRes = await post(handler, "/ws-demo/workspace/clone", {
                  ...cloneRequest,
                  confirm: true,
                });
                expect(cloneRes.status).toBe(200);
                const cloned = (await cloneRes.json()) as {
                  plugin: PluginRecordView;
                  root: string;
                };
                expect(cloned.root).toBe(cloneTarget);
                expect(cloned.plugin.workspaceBinding).toMatchObject({
                  status: "bound",
                  root: cloneTarget,
                  bindingSource: "clone",
                });
                expect((await ping(handler)).body.workspaceRoot).toBe(cloneTarget);

                const again = await post(handler, "/ws-demo/workspace/clone", {
                  ...cloneRequest,
                  confirm: true,
                });
                expect(again.status).toBe(409);
              });
            }),
          );

          yield* fs.remove(pathApi.join(cloneTarget, ".agents"), { recursive: true });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { handler } = yield* acquireTestWebHandler({
                baseDir: serverBaseDir,
                workspaceSearchRoots: [scanRoot],
              });
              yield* Effect.promise(async () => {
                // The persisted binding became invalid; boot detection rebinds the only valid match.
                await expect
                  .poll(
                    async () => {
                      const listRes = await handler(
                        new Request("http://127.0.0.1:3773/api/plugins"),
                      );
                      const body = (await listRes.json()) as { plugins: PluginRecordView[] };
                      const plugin = body.plugins.find((item) => item.id === "ws-demo");
                      return [plugin?.workspaceBinding?.root, plugin?.backend.status];
                    },
                    { timeout: 5_000, interval: 50 },
                  )
                  .toEqual([workspace, "running"]);
              });
            }),
          );
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "shares the collection binding with plugins that only override required/label/onboarding and migrates their legacy plugin scopes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const temp = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "plugin-ws-share-test-" }),
          );
          const serverBaseDir = pathApi.join(temp, "server-home");
          const collectionDir = pathApi.join(temp, "collection");
          const registryPath = pathApi.join(serverBaseDir, "userdata", "plugins", "registry.json");
          const collectionKey = `local:${collectionDir}`;
          const serverSource = yield* fs.readFileString(
            pathApi.resolve(import.meta.dirname, "__fixtures__/demo-plugin/server.mjs"),
          );
          const plugins = {
            "ws-req": undefined,
            "ws-opt": { required: false, label: "Optional WS" },
            "ws-own": { required: false, markers: ["own"] },
            "ws-none": false,
          } as const;
          yield* fs.makeDirectory(serverBaseDir, { recursive: true });
          yield* fs.makeDirectory(collectionDir, { recursive: true });
          yield* fs.writeFileString(
            pathApi.join(collectionDir, "ct-plugin-repo.json"),
            JSON.stringify({
              apiVersion: 1,
              name: "WS Collection",
              workspaceBinding: { label: "Demo WS", markers: [".agents/skills"] },
              plugins: Object.keys(plugins).map((id) => ({ id, path: `plugins/${id}` })),
            }),
          );
          for (const [id, workspaceBinding] of Object.entries(plugins)) {
            const dir = pathApi.join(collectionDir, "plugins", id);
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(pathApi.join(dir, "server.mjs"), serverSource);
            yield* fs.writeFileString(
              pathApi.join(dir, "ct-plugin.json"),
              JSON.stringify({
                id,
                name: id,
                version: "1.0.0",
                apiVersion: 1,
                backend: { activation: "startup", command: ["node", "server.mjs"] },
                ...(workspaceBinding !== undefined ? { workspaceBinding } : {}),
              }),
            );
          }
          const workspaces = ["ws-a", "ws-b"].map((name) => pathApi.join(temp, "code", name));
          for (const workspace of workspaces) {
            yield* fs.makeDirectory(pathApi.join(workspace, ".agents", "skills"), {
              recursive: true,
            });
          }

          const post = (
            handler: (request: Request) => Promise<Response>,
            path: string,
            body = {},
          ) =>
            handler(
              new Request(`http://127.0.0.1:3773/api/plugins${path}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
          const listPlugins = async (handler: (request: Request) => Promise<Response>) => {
            const res = await handler(new Request("http://127.0.0.1:3773/api/plugins"));
            const body = (await res.json()) as { plugins: PluginRecordView[] };
            return new Map(body.plugins.map((plugin) => [plugin.id, plugin]));
          };
          const pingRoot = async (handler: (request: Request) => Promise<Response>, id: string) => {
            const res = await handler(
              new Request(`http://127.0.0.1:3773/api/plugins/${id}/api/api/ping`),
            );
            return res.status === 200
              ? ((await res.json()) as { workspaceRoot: string | null }).workspaceRoot
              : res.status;
          };

          yield* Effect.scoped(
            Effect.gen(function* () {
              const { handler } = yield* acquireTestWebHandler({
                baseDir: serverBaseDir,
                workspaceSearchRoots: [pathApi.join(temp, "not-yet")],
              });
              yield* Effect.promise(async () => {
                const installRes = await post(handler, "/install", {
                  source: "local",
                  path: collectionDir,
                  subpaths: Object.keys(plugins).map((id) => `plugins/${id}`),
                });
                expect(installRes.status).toBe(200);

                const installed = await listPlugins(handler);
                expect(installed.get("ws-req")?.workspaceBinding).toMatchObject({
                  required: true,
                  scope: "collection",
                  scopeKey: collectionKey,
                  affectedPluginIds: ["ws-req", "ws-opt"],
                });
                expect(installed.get("ws-opt")?.workspaceBinding).toMatchObject({
                  required: false,
                  label: "Optional WS",
                  scope: "collection",
                  scopeKey: collectionKey,
                  status: "unbound",
                  markers: [".agents/skills"],
                });
                expect(installed.get("ws-own")?.workspaceBinding).toMatchObject({
                  scope: "plugin",
                  scopeKey: "plugin:ws-own",
                  markers: ["own"],
                  affectedPluginIds: ["ws-own"],
                });
                expect(installed.get("ws-none")?.workspaceBinding).toBeNull();
                expect(installed.get("ws-none")?.backend.status).toBe("running");
                expect(await pingRoot(handler, "ws-none")).toBeNull();
                expect(
                  (await post(handler, "/ws-none/workspace/bind", { root: workspaces[0] })).status,
                ).toBe(400);
                expect(installed.get("ws-opt")?.backend.status).toBe("running");
                expect(await pingRoot(handler, "ws-opt")).toBeNull();
                expect(await pingRoot(handler, "ws-req")).toBe(409);

                expect(
                  (await post(handler, "/ws-req/workspace/bind", { root: workspaces[0] })).status,
                ).toBe(200);
                expect(await pingRoot(handler, "ws-req")).toBe(workspaces[0]);
                expect(await pingRoot(handler, "ws-opt")).toBe(workspaces[0]);
                expect(await pingRoot(handler, "ws-own")).toBeNull();
                expect(await pingRoot(handler, "ws-none")).toBeNull();

                // Rebinding through the optional plugin updates the shared scope for everyone.
                expect(
                  (await post(handler, "/ws-opt/workspace/bind", { root: workspaces[1] })).status,
                ).toBe(200);
                expect(await pingRoot(handler, "ws-req")).toBe(workspaces[1]);
                expect(await pingRoot(handler, "ws-opt")).toBe(workspaces[1]);
              });
            }),
          );

          // Simulate a registry written when `{ required: false }` still meant its own scope.
          const registry = JSON.parse(yield* fs.readFileString(registryPath)) as {
            workspaceBindings: Record<string, unknown>;
          };
          expect(Object.keys(registry.workspaceBindings)).toEqual([collectionKey]);
          registry.workspaceBindings = {
            "plugin:ws-opt": {
              root: workspaces[0],
              boundAt: "2026-01-01T00:00:00.000Z",
              source: "auto",
            },
          };
          yield* fs.writeFileString(registryPath, JSON.stringify(registry));

          yield* Effect.scoped(
            Effect.gen(function* () {
              const { handler } = yield* acquireTestWebHandler({
                baseDir: serverBaseDir,
                workspaceSearchRoots: [pathApi.join(temp, "not-yet")],
              });
              yield* Effect.promise(async () => {
                const migrated = await listPlugins(handler);
                expect(migrated.get("ws-req")?.workspaceBinding).toMatchObject({
                  status: "bound",
                  root: workspaces[0],
                });
                expect(migrated.get("ws-opt")?.workspaceBinding?.root).toBe(workspaces[0]);
              });
              const persisted = JSON.parse(yield* fs.readFileString(registryPath)) as {
                workspaceBindings: Record<string, { root: string }>;
              };
              expect(persisted.workspaceBindings).toEqual({
                [collectionKey]: expect.objectContaining({ root: workspaces[0] }),
              });
            }),
          );
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "syncs readOnlyPolicyRegistry across plugin lifecycle and resolves capability backends",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const temp = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-cap-policy-" });
          const serverBaseDir = pathApi.join(temp, "server");
          const mcpPluginDir = pathApi.join(temp, "mcp-plugin");
          const inboxPluginDir = pathApi.join(temp, "inbox-plugin");

          yield* fs.makeDirectory(mcpPluginDir, { recursive: true });
          yield* fs.makeDirectory(inboxPluginDir, { recursive: true });

          yield* fs.writeFileString(
            pathApi.join(mcpPluginDir, "server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
            ].join("\n"),
          );
          yield* fs.writeFileString(
            pathApi.join(mcpPluginDir, "ct-plugin.json"),
            JSON.stringify({
              id: "mcp-plugin",
              name: "MCP Plugin",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend", "mcp"],
              backend: {
                activation: "lazy",
                command: [process.execPath, "server.mjs"],
                healthcheck: "/api/health",
              },
              mcp: {
                callPath: "/mcp/call",
                tools: [
                  {
                    name: "demo_status",
                    description: "Read status",
                    inputSchema: { type: "object" },
                    readOnly: true,
                  },
                  {
                    name: "demo_mutate",
                    description: "Mutate state",
                    inputSchema: { type: "object" },
                    readOnly: false,
                  },
                ],
              },
            }),
          );

          yield* fs.writeFileString(
            pathApi.join(inboxPluginDir, "server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
            ].join("\n"),
          );
          yield* fs.writeFileString(
            pathApi.join(inboxPluginDir, "ct-plugin.json"),
            JSON.stringify({
              id: "custom-inbox",
              name: "Custom Inbox",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend"],
              backend: {
                activation: "lazy",
                command: [process.execPath, "server.mjs"],
                healthcheck: "/api/health",
              },
              capabilities: {
                inbox: { apiVersion: 1, basePath: "/v2/items" },
              },
            }),
          );

          const baseLayer = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            FetchHttpClient.layer,
            ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          );
          const serverConfigLayer = ServerConfig.layerTest(process.cwd(), serverBaseDir).pipe(
            Layer.provide(NodeServices.layer),
          );
          const pluginServiceLayer = PluginService.PluginService.layerWithOptions({
            startupTimeoutMs: 10_000,
            pollIntervalMs: 30,
            workspaceSearchRoots: [pathApi.join(temp, "no-auto-scan")],
          }).pipe(Layer.provide(serverConfigLayer), Layer.provide(baseLayer));

          yield* Effect.gen(function* () {
            const pluginService = yield* PluginService.PluginService;

            // Initially empty snapshot & no inbox capability backend
            expect(getReadOnlyPolicySnapshot().pluginReadOnlyMcpTools.size).toBe(0);
            expect(yield* pluginService.resolveCapabilityBackend("inbox")).toBeNull();

            // Install MCP plugin -> readOnly tool is registered, mutating tool stays blocked
            yield* pluginService.install({ source: "local", path: mcpPluginDir });
            expect(isSafeReadOnlyMcpTool("t3-code", "demo_status")).toBe(true);
            expect(isSafeReadOnlyMcpTool("t3-code", "demo_mutate")).toBe(false);

            // Disabling removes tool from snapshot; re-enabling restores it
            yield* pluginService.setEnabled("mcp-plugin", false);
            expect(isSafeReadOnlyMcpTool("t3-code", "demo_status")).toBe(false);
            yield* pluginService.setEnabled("mcp-plugin", true);
            expect(isSafeReadOnlyMcpTool("t3-code", "demo_status")).toBe(true);

            // Install inbox capability plugin -> resolves arbitrary plugin ID & custom basePath
            yield* pluginService.install({ source: "local", path: inboxPluginDir });
            const resolvedInbox = yield* pluginService.resolveCapabilityBackend("inbox");
            expect(resolvedInbox).not.toBeNull();
            expect(resolvedInbox?.pluginId).toBe("custom-inbox");
            expect(resolvedInbox?.basePath).toBe("/v2/items");
            expect(resolvedInbox?.endpoint.port).toBeGreaterThan(0);

            // Uninstall MCP plugin -> removes tool from snapshot
            yield* pluginService.uninstall("mcp-plugin");
            expect(isSafeReadOnlyMcpTool("t3-code", "demo_status")).toBe(false);
          }).pipe(Effect.provide(Layer.mergeAll(baseLayer, serverConfigLayer, pluginServiceLayer)));
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "resolveCapabilityBackend falls back to the next candidate when an earlier inbox backend fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const temp = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-inbox-fallback-" });
          const brokenDir = pathApi.join(temp, "broken-inbox");
          const workingDir = pathApi.join(temp, "working-inbox");
          const serverBaseDir = pathApi.join(temp, "server-state");
          yield* fs.makeDirectory(brokenDir, { recursive: true });
          yield* fs.makeDirectory(workingDir, { recursive: true });

          yield* fs.writeFileString(pathApi.join(brokenDir, "server.mjs"), "process.exit(1);\n");
          yield* fs.writeFileString(
            pathApi.join(brokenDir, "ct-plugin.json"),
            JSON.stringify({
              id: "a-broken-inbox",
              name: "Broken Inbox",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend"],
              backend: {
                activation: "lazy",
                command: [process.execPath, "server.mjs"],
                healthcheck: "/api/health",
              },
              capabilities: { inbox: { apiVersion: 1, basePath: "/broken" } },
            }),
          );

          yield* fs.writeFileString(
            pathApi.join(workingDir, "server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
            ].join("\n"),
          );
          yield* fs.writeFileString(
            pathApi.join(workingDir, "ct-plugin.json"),
            JSON.stringify({
              id: "b-working-inbox",
              name: "Working Inbox",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend"],
              backend: {
                activation: "lazy",
                command: [process.execPath, "server.mjs"],
                healthcheck: "/api/health",
              },
              capabilities: { inbox: { apiVersion: 1, basePath: "/working" } },
            }),
          );

          const baseLayer = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            FetchHttpClient.layer,
            ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          );
          const serverConfigLayer = ServerConfig.layerTest(process.cwd(), serverBaseDir).pipe(
            Layer.provide(NodeServices.layer),
          );
          const pluginServiceLayer = PluginService.PluginService.layerWithOptions({
            startupTimeoutMs: 5_000,
            pollIntervalMs: 30,
            workspaceSearchRoots: [pathApi.join(temp, "no-auto-scan")],
          }).pipe(Layer.provide(serverConfigLayer), Layer.provide(baseLayer));

          yield* Effect.gen(function* () {
            const pluginService = yield* PluginService.PluginService;
            yield* pluginService.install({ source: "local", path: brokenDir });
            yield* pluginService.install({ source: "local", path: workingDir });

            const resolved = yield* pluginService.resolveCapabilityBackend("inbox");
            expect(resolved).not.toBeNull();
            expect(resolved?.pluginId).toBe("b-working-inbox");
            expect(resolved?.basePath).toBe("/working");
          }).pipe(Effect.provide(Layer.mergeAll(baseLayer, serverConfigLayer, pluginServiceLayer)));
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "resolveCapabilityBackend resolves lazy ops capability plugins with default basePath without matching inbox",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const temp = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-ops-cap-" });
          const opsDir = pathApi.join(temp, "ct-ops-demo");
          const serverBaseDir = pathApi.join(temp, "server-state");
          yield* fs.makeDirectory(opsDir, { recursive: true });

          yield* fs.writeFileString(
            pathApi.join(opsDir, "server.mjs"),
            [
              'import http from "node:http";',
              "const server = http.createServer((req, res) => {",
              '  if (req.url === "/api/health") { res.writeHead(200); res.end("ok"); return; }',
              "  res.writeHead(404); res.end();",
              "});",
              'server.listen(Number(process.env.CT_PLUGIN_PORT), process.env.CT_PLUGIN_HOST || "127.0.0.1");',
            ].join("\n"),
          );
          yield* fs.writeFileString(
            pathApi.join(opsDir, "ct-plugin.json"),
            JSON.stringify({
              id: "ct-ops-demo",
              name: "CT Ops Demo",
              version: "1.0.0",
              apiVersion: 1,
              permissions: ["backend"],
              backend: {
                activation: "lazy",
                command: [process.execPath, "server.mjs"],
                healthcheck: "/api/health",
              },
              capabilities: { ops: { apiVersion: 1 } },
            }),
          );

          const baseLayer = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            FetchHttpClient.layer,
            ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          );
          const serverConfigLayer = ServerConfig.layerTest(process.cwd(), serverBaseDir).pipe(
            Layer.provide(NodeServices.layer),
          );
          const pluginServiceLayer = PluginService.PluginService.layerWithOptions({
            startupTimeoutMs: 5_000,
            pollIntervalMs: 30,
            workspaceSearchRoots: [pathApi.join(temp, "no-auto-scan")],
          }).pipe(Layer.provide(serverConfigLayer), Layer.provide(baseLayer));

          yield* Effect.gen(function* () {
            const pluginService = yield* PluginService.PluginService;
            yield* pluginService.install({ source: "local", path: opsDir });

            expect(yield* pluginService.resolveCapabilityBackend("inbox")).toBeNull();
            const resolvedOps = yield* pluginService.resolveCapabilityBackend("ops");
            expect(resolvedOps).not.toBeNull();
            expect(resolvedOps?.pluginId).toBe("ct-ops-demo");
            expect(resolvedOps?.basePath).toBe("/api/capabilities/ops");
            expect(resolvedOps?.endpoint.port).toBeGreaterThan(0);
          }).pipe(Effect.provide(Layer.mergeAll(baseLayer, serverConfigLayer, pluginServiceLayer)));
        }),
      ).pipe(Effect.provide(testUtilLayer)),
  );

  it.live(
    "exposes /api/plugins/_auth-session settings, toggle, policy lock, and clear routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let state: PluginAuthSessionSettings = {
            enabled: false,
            userEnabled: false,
            policy: "user_controlled",
            hasPersistedSession: false,
            savedAt: null,
          };
          let lockByEnv = false;

          const { handler } = yield* acquireTestWebHandler({
            serverBrowser: {
              getPluginAuthSessionSettings: () => Effect.sync(() => state),
              setPluginAuthSessionPersistence: (enabled) =>
                Effect.try({
                  try: () => {
                    if (lockByEnv && enabled) {
                      throw new AuthSessionPersistencePolicyError({
                        message: "Disabled by policy.",
                      });
                    }
                    state = {
                      ...state,
                      enabled,
                      userEnabled: enabled,
                      hasPersistedSession: enabled,
                      savedAt: enabled ? 1_735_267_200_000 : null,
                    };
                    return state;
                  },
                  catch: (cause) =>
                    isAuthSessionPersistencePolicyError(cause)
                      ? cause
                      : new AuthSessionPersistenceError({ cause }),
                }),
              clearPluginAuthSession: () =>
                Effect.sync(() => {
                  state = { ...state, hasPersistedSession: false, savedAt: null };
                  return state;
                }),
            },
          });

          yield* Effect.promise(async () => {
            const initial = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_auth-session"),
            );
            expect(initial.status).toBe(200);
            expect(await initial.json()).toEqual({
              enabled: false,
              userEnabled: false,
              policy: "user_controlled",
              hasPersistedSession: false,
              savedAt: null,
            });

            const badPost = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_auth-session", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ persistSessionCookies: "yes" }),
              }),
            );
            expect(badPost.status).toBe(400);

            const enabledRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_auth-session", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ persistSessionCookies: true }),
              }),
            );
            expect(enabledRes.status).toBe(200);
            expect(await enabledRes.json()).toMatchObject({
              enabled: true,
              hasPersistedSession: true,
            });

            const clearRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_auth-session/clear", {
                method: "POST",
              }),
            );
            expect(clearRes.status).toBe(200);
            expect(await clearRes.json()).toMatchObject({
              enabled: true,
              hasPersistedSession: false,
              savedAt: null,
            });

            lockByEnv = true;
            const lockedRes = await handler(
              new Request("http://127.0.0.1:3773/api/plugins/_auth-session", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ persistSessionCookies: true }),
              }),
            );
            expect(lockedRes.status).toBe(403);
            expect(await lockedRes.json()).toMatchObject({ code: "policy_locked" });
          });
        }),
      ),
  );
});
