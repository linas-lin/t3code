// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CtPluginManifest, CtPluginReadOnlyScriptRuntime } from "../plugins/pluginContract.ts";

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
  readonly sensitivePathPatterns: ReadonlyArray<RegExp>;
}

export interface ReadOnlyPolicySnapshot {
  readonly version: number;
  readonly policies: ReadonlyArray<CompiledReadOnlyPolicy>;
  readonly pluginReadOnlyMcpTools: ReadonlySet<string>;
  /** Lowercased MCP server names sorted longest-first for unambiguous title prefix matching. */
  readonly knownMcpServers: ReadonlyArray<string>;
}

export const EMPTY_READ_ONLY_POLICY_SNAPSHOT: ReadOnlyPolicySnapshot = {
  version: 0,
  policies: [],
  pluginReadOnlyMcpTools: new Set(),
  knownMcpServers: ["t3-code"],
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
  return new RegExp(`^(?:${sorted.map(escapeRegExp).join("|")})[A-Z_]`);
}

export function compileReadOnlyPolicySnapshot(
  records: ReadonlyArray<ReadOnlyPolicySourceRecord>,
): ReadOnlyPolicySnapshot {
  snapshotVersionSeq += 1;
  const version = snapshotVersionSeq;
  const policies: CompiledReadOnlyPolicy[] = [];
  const pluginReadOnlyMcpTools = new Set<string>();
  const knownServerSet = new Set<string>(["t3-code"]);

  for (const record of records) {
    if (!record.enabled || !record.manifest) continue;
    const manifest = record.manifest;
    const permissions = manifest.permissions ?? [];

    if (permissions.includes("mcp") && manifest.mcp) {
      for (const tool of manifest.mcp.tools) {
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
      exactArgSequences: rule.exactArgSequences ?? [],
    }));

    const mcpTools: CompiledReadOnlyMcpRule[] = (rawPolicy.mcpTools ?? []).map((rule) => {
      const servers = new Set<string>();
      for (const rawServer of rule.servers) {
        const lower = rawServer.trim().toLowerCase();
        if (lower.length > 0) {
          servers.add(lower);
          knownServerSet.add(lower);
        }
      }
      return {
        servers,
        tools: new Set(rule.tools ?? []),
        toolPrefixRegex: compileToolPrefixRegex(rule.toolPrefixes),
      };
    });

    const sensitivePathPatterns = (rawPolicy.sensitivePathNames ?? []).map(
      compileSensitivePathPattern,
    );

    policies.push({
      pluginId: record.id,
      matchBoundWorkspace: rawPolicy.workspace.matchBoundWorkspace === true,
      boundWorkspaceRoot,
      boundWorkspaceRealRoot,
      markers: [...(rawPolicy.workspace.markers ?? [])],
      allowBuiltInReadOnlyCommands: rawPolicy.allowBuiltInReadOnlyCommands === true,
      scripts,
      mcpTools,
      sensitivePathPatterns,
    });
  }

  const knownMcpServers = [...knownServerSet].toSorted(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );

  return {
    version,
    policies,
    pluginReadOnlyMcpTools,
    knownMcpServers,
  };
}

export function getReadOnlyPolicySnapshot(): ReadOnlyPolicySnapshot {
  return currentSnapshot;
}

export function setReadOnlyPolicySnapshot(snapshot: ReadOnlyPolicySnapshot): void {
  currentSnapshot = snapshot;
}
