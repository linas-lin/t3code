#!/usr/bin/env node
/**
 * Stage CT Code headless server runtime (`dist/` + pruned hoisted `node_modules/`)
 * for Linux container images, reusing the repository's canonical external dependency
 * whitelist, patches, overrides, and CT brand icon assets.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import rootPackageJson from "../package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import {
  assertStagedPathWithinStageDir,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  pruneCursorSdkBuilds,
  pruneOnnxBindings,
  resolveFffNativeDependencies,
  STAGE_INSTALL_ARGS,
} from "./build-desktop-artifact.ts";
import { resolveWebIconOverrides } from "./lib/brand-assets.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

class DockerStageError extends Schema.TaggedError<DockerStageError>()("DockerStageError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const WebManifestBrand = Schema.Struct({
  name: Schema.optional(Schema.String),
  short_name: Schema.optional(Schema.String),
});
const decodeWebManifestBrand = Schema.decodeEffect(Schema.fromJsonString(WebManifestBrand));
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const StageWorkspaceConfig = Schema.Struct({
  enableGlobalVirtualStore: Schema.optional(Schema.Boolean),
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const runCommand = Effect.fn("dockerStage.runCommand")(function* (
  command: ChildProcess.StandardCommand,
  label: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new DockerStageError({
      detail: `${label} failed with exit code ${exitCode}`,
    });
  }
});

const removeNestedBinDirectories = Effect.fn("dockerStage.removeNestedBinDirectories")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
): Effect.fn.Return<void, PlatformError.PlatformError> {
  const entries = yield* fs.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []));
  for (const { name: entry, type } of entries) {
    const child = path.join(root, entry);
    if (entry === ".bin") {
      yield* fs.remove(child, { recursive: true, force: true });
      continue;
    }
    const kind =
      type === "Unknown"
        ? yield* fs.lstat(child).pipe(
            Effect.map((info) => info.type),
            Effect.orElseSucceed(() => undefined),
          )
        : type;
    if (kind === "Directory") {
      yield* removeNestedBinDirectories(fs, path, child);
    }
  }
});

const normalizeArch = (rawArch: string): Effect.Effect<"arm64" | "x64", DockerStageError> => {
  if (rawArch === "arm64" || rawArch === "aarch64") return Effect.succeed("arm64");
  if (rawArch === "amd64" || rawArch === "x64" || rawArch === "x86_64")
    return Effect.succeed("x64");
  return Effect.fail(
    new DockerStageError({ detail: `Unsupported target architecture: ${rawArch}` }),
  );
};

const stageCmd = Command.make(
  "stage-runtime",
  {
    out: Flag.String("out").pipe(Flag.withDescription("Target staging directory (e.g. /stage)")),
    arch: Flag.String("arch").pipe(
      Flag.optional,
      Flag.withDescription("Target Linux architecture (arm64 / amd64 / x64)"),
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* RepoRoot;
      const hostArch = yield* HostProcess.Architecture;
      const arch = yield* normalizeArch(Option.getOrElse(config.arch, () => hostArch));
      const outDir = path.resolve(config.out);
      const resolvedRepoRoot = path.resolve(repoRoot);
      if (outDir === path.parse(outDir).root || outDir === resolvedRepoRoot) {
        return yield* new DockerStageError({
          detail: `Refusing to clear unsafe staging directory: ${outDir}`,
        });
      }
      const serverDistSrc = path.join(repoRoot, "apps/server/dist");

      if (!(yield* fs.exists(path.join(serverDistSrc, "bin.mjs")))) {
        return yield* new DockerStageError({
          detail: `Missing ${serverDistSrc}/bin.mjs. Build @t3tools/web and server first.`,
        });
      }

      yield* fs.remove(outDir, { recursive: true, force: true });
      yield* fs.makeDirectory(outDir, { recursive: true });

      const distDest = path.join(outDir, "dist");
      yield* fs.copy(serverDistSrc, distDest);

      // Strip sourcemaps from container runtime image to save disk space.
      const distEntries = yield* fs.readDirectory(distDest, { recursive: true });
      for (const entry of distEntries) {
        if (entry.endsWith(".map")) {
          yield* fs.remove(path.join(distDest, entry), { force: true });
        }
      }

      // Verify CT Code web branding and apply CT brand web icons to dist/client.
      const clientDir = path.join(distDest, "client");
      const clientIndexHtmlPath = path.join(clientDir, "index.html");
      if (!(yield* fs.exists(clientIndexHtmlPath))) {
        return yield* new DockerStageError({
          detail:
            "Missing staged dist/client/index.html. Build @t3tools/web with VITE_APP_BRAND=ct before running server build.",
        });
      }

      const indexHtml = yield* fs.readFileString(clientIndexHtmlPath);
      if (!/<title>\s*CT Code\s*<\/title>/.test(indexHtml)) {
        return yield* new DockerStageError({
          detail:
            "Staged dist/client/index.html does not carry CT Code branding. Build @t3tools/web with VITE_APP_BRAND=ct before running server build.",
        });
      }

      const clientManifestPath = path.join(clientDir, "manifest.webmanifest");
      if (yield* fs.exists(clientManifestPath)) {
        const manifestRaw = yield* fs.readFileString(clientManifestPath);
        const manifest = yield* decodeWebManifestBrand(manifestRaw).pipe(
          Effect.mapError(
            (cause) =>
              new DockerStageError({
                detail: `Invalid staged dist/client/manifest.webmanifest: ${String(cause)}`,
              }),
          ),
        );
        if (manifest.name !== "CT Code" || manifest.short_name !== "CT Code") {
          return yield* new DockerStageError({
            detail:
              "Staged dist/client/manifest.webmanifest does not carry CT Code branding. Build @t3tools/web with VITE_APP_BRAND=ct before running server build.",
          });
        }
      }

      for (const override of resolveWebIconOverrides("ct", "dist/client")) {
        const src = path.join(repoRoot, override.sourceRelativePath);
        const dst = path.join(outDir, override.targetRelativePath);
        if (yield* fs.exists(src)) {
          yield* fs.copyFile(src, dst);
        }
      }
      yield* Effect.log("[docker-stage] Applied CT brand web icons to dist/client");

      // Install hoisted runtime-external dependencies for Linux + target arch.
      const workspace = yield* decodeWorkspaceConfig(
        yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml")),
      );
      const catalog = workspace.catalog ?? {};
      const serverDependencies = resolveCatalogDependencies(
        serverPackageJson.dependencies,
        catalog,
        "apps/server",
      );
      const fffNodeVersion = serverDependencies["@ff-labs/fff-node"];
      if (fffNodeVersion === undefined) {
        return yield* new DockerStageError({
          detail: "Missing @ff-labs/fff-node in apps/server/package.json dependencies",
        });
      }
      const dependencies = {
        ...selectCliRuntimeExternalDependencies(serverDependencies),
        ...resolveFffNativeDependencies("linux", arch, fffNodeVersion),
      };
      const patchedDependencies = createStagePatchedDependencies(
        workspace.patchedDependencies ?? {},
        dependencies,
      );

      yield* fs.writeFileString(
        path.join(outDir, "package.json"),
        `${yield* encodeJsonString({
          name: "ct-code-runtime",
          version: serverPackageJson.version,
          private: true,
          type: "module",
          packageManager: rootPackageJson.packageManager,
          dependencies,
        })}\n`,
      );
      yield* fs.writeFileString(
        path.join(outDir, "pnpm-workspace.yaml"),
        yield* encodeStageWorkspaceConfig({
          ...createStageWorkspaceConfig({
            platform: "linux",
            arch,
            ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
            patchedDependencies,
            overrides: resolveCatalogDependencies(
              workspace.overrides ?? {},
              catalog,
              "apps/server",
            ),
          }),
          nodeLinker: "hoisted",
        }),
      );
      if (Object.keys(patchedDependencies).length > 0) {
        yield* fs.copy(path.join(repoRoot, "patches"), path.join(outDir, "patches"));
      }

      yield* Effect.log(`[docker-stage] Installing hoisted runtime externals (linux-${arch})...`);
      yield* runCommand(
        ChildProcess.make("pnpm", [...STAGE_INSTALL_ARGS, "--config.engine-strict=false"], {
          cwd: outDir,
          stdout: "inherit",
          stderr: "inherit",
          shell: false,
        }),
        "pnpm install --prod (docker stage runtime externals)",
      );

      yield* pruneOnnxBindings(outDir, "linux", arch);
      yield* pruneCursorSdkBuilds(outDir);

      const platformKey = `linux-${arch}`;
      const prebuildsDir = path.join(outDir, "node_modules/node-pty/prebuilds");
      const foreignPrebuilds = (yield* fs
        .readDirectory(prebuildsDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
        (entry) => entry !== platformKey,
      );
      if (foreignPrebuilds.length > 0) {
        yield* assertStagedPathWithinStageDir(outDir, prebuildsDir, "prune node-pty prebuilds");
      }

      for (const entry of [
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
        "patches",
        "node_modules/.pnpm",
        "node_modules/.modules.yaml",
        "node_modules/.pnpm-workspace-state-v1.json",
        "node_modules/.bin",
        ...foreignPrebuilds.map((entry) => `node_modules/node-pty/prebuilds/${entry}`),
      ]) {
        yield* fs.remove(path.join(outDir, entry), { recursive: true, force: true });
      }
      yield* removeNestedBinDirectories(fs, path, path.join(outDir, "node_modules"));

      // Keep minimal package.json with `"type": "module"` for ESM resolution.
      yield* fs.writeFileString(
        path.join(outDir, "package.json"),
        `${yield* encodeJsonString({
          name: "ct-code-runtime",
          version: serverPackageJson.version,
          private: true,
          type: "module",
        })}\n`,
      );

      yield* Effect.log(`[docker-stage] Staged CT Code runtime in ${outDir} (linux-${arch})`);
    }),
);

if (import.meta.main) {
  Command.run(stageCmd, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
