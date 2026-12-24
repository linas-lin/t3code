import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveServerEnvironmentLabel } from "../environment/ServerEnvironmentLabel.ts";
import * as ProcessRunner from "../processRunner.ts";

const exitsWithFailure = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(1),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

it.effect(
  "appends T3CODE_ENVIRONMENT_LABEL_SUFFIX unless an explicit label override is configured",
  () =>
    Effect.gen(function* () {
      const baseLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(HostProcess.Hostname, "yihuier-mac"),
        Layer.succeed(ProcessRunner.ProcessRunner, exitsWithFailure),
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
      );

      const suffixed = yield* resolveServerEnvironmentLabel({ cwdBaseName: "project" }).pipe(
        Effect.provide(
          Layer.merge(
            baseLayer,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_ENVIRONMENT_LABEL_SUFFIX: "CT" } }),
            ),
          ),
        ),
      );
      assert.equal(suffixed, "yihuier-mac (CT)");

      const overridden = yield* resolveServerEnvironmentLabel({ cwdBaseName: "project" }).pipe(
        Effect.provide(
          Layer.merge(
            baseLayer,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_ENVIRONMENT_LABEL: "My Custom Mac",
                  T3CODE_ENVIRONMENT_LABEL_SUFFIX: "CT",
                },
              }),
            ),
          ),
        ),
      );
      assert.equal(overridden, "My Custom Mac");
    }),
);
