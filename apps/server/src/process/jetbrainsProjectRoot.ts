import type { LaunchEditorInput } from "@t3tools/contracts/editor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const TARGET_WITH_POSITION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

interface JetBrainsLaunchTarget {
  readonly projectRoot: string | undefined;
  readonly targetPath: string;
}

interface PositionedTarget {
  readonly filePath: string;
  readonly positionSuffix: string;
}

function extractPositionedTarget(
  target: string,
  position: LaunchEditorInput["position"],
): PositionedTarget | undefined {
  if (position !== undefined) {
    return position.line === undefined ? undefined : { filePath: target, positionSuffix: "" };
  }
  const match = TARGET_WITH_POSITION_PATTERN.exec(target);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  return {
    filePath: match[1],
    positionSuffix: target.slice(match[1].length),
  };
}

function isRelativeInside(path: Path.Path, rel: string): boolean {
  if (rel === "") {
    return true;
  }
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\")
  ) {
    return false;
  }
  return !path.isAbsolute(rel);
}

function isPathInside(path: Path.Path, parentDir: string, candidate: string): boolean {
  return isRelativeInside(path, path.relative(parentDir, candidate));
}

function isStrictlyInside(path: Path.Path, parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel !== "" && isRelativeInside(path, rel);
}

// Untraced filesystem helpers share resolveJetBrainsLaunchTarget's span.
// Walk up existing ancestors when realPath fails so macOS /var -> /private/var
// and symlinked parent dirs stay consistent for not-yet-created files.
const resolveRealPath = Effect.fnUntraced(function* (rawPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(rawPath);
  const direct = yield* fs.realPath(resolved).pipe(Effect.option);
  if (Option.isSome(direct)) {
    return direct.value;
  }

  let current = resolved;
  const tail: Array<string> = [];
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    tail.push(path.basename(current));
    current = parent;
    const realAncestor = yield* fs.realPath(current).pipe(Effect.option);
    if (Option.isSome(realAncestor)) {
      return path.join(realAncestor.value, ...tail.reverse());
    }
  }
});

const hasProjectRootMarker = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasIdeaDir = yield* fs.stat(path.join(dir, ".idea")).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (hasIdeaDir) {
    return true;
  }
  return yield* fs.stat(path.join(dir, ".git")).pipe(
    Effect.map((info) => info.type === "Directory" || info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

const findNestedProjectRoot = Effect.fnUntraced(function* (
  startDir: string,
  stopBeforeDir: string,
) {
  const path = yield* Path.Path;
  let current = startDir;
  while (isStrictlyInside(path, stopBeforeDir, current)) {
    if (yield* hasProjectRootMarker(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
});

const findEnclosingProjectRoot = Effect.fnUntraced(function* (startDir: string) {
  const path = yield* Path.Path;
  let current = startDir;
  while (true) {
    if (yield* hasProjectRootMarker(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

function formatTargetForRoot(
  path: Path.Path,
  originalTarget: string,
  resolvedFilePath: string,
  realFilePath: string,
  positionSuffix: string,
  resolvedRoot: string,
): string {
  if (realFilePath !== resolvedFilePath && isPathInside(path, resolvedRoot, realFilePath)) {
    return `${realFilePath}${positionSuffix}`;
  }
  return originalTarget;
}

export const resolveJetBrainsLaunchTarget = Effect.fn(
  "jetbrainsProjectRoot.resolveJetBrainsLaunchTarget",
)(function* (input: {
  readonly target: string;
  readonly projectRoot: string | undefined;
  readonly position: LaunchEditorInput["position"];
}): Effect.fn.Return<JetBrainsLaunchTarget, never, FileSystem.FileSystem | Path.Path> {
  if (input.projectRoot === undefined) {
    return { projectRoot: undefined, targetPath: input.target };
  }

  const positioned = extractPositionedTarget(input.target, input.position);
  if (positioned === undefined) {
    return { projectRoot: input.projectRoot, targetPath: input.target };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedFilePath = path.resolve(positioned.filePath);
  const [realFilePath, realRequestedRoot] = yield* Effect.all(
    [resolveRealPath(positioned.filePath), resolveRealPath(input.projectRoot)],
    { concurrency: "unbounded" },
  );

  const targetIsDirectory = yield* fs.stat(realFilePath).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  const startDir = targetIsDirectory ? realFilePath : path.dirname(realFilePath);

  if (isPathInside(path, realRequestedRoot, realFilePath)) {
    const nestedRoot = yield* findNestedProjectRoot(startDir, realRequestedRoot);
    if (nestedRoot === undefined) {
      return { projectRoot: input.projectRoot, targetPath: input.target };
    }
    return {
      projectRoot: nestedRoot,
      targetPath: formatTargetForRoot(
        path,
        input.target,
        resolvedFilePath,
        realFilePath,
        positioned.positionSuffix,
        nestedRoot,
      ),
    };
  }

  const externalRoot = yield* findEnclosingProjectRoot(startDir);
  if (externalRoot === undefined) {
    return { projectRoot: undefined, targetPath: input.target };
  }
  return {
    projectRoot: externalRoot,
    targetPath: formatTargetForRoot(
      path,
      input.target,
      resolvedFilePath,
      realFilePath,
      positioned.positionSuffix,
      externalRoot,
    ),
  };
});
