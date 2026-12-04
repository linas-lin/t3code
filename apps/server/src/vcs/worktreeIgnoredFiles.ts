import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const WORKTREE_INCLUDE_FILENAME = ".worktreeinclude";
const MAX_WORKTREE_INCLUDE_BYTES = 64 * 1024;
const MAX_COPIED_FILES = 500;
const MAX_CHECK_IGNORE_CANDIDATES = 1_000;
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_COPIED_BYTES = 50 * 1024 * 1024;
const MAX_WALK_DEPTH = 10;
const MAX_SCANNED_ENTRIES = 20_000;

const PRUNED_RECURSIVE_DIRS = new Set([
  ".git",
  "node_modules",
  ".gradle",
  "build",
  "dist",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
  "Pods",
  "DerivedData",
  ".venv",
  "venv",
  "__pycache__",
]);

const GLOB_CHAR_PATTERN = /[*?[]/;
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

export interface WorktreeCopyIgnoredFilesOptions {
  readonly enabled: boolean;
  readonly paths: ReadonlyArray<string>;
}

export interface ParsedWorktreeCopyRule {
  readonly raw: string;
  readonly normalized: string;
  readonly segments: ReadonlyArray<string>;
  readonly segmentMatchers: ReadonlyArray<RegExp | null>;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly hasGlob: boolean;
  readonly hasDoubleStar: boolean;
}

export interface CopyWorktreeIgnoredFilesInput {
  readonly sourceRoots: ReadonlyArray<string>;
  readonly worktreePath: string;
  readonly paths: ReadonlyArray<string>;
  /**
   * Runs `git check-ignore -z --stdin` inside `worktreePath` and returns matched POSIX relative
   * paths, or `null` if verification failed and copying should be skipped.
   */
  readonly checkIgnoredPaths: (
    candidatePaths: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlySet<string> | null>;
}

export interface CopyWorktreeIgnoredFilesResult {
  readonly copied: ReadonlyArray<string>;
  readonly skipped: number;
}

interface CandidateFile {
  readonly relativePath: string;
  readonly sourceRoot: string;
}

function compileSegmentGlob(segment: string): RegExp {
  let pattern = "^";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "*") {
      pattern += "[^/]*";
      continue;
    }
    if (ch === "?") {
      pattern += "[^/]";
      continue;
    }
    if (ch === "[") {
      const closeIndex = segment.indexOf("]", i + 1);
      if (closeIndex > i + 1) {
        let body = segment.slice(i + 1, closeIndex);
        if (body.startsWith("!")) {
          body = `^${body.slice(1)}`;
        }
        // Escape backslashes inside character class to avoid invalid regexes.
        pattern += `[${body.replaceAll("\\", "\\\\")}]`;
        i = closeIndex;
        continue;
      }
      pattern += "\\[";
      continue;
    }
    if ("^$.|+(){}\\".includes(ch)) {
      pattern += `\\${ch}`;
      continue;
    }
    pattern += ch;
  }
  pattern += "$";
  return new RegExp(pattern);
}

export function parseWorktreeCopyRule(rawLine: string): ParsedWorktreeCopyRule | null {
  let trimmed = rawLine.replace(/\r$/, "").trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return null;
  }

  let negated = false;
  if (trimmed.startsWith("!")) {
    negated = true;
    trimmed = trimmed.slice(1).trim();
  }
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }

  let normalized = trimmed.replaceAll("\\", "/");
  if (WINDOWS_DRIVE_PREFIX.test(normalized)) {
    return null;
  }

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }

  let directoryOnly = false;
  while (normalized.endsWith("/")) {
    directoryOnly = true;
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length === 0) {
    return null;
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git"
    ) {
      return null;
    }
  }

  const hasDoubleStar = segments.includes("**");
  const hasGlob = hasDoubleStar || segments.some((segment) => GLOB_CHAR_PATTERN.test(segment));
  const segmentMatchers = segments.map((segment) =>
    segment === "**" ? null : GLOB_CHAR_PATTERN.test(segment) ? compileSegmentGlob(segment) : null,
  );

  return {
    raw: rawLine,
    normalized,
    segments,
    segmentMatchers,
    negated,
    directoryOnly,
    hasGlob,
    hasDoubleStar,
  };
}

function matchSegments(
  rule: ParsedWorktreeCopyRule,
  pathSegments: ReadonlyArray<string>,
  pathLength: number,
): boolean {
  const ruleLength = rule.segments.length;
  // DP over (ruleIndex, pathIndex) avoids backtracking on repeated `**`.
  let prev = new Array<boolean>(pathLength + 1).fill(false);
  prev[0] = true;

  for (let r = 1; r <= ruleLength; r += 1) {
    const seg = rule.segments[r - 1]!;
    const matcher = rule.segmentMatchers[r - 1]!;
    const curr = new Array<boolean>(pathLength + 1).fill(false);

    if (seg === "**") {
      curr[0] = prev[0]!;
      for (let p = 1; p <= pathLength; p += 1) {
        curr[p] = prev[p]! || curr[p - 1]!;
      }
    } else {
      for (let p = 1; p <= pathLength; p += 1) {
        if (!prev[p - 1]) continue;
        const candidate = pathSegments[p - 1]!;
        curr[p] = matcher !== null ? matcher.test(candidate) : candidate === seg;
      }
    }
    prev = curr;
  }

  return prev[pathLength] === true;
}

function matchesWorktreeCopyRule(
  rule: ParsedWorktreeCopyRule,
  relativePath: string,
  isDirectory = false,
): boolean {
  const pathSegments = relativePath.split("/");
  if (pathSegments.length === 0) return false;

  if (!rule.directoryOnly || isDirectory) {
    if (matchSegments(rule, pathSegments, pathSegments.length)) {
      return true;
    }
  }

  // A rule matching an ancestor directory matches every file/subdirectory beneath it.
  for (let prefixLength = 1; prefixLength < pathSegments.length; prefixLength += 1) {
    if (matchSegments(rule, pathSegments, prefixLength)) {
      return true;
    }
  }

  return false;
}

export function evaluateWorktreeCopyRules(
  rules: ReadonlyArray<ParsedWorktreeCopyRule>,
  relativePath: string,
): boolean {
  let matched = false;
  for (const rule of rules) {
    if (matchesWorktreeCopyRule(rule, relativePath, false)) {
      matched = !rule.negated;
    }
  }
  return matched;
}

export function parseWorktreeIncludeContent(
  content: string,
): ReadonlyArray<ParsedWorktreeCopyRule> {
  const rules: ParsedWorktreeCopyRule[] = [];
  for (const line of content.split("\n")) {
    const parsed = parseWorktreeCopyRule(line);
    if (parsed !== null) {
      rules.push(parsed);
    }
  }
  return rules;
}

function isPathInsideOrEqual(path: Path.Path, root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isPathStrictlyInside(path: Path.Path, root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const readOptionalWorktreeInclude = Effect.fn("readOptionalWorktreeInclude")(function* (
  candidateRoots: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const root of candidateRoots) {
    const includePath = path.join(root, WORKTREE_INCLUDE_FILENAME);
    const stat = yield* fileSystem.lstat(includePath).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "File" || Number(stat.size) > MAX_WORKTREE_INCLUDE_BYTES) {
      continue;
    }
    const content = yield* fileSystem
      .readFileString(includePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (content !== null) {
      return parseWorktreeIncludeContent(content);
    }
  }

  return [] as ReadonlyArray<ParsedWorktreeCopyRule>;
});

interface ScanBudget {
  scannedEntries: number;
  readonly candidates: Map<string, CandidateFile>;
}

const addCandidateFile = (budget: ScanBudget, relativePath: string, sourceRoot: string): void => {
  if (budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES) {
    return;
  }
  if (!budget.candidates.has(relativePath)) {
    budget.candidates.set(relativePath, { relativePath, sourceRoot });
  }
};

// Recursive helpers run inside the traced copyWorktreeIgnoredFiles span.
const expandDirectoryFiles: (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sourceRoot: string,
  dirAbsolutePath: string,
  dirRelativeSegments: ReadonlyArray<string>,
  depth: number,
  budget: ScanBudget,
) => Effect.Effect<void> = Effect.fnUntraced(
  function* (fileSystem, path, sourceRoot, dirAbsolutePath, dirRelativeSegments, depth, budget) {
    if (
      depth > MAX_WALK_DEPTH ||
      budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
      budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
    ) {
      return;
    }
    const entries = yield* fileSystem
      .readDirectory(dirAbsolutePath)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    entries.sort();

    for (const entry of entries) {
      if (
        budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
        budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
      ) {
        return;
      }
      if (entry.toLowerCase() === ".git") {
        continue;
      }
      budget.scannedEntries += 1;

      const entryPath = path.join(dirAbsolutePath, entry);
      const entryStat = yield* fileSystem.lstat(entryPath).pipe(Effect.orElseSucceed(() => null));
      if (entryStat === null) {
        continue;
      }

      const nextSegments = [...dirRelativeSegments, entry];
      if (entryStat.type === "Directory") {
        yield* expandDirectoryFiles(
          fileSystem,
          path,
          sourceRoot,
          entryPath,
          nextSegments,
          depth + 1,
          budget,
        );
      } else if (entryStat.type === "File" || entryStat.type === "SymbolicLink") {
        addCandidateFile(budget, nextSegments.join("/"), sourceRoot);
      }
    }
  },
);

const discoverLiteralRule = Effect.fn("discoverLiteralRule")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sourceRoot: string,
  rule: ParsedWorktreeCopyRule,
  budget: ScanBudget,
) {
  const targetPath = path.join(sourceRoot, ...rule.segments);
  const stat = yield* fileSystem.lstat(targetPath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null) {
    return;
  }

  if (stat.type === "Directory") {
    yield* expandDirectoryFiles(fileSystem, path, sourceRoot, targetPath, rule.segments, 0, budget);
    return;
  }
  if (!rule.directoryOnly && (stat.type === "File" || stat.type === "SymbolicLink")) {
    addCandidateFile(budget, rule.segments.join("/"), sourceRoot);
  }
});

const discoverSegmentGlobRule: (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sourceRoot: string,
  rule: ParsedWorktreeCopyRule,
  segmentIndex: number,
  currentDir: string,
  currentRelSegments: ReadonlyArray<string>,
  budget: ScanBudget,
) => Effect.Effect<void> = Effect.fnUntraced(
  function* (
    fileSystem,
    path,
    sourceRoot,
    rule,
    segmentIndex,
    currentDir,
    currentRelSegments,
    budget,
  ) {
    if (
      budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
      budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
    ) {
      return;
    }

    const segment = rule.segments[segmentIndex]!;
    const matcher = rule.segmentMatchers[segmentIndex]!;
    const isLast = segmentIndex === rule.segments.length - 1;

    let matchingNames: ReadonlyArray<string>;
    if (matcher === null) {
      matchingNames = [segment];
    } else {
      const entries = yield* fileSystem
        .readDirectory(currentDir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      entries.sort();
      const matched: string[] = [];
      for (const entry of entries) {
        budget.scannedEntries += 1;
        if (entry.toLowerCase() === ".git") continue;
        if (matcher.test(entry)) {
          matched.push(entry);
        }
        if (budget.scannedEntries >= MAX_SCANNED_ENTRIES) break;
      }
      matchingNames = matched;
    }

    for (const name of matchingNames) {
      if (
        budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
        budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
      ) {
        return;
      }
      const nextPath = path.join(currentDir, name);
      const stat = yield* fileSystem.lstat(nextPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null) continue;

      const nextRelSegments = [...currentRelSegments, name];
      if (!isLast) {
        if (stat.type === "Directory") {
          yield* discoverSegmentGlobRule(
            fileSystem,
            path,
            sourceRoot,
            rule,
            segmentIndex + 1,
            nextPath,
            nextRelSegments,
            budget,
          );
        }
        continue;
      }

      if (stat.type === "Directory") {
        yield* expandDirectoryFiles(
          fileSystem,
          path,
          sourceRoot,
          nextPath,
          nextRelSegments,
          0,
          budget,
        );
      } else if (!rule.directoryOnly && (stat.type === "File" || stat.type === "SymbolicLink")) {
        addCandidateFile(budget, nextRelSegments.join("/"), sourceRoot);
      }
    }
  },
);

const walkForRecursiveRules: (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sourceRoot: string,
  rules: ReadonlyArray<ParsedWorktreeCopyRule>,
  dirAbsolutePath: string,
  dirRelSegments: ReadonlyArray<string>,
  depth: number,
  budget: ScanBudget,
) => Effect.Effect<void> = Effect.fnUntraced(
  function* (fileSystem, path, sourceRoot, rules, dirAbsolutePath, dirRelSegments, depth, budget) {
    if (
      depth > MAX_WALK_DEPTH ||
      budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
      budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
    ) {
      return;
    }
    const entries = yield* fileSystem
      .readDirectory(dirAbsolutePath)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    entries.sort();

    for (const entry of entries) {
      if (
        budget.scannedEntries >= MAX_SCANNED_ENTRIES ||
        budget.candidates.size >= MAX_CHECK_IGNORE_CANDIDATES
      ) {
        return;
      }
      if (entry.toLowerCase() === ".git") {
        continue;
      }
      budget.scannedEntries += 1;

      const entryPath = path.join(dirAbsolutePath, entry);
      const stat = yield* fileSystem.lstat(entryPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null) {
        continue;
      }

      const nextSegments = [...dirRelSegments, entry];
      const relPath = nextSegments.join("/");

      if (stat.type === "Directory") {
        if (PRUNED_RECURSIVE_DIRS.has(entry)) {
          continue;
        }
        yield* walkForRecursiveRules(
          fileSystem,
          path,
          sourceRoot,
          rules,
          entryPath,
          nextSegments,
          depth + 1,
          budget,
        );
      } else if (stat.type === "File" || stat.type === "SymbolicLink") {
        if (rules.some((rule) => matchesWorktreeCopyRule(rule, relPath, false))) {
          addCandidateFile(budget, relPath, sourceRoot);
        }
      }
    }
  },
);

const discoverRecursiveRules = Effect.fn("discoverRecursiveRules")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sourceRoot: string,
  recursiveRules: ReadonlyArray<ParsedWorktreeCopyRule>,
  budget: ScanBudget,
) {
  // Group recursive rules by their static directory prefix before the first wildcard segment
  // so e.g. `services/**/azure.properties` only walks inside `services/`.
  const prefixGroups = new Map<
    string,
    { prefixSegments: ReadonlyArray<string>; rules: ParsedWorktreeCopyRule[] }
  >();
  for (const rule of recursiveRules) {
    const firstGlobIndex = rule.segments.findIndex(
      (segment) => segment === "**" || GLOB_CHAR_PATTERN.test(segment),
    );
    const prefixSegments = firstGlobIndex > 0 ? rule.segments.slice(0, firstGlobIndex) : [];
    const key = prefixSegments.join("/");
    const existing = prefixGroups.get(key);
    if (existing) {
      existing.rules.push(rule);
    } else {
      prefixGroups.set(key, { prefixSegments, rules: [rule] });
    }
  }

  for (const { prefixSegments, rules } of prefixGroups.values()) {
    const startDir =
      prefixSegments.length > 0 ? path.join(sourceRoot, ...prefixSegments) : sourceRoot;
    const startStat = yield* fileSystem.lstat(startDir).pipe(Effect.orElseSucceed(() => null));
    if (startStat === null || startStat.type !== "Directory") {
      continue;
    }
    yield* walkForRecursiveRules(
      fileSystem,
      path,
      sourceRoot,
      rules,
      startDir,
      prefixSegments,
      0,
      budget,
    );
  }
});

const verifyTargetAncestorsSafe = Effect.fn("verifyTargetAncestorsSafe")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
  realWorktreeRoot: string,
  relativeSegments: ReadonlyArray<string>,
) {
  let current = worktreePath;
  for (let i = 0; i < relativeSegments.length - 1; i += 1) {
    current = path.join(current, relativeSegments[i]!);
    const stat = yield* fileSystem.lstat(current).pipe(Effect.orElseSucceed(() => null));
    if (stat === null) {
      return true;
    }
    if (stat.type === "SymbolicLink") {
      return false;
    }
    if (stat.type !== "Directory") {
      return false;
    }
    const realAncestor = yield* fileSystem.realPath(current).pipe(Effect.orElseSucceed(() => null));
    if (realAncestor === null || !isPathInsideOrEqual(path, realWorktreeRoot, realAncestor)) {
      return false;
    }
  }
  return true;
});

export const copyWorktreeIgnoredFiles = Effect.fn("copyWorktreeIgnoredFiles")(function* (
  input: CopyWorktreeIgnoredFilesInput,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const realWorktreeRoot = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (realWorktreeRoot === null) {
    return { copied: [], skipped: 0 } satisfies CopyWorktreeIgnoredFilesResult;
  }

  // Deduplicate source roots by canonical path and never copy from the target worktree itself.
  const resolvedSourceRoots: Array<{ root: string; realRoot: string }> = [];
  const seenRealRoots = new Set<string>([realWorktreeRoot]);
  for (const sourceRoot of input.sourceRoots) {
    const trimmed = sourceRoot.trim();
    if (trimmed.length === 0) continue;
    const realRoot = yield* fileSystem.realPath(trimmed).pipe(Effect.orElseSucceed(() => null));
    if (realRoot === null || seenRealRoots.has(realRoot)) continue;
    seenRealRoots.add(realRoot);
    resolvedSourceRoots.push({ root: trimmed, realRoot });
  }
  if (resolvedSourceRoots.length === 0) {
    return { copied: [], skipped: 0 } satisfies CopyWorktreeIgnoredFilesResult;
  }

  const configuredRules: ParsedWorktreeCopyRule[] = [];
  for (const rawPath of input.paths) {
    const parsed = parseWorktreeCopyRule(rawPath);
    if (parsed !== null) {
      configuredRules.push(parsed);
    }
  }

  // Prefer `.worktreeinclude` from the newly checked-out worktree, falling back to source roots.
  const includeRules = yield* readOptionalWorktreeInclude([
    input.worktreePath,
    ...resolvedSourceRoots.map((entry) => entry.root),
  ]);
  const allRules = [...configuredRules, ...includeRules];
  const positiveRules = allRules.filter((rule) => !rule.negated);
  if (positiveRules.length === 0) {
    return { copied: [], skipped: 0 } satisfies CopyWorktreeIgnoredFilesResult;
  }

  const literalRules = positiveRules.filter((rule) => !rule.hasGlob);
  const segmentGlobRules = positiveRules.filter((rule) => rule.hasGlob && !rule.hasDoubleStar);
  const recursiveRules = positiveRules.filter((rule) => rule.hasDoubleStar);

  const budget: ScanBudget = {
    scannedEntries: 0,
    candidates: new Map(),
  };

  for (const { root } of resolvedSourceRoots) {
    for (const rule of literalRules) {
      yield* discoverLiteralRule(fileSystem, path, root, rule, budget);
    }
    for (const rule of segmentGlobRules) {
      yield* discoverSegmentGlobRule(fileSystem, path, root, rule, 0, root, [], budget);
    }
    if (recursiveRules.length > 0) {
      yield* discoverRecursiveRules(fileSystem, path, root, recursiveRules, budget);
    }
  }

  // Apply ordered rules (including trailing `!` negations) before invoking git.
  const filteredCandidates = [...budget.candidates.values()].filter((candidate) =>
    evaluateWorktreeCopyRules(allRules, candidate.relativePath),
  );
  if (filteredCandidates.length === 0) {
    return { copied: [], skipped: 0 } satisfies CopyWorktreeIgnoredFilesResult;
  }

  const ignoredPaths = yield* input.checkIgnoredPaths(
    filteredCandidates.map((candidate) => candidate.relativePath),
  );
  if (ignoredPaths === null || ignoredPaths.size === 0) {
    return {
      copied: [],
      skipped: filteredCandidates.length,
    } satisfies CopyWorktreeIgnoredFilesResult;
  }

  const realRootBySource = new Map(
    resolvedSourceRoots.map((entry) => [entry.root, entry.realRoot]),
  );

  const copied: string[] = [];
  let skipped = 0;
  let totalCopiedBytes = 0;

  for (const candidate of filteredCandidates) {
    if (!ignoredPaths.has(candidate.relativePath)) {
      skipped += 1;
      continue;
    }
    if (copied.length >= MAX_COPIED_FILES) {
      skipped += 1;
      continue;
    }

    const realSourceRoot = realRootBySource.get(candidate.sourceRoot);
    if (!realSourceRoot) {
      skipped += 1;
      continue;
    }

    const segments = candidate.relativePath.split("/");
    const sourcePath = path.join(candidate.sourceRoot, ...segments);
    const sourceLstat = yield* fileSystem.lstat(sourcePath).pipe(Effect.orElseSucceed(() => null));
    if (
      sourceLstat === null ||
      (sourceLstat.type !== "File" && sourceLstat.type !== "SymbolicLink")
    ) {
      skipped += 1;
      continue;
    }

    const realSourcePath = yield* fileSystem
      .realPath(sourcePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (realSourcePath === null || !isPathStrictlyInside(path, realSourceRoot, realSourcePath)) {
      skipped += 1;
      continue;
    }

    const sourceStat =
      sourceLstat.type === "SymbolicLink"
        ? yield* fileSystem.stat(realSourcePath).pipe(Effect.orElseSucceed(() => null))
        : sourceLstat;
    if (sourceStat === null || sourceStat.type !== "File") {
      skipped += 1;
      continue;
    }

    const fileSize = Number(sourceStat.size);
    if (
      !Number.isFinite(fileSize) ||
      fileSize < 0 ||
      fileSize > MAX_SINGLE_FILE_BYTES ||
      totalCopiedBytes + fileSize > MAX_TOTAL_COPIED_BYTES
    ) {
      skipped += 1;
      continue;
    }

    const targetPath = path.join(input.worktreePath, ...segments);
    const targetExists = yield* fileSystem.lstat(targetPath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (targetExists) {
      skipped += 1;
      continue;
    }

    const ancestorsSafe = yield* verifyTargetAncestorsSafe(
      fileSystem,
      path,
      input.worktreePath,
      realWorktreeRoot,
      segments,
    );
    if (!ancestorsSafe) {
      skipped += 1;
      continue;
    }

    const targetDir = path.dirname(targetPath);
    const didCopy = yield* Effect.gen(function* () {
      if (targetDir !== input.worktreePath) {
        yield* fileSystem.makeDirectory(targetDir, { recursive: true });
      }
      const realTargetDir = yield* fileSystem.realPath(targetDir);
      if (!isPathInsideOrEqual(path, realWorktreeRoot, realTargetDir)) {
        return false;
      }
      yield* fileSystem.copyFile(realSourcePath, targetPath);
      return true;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to copy gitignored file into worktree", {
          worktreePath: input.worktreePath,
          relativePath: candidate.relativePath,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

    if (didCopy) {
      totalCopiedBytes += fileSize;
      copied.push(candidate.relativePath);
    } else {
      skipped += 1;
    }
  }

  return { copied, skipped } satisfies CopyWorktreeIgnoredFilesResult;
});
