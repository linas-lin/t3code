import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import {
  type CtPluginWorkspaceBindingDeclaration,
  type GitRepoIdentity,
  matchGitRepoIdentity,
  parseGitRepoIdentifier,
  PluginError,
  type PluginWorkspaceCandidate,
} from "./pluginContract.ts";
import { validateAndNormalizeGitUrl } from "./pluginGitInstaller.ts";

export interface EffectiveWorkspaceBinding {
  readonly required: boolean;
  readonly label: string;
  readonly repos: ReadonlyArray<string>;
  readonly repoIdentities: ReadonlyArray<GitRepoIdentity>;
  readonly markers: ReadonlyArray<string>;
  readonly onboarding: string | null;
  readonly cloneDefaultDir: string | null;
}

/** Plugin-level fields override collection-level ones field by field; `false` opts out completely. */
export function resolveEffectiveWorkspaceBinding(input: {
  readonly collection?: CtPluginWorkspaceBindingDeclaration | undefined;
  readonly plugin?: CtPluginWorkspaceBindingDeclaration | false | undefined;
  readonly fallbackRepoUrl?: string | undefined;
  readonly fallbackLabel: string;
}): EffectiveWorkspaceBinding | null {
  if (input.plugin === false) {
    return null;
  }
  if (input.collection === undefined && input.plugin === undefined) {
    return null;
  }
  const merged: CtPluginWorkspaceBindingDeclaration = { ...input.collection, ...input.plugin };
  const repos =
    merged.repo && merged.repo.length > 0
      ? merged.repo
      : input.fallbackRepoUrl !== undefined
        ? [input.fallbackRepoUrl]
        : [];
  const repoIdentities = repos.flatMap((repo) => {
    const identity = parseGitRepoIdentifier(repo);
    return identity ? [identity] : [];
  });
  return {
    required: merged.required ?? true,
    label: merged.label ?? repoIdentities[0]?.name ?? input.fallbackLabel,
    repos,
    repoIdentities,
    markers: merged.markers ?? [],
    onboarding: merged.onboarding ?? null,
    cloneDefaultDir: merged.cloneDefaultDir ?? null,
  };
}

export interface WorkspaceBindingScope {
  readonly scope: "collection" | "plugin";
  readonly scopeKey: string;
}

/**
 * Only `repo` and `markers` describe a different checkout. A plugin that overrides nothing else
 * (`required`, `label`, `onboarding`, `cloneDefaultDir`) shares the collection's binding.
 */
export function resolveWorkspaceBindingScope(input: {
  readonly collection?: CtPluginWorkspaceBindingDeclaration | undefined;
  readonly plugin?: CtPluginWorkspaceBindingDeclaration | undefined;
  readonly collectionScopeKey: string | null;
  readonly pluginId: string;
}): WorkspaceBindingScope {
  const ownIdentity =
    input.plugin !== undefined &&
    (input.collection === undefined ||
      input.plugin.repo !== undefined ||
      input.plugin.markers !== undefined);
  if (input.collectionScopeKey !== null && !ownIdentity) {
    return { scope: "collection", scopeKey: input.collectionScopeKey };
  }
  return { scope: "plugin", scopeKey: `plugin:${input.pluginId}` };
}

function hasWorkspaceMatchCriteria(binding: EffectiveWorkspaceBinding): boolean {
  return binding.repoIdentities.length > 0 || binding.markers.length > 0;
}

const GIT_REMOTE_SECTION_PATTERN = /^\s*\[\s*remote\s+"([^"]+)"\s*\]\s*$/;
const GIT_SECTION_PATTERN = /^\s*\[/;
const GIT_URL_LINE_PATTERN = /^\s*url\s*=\s*(.+?)\s*$/;

export function parseGitConfigRemoteUrls(
  configText: string,
): ReadonlyArray<{ readonly name: string; readonly url: string }> {
  const remotes: Array<{ name: string; url: string }> = [];
  let currentRemote: string | null = null;
  for (const line of configText.split(/\r?\n/)) {
    const remoteMatch = GIT_REMOTE_SECTION_PATTERN.exec(line);
    if (remoteMatch) {
      currentRemote = remoteMatch[1]!;
      continue;
    }
    if (GIT_SECTION_PATTERN.test(line)) {
      currentRemote = null;
      continue;
    }
    if (currentRemote === null) continue;
    const urlMatch = GIT_URL_LINE_PATTERN.exec(line);
    if (urlMatch) {
      remotes.push({ name: currentRemote, url: urlMatch[1]!.replace(/^"(.*)"$/, "$1") });
    }
  }
  return remotes.toSorted((a, b) => Number(b.name === "origin") - Number(a.name === "origin"));
}

/** Reads `.git/config` directly (also for linked worktrees) so scans never spawn `git`. */
export const readGitRemoteUrls = Effect.fn("plugins.workspace.readGitRemoteUrls")(function* (
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const dotGit = pathApi.join(dir, ".git");
  const info = yield* fs.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
  if (!info) return [];

  let gitDir = dotGit;
  if (info.type === "File") {
    const pointer = yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => ""));
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match) return [];
    gitDir = pathApi.resolve(dir, match[1]!);
    const commonDir = yield* fs
      .readFileString(pathApi.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => null));
    if (commonDir !== null && commonDir.trim().length > 0) {
      gitDir = pathApi.resolve(gitDir, commonDir.trim());
    }
  } else if (info.type !== "Directory") {
    return [];
  }

  const configText = yield* fs
    .readFileString(pathApi.join(gitDir, "config"))
    .pipe(Effect.orElseSucceed(() => ""));
  return parseGitConfigRemoteUrls(configText);
});

const findGitToplevel = Effect.fn("plugins.workspace.findGitToplevel")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  let current = pathApi.resolve(dir);
  for (let depth = 0; depth < 32; depth += 1) {
    const hasGit = yield* fs
      .exists(pathApi.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasGit) return current;
    const parent = pathApi.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
});

export const findMissingWorkspaceMarkers = Effect.fn("plugins.workspace.findMissingMarkers")(
  function* (root: string, markers: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const pathApi = yield* Path.Path;
    const missing: string[] = [];
    for (const marker of markers) {
      const exists = yield* fs
        .exists(pathApi.join(root, marker))
        .pipe(Effect.orElseSucceed(() => false));
      if (!exists) missing.push(marker);
    }
    return missing;
  },
);

/** Best remote URL to show for a manually chosen root: a declared-name match first, then origin. */
export const describeWorkspaceRemote = Effect.fn("plugins.workspace.describeRemote")(function* (
  root: string,
  binding: EffectiveWorkspaceBinding,
) {
  const remotes = yield* readGitRemoteUrls(root);
  let best: { url: string; rank: "exact" | "name" } | null = null;
  for (const remote of remotes) {
    const identity = parseGitRepoIdentifier(remote.url);
    if (!identity) continue;
    const rank = matchGitRepoIdentity(binding.repoIdentities, identity);
    if (rank === "exact") return remote.url;
    if (rank === "name" && best === null) best = { url: remote.url, rank };
  }
  return best?.url ?? remotes[0]?.url ?? null;
});

const evaluateWorkspaceCandidate = Effect.fn("plugins.workspace.evaluateCandidate")(function* (
  dir: string,
  binding: EffectiveWorkspaceBinding,
  origin: PluginWorkspaceCandidate["origin"],
): Effect.fn.Return<PluginWorkspaceCandidate | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => null));
  if (root === null) return null;
  const info = yield* fs.stat(root).pipe(Effect.orElseSucceed(() => null));
  if (!info || info.type !== "Directory") return null;

  const missing = yield* findMissingWorkspaceMarkers(root, binding.markers);
  if (missing.length > 0) return null;

  if (binding.repoIdentities.length > 0) {
    const remotes = yield* readGitRemoteUrls(root);
    let best: { url: string; rank: "exact" | "name" } | null = null;
    for (const remote of remotes) {
      const identity = parseGitRepoIdentifier(remote.url);
      if (!identity) continue;
      const rank = matchGitRepoIdentity(binding.repoIdentities, identity);
      if (rank === "exact") {
        best = { url: remote.url, rank };
        break;
      }
      if (rank === "name" && best === null) best = { url: remote.url, rank };
    }
    if (best === null) return null;
    return { root, matchedRemote: best.url, rank: best.rank, origin };
  }

  if (binding.markers.length === 0 && origin !== "install" && origin !== "binding") {
    return null;
  }
  return { root, matchedRemote: null, rank: "markers", origin };
});

export const DEFAULT_WORKSPACE_SEARCH_DIRS = [
  "projects",
  "code",
  "src",
  "workspace",
  "dev",
  "Developer",
  "github",
] as const;

const SCAN_MAX_DIRECTORIES = 2_000;
const SCAN_SKIPPED_NAMES = new Set(["node_modules", "Library", "Applications"]);

const RANK_ORDER: Record<PluginWorkspaceCandidate["rank"], number> = {
  exact: 0,
  name: 1,
  markers: 2,
};

export interface WorkspaceDetectionInput {
  readonly binding: EffectiveWorkspaceBinding;
  /** Strong hints: the collection's own local checkout, roots bound for sibling scopes. */
  readonly preferredDirs: ReadonlyArray<{
    readonly dir: string;
    readonly origin: "install" | "binding";
  }>;
  /** Working directories of projects already open in CT Code. */
  readonly projectDirs: ReadonlyArray<string>;
  readonly searchRoots: ReadonlyArray<string>;
  readonly maxDepth?: number | undefined;
}

export interface WorkspaceDetectionResult {
  /** A valid install-path candidate: binds without asking. */
  readonly preferred: PluginWorkspaceCandidate | null;
  readonly candidates: ReadonlyArray<PluginWorkspaceCandidate>;
}

/**
 * Bounded detection: preferred dirs, open project cwds, then common code roots to `maxDepth`
 * (default 2). Never scans the whole disk; does not descend into Git checkouts.
 */
export const detectWorkspaceCandidates = Effect.fn("plugins.workspace.detectCandidates")(function* (
  input: WorkspaceDetectionInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const maxDepth = input.maxDepth ?? 2;
  const byRoot = new Map<string, PluginWorkspaceCandidate>();
  let preferred: PluginWorkspaceCandidate | null = null;

  const consider = Effect.fn("plugins.workspace.consider")(function* (
    dir: string,
    origin: PluginWorkspaceCandidate["origin"],
  ) {
    const candidate = yield* evaluateWorkspaceCandidate(dir, input.binding, origin);
    if (candidate === null || byRoot.has(candidate.root)) return candidate;
    byRoot.set(candidate.root, candidate);
    return candidate;
  });

  for (const entry of input.preferredDirs) {
    const dirs = [entry.dir];
    const toplevel = yield* findGitToplevel(entry.dir);
    if (toplevel !== null && toplevel !== entry.dir) dirs.push(toplevel);
    for (const dir of dirs) {
      const candidate = yield* consider(dir, entry.origin);
      if (candidate && entry.origin === "install" && preferred === null) {
        preferred = candidate;
      }
    }
  }

  if (!hasWorkspaceMatchCriteria(input.binding)) {
    return { preferred, candidates: [...byRoot.values()] } satisfies WorkspaceDetectionResult;
  }

  for (const dir of input.projectDirs) {
    yield* consider(dir, "project");
    const toplevel = yield* findGitToplevel(dir);
    if (toplevel !== null && toplevel !== dir) yield* consider(toplevel, "project");
  }

  const requiresGit = input.binding.repoIdentities.length > 0;
  let visited = 0;
  const queue = input.searchRoots.map((dir) => ({ dir, depth: 1 }));
  while (queue.length > 0 && visited < SCAN_MAX_DIRECTORIES) {
    const { dir, depth } = queue.shift()!;
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    for (const name of names.toSorted()) {
      if (name.startsWith(".") || SCAN_SKIPPED_NAMES.has(name)) continue;
      if (visited >= SCAN_MAX_DIRECTORIES) break;
      const child = pathApi.join(dir, name);
      const info = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => null));
      if (!info || info.type !== "Directory") continue;
      visited += 1;
      const isGitCheckout = yield* fs
        .exists(pathApi.join(child, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (isGitCheckout || !requiresGit) {
        yield* consider(child, "scan");
      }
      if (!isGitCheckout && depth < maxDepth) queue.push({ dir: child, depth: depth + 1 });
    }
  }

  const candidates = [...byRoot.values()].toSorted(
    (a, b) => RANK_ORDER[a.rank] - RANK_ORDER[b.rank] || a.root.localeCompare(b.root),
  );
  return { preferred, candidates } satisfies WorkspaceDetectionResult;
});

/** Default URL prefers the collection's own Git source when it names the same repo. */
export function suggestWorkspaceClone(input: {
  readonly binding: EffectiveWorkspaceBinding;
  readonly collectionSourceUrl?: string | undefined;
  readonly homeDir: string;
  readonly joinPath: (...segments: ReadonlyArray<string>) => string;
}): { readonly url: string | null; readonly targetDir: string | null } {
  const first = input.binding.repoIdentities[0];
  let url: string | null = null;
  if (input.collectionSourceUrl !== undefined) {
    const sourceIdentity = parseGitRepoIdentifier(input.collectionSourceUrl);
    if (
      sourceIdentity &&
      (first === undefined || matchGitRepoIdentity(input.binding.repoIdentities, sourceIdentity))
    ) {
      url = input.collectionSourceUrl;
    }
  }
  if (url === null && first !== undefined) {
    const rawFirst = input.binding.repos[0]!;
    if (validateAndNormalizeGitUrl(rawFirst).ok) {
      url = rawFirst;
    } else if (first.owner !== null) {
      url = `https://${first.host ?? "github.com"}/${first.owner}/${first.name}.git`;
    }
  }

  const name = first?.name ?? (url ? parseGitRepoIdentifier(url)?.name : undefined);
  const parent = expandHome(input.binding.cloneDefaultDir ?? "~/projects", input);
  return { url, targetDir: name ? input.joinPath(parent, name) : null };
}

function expandHome(
  raw: string,
  input: { readonly homeDir: string; readonly joinPath: (...s: ReadonlyArray<string>) => string },
): string {
  if (raw === "~") return input.homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\"))
    return input.joinPath(input.homeDir, raw.slice(2));
  return raw;
}

export function expandWorkspaceHomePath(raw: string, homeDir: string, pathApi: Path.Path): string {
  return expandHome(raw.trim(), { homeDir, joinPath: (...segments) => pathApi.join(...segments) });
}

/** Argument vector for `git`; the URL follows `--` so it can never be parsed as an option. */
export function buildWorkspaceCloneArgs(url: string, targetDir: string): ReadonlyArray<string> {
  return ["clone", "--", url, targetDir];
}

const WORKSPACE_CLONE_TIMEOUT = "15 minutes";

export const cloneWorkspaceRepository = Effect.fn("plugins.workspace.clone")(function* (input: {
  readonly url: string;
  readonly targetDir: string;
}) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: "git",
      args: buildWorkspaceCloneArgs(input.url, input.targetDir),
      env: { GIT_TERMINAL_PROMPT: "0" },
      timeout: WORKSPACE_CLONE_TIMEOUT,
      outputMode: "truncate",
      maxOutputBytes: 256 * 1024,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new PluginError({
            code: "git_error",
            message: `Failed to execute git clone: ${cause.message}`,
            status: 500,
          }),
      ),
    );
  if (result.code !== 0) {
    const output = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
    return yield* new PluginError({
      code: "git_error",
      message: `git clone failed: ${output.length > 1200 ? `...${output.slice(-1200)}` : output || "no output"}`,
      status: 500,
    });
  }
});
