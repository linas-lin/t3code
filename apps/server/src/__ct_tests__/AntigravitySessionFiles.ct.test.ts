// oxlint-disable-next-line effecttsgo/node-builtin-import -- fallback test exercises original-fs removal.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { retireAntigravityRuntimeTempDirs } from "../provider/acp/AntigravitySessionFiles.ts";

it.layer(NodeServices.layer)("retireAntigravityRuntimeTempDirs (CT)", (it) => {
  it.effect(
    "falls back to Electron's original-fs when fs.remove fails on directories containing .asar files",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* realFs.makeTempDirectoryScoped();
        const runtimeTemp = path.join(parent, "abc123");
        const asarParent = path.join(runtimeTemp, "run-electron", "resources");
        yield* realFs.makeDirectory(asarParent, { recursive: true });
        yield* realFs.writeFileString(path.join(asarParent, "app.asar"), "fake-asar");
        yield* realFs.makeDirectory(path.join(parent, "other-instance"));

        const fallbackRemoved: Array<{
          readonly target: string;
          readonly options: { readonly recursive: boolean; readonly force: boolean };
        }> = [];
        const asarBlockedFs: FileSystem.FileSystem = {
          ...realFs,
          remove: (target) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "remove",
                description: `ENOTDIR: asar blocked ${target}`,
              }),
            ),
        };

        const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp, {
          loadOriginalFs: () => ({
            promises: {
              rm: async (target, options) => {
                fallbackRemoved.push({ target, options });
                await NodeFSP.rm(target, options);
              },
            },
          }),
        }).pipe(Effect.provideService(FileSystem.FileSystem, asarBlockedFs));

        yield* removeRetired.pipe(Effect.provideService(FileSystem.FileSystem, asarBlockedFs));

        expect(fallbackRemoved).toHaveLength(1);
        expect(fallbackRemoved[0]?.options).toEqual({ recursive: true, force: true });
        expect((yield* realFs.readDirectory(parent)).toSorted()).toEqual(["other-instance"]);
      }),
  );

  it.effect("does not load original-fs when fs.remove succeeds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const runtimeTemp = path.join(parent, "abc123");
      yield* fs.makeDirectory(path.join(runtimeTemp, "run-clean"), { recursive: true });

      let loadOriginalFsCalls = 0;
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp, {
        loadOriginalFs: () => {
          loadOriginalFsCalls += 1;
          return undefined;
        },
      });
      yield* removeRetired;

      expect(loadOriginalFsCalls).toBe(0);
      expect(yield* fs.readDirectory(parent)).toEqual([]);
    }),
  );
});
