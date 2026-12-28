import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { unknownRecord, type AcpRuntimePolicy } from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";

import { TOOL_CALL, TOOL_SEARCH } from "../mcp/McpToolExposure.ts";
import {
  getReadOnlyPolicySnapshot,
  type ReadOnlyPolicySnapshot,
} from "./readOnlyPolicyRegistry.ts";

export interface ReadOnlyPolicyInput {
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}

export interface ReadOnlyPolicyEvaluationOptions {
  readonly cwd?: string | null | undefined;
  readonly snapshot?: ReadOnlyPolicySnapshot | undefined;
  readonly toolInput?: Record<string, unknown> | undefined;
  /** When true, also allows `sandboxSafe && !destructive` plugin tools (enforced sandboxes only). */
  readonly includeSandboxSafe?: boolean | undefined;
}

function isPolicyEligibleForReadOnlyAutoAllow(policy: ReadOnlyPolicyInput): boolean {
  if (policy.runtimeMode === "full-access") return false;
  if (policy.approvalPolicy !== undefined && policy.approvalPolicy !== "never") {
    return false;
  }
  const sandboxType = unknownRecord(policy.sandboxPolicy)?.type;
  if (sandboxType === "readOnly") {
    return policy.approvalPolicy === "never";
  }
  if (
    sandboxType !== undefined &&
    sandboxType !== "dangerFullAccess" &&
    sandboxType !== "externalSandbox"
  ) {
    return false;
  }
  return true;
}

const READ_ONLY_T3_CODE_TOOLS = new Set([
  TOOL_SEARCH,
  "ci_logs",
  "list_issues",
  "list_scheduled_tasks",
  "list_thread_issues",
  "list_thread_pull_requests",
  "orchestrator_capabilities",
  "pull_request_list",
  "pull_request_read",
  "read_issue",
  "read_pull_request_guide",
  "t3_background_wait",
  "t3_environment_links",
  "t3_environment_read",
  "t3_mcp_servers_read",
  "t3_project_list",
  "t3_project_read",
  "t3_theme_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_wait",
  "t3_widget_list",
  "t3_worktree_list",
  "t3_worktree_status",
]);

export function isToolAllowedInReadOnlySandbox(
  toolName: string,
  options?: {
    readonly snapshot?: ReadOnlyPolicySnapshot | undefined;
    readonly allowToolCallProxy?: boolean | undefined;
  },
): boolean {
  const tool = toolName.trim();
  if (!tool) return false;
  if (tool === TOOL_CALL) {
    return options?.allowToolCallProxy === true;
  }
  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  return (
    READ_ONLY_T3_CODE_TOOLS.has(tool) ||
    snapshot.pluginReadOnlyMcpTools.has(tool) ||
    snapshot.pluginSandboxSafeMcpTools.has(tool)
  );
}

function isSafeT3CodeMcpTool(
  tool: string,
  toolInput: Record<string, unknown> | undefined,
  snapshot: ReadOnlyPolicySnapshot,
  includeSandboxSafe: boolean,
): boolean {
  const matches = (name: string) =>
    READ_ONLY_T3_CODE_TOOLS.has(name) ||
    snapshot.pluginReadOnlyMcpTools.has(name) ||
    (includeSandboxSafe && snapshot.pluginSandboxSafeMcpTools.has(name));
  if (tool === TOOL_CALL) {
    const target = typeof toolInput?.name === "string" ? toolInput.name.trim() : "";
    if (target.length === 0 || target === TOOL_CALL || target === TOOL_SEARCH) {
      return false;
    }
    return matches(target);
  }
  return matches(tool);
}

export function isSafeReadOnlyMcpTool(
  serverName: string,
  toolName: string,
  options?: ReadOnlyPolicyEvaluationOptions,
): boolean {
  const server = serverName.trim().toLowerCase();
  const tool = toolName.trim();
  if (server !== "t3-code" || !tool) return false;

  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  return isSafeT3CodeMcpTool(
    tool,
    options?.toolInput,
    snapshot,
    options?.includeSandboxSafe === true,
  );
}

const ANTIGRAVITY_DIRECT_T3_MCP_TITLE = /^Run mcp_t3-code_(?<tool>[A-Za-z0-9_]+)\??$/;
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;
const CLAUDE_MCP_TOOL_NAME = /^mcp__(?<server>[A-Za-z0-9_-]+)__(?<tool>[A-Za-z0-9_]+)$/;

function isSafeReadOnlyAcpMcpRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
  snapshot: ReadOnlyPolicySnapshot,
  includeSandboxSafe: boolean,
): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      typeof rawInput?.ServerName === "string" &&
      rawInput.ToolName === proxiedTool &&
      isSafeReadOnlyMcpTool(rawInput.ServerName, proxiedTool, {
        snapshot,
        toolInput: unknownRecord(rawInput.Arguments),
        includeSandboxSafe,
      })
    );
  }
  if (typeof rawInput?.CommandLine === "string") return false;
  const directTool = ANTIGRAVITY_DIRECT_T3_MCP_TITLE.exec(title)?.groups?.tool;
  if (!directTool) return false;
  return isSafeReadOnlyMcpTool("t3-code", directTool, {
    snapshot,
    toolInput: rawInput,
    includeSandboxSafe,
  });
}

function isHeadlessReadOnlySandboxPolicy(policy: ReadOnlyPolicyInput): boolean {
  return (
    policy.approvalPolicy === "never" && unknownRecord(policy.sandboxPolicy)?.type === "readOnly"
  );
}

/**
 * Allows built-in `t3-code` read-only tools and plugin MCP tools declared as `readOnly`
 * (and non-destructive) in `approval-required` / `auto-accept-edits` / `auto` modes
 * without requiring `full-access`. `sandboxSafe` local-artifact tools are included only
 * inside enforced headless sandboxes, never in interactive `approval-required` sessions.
 */
export function isSafeReadOnlyAcpRequest(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
  options?: { readonly snapshot?: ReadOnlyPolicySnapshot | undefined },
): boolean {
  if (!isPolicyEligibleForReadOnlyAutoAllow(policy)) {
    return false;
  }
  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  return isSafeReadOnlyAcpMcpRequest(request, snapshot, isHeadlessReadOnlySandboxPolicy(policy));
}

export function isSafeReadOnlyClaudeTool(
  policy: ReadOnlyPolicyInput,
  toolName: string,
  toolInput: unknown,
  options?: { readonly snapshot?: ReadOnlyPolicySnapshot | undefined },
): boolean {
  if (!isPolicyEligibleForReadOnlyAutoAllow(policy)) {
    return false;
  }
  const mcp = CLAUDE_MCP_TOOL_NAME.exec(toolName)?.groups;
  if (!mcp?.server || !mcp.tool) {
    return false;
  }
  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  return isSafeReadOnlyMcpTool(mcp.server, mcp.tool, {
    snapshot,
    toolInput: unknownRecord(toolInput),
    includeSandboxSafe: isHeadlessReadOnlySandboxPolicy(policy),
  });
}
