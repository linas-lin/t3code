import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- original-fs fallback test deletes temp files via Node fs/promises.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as AcpRegistrySupport from "../server/AcpRegistrySupport.ts";
import { AcpRegistrySettings } from "../settings.ts";

const registryUrl = "https://registry.test/registry.json";
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function makeAgent(
  distribution: AcpRegistrySupport.AcpRegistryAgent["distribution"],
): AcpRegistrySupport.AcpRegistryAgent {
  return {
    id: "example-agent",
    name: "Example Agent",
    version: "1.2.3",
    description: "ACP Registry test agent",
    distribution,
  };
}

function makeRegistry(agent: AcpRegistrySupport.AcpRegistryAgent): string {
  return JSON.stringify({ version: "1.0.0", agents: [agent] });
}

function settings(input: Partial<AcpRegistrySettings> = {}): AcpRegistrySettings {
  return decodeAcpRegistrySettings({
    agentId: "example-agent",
    ...input,
  });
}

function layerResolver(
  execute: Parameters<typeof HttpClient.make>[0],
  environment: NodeJS.ProcessEnv = process.env,
) {
  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    TestProviderHost.layer().pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
    Layer.succeed(HostProcess.LinuxLibc, "gnu"),
    Layer.succeed(HostProcess.Environment, environment),
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute)),
  );
}

const makeFakeNpmToolchain = Effect.fn("AcpRegistrySupport.ct.test.makeFakeNpmToolchain")(
  function* (rootDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const toolchainBin = path.join(rootDirectory, "fake-node", "bin");
    const globalPrefix = path.join(rootDirectory, "tools", "example-agent", "1.2.3", "npm");
    const globalBin = path.join(globalPrefix, "bin");
    const executablePath = path.join(globalBin, "example-agent");
    const npmPath = path.join(toolchainBin, "npm");
    const logPath = path.join(rootDirectory, "npm.log");
    yield* fileSystem.makeDirectory(toolchainBin, { recursive: true });
    yield* fileSystem.makeDirectory(globalPrefix, { recursive: true });
    yield* fileSystem.writeFileString(logPath, "");
    yield* fileSystem.copyFile(
      yield* path.fromFileUrl(
        new URL("../server/testing/AcpRegistrySupport.npm.fixture.sh", import.meta.url),
      ),
      npmPath,
    );
    yield* fileSystem.chmod(npmPath, 0o755);
    // The fake toolchain runs on the real host, not the simulated provider environment.
    const hostEnv = HostProcess.Environment.defaultValue();
    return {
      environment: {
        ...hostEnv,
        PATH: `${toolchainBin}:${hostEnv.PATH ?? ""}`,
        FAKE_NPM_LOG: logPath,
        FAKE_NPM_PREFIX: path.join(rootDirectory, "external-npm-global"),
        FAKE_NPM_MANIFEST: encodeUnknownJson({
          name: "@example/acp",
          version: "1.2.3",
          bin: { "example-agent": "dist/cli.js" },
        }),
      } satisfies NodeJS.ProcessEnv,
      executablePath,
      globalBin,
      logPath,
      npmPath,
    };
  },
);

describe("AcpRegistrySupport (CT)", () => {
  it.effect("falls back to original-fs when removing leftover runtimeTemp directories fails", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* realFs.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-asar-temp-",
      });
      const runtimeTempDir = path.join(cacheDir, "antigravity-tmp", "acp-registry");
      const asarDir = path.join(runtimeTempDir, "run-electron", "resources");
      yield* realFs.makeDirectory(asarDir, { recursive: true });
      yield* realFs.writeFileString(path.join(asarDir, "app.asar"), "fake-asar");

      const fallbackRemoved: Array<{
        readonly target: string;
        readonly options: { readonly recursive: boolean; readonly force: boolean };
      }> = [];
      let resolveFallbackDone!: () => void;
      const fallbackDone = new Promise<void>((resolve) => {
        resolveFallbackDone = resolve;
      });
      const asarBlockedFs: FileSystem.FileSystem = {
        ...realFs,
        remove: (target, options) =>
          target.includes("acp-registry.old-")
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "remove",
                  description: `ENOTDIR: asar blocked ${target}`,
                }),
              )
            : realFs.remove(target, options),
      };

      yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        runtimeTempDir,
        registryUrl,
        loadOriginalFs: () => ({
          promises: {
            rm: async (target, options) => {
              fallbackRemoved.push({ target, options });
              await NodeFSP.rm(target, options);
              resolveFallbackDone();
            },
          },
        }),
      }).pipe(Effect.provideService(FileSystem.FileSystem, asarBlockedFs));

      yield* Effect.promise(() => fallbackDone);

      expect(fallbackRemoved).toHaveLength(1);
      expect(fallbackRemoved[0]?.options).toEqual({ recursive: true, force: true });
      const parentEntries = yield* realFs.readDirectory(path.dirname(runtimeTempDir));
      expect(parentEntries.filter((entry) => entry.startsWith("acp-registry.old-"))).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("unused"))),
        ),
      ),
    ),
  );

  it.effect(
    "prunes older binary version directories after upgrading while preserving reserved versions and lock files",
    () => {
      const makeBinaryAgent = (version: string) => ({
        ...makeAgent({
          binary: {
            "linux-x86_64": {
              archive: `https://registry.test/example-agent-${version}.bin`,
              cmd: "./bin/example-agent",
            },
          },
        }),
        version,
      });
      let agent = makeBinaryAgent("1.0.114");
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-prune-binary-",
        });
        const toolsDir = path.join(cacheDir, "tools");
        const agentRoot = path.join(toolsDir, agent.id);
        yield* fileSystem.makeDirectory(path.join(agentRoot, "1.0.113", "linux-x86_64"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(agentRoot, ".tmp-staging"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(agentRoot, "install.lock"), "");

        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir,
          registryUrl,
        });

        // Prepare 1.0.114 -> prunes 1.0.113 and reserves 1.0.114.
        yield* resolver.prepare({ agentId: agent.id });
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.114"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.113"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(agentRoot, ".tmp-staging"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "install.lock"))).toBe(true);

        // Upgrade to 1.0.116 while 1.0.114 is still reserved -> keeps reserved 1.0.114.
        agent = makeBinaryAgent("1.0.116");
        yield* resolver.refreshIndex();
        yield* resolver.resolve(settings(), "/workspace", {});
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.116"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.114"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, ".tmp-staging"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "install.lock"))).toBe(true);

        // Once reservation is consumed/expired, upgrading to 1.0.117 prunes both 1.0.114 and 1.0.116.
        agent = makeBinaryAgent("1.0.117");
        yield* resolver.refreshIndex();
        yield* resolver.resolve(settings(), "/workspace", {});
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.117"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.116"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(agentRoot, "1.0.114"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(agentRoot, ".tmp-staging"))).toBe(true);
        expect(yield* fileSystem.exists(path.join(agentRoot, "install.lock"))).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  request.url === registryUrl
                    ? makeRegistry(agent)
                    : `#!/bin/sh\necho ${agent.version}\n`,
                ),
              ),
            ),
          ),
        ),
      );
    },
  );

  it.effect("prunes older package version directories after upgrading an npx agent", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-prune-npx-",
      });
      const toolsDir = path.join(cacheDir, "tools");
      const agentRoot = path.join(toolsDir, agent.id);
      yield* fileSystem.makeDirectory(path.join(agentRoot, "1.2.2", "npm", "bin"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(agentRoot, "1.2.2", "npm", "bin", "example-agent"),
        "#!/bin/sh\n",
      );
      yield* fileSystem.makeDirectory(path.join(agentRoot, ".tmp-npm"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(agentRoot, "install.lock"), "");

      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, toolchain.environment));

      yield* resolver.resolve(settings(), "/workspace", toolchain.environment);
      expect(yield* fileSystem.exists(path.join(agentRoot, "1.2.3"))).toBe(true);
      expect(yield* fileSystem.exists(path.join(agentRoot, "1.2.2"))).toBe(false);
      expect(yield* fileSystem.exists(path.join(agentRoot, ".tmp-npm"))).toBe(true);
      expect(yield* fileSystem.exists(path.join(agentRoot, "install.lock"))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });
});
