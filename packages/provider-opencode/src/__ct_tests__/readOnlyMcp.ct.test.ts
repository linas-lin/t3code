import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { describe, expect, it } from "vite-plus/test";
import { openCodePermissionRules } from "../server/adapter.ts";

describe("OpenCode readOnly sandbox MCP permissions (CT)", () => {
  it("allows t3-code_* MCP permissions under headless readOnly while denying bash, edit, webfetch, and unknown tools", () => {
    const rules = openCodePermissionRules(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        cwd: "/workspace",
        runtimeMode: "approval-required",
        interactionMode: "default",
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "readOnly",
          access: { type: "fullAccess" },
          networkAccess: false,
        },
      }),
    );
    const evaluate = (permission: string) => {
      let action = "ask";
      for (const rule of rules) {
        const matched =
          rule.permission === "*" ||
          rule.permission === permission ||
          (rule.permission.endsWith("*") && permission.startsWith(rule.permission.slice(0, -1)));
        if (matched && rule.pattern === "*") {
          action = rule.action;
        }
      }
      return action;
    };
    expect(evaluate("read")).toBe("allow");
    expect(evaluate("t3-code_tool_search")).toBe("allow");
    expect(evaluate("t3-code_personal_slack_read")).toBe("allow");
    expect(evaluate("bash")).toBe("deny");
    expect(evaluate("edit")).toBe("deny");
    expect(evaluate("webfetch")).toBe("deny");
    expect(evaluate("unknown_plugin_tool")).toBe("deny");
  });
});
