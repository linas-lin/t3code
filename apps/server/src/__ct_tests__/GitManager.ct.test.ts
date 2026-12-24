// oxlint-disable effecttsgo/node-builtin-import -- creates real git worktree fixtures on disk for integration tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

function makeTempDir(
  prefix: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function runGit(
  cwd: string,
  args: readonly string[],
  allowNonZeroExit = false,
): Effect.Effect<
  {
    readonly exitCode: GitVcsDriver.ExecuteGitResult["exitCode"];
    readonly stdout: string;
    readonly stderr: string;
  },
  GitCommandError,
  GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* git.execute({
      operation: "GitManager.ct.test.runGit",
      cwd,
      args,
      allowNonZeroExit,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });
}

function initRepo(
  cwd: string,
): Effect.Effect<
  void,
  GitCommandError | PlatformError.PlatformError,
  FileSystem.FileSystem | GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* runGit(cwd, ["init", "--initial-branch=main", "--template="]);
    yield* runGit(cwd, ["config", "user.email", "test@example.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test User"]);
    yield* runGit(cwd, ["config", "core.autocrlf", "false"]);
    yield* fs.writeFileString(NodePath.join(cwd, "README.md"), "hello\n");
    yield* runGit(cwd, ["add", "README.md"]);
    yield* runGit(cwd, ["commit", "-m", "Initial commit"]);
  });
}

function makeManager(input?: { serverSettings?: Parameters<typeof ServerSettings.layerTest>[0] }) {
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-git-manager-ct-test-",
  });
  const layerServerSettings = ServerSettings.ServerSettingsService.layerTest(input?.serverSettings);
  const layerVcsDriver = GitVcsDriver.layer.pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerServerConfig),
  );
  const layerManager = Layer.mergeAll(
    Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.mock(PullRequestService.PullRequestService)({
      pollsChecks: () => false,
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" as const }),
    }),
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.undefined,
    }),
    layerServerSettings,
  ).pipe(
    Layer.provideMerge(layerVcsDriver),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  return Effect.gen(function* () {
    const stores = yield* Layer.build(layerStores);
    const manager = yield* GitManager.make.pipe(
      Effect.provide(layerManager),
      Effect.provideContext(stores),
    );
    return { manager };
  });
}

const layerGitManagerTest = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-manager-ct-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerGitManagerTest)("GitManager (CT)", (it) => {
  it.effect(
    "copies gitignored files via GitManager.createWorktree according to server settings",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("t3code-git-manager-copy-ignored-");
        const repoDir = NodePath.join(root, "repo");
        NodeFS.mkdirSync(repoDir);
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".gitignore"),
          "azure.properties\ncustom.properties\n",
        );
        yield* runGit(repoDir, ["add", ".gitignore"]);
        yield* runGit(repoDir, ["commit", "-m", "Add .gitignore"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "azure.properties"), "default-token=1\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "custom.properties"), "custom-token=2\n");

        const defaultManager = (yield* makeManager()).manager;
        const defaultWt = NodePath.join(root, "wt-default");
        yield* defaultManager.createWorktree({
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/default-copy",
          path: defaultWt,
        });
        expect(NodeFS.readFileSync(NodePath.join(defaultWt, "azure.properties"), "utf8")).toBe(
          "default-token=1\n",
        );
        expect(NodeFS.existsSync(NodePath.join(defaultWt, "custom.properties"))).toBe(false);

        const disabledManager = (yield* makeManager({
          serverSettings: { worktreeCopyIgnoredFiles: false },
        })).manager;
        const disabledWt = NodePath.join(root, "wt-disabled");
        yield* disabledManager.createWorktree({
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/disabled-copy",
          path: disabledWt,
        });
        expect(NodeFS.existsSync(NodePath.join(disabledWt, "azure.properties"))).toBe(false);

        const customManager = (yield* makeManager({
          serverSettings: { worktreeCopyIgnoredPaths: ["custom.properties"] },
        })).manager;
        const customWt = NodePath.join(root, "wt-custom");
        yield* customManager.createWorktree({
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/custom-copy",
          path: customWt,
        });
        expect(NodeFS.existsSync(NodePath.join(customWt, "azure.properties"))).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(customWt, "custom.properties"), "utf8")).toBe(
          "custom-token=2\n",
        );
      }),
  );
});
