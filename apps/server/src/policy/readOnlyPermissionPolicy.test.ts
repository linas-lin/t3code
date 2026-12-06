// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as EffectAcpSchema from "effect-acp/compat";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parsePluginManifest } from "../plugins/pluginContract.ts";
import {
  isSafeReadOnlyAcpRequest,
  isSafeReadOnlyClaudeTool,
  isSafeReadOnlyCommand,
  isSafeReadOnlyMcpTool,
} from "./readOnlyPermissionPolicy.ts";
import {
  compileReadOnlyPolicySnapshot,
  EMPTY_READ_ONLY_POLICY_SNAPSHOT,
} from "./readOnlyPolicyRegistry.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeExecuteRequest(
  commandLine: string,
  overrides?: Partial<EffectAcpSchema.RequestPermissionRequest["toolCall"]>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    toolCall: {
      toolCallId: "call-1",
      title: "Ran command",
      kind: "execute",
      rawInput: { CommandLine: commandLine },
      ...overrides,
    },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  };
}

function makeMcpRequest(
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

function buildDemoPolicySnapshot(options?: {
  readonly boundWorkspaceRoot?: string | null;
  readonly markers?: ReadonlyArray<string>;
  readonly allowBuiltInReadOnlyCommands?: boolean;
}) {
  const manifestRes = parsePluginManifest({
    id: "workspace-policy",
    name: "Workspace Policy",
    version: "1.0.0",
    apiVersion: 1,
    permissions: ["read-only-policy"],
    contributes: {
      readOnlyPolicy: {
        workspace: {
          matchBoundWorkspace: true,
          ...(options?.markers ? { markers: options.markers } : {}),
        },
        allowBuiltInReadOnlyCommands: options?.allowBuiltInReadOnlyCommands ?? true,
        scripts: [
          {
            runtime: "node",
            path: ".agents/skills/query-data/scripts/cli.mjs",
            subcommands: ["profiles", "check", "mysql", "mongo", "--help"],
          },
          {
            runtime: "node",
            path: ".agents/skills/format/scripts/fmt.mjs",
            subcommands: ["--convert", "--check", "--help"],
            leadingValueFlags: ["--file"],
          },
          {
            runtime: "python",
            path: ".agents/skills/link-repo/scripts/repo.py",
            subcommands: ["list", "discover", "status"],
            leadingValueFlags: ["--target"],
          },
          {
            runtime: "python",
            path: ".agents/skills/setup/scripts/steps.py",
            exactArgSequences: [
              ["update", "--hook"],
              ["whats-new", "list"],
              ["whats-new", "check"],
            ],
          },
          {
            runtime: "shell",
            path: ".agents/skills/vpn/scripts/check-status.sh",
          },
        ],
        mcpTools: [
          {
            servers: ["ct-mcp_datadog", "datadog"],
            tools: ["analyze_datadog_logs", "search_datadog_logs"],
          },
          {
            servers: ["ct-mcp_slack", "slack"],
            tools: ["slack_read_thread"],
          },
          {
            servers: ["atlassian", "ct-mcp_atlassian"],
            toolPrefixes: ["get", "search", "list", "fetch", "lookup", "read"],
          },
          {
            servers: ["foo"],
            tools: ["bar_baz"],
          },
          {
            servers: ["foo_bar"],
            tools: ["read_only"],
          },
        ],
        sensitivePathNames: ["relay-secrets.json"],
      },
    },
  });
  if (!manifestRes.ok) {
    throw new Error(`Invalid test manifest: ${manifestRes.error}`);
  }

  const mcpPluginRes = parsePluginManifest({
    id: "bridge-plugin",
    name: "Bridge Plugin",
    version: "1.0.0",
    apiVersion: 1,
    permissions: ["mcp"],
    mcp: {
      callPath: "/mcp/call",
      tools: [
        {
          name: "bridge_list",
          description: "List messages",
          inputSchema: { type: "object" },
          readOnly: true,
        },
        {
          name: "bridge_read_thread",
          description: "Read thread",
          inputSchema: { type: "object" },
          readOnly: true,
          destructive: false,
        },
        {
          name: "bridge_post",
          description: "Post message",
          inputSchema: { type: "object" },
          readOnly: false,
        },
        {
          name: "bridge_danger_read",
          description: "Marked both readOnly and destructive",
          inputSchema: { type: "object" },
          readOnly: true,
          destructive: true,
        },
      ],
    },
  });
  if (!mcpPluginRes.ok) {
    throw new Error(`Invalid test MCP manifest: ${mcpPluginRes.error}`);
  }

  return compileReadOnlyPolicySnapshot([
    {
      id: "workspace-policy",
      enabled: true,
      manifest: manifestRes.manifest,
      boundWorkspaceRoot: options?.boundWorkspaceRoot ?? null,
    },
    {
      id: "bridge-plugin",
      enabled: true,
      manifest: mcpPluginRes.manifest,
    },
  ]);
}

describe("readOnlyPermissionPolicy (fail-closed empty snapshot)", () => {
  it("fails closed for commands and workspace MCP tools when snapshot is empty", () => {
    expect(
      isSafeReadOnlyCommand("rg foo src/", {
        cwd: "/some/workspace",
        snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT,
      }),
    ).toBe(false);
    expect(
      isSafeReadOnlyCommand("node .agents/skills/query-data/scripts/cli.mjs profiles", {
        cwd: "/some/workspace",
        snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT,
      }),
    ).toBe(false);
    expect(
      isSafeReadOnlyMcpTool("atlassian", "getJiraIssue", {
        cwd: "/some/workspace",
        snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT,
      }),
    ).toBe(false);
    expect(
      isSafeReadOnlyMcpTool("t3-code", "bridge_list", {
        cwd: "/some/workspace",
        snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT,
      }),
    ).toBe(false);
  });

  it("allows built-in t3-code read-only tools even when snapshot is empty or outside workspace", () => {
    expect(
      isSafeReadOnlyMcpTool("t3-code", "t3_thread_list", {
        snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT,
      }),
    ).toBe(true);
    expect(
      isSafeReadOnlyAcpRequest(
        { runtimeMode: "approval-required", cwd: null },
        makeMcpRequest("Run mcp_t3-code_t3_thread_read?"),
        { snapshot: EMPTY_READ_ONLY_POLICY_SNAPSHOT },
      ),
    ).toBe(true);
  });
});

describe("dynamic plugin readOnly MCP tools on t3-code", () => {
  it("auto-allows readOnly && !destructive plugin MCP tools anywhere, including via tool_call", () => {
    const snapshot = buildDemoPolicySnapshot();

    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      // Works even with cwd: null or an unrelated project cwd
      const policy = { runtimeMode, cwd: "/unrelated/project" };
      expect(
        isSafeReadOnlyAcpRequest(policy, makeMcpRequest("Run mcp_t3-code_bridge_list?"), {
          snapshot,
        }),
      ).toBe(true);
      expect(
        isSafeReadOnlyAcpRequest(
          policy,
          makeMcpRequest("MCP Tool bridge_read_thread", {
            ServerName: "t3-code",
            ToolName: "bridge_read_thread",
          }),
          { snapshot },
        ),
      ).toBe(true);
      expect(
        isSafeReadOnlyAcpRequest(
          policy,
          makeMcpRequest("Run mcp_t3-code_tool_call?", {
            name: "bridge_list",
            arguments: {},
          }),
          { snapshot },
        ),
      ).toBe(true);
      expect(
        isSafeReadOnlyAcpRequest(
          policy,
          makeMcpRequest("MCP Tool tool_call", {
            ServerName: "t3-code",
            ToolName: "tool_call",
            Arguments: { name: "bridge_read_thread", arguments: {} },
          }),
          { snapshot },
        ),
      ).toBe(true);

      // Mutating or destructive plugin tools must stay blocked
      expect(
        isSafeReadOnlyAcpRequest(policy, makeMcpRequest("Run mcp_t3-code_bridge_post?"), {
          snapshot,
        }),
      ).toBe(false);
      expect(
        isSafeReadOnlyAcpRequest(policy, makeMcpRequest("Run mcp_t3-code_bridge_danger_read?"), {
          snapshot,
        }),
      ).toBe(false);
      expect(
        isSafeReadOnlyAcpRequest(
          policy,
          makeMcpRequest("Run mcp_t3-code_tool_call?", {
            name: "bridge_post",
            arguments: {},
          }),
          { snapshot },
        ),
      ).toBe(false);
    }

    // Claude MCP naming works too
    expect(
      isSafeReadOnlyClaudeTool(
        { runtimeMode: "approval-required", cwd: "/unrelated/project" },
        "mcp__t3-code__bridge_list",
        {},
        { snapshot },
      ),
    ).toBe(true);
    expect(
      isSafeReadOnlyClaudeTool(
        { runtimeMode: "approval-required", cwd: "/unrelated/project" },
        "mcp__t3-code__tool_call",
        { name: "bridge_list", arguments: {} },
        { snapshot },
      ),
    ).toBe(true);
    expect(
      isSafeReadOnlyClaudeTool(
        { runtimeMode: "approval-required", cwd: "/unrelated/project" },
        "mcp__t3-code__bridge_post",
        {},
        { snapshot },
      ),
    ).toBe(false);
  });

  it("ignores mcp tools if plugin is disabled or lacks mcp permission", () => {
    const mcpPluginRes = parsePluginManifest({
      id: "no-perm-mcp",
      name: "No Perm",
      version: "1.0.0",
      apiVersion: 1,
      permissions: ["backend"],
      mcp: {
        callPath: "/mcp/call",
        tools: [
          {
            name: "secret_read",
            description: "Read",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      },
    });
    expect(mcpPluginRes.ok).toBe(true);
    if (!mcpPluginRes.ok) return;

    const snapshot = compileReadOnlyPolicySnapshot([
      { id: "no-perm-mcp", enabled: true, manifest: mcpPluginRes.manifest },
    ]);
    expect(isSafeReadOnlyMcpTool("t3-code", "secret_read", { snapshot })).toBe(false);
  });
});

describe("plugin-declared readOnlyPolicy rules", () => {
  it("matches bound workspace and marker files while keeping non-matching workspaces fail-closed", () => {
    const markerWorkspace = makeTempDir("policy-marker-ws-");
    const markerFile = NodePath.join(markerWorkspace, ".agents/skills/query-data/scripts/cli.mjs");
    NodeFS.mkdirSync(NodePath.dirname(markerFile), { recursive: true });
    NodeFS.writeFileSync(markerFile, "// marker\n", "utf8");

    const boundWorkspace = makeTempDir("policy-bound-ws-");
    const otherWorkspace = makeTempDir("policy-other-ws-");

    const snapshot = buildDemoPolicySnapshot({
      boundWorkspaceRoot: boundWorkspace,
      markers: [".agents/skills/query-data/scripts/cli.mjs"],
    });

    const cmd = `node .agents/skills/query-data/scripts/cli.mjs check --env prod`;
    expect(isSafeReadOnlyCommand(cmd, { cwd: boundWorkspace, snapshot })).toBe(true);
    expect(isSafeReadOnlyCommand(cmd, { cwd: markerWorkspace, snapshot })).toBe(true);
    expect(isSafeReadOnlyCommand(cmd, { cwd: otherWorkspace, snapshot })).toBe(false);
  });

  it("evaluates scripts (subcommands, leadingValueFlags, exactArgSequences, shell), built-in commands, and safety guards", () => {
    const ws = makeTempDir("policy-scripts-ws-");
    const snapshot = buildDemoPolicySnapshot({ boundWorkspaceRoot: ws });

    const safeCommands = [
      `node .agents/skills/query-data/scripts/cli.mjs profiles`,
      [
        `node .agents/skills/query-data/scripts/cli.mjs mysql --env prod --database db --request - <<'JSON'`,
        `{"operation":"query","sql":"SELECT 1"}`,
        `JSON`,
      ].join("\n"),
      `node .agents/skills/format/scripts/fmt.mjs --file notes.md --check`,
      `python3 .agents/skills/link-repo/scripts/repo.py --target hosts status`,
      `python3 .agents/skills/link-repo/scripts/repo.py --target=repos discover`,
      `python3 .agents/skills/setup/scripts/steps.py update --hook`,
      `python3 .agents/skills/setup/scripts/steps.py whats-new list`,
      `bash .agents/skills/vpn/scripts/check-status.sh prod`,
      `.agents/skills/vpn/scripts/check-status.sh prod`,
      `date -u && ls -la .config/notes/ 2>&1; git -C repos/app diff origin/uat..origin/develop -- App.java | nl -ba | sed -n '1,20p'`,
    ];

    for (const cmd of safeCommands) {
      expect(isSafeReadOnlyCommand(cmd, { cwd: ws, snapshot }), cmd).toBe(true);
    }

    const unsafeCommands = [
      `node .agents/skills/query-data/scripts/cli.mjs login --env prod`,
      `node .agents/skills/format/scripts/fmt.mjs --file .env --check`,
      `python3 .agents/skills/link-repo/scripts/repo.py update blueapron`,
      `python3 .agents/skills/link-repo/scripts/repo.py --target`,
      `python3 .agents/skills/setup/scripts/steps.py update --apply`,
      `python3 .agents/skills/setup/scripts/steps.py whats-new list --extra`,
      `node -e "console.log(1)"`,
      `NODE_OPTIONS="--require ./evil.js" node .agents/skills/query-data/scripts/cli.mjs profiles`,
      `echo $(whoami)`,
      `node .agents/skills/query-data/scripts/cli.mjs profiles > out.txt`,
      `git checkout main`,
      `sed -i '' 's/a/b/g' file.txt`,
      // Base and plugin-declared sensitive path blacklists
      `cat .config/query-data/.env`,
      `cat ~/.t3-ct/userdata/relay-secrets.json`,
      `rg token ~/.ssh/id_rsa`,
      `ls -la ~/.t3-ct/userdata/secrets`,
    ];

    for (const cmd of unsafeCommands) {
      expect(isSafeReadOnlyCommand(cmd, { cwd: ws, snapshot }), cmd).toBe(false);
    }
  });

  it("respects allowBuiltInReadOnlyCommands: false", () => {
    const ws = makeTempDir("policy-no-builtin-ws-");
    const snapshot = buildDemoPolicySnapshot({
      boundWorkspaceRoot: ws,
      allowBuiltInReadOnlyCommands: false,
    });

    expect(
      isSafeReadOnlyCommand(`node .agents/skills/query-data/scripts/cli.mjs profiles`, {
        cwd: ws,
        snapshot,
      }),
    ).toBe(true);
    expect(isSafeReadOnlyCommand(`rg foo src/`, { cwd: ws, snapshot })).toBe(false);
    expect(isSafeReadOnlyCommand(`git status`, { cwd: ws, snapshot })).toBe(false);
  });

  it("evaluates workspace-scoped MCP tools (exact, literal prefixes, underscored servers, and longest-server-first)", () => {
    const ws = makeTempDir("policy-mcp-ws-");
    const snapshot = buildDemoPolicySnapshot({ boundWorkspaceRoot: ws });
    const policy = { runtimeMode: "approval-required" as const, cwd: ws };

    expect(
      isSafeReadOnlyAcpRequest(
        policy,
        makeMcpRequest("Run mcp_ct-mcp_datadog_analyze_datadog_logs?"),
        { snapshot },
      ),
    ).toBe(true);
    expect(
      isSafeReadOnlyAcpRequest(
        policy,
        makeMcpRequest("MCP Tool slack_read_thread", {
          ServerName: "ct-mcp_slack",
          ToolName: "slack_read_thread",
        }),
        { snapshot },
      ),
    ).toBe(true);
    // Literal toolPrefixes: getJiraIssue matches ^(?:get|...)[A-Z_] while getaway does not
    expect(isSafeReadOnlyMcpTool("atlassian", "getJiraIssue", { cwd: ws, snapshot })).toBe(true);
    expect(isSafeReadOnlyMcpTool("atlassian", "getaway", { cwd: ws, snapshot })).toBe(false);
    expect(isSafeReadOnlyMcpTool("atlassian", "createJiraIssue", { cwd: ws, snapshot })).toBe(
      false,
    );

    // Longest-server-first disambiguation (`foo_bar` vs `foo`)
    expect(
      isSafeReadOnlyAcpRequest(policy, makeMcpRequest("Run mcp_foo_bar_read_only?"), { snapshot }),
    ).toBe(true);
    expect(
      isSafeReadOnlyAcpRequest(policy, makeMcpRequest("Run mcp_foo_bar_baz?"), { snapshot }),
    ).toBe(false);

    // Mutating MCP tools and explicit approvalPolicy / restrictive sandbox remain blocked
    expect(
      isSafeReadOnlyAcpRequest(
        policy,
        makeMcpRequest("Run mcp_ct-mcp_datadog_create_datadog_notebook?"),
        { snapshot },
      ),
    ).toBe(false);
    expect(
      isSafeReadOnlyAcpRequest(
        { runtimeMode: "approval-required", cwd: ws, approvalPolicy: "on-request" },
        makeExecuteRequest(`node .agents/skills/query-data/scripts/cli.mjs check`),
        { snapshot },
      ),
    ).toBe(false);
    expect(
      isSafeReadOnlyAcpRequest(
        { runtimeMode: "approval-required", cwd: ws, sandboxPolicy: { type: "readOnly" } },
        makeExecuteRequest(`node .agents/skills/query-data/scripts/cli.mjs check`),
        { snapshot },
      ),
    ).toBe(false);

    // Claude MCP check
    expect(
      isSafeReadOnlyClaudeTool(
        policy,
        "mcp__ct-mcp_datadog__search_datadog_logs",
        {},
        { snapshot },
      ),
    ).toBe(true);
    expect(
      isSafeReadOnlyClaudeTool(policy, "mcp__ct-mcp_slack__slack_send_message", {}, { snapshot }),
    ).toBe(false);
  });
});
