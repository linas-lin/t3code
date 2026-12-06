import type * as EffectAcpSchema from "effect-acp/compat";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parsePluginManifest } from "../plugins/pluginContract.ts";
import {
  compileReadOnlyPolicySnapshot,
  EMPTY_READ_ONLY_POLICY_SNAPSHOT,
  setReadOnlyPolicySnapshot,
} from "../policy/readOnlyPolicyRegistry.ts";
import { antigravityPermissionDisposition } from "../provider/acp/AntigravityAcpSupport.ts";

afterEach(() => {
  setReadOnlyPolicySnapshot(EMPTY_READ_ONLY_POLICY_SNAPSHOT);
});

function makeMcpPermissionRequest(
  title: string,
  rawInput?: Record<string, unknown>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    toolCall: {
      toolCallId: "call-1",
      title,
      kind: "execute",
      ...(rawInput === undefined ? {} : { rawInput }),
    },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  };
}

describe("antigravityPermissionDisposition with plugin read-only registry (CT)", () => {
  it("auto-allows readOnly plugin MCP tools on t3-code (direct, proxied, and tool_call) in auto, auto-accept-edits, and approval-required", () => {
    const parsed = parsePluginManifest({
      id: "chat-bridge",
      name: "Chat Bridge",
      version: "1.0.0",
      apiVersion: 1,
      backend: { command: ["node", "server.mjs"] },
      permissions: ["backend", "mcp"],
      mcp: {
        callPath: "/mcp/call",
        tools: [
          {
            name: "chat_list",
            description: "List messages",
            inputSchema: { type: "object" },
            readOnly: true,
          },
          {
            name: "chat_post",
            description: "Send message",
            inputSchema: { type: "object" },
            readOnly: false,
          },
        ],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    setReadOnlyPolicySnapshot(
      compileReadOnlyPolicySnapshot([
        { id: "chat-bridge", enabled: true, manifest: parsed.manifest },
      ]),
    );

    for (const runtimeMode of ["auto", "auto-accept-edits", "approval-required"] as const) {
      const policy = { runtimeMode, cwd: "/unrelated/project" };

      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("Run mcp_t3-code_chat_list?"),
        ),
      ).toBe("allow");
      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("MCP Tool chat_list", {
            ServerName: "t3-code",
            ToolName: "chat_list",
          }),
        ),
      ).toBe("allow");
      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("Run mcp_t3-code_tool_call?", {
            name: "chat_list",
            arguments: {},
          }),
        ),
      ).toBe("allow");
      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("MCP Tool tool_call", {
            ServerName: "t3-code",
            ToolName: "tool_call",
            Arguments: { name: "chat_list", arguments: {} },
          }),
        ),
      ).toBe("allow");

      // Mutating plugin MCP tool still requires user approval
      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("Run mcp_t3-code_chat_post?"),
        ),
      ).toBe("ask");
      expect(
        antigravityPermissionDisposition(
          policy,
          makeMcpPermissionRequest("Run mcp_t3-code_tool_call?", {
            name: "chat_post",
            arguments: {},
          }),
        ),
      ).toBe("ask");
    }
  });
});
