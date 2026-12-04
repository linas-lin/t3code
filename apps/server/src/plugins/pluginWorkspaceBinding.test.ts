import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import {
  buildWorkspaceCloneArgs,
  cloneWorkspaceRepository,
  detectWorkspaceCandidates,
  type EffectiveWorkspaceBinding,
  parseGitConfigRemoteUrls,
  readGitRemoteUrls,
  resolveEffectiveWorkspaceBinding,
  resolveWorkspaceBindingScope,
  suggestWorkspaceClone,
} from "./pluginWorkspaceBinding.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

function binding(input: {
  readonly repo?: ReadonlyArray<string>;
  readonly markers?: ReadonlyArray<string>;
  readonly cloneDefaultDir?: string;
}): EffectiveWorkspaceBinding {
  return resolveEffectiveWorkspaceBinding({
    collection: {
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.markers ? { markers: input.markers } : {}),
      ...(input.cloneDefaultDir ? { cloneDefaultDir: input.cloneDefaultDir } : {}),
    },
    fallbackLabel: "Collection",
  })!;
}

const makeCheckout = Effect.fn("test.makeCheckout")(function* (
  dir: string,
  options: {
    readonly remotes?: Readonly<Record<string, string>>;
    readonly markers?: ReadonlyArray<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  if (options.remotes) {
    yield* fs.makeDirectory(pathApi.join(dir, ".git"), { recursive: true });
    const config = Object.entries(options.remotes)
      .map(
        ([name, url]) =>
          `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*`,
      )
      .join("\n");
    yield* fs.writeFileString(
      pathApi.join(dir, ".git", "config"),
      `[core]\n\tbare = false\n${config}\n[branch "main"]\n\tremote = origin\n`,
    );
  }
  for (const marker of options.markers ?? []) {
    yield* fs.makeDirectory(pathApi.join(dir, marker), { recursive: true });
  }
});

describe("resolveWorkspaceBindingScope", () => {
  const collection = { label: "ct-studio", repo: ["ct-studio"], markers: [".agents/skills"] };
  const scopeOf = (
    plugin: Parameters<typeof resolveWorkspaceBindingScope>[0]["plugin"],
    options: { collection?: typeof collection | undefined; key?: string | null } = {},
  ) =>
    resolveWorkspaceBindingScope({
      collection: "collection" in options ? options.collection : collection,
      plugin,
      collectionScopeKey: options.key === undefined ? "repo:abc" : options.key,
      pluginId: "p",
    });

  it("keeps presentation-only plugin overrides in the collection scope", () => {
    const shared = { scope: "collection", scopeKey: "repo:abc" };
    expect(scopeOf(undefined)).toEqual(shared);
    expect(scopeOf({ required: false })).toEqual(shared);
    expect(
      scopeOf({ required: false, label: "x", onboarding: "a.md", cloneDefaultDir: "~/code" }),
    ).toEqual(shared);
  });

  it("gives plugins their own scope when they declare identity or nothing to share", () => {
    const own = { scope: "plugin", scopeKey: "plugin:p" };
    expect(scopeOf({ repo: ["other"] })).toEqual(own);
    expect(scopeOf({ required: false, markers: ["own"] })).toEqual(own);
    expect(scopeOf({ required: false }, { collection: undefined })).toEqual(own);
    expect(scopeOf({ required: false }, { key: null })).toEqual(own);
  });
});

describe("resolveEffectiveWorkspaceBinding", () => {
  it("returns null without any declaration and applies defaults otherwise", () => {
    expect(resolveEffectiveWorkspaceBinding({ fallbackLabel: "X" })).toBeNull();
    expect(
      resolveEffectiveWorkspaceBinding({
        collection: { markers: [".agents/skills"] },
        fallbackRepoUrl: "git@github.com:chancetop/ct-studio.git",
        fallbackLabel: "CT Studio Plugins",
      }),
    ).toEqual({
      required: true,
      label: "ct-studio",
      repos: ["git@github.com:chancetop/ct-studio.git"],
      repoIdentities: [{ host: "github.com", owner: "chancetop", name: "ct-studio" }],
      markers: [".agents/skills"],
      onboarding: null,
      cloneDefaultDir: null,
    });
  });

  it("lets plugin-level fields override collection-level ones", () => {
    const merged = resolveEffectiveWorkspaceBinding({
      collection: { required: true, label: "ct-studio", markers: [".agents/skills"] },
      plugin: { required: false, markers: ["output"] },
      fallbackLabel: "X",
    });
    expect(merged).toMatchObject({ required: false, label: "ct-studio", markers: ["output"] });
    expect(merged?.repos).toEqual([]);
  });

  it("returns null when a plugin explicitly opts out with workspaceBinding: false", () => {
    expect(
      resolveEffectiveWorkspaceBinding({
        collection: { required: true, label: "ct-studio", markers: [".agents/skills"] },
        plugin: false,
        fallbackRepoUrl: "git@github.com:chancetop/ct-studio.git",
        fallbackLabel: "X",
      }),
    ).toBeNull();
  });
});

describe("git remotes", () => {
  it("parses remote urls with origin first", () => {
    expect(
      parseGitConfigRemoteUrls(
        '[core]\n\turl = nope\n[remote "upstream"]\n\turl = https://x/a/b.git\n[remote "origin"]\n  url = "git@h:o/b.git"\n',
      ),
    ).toEqual([
      { name: "origin", url: "git@h:o/b.git" },
      { name: "upstream", url: "https://x/a/b.git" },
    ]);
  });

  it.effect("reads remotes of a linked worktree through its commondir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "ws-worktree-" });
      const main = pathApi.join(temp, "main");
      yield* makeCheckout(main, { remotes: { origin: "git@github.com:o/ct-studio.git" } });
      const worktreeGitDir = pathApi.join(main, ".git", "worktrees", "wt");
      yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
      yield* fs.writeFileString(pathApi.join(worktreeGitDir, "commondir"), "../..\n");
      const worktree = pathApi.join(temp, "wt");
      yield* fs.makeDirectory(worktree);
      yield* fs.writeFileString(pathApi.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);

      expect(yield* readGitRemoteUrls(worktree)).toEqual([
        { name: "origin", url: "git@github.com:o/ct-studio.git" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("detectWorkspaceCandidates", () => {
  it.effect("matches forks by name, ranks exact owner first, validates markers, limits depth", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ws-detect-" }));
      const root = pathApi.join(temp, "projects");
      const markers = [".agents/skills"];
      yield* makeCheckout(pathApi.join(root, "ct-studio"), {
        remotes: { origin: "git@github.com:chancetop/ct-studio.git" },
        markers,
      });
      yield* makeCheckout(pathApi.join(root, "forks", "studio-fork"), {
        remotes: { origin: "git@github-linas:linas-lin/ct-studio.git" },
        markers,
      });
      yield* makeCheckout(pathApi.join(root, "a", "b", "ct-studio"), {
        remotes: { origin: "git@github.com:chancetop/ct-studio.git" },
        markers,
      });
      yield* makeCheckout(pathApi.join(root, "ct-studio-no-markers"), {
        remotes: { origin: "git@github.com:chancetop/ct-studio.git" },
      });
      yield* makeCheckout(pathApi.join(root, "other"), {
        remotes: { origin: "git@github.com:chancetop/t3code.git" },
        markers,
      });
      const elsewhere = pathApi.join(temp, "elsewhere", "studio");
      yield* makeCheckout(elsewhere, {
        remotes: { upstream: "https://github.com/chancetop/ct-studio" },
        markers,
      });

      const result = yield* detectWorkspaceCandidates({
        binding: binding({ repo: ["chancetop/ct-studio"], markers }),
        preferredDirs: [],
        projectDirs: [pathApi.join(elsewhere, ".agents")],
        searchRoots: [root, pathApi.join(temp, "missing-root")],
      });

      expect(result.preferred).toBeNull();
      expect(result.candidates).toEqual([
        {
          root: elsewhere,
          matchedRemote: "https://github.com/chancetop/ct-studio",
          rank: "exact",
          origin: "project",
        },
        {
          root: pathApi.join(root, "ct-studio"),
          matchedRemote: "git@github.com:chancetop/ct-studio.git",
          rank: "exact",
          origin: "scan",
        },
        {
          root: pathApi.join(root, "forks", "studio-fork"),
          matchedRemote: "git@github-linas:linas-lin/ct-studio.git",
          rank: "name",
          origin: "scan",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("prefers a valid install dir and falls back to markers when no repo is declared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ws-pref-" }));
      const install = pathApi.join(temp, "install");
      yield* makeCheckout(install, {
        remotes: { origin: "git@x:me/ct-studio.git" },
        markers: ["repos"],
      });
      yield* makeCheckout(pathApi.join(temp, "scan", "plain"), { markers: ["repos"] });

      const markersOnly = yield* detectWorkspaceCandidates({
        binding: binding({ markers: ["repos"] }),
        preferredDirs: [{ dir: pathApi.join(install, "plugins"), origin: "install" }],
        projectDirs: [],
        searchRoots: [pathApi.join(temp, "scan")],
      });
      expect(markersOnly.preferred?.root).toBe(install);
      expect(markersOnly.candidates.map((candidate) => candidate.root)).toEqual([
        install,
        pathApi.join(temp, "scan", "plain"),
      ]);

      const noCriteria = yield* detectWorkspaceCandidates({
        binding: binding({}),
        preferredDirs: [{ dir: install, origin: "install" }],
        projectDirs: [pathApi.join(temp, "scan", "plain")],
        searchRoots: [pathApi.join(temp, "scan")],
      });
      expect(noCriteria.candidates.map((candidate) => candidate.root)).toEqual([install]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("workspace clone", () => {
  const join = (...segments: ReadonlyArray<string>) => segments.join("/");

  it("suggests the collection source url when it names the declared repo", () => {
    expect(
      suggestWorkspaceClone({
        binding: binding({ repo: ["chancetop/ct-studio"] }),
        collectionSourceUrl: "git@github-linas:linas-lin/ct-studio.git",
        homeDir: "/home/me",
        joinPath: join,
      }),
    ).toEqual({
      url: "git@github-linas:linas-lin/ct-studio.git",
      targetDir: "/home/me/projects/ct-studio",
    });

    expect(
      suggestWorkspaceClone({
        binding: binding({ repo: ["chancetop/ct-studio"], cloneDefaultDir: "/work" }),
        collectionSourceUrl: "https://github.com/chancetop/other-plugins.git",
        homeDir: "/home/me",
        joinPath: join,
      }),
    ).toEqual({ url: "https://github.com/chancetop/ct-studio.git", targetDir: "/work/ct-studio" });

    expect(
      suggestWorkspaceClone({
        binding: binding({ repo: ["ct-studio"] }),
        homeDir: "/h",
        joinPath: join,
      }),
    ).toEqual({ url: null, targetDir: "/h/projects/ct-studio" });
  });

  it("passes the url after '--' so it is never parsed as an option", () => {
    expect(buildWorkspaceCloneArgs("--upload-pack=evil", "/tmp/x")).toEqual([
      "clone",
      "--",
      "--upload-pack=evil",
      "/tmp/x",
    ]);
  });

  it.effect("clones a repository with argument arrays and reports git failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathApi = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "ws-clone-" });
      const source = pathApi.join(temp, "source repo; touch pwned");
      yield* fs.makeDirectory(pathApi.join(source, ".agents", "skills"), { recursive: true });
      yield* fs.writeFileString(pathApi.join(source, ".agents", "skills", "README.md"), "x\n");
      const git = (args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args: ["-C", source, ...args] });
      yield* git(["init", "-q"]);
      yield* git(["add", "."]);
      yield* git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);

      const target = pathApi.join(temp, "dest", "ct-studio");
      yield* fs.makeDirectory(pathApi.dirname(target), { recursive: true });
      yield* cloneWorkspaceRepository({ url: source, targetDir: target });
      expect(yield* fs.exists(pathApi.join(target, ".agents", "skills", "README.md"))).toBe(true);
      expect(yield* fs.exists(pathApi.join(temp, "pwned"))).toBe(false);

      const failure = yield* cloneWorkspaceRepository({
        url: pathApi.join(temp, "does-not-exist"),
        targetDir: pathApi.join(temp, "dest", "nothing"),
      }).pipe(Effect.flip);
      expect(failure.code).toBe("git_error");
      expect(failure.message).toContain("git clone failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
