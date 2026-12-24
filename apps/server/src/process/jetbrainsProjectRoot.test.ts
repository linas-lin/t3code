import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as ExternalLauncher from "./externalLauncher.ts";
import { resolveJetBrainsLaunchTarget } from "./jetbrainsProjectRoot.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

function makeMockDetachedHandle() {
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeLauncherTestLayer(input: {
  readonly env: Record<string, string>;
  readonly onSpawn: (command: ChildProcess.StandardCommand) => void;
}) {
  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        input.onSpawn(command);
        return makeMockDetachedHandle();
      }),
    ),
  );

  return Layer.mergeAll(
    ExternalLauncher.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, layerSpawner))),
    Layer.succeed(HostProcess.Platform, "darwin"),
    Layer.succeed(SpawnExecutableResolution, (command) => command),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env })),
  );
}

const makeCanonicalTempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jb-root-" });
  return yield* fs.realPath(raw);
});

it.effect("resolves an external repository containing .idea as the projectRoot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* makeCanonicalTempDir;

    const ctStudio = path.join(base, "ct-studio");
    const sampleRepo = path.join(base, "sample-project");
    const targetFile = path.join(sampleRepo, "service/src/OrderService.java");
    yield* fs.makeDirectory(path.join(ctStudio, ".git"), { recursive: true });
    yield* fs.makeDirectory(path.join(sampleRepo, ".idea"), { recursive: true });
    yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
    yield* fs.writeFileString(targetFile, "class OrderService {}\n");

    const result = yield* resolveJetBrainsLaunchTarget({
      target: `${targetFile}:42:8`,
      projectRoot: ctStudio,
      position: undefined,
    });

    assert.deepEqual(result, {
      projectRoot: sampleRepo,
      targetPath: `${targetFile}:42:8`,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolves an external repository containing only .git and stops before any outer .idea",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* makeCanonicalTempDir;

      const ctStudio = path.join(base, "ct-studio");
      const outerDir = path.join(base, "outer");
      const externalRepo = path.join(outerDir, "sample-project");
      const targetFile = path.join(externalRepo, "src/Main.java");
      yield* fs.makeDirectory(path.join(ctStudio, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(outerDir, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.join(externalRepo, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
      yield* fs.writeFileString(targetFile, "class Main {}\n");

      const result = yield* resolveJetBrainsLaunchTarget({
        target: `${targetFile}:10`,
        projectRoot: ctStudio,
        position: undefined,
      });

      assert.deepEqual(result, {
        projectRoot: externalRepo,
        targetPath: `${targetFile}:10`,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "omits projectRoot for an external directory without .idea or .git and ignores .idea files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* makeCanonicalTempDir;

      const ctStudio = path.join(base, "ct-studio");
      const scratch = path.join(base, "scratch");
      const targetFile = path.join(scratch, "notes.txt");
      yield* fs.makeDirectory(path.join(ctStudio, ".git"), { recursive: true });
      yield* fs.makeDirectory(scratch, { recursive: true });
      // A regular file named .idea is not an IntelliJ project directory.
      yield* fs.writeFileString(path.join(scratch, ".idea"), "not a dir\n");
      yield* fs.writeFileString(targetFile, "hello\n");

      const result = yield* resolveJetBrainsLaunchTarget({
        target: `${targetFile}:5`,
        projectRoot: ctStudio,
        position: undefined,
      });

      assert.deepEqual(result, {
        projectRoot: undefined,
        targetPath: `${targetFile}:5`,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "resolves a symlinked external repo under repos/ to the real projectRoot and real file path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* makeCanonicalTempDir;

      const ctStudio = path.join(base, "ct-studio");
      const sampleRepo = path.join(base, "sample-project");
      const realFile = path.join(sampleRepo, "src/App.java");
      yield* fs.makeDirectory(path.join(ctStudio, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.join(ctStudio, "repos"), { recursive: true });
      yield* fs.makeDirectory(path.join(sampleRepo, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(realFile), { recursive: true });
      yield* fs.writeFileString(realFile, "class App {}\n");
      yield* fs.symlink(sampleRepo, path.join(ctStudio, "repos/sample-project"));

      const symlinkedFile = path.join(ctStudio, "repos/sample-project/src/App.java");

      const inlineResult = yield* resolveJetBrainsLaunchTarget({
        target: `${symlinkedFile}:25:4`,
        projectRoot: ctStudio,
        position: undefined,
      });
      assert.deepEqual(inlineResult, {
        projectRoot: sampleRepo,
        targetPath: `${realFile}:25:4`,
      });

      const structuredResult = yield* resolveJetBrainsLaunchTarget({
        target: symlinkedFile,
        projectRoot: ctStudio,
        position: { line: 25, column: 4 },
      });
      assert.deepEqual(structuredResult, {
        projectRoot: sampleRepo,
        targetPath: realFile,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolves a nested git worktree under worktrees/ even when parent projectRoot has .idea and .git",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* makeCanonicalTempDir;

      const ctStudio = path.join(base, "ct-studio");
      const worktree = path.join(ctStudio, "worktrees/sample-project-PROJ-123");
      const targetFile = path.join(worktree, "api/src/Handler.java");
      yield* fs.makeDirectory(path.join(ctStudio, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.join(ctStudio, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
      // Git worktrees use a .git file pointing to the parent repo's worktrees metadata.
      yield* fs.writeFileString(
        path.join(worktree, ".git"),
        "gitdir: /path/to/main/.git/worktrees/PROJ-123\n",
      );
      yield* fs.writeFileString(targetFile, "class Handler {}\n");

      const result = yield* resolveJetBrainsLaunchTarget({
        target: `${targetFile}:18`,
        projectRoot: ctStudio,
        position: undefined,
      });

      assert.deepEqual(result, {
        projectRoot: worktree,
        targetPath: `${targetFile}:18`,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps requestedProjectRoot for normal files inside the repo and virtual paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* makeCanonicalTempDir;

    const ctStudio = path.join(base, "ct-studio");
    const appFile = path.join(ctStudio, "app/src/index.ts");
    yield* fs.makeDirectory(path.join(ctStudio, ".git"), { recursive: true });
    yield* fs.makeDirectory(path.dirname(appFile), { recursive: true });
    yield* fs.writeFileString(appFile, "export const x = 1;\n");

    const realResult = yield* resolveJetBrainsLaunchTarget({
      target: `${appFile}:7:2`,
      projectRoot: ctStudio,
      position: undefined,
    });
    assert.deepEqual(realResult, {
      projectRoot: ctStudio,
      targetPath: `${appFile}:7:2`,
    });

    const virtualResult = yield* resolveJetBrainsLaunchTarget({
      target: "/workspace with spaces/file.ts:12:4",
      projectRoot: "/workspace with spaces",
      position: undefined,
    });
    assert.deepEqual(virtualResult, {
      projectRoot: "/workspace with spaces",
      targetPath: "/workspace with spaces/file.ts:12:4",
    });

    const unpositionedResult = yield* resolveJetBrainsLaunchTarget({
      target: appFile,
      projectRoot: ctStudio,
      position: undefined,
    });
    assert.deepEqual(unpositionedResult, {
      projectRoot: ctStudio,
      targetPath: appFile,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps projectRoot undefined when requestedProjectRoot is undefined", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* makeCanonicalTempDir;

    const externalRepo = path.join(base, "sample-project");
    const targetFile = path.join(externalRepo, "src/Main.java");
    yield* fs.makeDirectory(path.join(externalRepo, ".idea"), { recursive: true });
    yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
    yield* fs.writeFileString(targetFile, "class Main {}\n");

    const result = yield* resolveJetBrainsLaunchTarget({
      target: `${targetFile}:12`,
      projectRoot: undefined,
      position: undefined,
    });

    assert.deepEqual(result, {
      projectRoot: undefined,
      targetPath: `${targetFile}:12`,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not treat a sibling directory sharing a name prefix as inside projectRoot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* makeCanonicalTempDir;

    const proj = path.join(base, "proj");
    const projOther = path.join(base, "proj-other");
    const otherFile = path.join(projOther, "a.java");
    yield* fs.makeDirectory(path.join(proj, ".git"), { recursive: true });
    yield* fs.makeDirectory(projOther, { recursive: true });
    yield* fs.writeFileString(otherFile, "class A {}\n");

    const withoutMarker = yield* resolveJetBrainsLaunchTarget({
      target: `${otherFile}:3`,
      projectRoot: proj,
      position: undefined,
    });
    assert.deepEqual(withoutMarker, {
      projectRoot: undefined,
      targetPath: `${otherFile}:3`,
    });

    yield* fs.makeDirectory(path.join(projOther, ".git"), { recursive: true });
    const withMarker = yield* resolveJetBrainsLaunchTarget({
      target: `${otherFile}:3`,
      projectRoot: proj,
      position: undefined,
    });
    assert.deepEqual(withMarker, {
      projectRoot: projOther,
      targetPath: `${otherFile}:3`,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "launches idea through ExternalLauncher with resolved projectRoot for inline and structured positions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* makeCanonicalTempDir;

      const binDir = path.join(base, "bin");
      const ideaBin = path.join(binDir, "idea");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.writeFileString(ideaBin, "#!/bin/sh\n");
      yield* fs.chmod(ideaBin, 0o755);

      const ctStudio = path.join(base, "ct-studio");
      const sampleRepo = path.join(base, "sample-project");
      const externalFile = path.join(sampleRepo, "src/Service.java");
      const nestedWorktree = path.join(ctStudio, "worktrees/sample-project-PROJ-456");
      const worktreeFile = path.join(nestedWorktree, "src/Worker.java");
      const looseFile = path.join(base, "loose/readme.md");

      yield* fs.makeDirectory(path.join(ctStudio, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.join(ctStudio, "repos"), { recursive: true });
      yield* fs.makeDirectory(path.join(sampleRepo, ".idea"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(externalFile), { recursive: true });
      yield* fs.writeFileString(externalFile, "class Service {}\n");
      yield* fs.symlink(sampleRepo, path.join(ctStudio, "repos/sample-project"));

      yield* fs.makeDirectory(path.dirname(worktreeFile), { recursive: true });
      yield* fs.writeFileString(path.join(nestedWorktree, ".git"), "gitdir: /tmp/wt\n");
      yield* fs.writeFileString(worktreeFile, "class Worker {}\n");

      yield* fs.makeDirectory(path.dirname(looseFile), { recursive: true });
      yield* fs.writeFileString(looseFile, "# notes\n");

      const symlinkedExternalFile = path.join(ctStudio, "repos/sample-project/src/Service.java");

      const spawned: Array<ChildProcess.StandardCommand> = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchEditor({
          editor: "idea",
          cwd: `${symlinkedExternalFile}:14`,
          projectRoot: ctStudio,
        });
        yield* launcher.launchEditor({
          editor: "idea",
          cwd: symlinkedExternalFile,
          projectRoot: ctStudio,
          position: { line: 14, column: 5 },
        });
        yield* launcher.launchEditor({
          editor: "idea",
          cwd: worktreeFile,
          projectRoot: ctStudio,
          position: { line: 9, column: 2 },
        });
        yield* launcher.launchEditor({
          editor: "idea",
          cwd: `${looseFile}:3`,
          projectRoot: ctStudio,
        });
      }).pipe(
        Effect.provide(
          makeLauncherTestLayer({
            env: { PATH: binDir, HOME: base },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
      );

      assert.deepEqual(
        spawned.map((command) => command.args),
        [
          [sampleRepo, "--line", "14", externalFile],
          [sampleRepo, "--line", "14", "--column", "4", externalFile],
          [nestedWorktree, "--line", "9", "--column", "1", worktreeFile],
          ["--line", "3", looseFile],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
