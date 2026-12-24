// oxlint-disable effecttsgo/node-builtin-import -- real-git integration test fixture setup.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { DEFAULT_WORKTREE_COPY_IGNORED_PATHS } from "@t3tools/contracts/settings";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  copyWorktreeIgnoredFiles,
  evaluateWorktreeCopyRules,
  parseWorktreeCopyRule,
  parseWorktreeIncludeContent,
} from "./worktreeIgnoredFiles.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-ignored-files-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initGitRepo(repoDir: string): void {
  runGitSync(repoDir, ["init", "-b", "main"]);
  runGitSync(repoDir, ["config", "user.email", "test@example.com"]);
  runGitSync(repoDir, ["config", "user.name", "Test User"]);
  NodeFS.writeFileSync(
    NodePath.join(repoDir, ".gitignore"),
    [
      "azure.properties",
      "local.properties",
      "android/local.properties",
      ".env",
      ".env.local",
      ".env.*.local",
      "certs/",
      "services/**/local.properties",
      "node_modules/",
      "custom.secret",
    ].join("\n") + "\n",
  );
  NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
  runGitSync(repoDir, ["add", ".gitignore", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
}

function makeTempDir(prefix: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.makeTempDirectoryScoped({ prefix });
  });
}

describe("worktreeIgnoredFiles rule parsing", () => {
  it("parses literals, globs, negations, directory rules, and comments", () => {
    expect(parseWorktreeCopyRule("")).toBeNull();
    expect(parseWorktreeCopyRule("   # comment")).toBeNull();

    const literal = parseWorktreeCopyRule("./azure.properties");
    expect(literal).toMatchObject({
      normalized: "azure.properties",
      negated: false,
      directoryOnly: false,
      hasGlob: false,
      hasDoubleStar: false,
    });

    const dirRule = parseWorktreeCopyRule("/certs/");
    expect(dirRule).toMatchObject({
      normalized: "certs",
      negated: false,
      directoryOnly: true,
      hasGlob: false,
    });

    const negated = parseWorktreeCopyRule("!azure.properties");
    expect(negated).toMatchObject({
      normalized: "azure.properties",
      negated: true,
    });

    const recursive = parseWorktreeCopyRule("services/**/local.properties");
    expect(recursive).toMatchObject({
      normalized: "services/**/local.properties",
      hasGlob: true,
      hasDoubleStar: true,
    });
  });

  it("rejects unsafe traversal, .git, null bytes, and drive-prefixed paths", () => {
    for (const unsafe of [
      "../secret.env",
      "a/../b",
      ".git/config",
      ".GIT/HEAD",
      "sub/.git/hooks",
      "C:\\secrets\\azure.properties",
      "C:/secrets/azure.properties",
      "foo\0bar",
      "/",
      "./",
      "!",
    ]) {
      expect(parseWorktreeCopyRule(unsafe), unsafe).toBeNull();
    }
  });

  it("evaluates ordered rules with globs, directories, and trailing negations", () => {
    const rules = parseWorktreeIncludeContent(`
      # default config
      azure.properties
      .env.*.local
      certs/
      **/local.properties
      !azure.properties
      !certs/private.key
    `);

    expect(evaluateWorktreeCopyRules(rules, "azure.properties")).toBe(false);
    expect(evaluateWorktreeCopyRules(rules, ".env.qa.local")).toBe(true);
    expect(evaluateWorktreeCopyRules(rules, "certs/dev.pem")).toBe(true);
    expect(evaluateWorktreeCopyRules(rules, "certs/sub/ca.pem")).toBe(true);
    expect(evaluateWorktreeCopyRules(rules, "certs/private.key")).toBe(false);
    expect(evaluateWorktreeCopyRules(rules, "local.properties")).toBe(true);
    expect(evaluateWorktreeCopyRules(rules, "apps/android/local.properties")).toBe(true);
  });
});

it.layer(layerTest)("worktreeIgnoredFiles with real Git worktrees", (it) => {
  it.effect(
    "copies gitignored literal, nested, single-segment glob, recursive glob, and directory files while skipping non-ignored and tracked files",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("t3-wt-copy-");
        const repoDir = NodePath.join(root, "repo");
        NodeFS.mkdirSync(repoDir);
        initGitRepo(repoDir);

        // Force-add a tracked file that also matches `.gitignore` — must NOT be overwritten.
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env"), "TRACKED_BASE=1\n");
        runGitSync(repoDir, ["add", "-f", ".env"]);
        runGitSync(repoDir, ["commit", "-m", "track .env"]);
        // Modify tracked `.env` locally in source checkout — worktree must keep HEAD's version.
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env"), "LOCAL_DIRTY_ENV=2\n");

        // Ignored files in source checkout.
        NodeFS.writeFileSync(NodePath.join(repoDir, "azure.properties"), "token=secret-token\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env.qa.local"), "API_ENV=qa\n");
        NodeFS.mkdirSync(NodePath.join(repoDir, "android"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "android", "local.properties"),
          "sdk.dir=/opt/android\n",
        );
        NodeFS.mkdirSync(NodePath.join(repoDir, "certs", "nested"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(repoDir, "certs", "dev.pem"), "CERT_DEV\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "certs", "nested", "ca.pem"), "CERT_CA\n");
        NodeFS.mkdirSync(NodePath.join(repoDir, "services", "api"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "services", "api", "local.properties"),
          "svc=api\n",
        );
        // Ignored file inside pruned `node_modules/` should not be walked by `**`.
        NodeFS.mkdirSync(NodePath.join(repoDir, "node_modules", "pkg"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "node_modules", "pkg", "local.properties"),
          "should-not-copy\n",
        );
        // Untracked NON-ignored file matching a pattern must NOT be copied.
        NodeFS.writeFileSync(NodePath.join(repoDir, "notes.local.txt"), "untracked-not-ignored\n");

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(root, "wt-feature");
        yield* driver.createWorktree(
          {
            cwd: repoDir,
            refName: "main",
            newRefName: "feature/copy-ignored",
            path: worktreePath,
          },
          {
            copyIgnoredFiles: {
              enabled: true,
              paths: [
                ...DEFAULT_WORKTREE_COPY_IGNORED_PATHS,
                "certs/",
                "services/**/local.properties",
                "**/local.properties",
                "notes.local.txt",
              ],
            },
          },
        );

        expect(NodeFS.readFileSync(NodePath.join(worktreePath, "azure.properties"), "utf8")).toBe(
          "token=secret-token\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(worktreePath, ".env.qa.local"), "utf8")).toBe(
          "API_ENV=qa\n",
        );
        expect(
          NodeFS.readFileSync(NodePath.join(worktreePath, "android", "local.properties"), "utf8"),
        ).toBe("sdk.dir=/opt/android\n");
        expect(NodeFS.readFileSync(NodePath.join(worktreePath, "certs", "dev.pem"), "utf8")).toBe(
          "CERT_DEV\n",
        );
        expect(
          NodeFS.readFileSync(NodePath.join(worktreePath, "certs", "nested", "ca.pem"), "utf8"),
        ).toBe("CERT_CA\n");
        expect(
          NodeFS.readFileSync(
            NodePath.join(worktreePath, "services", "api", "local.properties"),
            "utf8",
          ),
        ).toBe("svc=api\n");
        expect(
          NodeFS.existsSync(NodePath.join(worktreePath, "node_modules", "pkg", "local.properties")),
        ).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(worktreePath, "notes.local.txt"))).toBe(false);
        // Tracked `.env` keeps HEAD content, not local dirty edits.
        expect(NodeFS.readFileSync(NodePath.join(worktreePath, ".env"), "utf8")).toBe(
          "TRACKED_BASE=1\n",
        );
      }),
  );

  it.effect("reads repo .worktreeinclude and lets trailing negations override default paths", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir("t3-wt-include-");
      const repoDir = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repoDir);
      initGitRepo(repoDir);

      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".worktreeinclude"),
        ["# repo-specific rules", "custom.secret", "!azure.properties"].join("\n") + "\n",
      );
      runGitSync(repoDir, ["add", ".worktreeinclude"]);
      runGitSync(repoDir, ["commit", "-m", "add .worktreeinclude"]);

      NodeFS.writeFileSync(NodePath.join(repoDir, "azure.properties"), "excluded-by-repo\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "custom.secret"), "repo-custom-value\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, ".env.local"), "kept=true\n");

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = NodePath.join(root, "wt-include");
      yield* driver.createWorktree(
        {
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/include",
          path: worktreePath,
        },
        {
          copyIgnoredFiles: {
            enabled: true,
            paths: DEFAULT_WORKTREE_COPY_IGNORED_PATHS,
          },
        },
      );

      expect(NodeFS.existsSync(NodePath.join(worktreePath, "azure.properties"))).toBe(false);
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, "custom.secret"), "utf8")).toBe(
        "repo-custom-value\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, ".env.local"), "utf8")).toBe(
        "kept=true\n",
      );
    }),
  );

  it.effect("does nothing when disabled", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir("t3-wt-disabled-");
      const repoDir = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repoDir);
      initGitRepo(repoDir);

      NodeFS.writeFileSync(NodePath.join(repoDir, "azure.properties"), "should-not-copy\n");

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = NodePath.join(root, "wt-disabled");
      yield* driver.createWorktree(
        {
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/disabled",
          path: worktreePath,
        },
        {
          copyIgnoredFiles: {
            enabled: false,
            paths: DEFAULT_WORKTREE_COPY_IGNORED_PATHS,
          },
        },
      );

      expect(NodeFS.existsSync(NodePath.join(worktreePath, "azure.properties"))).toBe(false);
    }),
  );

  it.effect(
    "falls back to the main checkout root when creating a worktree from a linked worktree",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("t3-wt-chained-");
        const repoDir = NodePath.join(root, "repo");
        NodeFS.mkdirSync(repoDir);
        initGitRepo(repoDir);

        NodeFS.writeFileSync(NodePath.join(repoDir, "azure.properties"), "from-main\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, ".env.local"), "from-main-env\n");

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const firstWorktree = NodePath.join(root, "wt-1");
        // Create first linked worktree without copying so it lacks `azure.properties`.
        yield* driver.createWorktree({
          cwd: repoDir,
          refName: "main",
          newRefName: "feature/one",
          path: firstWorktree,
        });
        // Put a customized `.env.local` in `firstWorktree`; leave `azure.properties` only in `repoDir`.
        NodeFS.writeFileSync(NodePath.join(firstWorktree, ".env.local"), "from-wt-1\n");

        const secondWorktree = NodePath.join(root, "wt-2");
        yield* driver.createWorktree(
          {
            cwd: firstWorktree,
            refName: "feature/one",
            newRefName: "feature/two",
            path: secondWorktree,
          },
          {
            copyIgnoredFiles: {
              enabled: true,
              paths: ["azure.properties", ".env.local"],
            },
          },
        );

        expect(NodeFS.readFileSync(NodePath.join(secondWorktree, ".env.local"), "utf8")).toBe(
          "from-wt-1\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(secondWorktree, "azure.properties"), "utf8")).toBe(
          "from-main\n",
        );
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "blocks symlinks escaping the source root or target worktree",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempDir("t3-wt-symlink-");
        const outsideSecret = NodePath.join(root, "outside.secret");
        NodeFS.writeFileSync(outsideSecret, "OUTSIDE_SECRET\n");

        const sourceRoot = NodePath.join(root, "source");
        const worktreeRoot = NodePath.join(root, "worktree");
        NodeFS.mkdirSync(NodePath.join(sourceRoot, "nested"), { recursive: true });
        NodeFS.mkdirSync(worktreeRoot, { recursive: true });
        NodeFS.symlinkSync(outsideSecret, NodePath.join(sourceRoot, "azure.properties"));
        NodeFS.writeFileSync(NodePath.join(sourceRoot, "nested", "local.properties"), "nested\n");

        const outsideDir = NodePath.join(root, "outside-dir");
        NodeFS.mkdirSync(outsideDir);
        NodeFS.symlinkSync(outsideDir, NodePath.join(worktreeRoot, "nested"));

        const result = yield* copyWorktreeIgnoredFiles({
          sourceRoots: [sourceRoot],
          worktreePath: worktreeRoot,
          paths: ["azure.properties", "nested/local.properties"],
          checkIgnoredPaths: (paths) => Effect.succeed(new Set(paths)),
        });

        expect(result.copied).toEqual([]);
        expect(NodeFS.existsSync(NodePath.join(worktreeRoot, "azure.properties"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(outsideDir, "local.properties"))).toBe(false);
      }),
  );
});
