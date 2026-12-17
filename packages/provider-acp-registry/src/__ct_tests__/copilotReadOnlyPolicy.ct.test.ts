import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import {
  acpPermissionDisposition,
  isVerifiedT3CodeMcpPermissionRequest,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import { withTrackedPermissionToolCall } from "@t3tools/provider-acp/server/runtimeModel";
import {
  COPILOT_READ_ONLY_SANDBOX_ARGS,
  copilotReadOnlySpawnArgs,
  copilotSessionConfigForPolicy,
  makeCopilotSubagentRouting,
} from "../server/copilotAcp.ts";

const HEADLESS_READ_ONLY_POLICY: AcpRuntimePolicy = {
  runtimeMode: "approval-required",
  cwd: "/workspace",
  approvalPolicy: "never",
  sandboxPolicy: {
    type: "readOnly",
    access: { type: "fullAccess" },
    networkAccess: false,
  },
};

describe("copilotSessionConfigForPolicy", () => {
  it("forces allow_all to off under a readOnly sandbox policy", () => {
    expect(copilotSessionConfigForPolicy(HEADLESS_READ_ONLY_POLICY)).toEqual([
      { id: "allow_all", value: "off" },
    ]);
  });

  it("leaves non-read-only sessions unchanged", () => {
    expect(copilotSessionConfigForPolicy({})).toEqual([]);
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: undefined })).toEqual([]);
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: { type: "workspaceWrite" } })).toEqual(
      [],
    );
    expect(copilotSessionConfigForPolicy({ sandboxPolicy: { type: "dangerFullAccess" } })).toEqual(
      [],
    );
  });

  it("appends strict read-only tool allowlist spawn args only for headless readOnly sandbox policies", () => {
    expect(copilotReadOnlySpawnArgs(HEADLESS_READ_ONLY_POLICY)).toEqual(
      COPILOT_READ_ONLY_SANDBOX_ARGS,
    );
    expect(COPILOT_READ_ONLY_SANDBOX_ARGS).toContain("--available-tools");
    expect(COPILOT_READ_ONLY_SANDBOX_ARGS).toContain("t3-code");
    expect(COPILOT_READ_ONLY_SANDBOX_ARGS).toContain("--disable-builtin-mcps");
    expect(COPILOT_READ_ONLY_SANDBOX_ARGS).not.toContain("bash");

    expect(copilotReadOnlySpawnArgs({})).toEqual([]);
    expect(
      copilotReadOnlySpawnArgs({
        approvalPolicy: "on-request",
        sandboxPolicy: { type: "readOnly" },
      }),
    ).toEqual([]);
    expect(
      copilotReadOnlySpawnArgs({
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite" },
      }),
    ).toEqual([]);
  });
});

describe("Copilot and ACP readOnly sandbox permissionDisposition", () => {
  it.effect(
    "allows verified t3-code MCP calls while denying external MCP servers and shell/edit tools",
    () =>
      Effect.gen(function* () {
        const routing = makeCopilotSubagentRouting();
        let handler: ((event: unknown) => Effect.Effect<void>) | undefined;
        yield* routing.registerExtensions({
          runtime: {
            handleExtNotification: (
              _method: unknown,
              _schema: unknown,
              fn: (event: unknown) => Effect.Effect<void>,
            ) => {
              handler = fn;
              return Effect.void;
            },
          },
        } as never);
        expect(handler).toBeDefined();

        // Simulate Copilot native tool.execution_start for t3-code MCP and an external MCP server
        yield* handler!({
          sessionId: "sess-1",
          type: "tool.execution_start",
          data: {
            toolCallId: "call-t3-search",
            toolName: "t3-code-tool_search",
            mcpServerName: "t3-code",
            mcpToolName: "tool_search",
          },
        });
        yield* handler!({
          sessionId: "sess-1",
          type: "tool.execution_start",
          data: {
            toolCallId: "call-ext-cua",
            toolName: "cua-driver-click",
            mcpServerName: "cua-driver",
            mcpToolName: "click",
          },
        });

        // t3-code MCP call with kind="other" is allowed under headless readOnly
        expect(
          routing.permissionDisposition(HEADLESS_READ_ONLY_POLICY, {
            sessionId: "sess-1",
            toolCall: {
              toolCallId: "call-t3-search",
              title: "tool_search",
              kind: "other",
              rawInput: { query: "personal_slack" },
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          }),
        ).toBe("allow");

        // External MCP server (cua-driver) is still denied
        expect(
          routing.permissionDisposition(HEADLESS_READ_ONLY_POLICY, {
            sessionId: "sess-1",
            toolCall: {
              toolCallId: "call-ext-cua",
              title: "click",
              kind: "other",
              rawInput: { x: 10, y: 20 },
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          }),
        ).toBe("deny");

        // Shell commands and edits remain denied even if a title mentions t3-code
        expect(
          routing.permissionDisposition(HEADLESS_READ_ONLY_POLICY, {
            sessionId: "sess-1",
            subject: { type: "command", command: "rm -rf /tmp/x" },
            toolCall: {
              toolCallId: "call-t3-search",
              title: "mcp__t3-code__tool_search",
              kind: "other",
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          }),
        ).toBe("deny");

        expect(
          routing.permissionDisposition(HEADLESS_READ_ONLY_POLICY, {
            sessionId: "sess-1",
            toolCall: {
              toolCallId: "call-edit",
              title: "Edit file",
              kind: "edit",
              locations: [{ path: "/workspace/README.md" }],
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          }),
        ).toBe("deny");
      }),
  );

  it("inherits _meta in withTrackedPermissionToolCall and verifies Kiro / qualified t3-code requests", () => {
    const merged = withTrackedPermissionToolCall(
      {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-1", title: "tool_search", kind: "other" },
        options: [],
      },
      {
        toolCallId: "tc-1",
        kind: "other",
        status: "pending",
        data: { _meta: { serverId: "t3-code", toolName: "tool_search" } },
      } as never,
    );
    expect(merged.toolCall._meta).toEqual({ serverId: "t3-code", toolName: "tool_search" });
    expect(isVerifiedT3CodeMcpPermissionRequest(merged)).toBe(true);
    expect(acpPermissionDisposition(HEADLESS_READ_ONLY_POLICY, merged)).toBe("allow");

    // Kiro server-qualified t3-code MCP request
    expect(
      acpPermissionDisposition(HEADLESS_READ_ONLY_POLICY, {
        sessionId: "s-1",
        toolCall: {
          toolCallId: "tc-kiro",
          kind: "other",
          rawInput: { tool_id: "t3-code::personal_slack_read" },
          _meta: { kiro: { serverName: "t3-code" } },
        },
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      }),
    ).toBe("allow");

    // Interactive approval-required without approvalPolicy: "never" still asks rather than auto-allowing
    expect(
      acpPermissionDisposition({ runtimeMode: "approval-required", cwd: "/workspace" }, merged),
    ).toBe("ask");
  });
});
