import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  createBuildConfig,
  packWindowsServerAsar,
  resolveBuildOptions,
  resolveDesktopBuildIconAssets,
  resolveDesktopWebAssetBrand,
  validateWindowsPackagedPayload,
  WINDOWS_SERVER_ASAR_RESOURCE,
} from "../build-desktop-artifact.ts";

const WINDOWS_PAYLOAD_FIXTURE_VERSION = "1.2.3";

const makeWindowsPayloadFixture = Effect.fn("ct.test.makeWindowsPayloadFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({
    prefix: "t3-windows-payload-ct-test-",
  });
  const sourceDir = path.join(tempDir, "server-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
  yield* fs.writeFileString(serverEntryPath, "console.log('server');\n");
  yield* fs.writeFileString(nativePath, "MZ native-binary");

  const generatedAsarPath = path.join(tempDir, WINDOWS_SERVER_ASAR_RESOURCE);
  yield* packWindowsServerAsar({ sourceDir, asarPath: generatedAsarPath, arch: "x64" });

  const stageDistDir = path.join(tempDir, "dist");
  const packagedAppDir = path.join(stageDistDir, "win-unpacked");
  const resourcesDir = path.join(packagedAppDir, "resources");
  yield* fs.makeDirectory(path.join(resourcesDir, "resource-monitor"), { recursive: true });
  yield* fs.copyFile(generatedAsarPath, path.join(resourcesDir, WINDOWS_SERVER_ASAR_RESOURCE));
  yield* fs.copy(
    `${generatedAsarPath}.unpacked`,
    path.join(resourcesDir, `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked`),
  );
  yield* fs.writeFileString(
    path.join(resourcesDir, "resource-monitor/t3-resource-monitor.exe"),
    "monitor",
  );
  const appExecutableName = "t3code.exe";
  yield* fs.writeFileString(path.join(packagedAppDir, appExecutableName), "electron");
  yield* fs.writeFileString(path.join(packagedAppDir, "chrome_crashpad_handler.exe"), "crashpad");

  return {
    stageDistDir,
    packagedAppDir,
    appExecutableName,
  } as const;
});

it.layer(NodeServices.layer)("build-desktop-artifact (CT)", (it) => {
  it.effect(
    "excludes generated resources/server-compile-cache files from the Windows file-count budget",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fixture = yield* makeWindowsPayloadFixture();
          const cacheDir = path.join(fixture.packagedAppDir, "resources", "server-compile-cache");
          yield* fs.makeDirectory(cacheDir, { recursive: true });
          for (let i = 0; i < 30; i += 1) {
            yield* fs.writeFileString(path.join(cacheDir, `chunk-${String(i)}`), "cached");
          }
          const result = yield* validateWindowsPackagedPayload({
            stageDistDir: fixture.stageDistDir,
            appExecutableName: fixture.appExecutableName,
            targetArch: "x64",
            appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
            fileLimit: 10,
          });
          assert.isAtMost(result.fileCount, 10);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("defaults build variant to standard when omitted", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        variant: Option.none(),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
        wslRuntime: Option.none(),
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));

      assert.equal(resolved.variant, "standard");
    }),
  );

  it.effect("isolates bundle identity, scheme, and update feed for the ct variant", () =>
    Effect.gen(function* () {
      const macConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.11",
        false,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        [],
        "ct",
      );
      assert.equal(macConfig.appId, "com.ct.code");
      assert.equal(macConfig.productName, "CT Code");
      assert.equal(macConfig.artifactName, "CT-Code-${version}-${arch}.${ext}");
      assert.isNull(macConfig.publish);
      assert.deepStrictEqual((macConfig.mac as { protocols: unknown }).protocols, [
        { name: "CT Code", schemes: ["t3code-dev"] },
      ]);
      assert.equal((macConfig.dmg as { title: string }).title, "CT Code 0.1.11 Installer");
      assert.equal(
        (macConfig.dmg as { background: string }).background,
        "dmg/dmg-background-ct.png",
      );
      assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.1.11", "ct"), {
        macIconPng: "assets/ct/ct-macos-1024.png",
        linuxIconPng: "assets/ct/ct-universal-1024.png",
        windowsIconIco: "assets/ct/ct-windows.ico",
      });
      assert.equal(resolveDesktopWebAssetBrand("0.1.11", "ct"), "ct");

      const linuxConfig = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.1.11",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        [],
        "ct",
      );
      assert.equal(linuxConfig.appId, "com.ct.code");
      assert.isNull(linuxConfig.publish);
      assert.nestedPropertyVal(linuxConfig, "linux.executableName", "ct-code");
      assert.nestedPropertyVal(linuxConfig, "linux.desktop.entry.StartupWMClass", "com.ct.Code");
      assert.deepStrictEqual((linuxConfig.linux as { protocols: unknown }).protocols, [
        { name: "CT Code", schemes: ["t3code-dev"] },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );
});
