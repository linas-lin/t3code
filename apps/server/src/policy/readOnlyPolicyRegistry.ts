import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";

import { TOOL_CALL, TOOL_SEARCH } from "../mcp/McpToolExposure.ts";
import type { CtPluginManifest } from "../plugins/pluginContract.ts";

const RESERVED_BUILTIN_T3_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...T3_MCP_TOOL_NAMES,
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
  if (
    !added ||
    (currentSnapshot.pluginReadOnlyMcpTools.size === 0 &&
      currentSnapshot.pluginSandboxSafeMcpTools.size === 0)
  ) {
    return;
  }
  const hasOverlap =
    Array.from(currentSnapshot.pluginReadOnlyMcpTools).some((tool) =>
      runtimeReservedBuiltInT3ToolNames.has(tool),
    ) ||
    Array.from(currentSnapshot.pluginSandboxSafeMcpTools).some((tool) =>
      runtimeReservedBuiltInT3ToolNames.has(tool),
    );
  if (!hasOverlap) {
    return;
  }
  const filteredReadOnly = new Set(
    Array.from(currentSnapshot.pluginReadOnlyMcpTools).filter(
      (tool) => !isReservedBuiltInT3ToolName(tool),
    ),
  );
  const filteredSandboxSafe = new Set(
    Array.from(currentSnapshot.pluginSandboxSafeMcpTools).filter(
      (tool) => !isReservedBuiltInT3ToolName(tool),
    ),
  );
  snapshotVersionSeq += 1;
  currentSnapshot = {
    version: snapshotVersionSeq,
    pluginReadOnlyMcpTools: filteredReadOnly,
    pluginSandboxSafeMcpTools: filteredSandboxSafe,
  };
}

function isReservedBuiltInT3ToolName(name: string): boolean {
  return RESERVED_BUILTIN_T3_TOOL_NAMES.has(name) || runtimeReservedBuiltInT3ToolNames.has(name);
}

export interface ReadOnlyPolicySourceRecord {
  readonly id: string;
  readonly enabled: boolean;
  readonly manifest: CtPluginManifest | null;
}

export interface ReadOnlyPolicySnapshot {
  readonly version: number;
  readonly pluginReadOnlyMcpTools: ReadonlySet<string>;
  readonly pluginSandboxSafeMcpTools: ReadonlySet<string>;
}

export const EMPTY_READ_ONLY_POLICY_SNAPSHOT: ReadOnlyPolicySnapshot = {
  version: 0,
  pluginReadOnlyMcpTools: new Set(),
  pluginSandboxSafeMcpTools: new Set(),
};

let snapshotVersionSeq = 0;
let currentSnapshot: ReadOnlyPolicySnapshot = EMPTY_READ_ONLY_POLICY_SNAPSHOT;

export function compileReadOnlyPolicySnapshot(
  records: ReadonlyArray<ReadOnlyPolicySourceRecord>,
): ReadOnlyPolicySnapshot {
  snapshotVersionSeq += 1;
  const version = snapshotVersionSeq;
  const pluginReadOnlyMcpTools = new Set<string>();
  const pluginSandboxSafeMcpTools = new Set<string>();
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
        if (tool.destructive === true) continue;
        if (tool.readOnly === true) {
          pluginReadOnlyMcpTools.add(tool.name);
        } else if (tool.sandboxSafe === true) {
          pluginSandboxSafeMcpTools.add(tool.name);
        }
      }
    }
  }

  return {
    version,
    pluginReadOnlyMcpTools,
    pluginSandboxSafeMcpTools,
  };
}

export function getReadOnlyPolicySnapshot(): ReadOnlyPolicySnapshot {
  return currentSnapshot;
}

export function setReadOnlyPolicySnapshot(snapshot: ReadOnlyPolicySnapshot): void {
  currentSnapshot = snapshot;
}
