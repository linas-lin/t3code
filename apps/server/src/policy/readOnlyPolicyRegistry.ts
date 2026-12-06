// @effect-diagnostics nodeBuiltinImport:off
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { TOOL_CALL, TOOL_SEARCH } from "../mcp/McpToolExposure.ts";
import type { CtPluginManifest, CtPluginReadOnlyScriptRuntime } from "../plugins/pluginContract.ts";

const PERSONAL_BUILTIN_T3_TOOL_NAMES = [
  "personal_memory_search",
  "personal_memory_note",
  "personal_lesson_update",
  "personal_working_update",
  "personal_thread_privacy",
  "personal_reflect_now",
  "personal_tasks_list",
  "personal_task_upsert",
  "personal_heartbeat_stats",
  "personal_task_trigger",
  "personal_feedback_summary",
] as const;

export const RESERVED_BUILTIN_T3_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...T3_MCP_TOOL_NAMES,
  ...PERSONAL_BUILTIN_T3_TOOL_NAMES,
  TOOL_CALL,
  TOOL_SEARCH,
  "t3_feedback",
]);

const runtimeReservedBuiltInT3ToolNames = new Set<string>();

export function registerReservedBuiltInMcpTools(names: Iterable<string>): void {
  let added = false;
  for (const name of names) {
    if (name.length > 0 && !runtimeReservedBuiltInT3ToolNames.has(name)) {
      runtimeReservedBuiltInT3ToolNames.add(name);
      added = true;
    }
  }
  if (!added || currentSnapshot.pluginReadOnlyMcpTools.size === 0) {
    return;
  }
  const hasOverlap = Array.from(currentSnapshot.pluginReadOnlyMcpTools).some((tool) =>
    runtimeReservedBuiltInT3ToolNames.has(tool),
  );
  if (!hasOverlap) {
    return;
  }
  const filteredTools = new Set(
    Array.from(currentSnapshot.pluginReadOnlyMcpTools).filter(
      (tool) => !isReservedBuiltInT3ToolName(tool),
    ),
  );
  snapshotVersionSeq += 1;
  currentSnapshot = {
    version: snapshotVersionSeq,
    policies: currentSnapshot.policies,
    pluginReadOnlyMcpTools: filteredTools,
  };
}

function isReservedBuiltInT3ToolName(name: string): boolean {
  return RESERVED_BUILTIN_T3_TOOL_NAMES.has(name) || runtimeReservedBuiltInT3ToolNames.has(name);
}

export interface ReadOnlyPolicySourceRecord {
  readonly id: string;
  readonly enabled: boolean;
  readonly manifest: CtPluginManifest | null;
  readonly boundWorkspaceRoot?: string | null | undefined;
}

export interface CompiledReadOnlyScriptRule {
  readonly runtime: CtPluginReadOnlyScriptRuntime;
  readonly path: string;
  readonly subcommands: ReadonlySet<string> | null;
  readonly leadingValueFlags: ReadonlySet<string>;
  readonly disallowedFlags: ReadonlyArray<string>;
  readonly exactArgSequences: ReadonlyArray<ReadonlyArray<string>>;
}

export interface CompiledReadOnlyMcpRule {
  readonly servers: ReadonlySet<string>;
  readonly tools: ReadonlySet<string>;
  readonly toolPrefixRegex: RegExp | null;
}

export interface CompiledReadOnlyPolicy {
  readonly pluginId: string;
  readonly matchBoundWorkspace: boolean;
  readonly boundWorkspaceRoot: string | null;
  readonly boundWorkspaceRealRoot: string | null;
  readonly markers: ReadonlyArray<string>;
  readonly allowBuiltInReadOnlyCommands: boolean;
  readonly scripts: ReadonlyArray<CompiledReadOnlyScriptRule>;
  readonly mcpTools: ReadonlyArray<CompiledReadOnlyMcpRule>;
  readonly sensitivePathNames: ReadonlyArray<string>;
  readonly sensitivePathPatterns: ReadonlyArray<RegExp>;
}

export interface ReadOnlyPolicySnapshot {
  readonly version: number;
  readonly policies: ReadonlyArray<CompiledReadOnlyPolicy>;
  readonly pluginReadOnlyMcpTools: ReadonlySet<string>;
}

export const EMPTY_READ_ONLY_POLICY_SNAPSHOT: ReadOnlyPolicySnapshot = {
  version: 0,
  policies: [],
  pluginReadOnlyMcpTools: new Set(),
};

let snapshotVersionSeq = 0;
let currentSnapshot: ReadOnlyPolicySnapshot = EMPTY_READ_ONLY_POLICY_SNAPSHOT;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSensitivePathPattern(name: string): RegExp {
  return new RegExp(`(?:^|[/\\\\])${escapeRegExp(name)}(?:[/\\\\]|$)`, "i");
}

function compileToolPrefixRegex(prefixes: ReadonlyArray<string> | undefined): RegExp | null {
  if (!prefixes || prefixes.length === 0) return null;
  const sorted = [...new Set(prefixes)].toSorted(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );
  const branches = sorted.map((prefix) =>
    prefix.endsWith("_") ? `${escapeRegExp(prefix)}[A-Za-z0-9]` : `${escapeRegExp(prefix)}[A-Z_]`,
  );
  return new RegExp(`^(?:${branches.join("|")})`);
}

export function compileReadOnlyPolicySnapshot(
  records: ReadonlyArray<ReadOnlyPolicySourceRecord>,
): ReadOnlyPolicySnapshot {
  snapshotVersionSeq += 1;
  const version = snapshotVersionSeq;
  const policies: CompiledReadOnlyPolicy[] = [];
  const pluginReadOnlyMcpTools = new Set<string>();
  const claimedMcpToolNames = new Set<string>();

  for (const record of records) {
    if (!record.enabled || !record.manifest) continue;
    const manifest = record.manifest;
    const permissions = manifest.permissions ?? [];

    if (manifest.backend !== undefined && permissions.includes("mcp") && manifest.mcp) {
      for (const tool of manifest.mcp.tools) {
        if (isReservedBuiltInT3ToolName(tool.name)) {
          continue;
        }
        if (claimedMcpToolNames.has(tool.name)) {
          continue;
        }
        claimedMcpToolNames.add(tool.name);
        if (tool.readOnly === true && tool.destructive !== true) {
          pluginReadOnlyMcpTools.add(tool.name);
        }
      }
    }

    const rawPolicy = manifest.contributes?.readOnlyPolicy;
    if (!permissions.includes("read-only-policy") || !rawPolicy) {
      continue;
    }

    const boundRootRaw =
      typeof record.boundWorkspaceRoot === "string" ? record.boundWorkspaceRoot.trim() : "";
    const boundWorkspaceRoot = boundRootRaw.length > 0 ? NodePath.resolve(boundRootRaw) : null;
    let boundWorkspaceRealRoot = boundWorkspaceRoot;
    if (boundWorkspaceRoot !== null) {
      try {
        boundWorkspaceRealRoot = NodeFS.realpathSync(boundWorkspaceRoot);
      } catch {
        boundWorkspaceRealRoot = boundWorkspaceRoot;
      }
    }

    const scripts: CompiledReadOnlyScriptRule[] = (rawPolicy.scripts ?? []).map((rule) => ({
      runtime: rule.runtime,
      path: rule.path,
      subcommands: rule.subcommands ? new Set(rule.subcommands) : null,
      leadingValueFlags: new Set(rule.leadingValueFlags ?? []),
      disallowedFlags: [...(rule.disallowedFlags ?? [])],
      exactArgSequences: rule.exactArgSequences ?? [],
    }));

    const mcpTools: CompiledReadOnlyMcpRule[] = (rawPolicy.mcpTools ?? []).map((rule) => {
      const servers = new Set<string>();
      for (const rawServer of rule.servers) {
        const lower = rawServer.trim().toLowerCase();
        if (lower.length > 0 && lower !== "t3-code" && !lower.startsWith("t3-code_")) {
          servers.add(lower);
        }
      }
      return {
        servers,
        tools: new Set(rule.tools ?? []),
        toolPrefixRegex: compileToolPrefixRegex(rule.toolPrefixes),
      };
    });

    const sensitivePathNames = [...(rawPolicy.sensitivePathNames ?? [])];
    const sensitivePathPatterns = sensitivePathNames.map(compileSensitivePathPattern);

    policies.push({
      pluginId: record.id,
      matchBoundWorkspace: rawPolicy.workspace.matchBoundWorkspace === true,
      boundWorkspaceRoot,
      boundWorkspaceRealRoot,
      markers: [...(rawPolicy.workspace.markers ?? [])],
      allowBuiltInReadOnlyCommands: rawPolicy.allowBuiltInReadOnlyCommands === true,
      scripts,
      mcpTools,
      sensitivePathNames,
      sensitivePathPatterns,
    });
  }

  return {
    version,
    policies,
    pluginReadOnlyMcpTools,
  };
}

export function getReadOnlyPolicySnapshot(): ReadOnlyPolicySnapshot {
  return currentSnapshot;
}

export function setReadOnlyPolicySnapshot(snapshot: ReadOnlyPolicySnapshot): void {
  currentSnapshot = snapshot;
}
