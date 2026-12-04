import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);

describe("orchestrator MCP contracts", () => {
  it("preserves Unicode whitespace in thread import branch names", () => {
    const schema = Schema.Struct({
      branch: OrchestratorMcpThreadImportInput.fields.branch,
      bundle: OrchestratorMcpThreadImportInput.fields.bundle,
    });
    const request = {
      branch: "\u00a0topic\u00a0",
      bundle: {
        attachmentId: "bundle",
        branch: "\u00a0topic\u00a0",
        tip: "a".repeat(40),
        snapshot: "b".repeat(40),
      },
    };
    expect(Schema.encodeSync(schema)(request)).toEqual(request);
    expect(Schema.decodeSync(schema)(request)).toEqual(request);

    const unicodeWhitespaceOnly = { branch: "\u00a0" };
    expect(Schema.encodeSync(schema)(unicodeWhitespaceOnly)).toEqual(unicodeWhitespaceOnly);
    expect(Schema.decodeSync(schema)(unicodeWhitespaceOnly)).toEqual(unicodeWhitespaceOnly);
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
        projectId: "project-target-1",
        worktreePath: "/tmp/worktrees/feature-1",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(request.target?.projectId).toBe("project-target-1");
    expect(request.target?.worktreePath).toBe("/tmp/worktrees/feature-1");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes delegate_task worktree options and result worktree metadata", () => {
    const fromObject = decodeDelegateTaskInput({
      task: "Implement feature in a dedicated branch worktree.",
      isolation: "worktree",
      worktree: {
        baseRef: "origin/develop",
        branch: "BLUE-123",
        startFromOrigin: true,
      },
      target: { projectId: "project-target-1" },
    });
    expect(fromObject.worktree).toEqual({
      baseRef: "origin/develop",
      branch: "BLUE-123",
      startFromOrigin: true,
    });

    const fromJsonString = decodeDelegateTaskInput({
      task: "Implement feature with JSON-stringified worktree options.",
      isolation: "worktree",
      worktree: JSON.stringify({
        baseRef: "origin/main",
        branch: "feat/BLUE-123",
        startFromOrigin: true,
      }),
    });
    expect(fromJsonString.worktree).toEqual({
      baseRef: "origin/main",
      branch: "feat/BLUE-123",
      startFromOrigin: true,
    });

    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      worktreePath: "/Users/me/.t3-ct/worktrees/demo/BLUE-123",
      branch: "BLUE-123",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Done.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Done.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });
    expect(result.worktreePath).toBe("/Users/me/.t3-ct/worktrees/demo/BLUE-123");
    expect(result.branch).toBe("BLUE-123");
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });
});
