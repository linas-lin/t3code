import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { parsePluginManifest } from "../plugins/pluginContract.ts";
import { READ_ONLY_SANDBOX_POLICY } from "../plugins/pluginThreadSandbox.ts";
import { isToolAllowedInReadOnlySandbox } from "../policy/readOnlyPermissionPolicy.ts";
import {
  compileReadOnlyPolicySnapshot,
  EMPTY_READ_ONLY_POLICY_SNAPSHOT,
  setReadOnlyPolicySnapshot,
} from "../policy/readOnlyPolicyRegistry.ts";
import { antigravityPermissionDisposition } from "../provider/acp/AntigravityAcpSupport.ts";

function installPluginReadOnlySnapshot() {
  const parsed = parsePluginManifest({
    id: "ct-personal",
    name: "Personal Agent",
    version: "1.0.0",
    apiVersion: 1,
    backend: { command: ["node", "server.mjs"] },
    permissions: ["backend", "mcp"],
    mcp: {
      callPath: "/mcp/call",
      tools: [
        {
          name: "personal_slack_read",
          description: "Read Slack thread",
          inputSchema: { type: "object" },
          readOnly: true,
        },
        {
          name: "personal_slack_send",
          description: "Send Slack message",
          inputSchema: { type: "object" },
          readOnly: false,
        },
        {
          name: "personal_lesson_manage",
          description: "Delete lesson",
          inputSchema: { type: "object" },
          readOnly: true,
          destructive: true,
        },
      ],
    },
  });
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const snapshot = compileReadOnlyPolicySnapshot([
    { id: "ct-personal", enabled: true, manifest: parsed.manifest },
  ]);
  setReadOnlyPolicySnapshot(snapshot);
  return snapshot;
}

describe("Read-only sandbox across Antigravity, Claude, and OpenCode drivers (CT)", () => {
  afterEach(() => {
    setReadOnlyPolicySnapshot(EMPTY_READ_ONLY_POLICY_SNAPSHOT);
  });

  it("allows tool_search and plugin readOnly tools while blocking writes across readOnlyPolicy helpers", () => {
    installPluginReadOnlySnapshot();
    expect(isToolAllowedInReadOnlySandbox("tool_search")).toBe(true);
    expect(isToolAllowedInReadOnlySandbox("personal_slack_read")).toBe(true);
    expect(isToolAllowedInReadOnlySandbox("personal_slack_send")).toBe(false);
    expect(isToolAllowedInReadOnlySandbox("personal_lesson_manage")).toBe(false);
    expect(isToolAllowedInReadOnlySandbox("delegate_task")).toBe(false);
    expect(isToolAllowedInReadOnlySandbox("tool_call")).toBe(false);
    expect(isToolAllowedInReadOnlySandbox("tool_call", { allowToolCallProxy: true })).toBe(true);
  });

  it("allows read-only t3-code MCP tools in Antigravity under headless readOnly sandbox while denying writes", () => {
    installPluginReadOnlySnapshot();
    const roPolicy = {
      runtimeMode: "approval-required" as const,
      cwd: "/workspace",
      approvalPolicy: "never",
      sandboxPolicy: READ_ONLY_SANDBOX_POLICY,
    };

    expect(
      antigravityPermissionDisposition(roPolicy, {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-1", title: "Run mcp_t3-code_tool_search?", kind: "execute" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }),
    ).toBe("allow");

    expect(
      antigravityPermissionDisposition(roPolicy, {
        sessionId: "s-1",
        toolCall: {
          toolCallId: "tc-2",
          title: "MCP Tool personal_slack_read",
          kind: "execute",
          rawInput: { ServerName: "t3-code", ToolName: "personal_slack_read" },
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }),
    ).toBe("allow");

    // Mutating built-in and plugin tools stay denied
    expect(
      antigravityPermissionDisposition(roPolicy, {
        sessionId: "s-1",
        toolCall: {
          toolCallId: "tc-3",
          title: "MCP Tool personal_slack_send",
          kind: "execute",
          rawInput: { ServerName: "t3-code", ToolName: "personal_slack_send" },
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }),
    ).toBe("deny");

    expect(
      antigravityPermissionDisposition(roPolicy, {
        sessionId: "s-1",
        toolCall: {
          toolCallId: "tc-4",
          title: "MCP Tool delegate_task",
          kind: "execute",
          rawInput: { ServerName: "t3-code", ToolName: "delegate_task" },
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }),
    ).toBe("deny");
  });

  it("includes dynamic plugin readOnly MCP tools in Claude readOnlySandbox allowedTools without wildcard", () => {
    installPluginReadOnlySnapshot();
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-ro-claude"),
        providerSessionId: "sess-1",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: false,
      },
      readOnlySandbox: true,
      allowedTools: [...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS],
    });
    expect(overrides.allowedTools).toContain("mcp__t3-code__personal_slack_read");
    expect(overrides.allowedTools).not.toContain("mcp__t3-code__personal_slack_send");
    expect(overrides.allowedTools).not.toContain("mcp__t3-code__personal_lesson_manage");
    expect(overrides.allowedTools).not.toContain(ClaudeAdapter.CLAUDE_T3_MCP_TOOL_WILDCARD);
  });
});
