import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { cloneGitPlugin, updateGitPlugin } from "./pluginGitInstaller.ts";

function makeProcessOutput(overrides: Partial<ProcessRunner.ProcessRunOutput> = {}) {
  return {
    stdout: "",
    stderr: "",
    code: ChildProcessSpawner.ExitCode(0),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
    ...overrides,
  };
}

function makeMockProcessRunnerLayer(
  handler: (input: ProcessRunner.ProcessRunInput) => ProcessRunner.ProcessRunOutput,
) {
  return Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input: ProcessRunner.ProcessRunInput) => Effect.succeed(handler(input)),
  });
}

const EXPECTED_AUTH_HINT =
  "Hint: For private repositories, use an SSH URL (e.g. git@github.com:org/repo.git) or configure a Git HTTPS credential helper (e.g. gh auth setup-git).";

describe("pluginGitInstaller", () => {
  it.live("appends SSH and credential helper hint when git clone fails due to HTTPS auth", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cases = [
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
          "fatal: terminal prompts disabled",
          "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/org/private-plugin.git/'",
        ];

        for (const stderr of cases) {
          const mockLayer = Layer.mergeAll(
            NodeServices.layer,
            makeMockProcessRunnerLayer(() =>
              makeProcessOutput({
                code: ChildProcessSpawner.ExitCode(128),
                stderr,
              }),
            ),
          );

          const res = yield* cloneGitPlugin({
            url: "https://github.com/org/private-plugin.git",
            destinationDir: "/tmp/unused-clone-target",
          }).pipe(Effect.provide(mockLayer), Effect.result);

          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.code).toBe("git_error");
            expect(res.failure.message).toContain("git clone failed:");
            expect(res.failure.message).toContain(EXPECTED_AUTH_HINT);
          }
        }

        // Also covers ref fallback clone path
        const refMockLayer = Layer.mergeAll(
          NodeServices.layer,
          makeMockProcessRunnerLayer(() =>
            makeProcessOutput({
              code: ChildProcessSpawner.ExitCode(128),
              stderr:
                "fatal: Authentication failed for 'https://github.com/org/private-plugin.git/'",
            }),
          ),
        );
        const refRes = yield* cloneGitPlugin({
          url: "https://github.com/org/private-plugin.git",
          ref: "main",
          destinationDir: "/tmp/unused-clone-target-ref",
        }).pipe(Effect.provide(refMockLayer), Effect.result);

        expect(refRes._tag).toBe("Failure");
        if (refRes._tag === "Failure") {
          expect(refRes.failure.message).toContain(EXPECTED_AUTH_HINT);
        }

        // Non-auth failure should NOT include the auth hint
        const otherMockLayer = Layer.mergeAll(
          NodeServices.layer,
          makeMockProcessRunnerLayer(() =>
            makeProcessOutput({
              code: ChildProcessSpawner.ExitCode(128),
              stderr:
                "fatal: unable to access 'https://example.invalid/repo.git/': Could not resolve host",
            }),
          ),
        );
        const otherRes = yield* cloneGitPlugin({
          url: "https://example.invalid/repo.git",
          destinationDir: "/tmp/unused-clone-target-other",
        }).pipe(Effect.provide(otherMockLayer), Effect.result);

        expect(otherRes._tag).toBe("Failure");
        if (otherRes._tag === "Failure") {
          expect(otherRes.failure.message).toContain("git clone failed:");
          expect(otherRes.failure.message).not.toContain(EXPECTED_AUTH_HINT);
        }
      }),
    ),
  );

  it.live("appends SSH and credential helper hint when git fetch fails due to HTTPS auth", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockLayer = Layer.mergeAll(
          NodeServices.layer,
          makeMockProcessRunnerLayer((input) => {
            if (input.args.includes("--is-inside-work-tree")) {
              return makeProcessOutput({ stdout: "true\n" });
            }
            if (input.args.includes("--porcelain")) {
              return makeProcessOutput({ stdout: "" });
            }
            if (input.args.includes("rev-parse") && input.args.includes("HEAD")) {
              return makeProcessOutput({ stdout: "abc1234\n" });
            }
            if (input.args.includes("fetch")) {
              return makeProcessOutput({
                code: ChildProcessSpawner.ExitCode(128),
                stderr:
                  "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
              });
            }
            return makeProcessOutput();
          }),
        );

        const res = yield* updateGitPlugin({
          repoDir: "/tmp/unused-repo",
        }).pipe(Effect.provide(mockLayer), Effect.result);

        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure.code).toBe("git_error");
          expect(res.failure.message).toContain("git fetch failed:");
          expect(res.failure.message).toContain(EXPECTED_AUTH_HINT);
        }
      }),
    ),
  );
});
