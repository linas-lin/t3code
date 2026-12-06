import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
} from "../orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);

describe("orchestrator MCP contracts (CT)", () => {
  it("decodes delegate_task target projectId and worktreePath", () => {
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

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(request.target?.projectId).toBe("project-target-1");
    expect(request.target?.worktreePath).toBe("/tmp/worktrees/feature-1");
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
});
