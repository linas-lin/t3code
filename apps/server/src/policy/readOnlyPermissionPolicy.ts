// @effect-diagnostics nodeBuiltinImport:off
import type { RuntimeMode } from "@t3tools/contracts";
import { unknownRecord, type AcpRuntimePolicy } from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { TOOL_CALL, TOOL_SEARCH } from "../mcp/McpToolExposure.ts";
import {
  type CompiledReadOnlyPolicy,
  type CompiledReadOnlyScriptRule,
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
}

const WORKSPACE_CACHE_MAX_ENTRIES = 256;
const workspacePolicyMatchCache = new Map<string, boolean>();
let cachedSnapshotVersion = -1;

function realpathSafe(targetPath: string): string {
  try {
    return NodeFS.realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

function matchesCompiledPolicy(
  resolvedCwd: string,
  realCwd: string,
  policy: CompiledReadOnlyPolicy,
  snapshotVersion: number,
): boolean {
  if (
    policy.matchBoundWorkspace &&
    policy.boundWorkspaceRoot !== null &&
    (policy.boundWorkspaceRoot === resolvedCwd ||
      policy.boundWorkspaceRoot === realCwd ||
      (policy.boundWorkspaceRealRoot !== null && policy.boundWorkspaceRealRoot === realCwd))
  ) {
    return true;
  }
  if (policy.markers.length === 0) {
    return false;
  }

  if (cachedSnapshotVersion !== snapshotVersion) {
    workspacePolicyMatchCache.clear();
    cachedSnapshotVersion = snapshotVersion;
  }

  const cacheKey = `${policy.pluginId}::${resolvedCwd}`;
  const cached = workspacePolicyMatchCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let matched = false;
  for (const marker of policy.markers) {
    try {
      if (NodeFS.statSync(NodePath.join(resolvedCwd, marker)).isFile()) {
        matched = true;
        break;
      }
    } catch {
      // ignore missing marker
    }
  }

  if (workspacePolicyMatchCache.size >= WORKSPACE_CACHE_MAX_ENTRIES) {
    workspacePolicyMatchCache.clear();
  }
  workspacePolicyMatchCache.set(cacheKey, matched);
  return matched;
}

function resolveMatchedPolicies(
  cwd: string | null | undefined,
  snapshot: ReadOnlyPolicySnapshot,
): ReadonlyArray<CompiledReadOnlyPolicy> {
  if (typeof cwd !== "string" || snapshot.policies.length === 0) {
    return [];
  }
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const resolvedCwd = NodePath.resolve(trimmed);
  const realCwd = realpathSafe(resolvedCwd);
  const matched: CompiledReadOnlyPolicy[] = [];
  for (const policy of snapshot.policies) {
    if (matchesCompiledPolicy(resolvedCwd, realCwd, policy, snapshot.version)) {
      matched.push(policy);
    }
  }
  return matched;
}

function isPolicyEligibleForReadOnlyAutoAllow(policy: ReadOnlyPolicyInput): boolean {
  if (policy.runtimeMode === "full-access") return false;
  if (policy.approvalPolicy !== undefined && policy.approvalPolicy !== "never") {
    return false;
  }
  const sandboxType = unknownRecord(policy.sandboxPolicy)?.type;
  if (
    sandboxType !== undefined &&
    sandboxType !== "dangerFullAccess" &&
    sandboxType !== "externalSandbox"
  ) {
    return false;
  }
  return true;
}

const SIMPLE_READ_ONLY_BINARIES = new Set([
  "date",
  "pwd",
  "echo",
  "printf",
  "ls",
  "wc",
  "nl",
  "head",
  "tail",
  "sort",
  "uniq",
  "cut",
  "tr",
  "rg",
  "grep",
  "cat",
  "which",
  "jq",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "show",
  "diff",
  "grep",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "merge-base",
  "for-each-ref",
  "cat-file",
  "fetch",
]);

const SAFE_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "--show-current",
  "--no-color",
  "--color",
]);

const SAFE_STDERR_REDIRECT_TOKENS = new Set(["2>&1", "2>/dev/null"]);

const BASE_SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[/\\])\.env(?:\.[^/\\]*)?$/i,
  /(?:^|[/\\])secrets(?:[/\\]|$)/i,
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/i,
  /(?:^|[/\\])id_(?:rsa|ed25519|ecdsa)/i,
  /(?:^|[/\\])credentials(?:\.[^/\\]*)?$/i,
  /(?:^|[/\\])\.netrc$/i,
  /(?:^|[/\\])\.aws(?:[/\\]|$)/i,
  /(?:^|[/\\])keychain/i,
];

function normalizeRelativeScriptPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  const withoutDotPrefix = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  if (withoutDotPrefix.includes("..")) return null;
  return withoutDotPrefix;
}

function collectExtraSensitivePathPatterns(
  policies: ReadonlyArray<CompiledReadOnlyPolicy>,
): ReadonlyArray<RegExp> {
  const extra: RegExp[] = [];
  for (const policy of policies) {
    for (const pattern of policy.sensitivePathPatterns) {
      extra.push(pattern);
    }
  }
  return extra;
}

function hasSensitivePathArg(
  args: ReadonlyArray<string>,
  extraPatterns: ReadonlyArray<RegExp>,
): boolean {
  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;
    for (const pattern of BASE_SENSITIVE_PATH_PATTERNS) {
      if (pattern.test(trimmed)) return true;
    }
    for (const pattern of extraPatterns) {
      if (pattern.test(trimmed)) return true;
    }
  }
  return false;
}

/**
 * Strip strictly single-quoted heredocs (`<<'TAG'` / `<<-'TAG'`) whose body has no shell expansion.
 * Any unquoted/double-quoted heredoc or unclosed heredoc causes rejection (`null`).
 */
function stripSafeSingleQuotedHeredocs(command: string): string | null {
  if (!command.includes("<<")) return command;
  const lines = command.split("\n");
  const outLines: Array<string> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const pendingTags: Array<{ readonly tag: string; readonly stripTabs: boolean }> = [];
    let rebuilt = "";
    let inSingle = false;
    let inDouble = false;

    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j]!;
      if (inSingle) {
        rebuilt += ch;
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        rebuilt += ch;
        if (ch === "\\" && j + 1 < line.length) {
          rebuilt += line[j + 1]!;
          j += 1;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (ch === "\\" && j + 1 < line.length) {
        rebuilt += ch + line[j + 1]!;
        j += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        rebuilt += ch;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        rebuilt += ch;
        continue;
      }
      if (ch === "<" && line[j + 1] === "<") {
        // Reject here-strings (`<<<`) and any non-single-quoted heredoc (`<<EOF`, `<<"EOF"`).
        const rest = line.slice(j);
        const match = /^<<(-?)\s*'([A-Za-z0-9_-]+)'/.exec(rest);
        if (!match || !match[2]) {
          return null;
        }
        pendingTags.push({ tag: match[2], stripTabs: match[1] === "-" });
        rebuilt += " ";
        j += match[0].length - 1;
        continue;
      }
      rebuilt += ch;
    }

    outLines.push(rebuilt);

    for (const pending of pendingTags) {
      let closed = false;
      while (i + 1 < lines.length) {
        i += 1;
        const candidate = lines[i] ?? "";
        const normalizedCandidate = pending.stripTabs ? candidate.replace(/^\t+/, "") : candidate;
        if (normalizedCandidate === pending.tag) {
          closed = true;
          break;
        }
      }
      if (!closed) return null;
    }
  }

  return outLines.join("\n");
}

/**
 * Lex a shell command into segments separated by `&&`, `||`, `;`, `|`, or `\n`.
 * Rejects command substitution, process substitution, subshells, backgrounding,
 * unclosed quotes, and file redirections (other than literal `2>&1` and `2>/dev/null`).
 */
function parseSafeShellSegments(rawCommand: string): ReadonlyArray<ReadonlyArray<string>> | null {
  const normalized = rawCommand.replace(/\r\n/g, "\n").trim();
  if (!normalized || normalized.includes("\r")) return null;

  const withoutHeredocs = stripSafeSingleQuotedHeredocs(normalized);
  if (withoutHeredocs === null) return null;

  const segments: Array<Array<string>> = [];
  let currentSegment: Array<string> = [];
  let currentToken = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = () => {
    if (hasToken) {
      currentSegment.push(currentToken);
      currentToken = "";
      hasToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < withoutHeredocs.length; i += 1) {
    const ch = withoutHeredocs[i]!;
    const next = withoutHeredocs[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentToken += ch;
        hasToken = true;
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        // Keep escaped characters literal inside double quotes
        currentToken += next;
        hasToken = true;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        currentToken += ch;
        hasToken = true;
      }
      continue;
    }

    // Outside quotes
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      if (next === "\n") {
        // Line continuation
        i += 1;
        continue;
      }
      currentToken += next;
      hasToken = true;
      i += 1;
      continue;
    }

    // Reject command/process substitution, subshells, brace groups
    if (ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }
    if (ch === "$" && next === "(") {
      return null;
    }

    // Allow only exact safe stderr redirections (`2>&1`, `2>/dev/null`) as standalone tokens
    if (!hasToken && ch === "2" && next === ">") {
      if (withoutHeredocs.startsWith("2>&1", i)) {
        const after = withoutHeredocs[i + 4];
        if (after === undefined || /[\s;|&]/.test(after)) {
          currentSegment.push("2>&1");
          i += 3;
          continue;
        }
      }
      if (withoutHeredocs.startsWith("2>/dev/null", i)) {
        const after = withoutHeredocs[i + 11];
        if (after === undefined || /[\s;|&]/.test(after)) {
          currentSegment.push("2>/dev/null");
          i += 10;
          continue;
        }
      }
      return null;
    }

    // Reject any other redirections
    if (ch === ">" || ch === "<") {
      return null;
    }

    // Command separators: &&, ||, |, ;, \n
    if (ch === "&") {
      if (next === "&") {
        flushSegment();
        i += 1;
        continue;
      }
      // Single `&` (backgrounding) is disallowed
      return null;
    }
    if (ch === "|") {
      flushSegment();
      if (next === "|") {
        i += 1;
      }
      continue;
    }
    if (ch === ";" || ch === "\n") {
      flushSegment();
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return null;
  flushSegment();
  return segments.length > 0 ? segments : null;
}

function isSafeSedSegment(
  args: ReadonlyArray<string>,
  extraSensitivePatterns: ReadonlyArray<RegExp>,
): boolean {
  if (hasSensitivePathArg(args, extraSensitivePatterns)) return false;
  let hasQuietPrintFlag = false;
  for (const arg of args) {
    if (
      arg === "-i" ||
      arg.startsWith("-i") ||
      arg === "--in-place" ||
      arg.startsWith("--in-place=")
    ) {
      return false;
    }
    if (arg === "-f" || arg === "--file" || arg.startsWith("--file=")) {
      return false;
    }
    if (arg === "-n" || arg === "--quiet" || arg === "--silent") {
      hasQuietPrintFlag = true;
    }
  }
  if (!hasQuietPrintFlag) return false;
  // Disallow sed write commands (`w` / `W`) or execute (`e`) in expressions
  const nonFlagArgs = args.filter((a) => !a.startsWith("-"));
  if (nonFlagArgs.length === 0) return false;
  const scriptExpr = nonFlagArgs[0] ?? "";
  return /^[0-9$,\s;p!=q]+$/.test(scriptExpr);
}

function isSafeGitSegment(
  args: ReadonlyArray<string>,
  extraSensitivePatterns: ReadonlyArray<RegExp>,
): boolean {
  if (args.length === 0) return false;
  let idx = 0;

  while (idx < args.length) {
    const token = args[idx]!;
    if (token === "-C") {
      const dir = args[idx + 1];
      if (!dir || dir.includes("..") || hasSensitivePathArg([dir], extraSensitivePatterns)) {
        return false;
      }
      idx += 2;
      continue;
    }
    if (token === "--no-pager") {
      idx += 1;
      continue;
    }
    // Reject arbitrary git global flags like `-c core.sshCommand=...` or `--git-dir=...`
    if (token.startsWith("-")) return false;
    break;
  }

  const subcommand = args[idx];
  if (!subcommand) return false;
  const rest = args.slice(idx + 1);
  if (hasSensitivePathArg(rest, extraSensitivePatterns)) return false;

  if (subcommand === "branch") {
    return rest.every((token) => SAFE_GIT_BRANCH_FLAGS.has(token));
  }

  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;

  // Guard against `git diff --output=...` or `git show --output=...` writing files
  for (const token of rest) {
    if (token === "--output" || token.startsWith("--output=")) return false;
  }
  return true;
}

function matchesScriptRule(
  rule: CompiledReadOnlyScriptRule,
  normalizedScript: string,
  rest: ReadonlyArray<string>,
  extraSensitivePatterns: ReadonlyArray<RegExp>,
): boolean {
  if (rule.path !== normalizedScript) return false;
  if (hasSensitivePathArg(rest, extraSensitivePatterns)) return false;

  for (const seq of rule.exactArgSequences) {
    if (rest.length === seq.length && seq.every((token, index) => rest[index] === token)) {
      return true;
    }
  }

  if (rule.subcommands !== null) {
    if (rule.subcommands.has("*")) return true;
    let subIdx = 0;
    while (subIdx < rest.length) {
      const token = rest[subIdx]!;
      if (rule.leadingValueFlags.has(token)) {
        if (subIdx + 1 >= rest.length) return false;
        subIdx += 2;
        continue;
      }
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0 && rule.leadingValueFlags.has(token.slice(0, eqIdx))) {
        subIdx += 1;
        continue;
      }
      break;
    }
    const subcommand = rest[subIdx];
    return subcommand !== undefined && rule.subcommands.has(subcommand);
  }

  // Shell scripts without declared subcommands/exactArgSequences allow invocation with non-sensitive args;
  // node/python scripts fail closed unless subcommands or exactArgSequences are declared.
  return rule.runtime === "shell" && rule.exactArgSequences.length === 0;
}

function matchesPolicyScriptSegment(
  policies: ReadonlyArray<CompiledReadOnlyPolicy>,
  runtime: CompiledReadOnlyScriptRule["runtime"],
  scriptArg: string,
  rest: ReadonlyArray<string>,
  extraSensitivePatterns: ReadonlyArray<RegExp>,
): boolean {
  const normalizedScript = normalizeRelativeScriptPath(scriptArg);
  if (!normalizedScript) return false;
  for (const policy of policies) {
    for (const rule of policy.scripts) {
      if (rule.runtime !== runtime) continue;
      if (matchesScriptRule(rule, normalizedScript, rest, extraSensitivePatterns)) {
        return true;
      }
    }
  }
  return false;
}

function isSafeReadOnlySegment(
  rawTokens: ReadonlyArray<string>,
  matchedPolicies: ReadonlyArray<CompiledReadOnlyPolicy>,
  allowBuiltInReadOnlyCommands: boolean,
  extraSensitivePatterns: ReadonlyArray<RegExp>,
): boolean {
  const tokens = rawTokens.filter((token) => !SAFE_STDERR_REDIRECT_TOKENS.has(token));
  if (tokens.length === 0) return false;

  const cmd = tokens[0]!;
  // Reject inline env assignments (`NODE_OPTIONS=... node ...`)
  if (cmd.includes("=")) return false;
  const args = tokens.slice(1);

  if (cmd === "node") {
    const scriptArg = args[0];
    if (!scriptArg || scriptArg.startsWith("-")) return false;
    return matchesPolicyScriptSegment(
      matchedPolicies,
      "node",
      scriptArg,
      args.slice(1),
      extraSensitivePatterns,
    );
  }

  if (cmd === "python3" || cmd === "python") {
    const scriptArg = args[0];
    if (!scriptArg || scriptArg.startsWith("-")) return false;
    return matchesPolicyScriptSegment(
      matchedPolicies,
      "python",
      scriptArg,
      args.slice(1),
      extraSensitivePatterns,
    );
  }

  if (cmd === "bash" || cmd === "sh") {
    const scriptArg = args[0];
    if (!scriptArg || scriptArg.startsWith("-")) return false;
    return matchesPolicyScriptSegment(
      matchedPolicies,
      "shell",
      scriptArg,
      args.slice(1),
      extraSensitivePatterns,
    );
  }

  if (
    !cmd.startsWith("-") &&
    matchesPolicyScriptSegment(matchedPolicies, "shell", cmd, args, extraSensitivePatterns)
  ) {
    return true;
  }

  if (!allowBuiltInReadOnlyCommands) {
    return false;
  }

  if (cmd === "git") {
    return isSafeGitSegment(args, extraSensitivePatterns);
  }

  if (cmd === "sed") {
    return isSafeSedSegment(args, extraSensitivePatterns);
  }

  if (SIMPLE_READ_ONLY_BINARIES.has(cmd)) {
    if (cmd === "jq" && args.some((a) => a === "-i" || a === "--in-place")) return false;
    return !hasSensitivePathArg(args, extraSensitivePatterns);
  }

  return false;
}

export function isSafeReadOnlyCommand(
  command: string,
  options?: {
    readonly cwd?: string | null | undefined;
    readonly snapshot?: ReadOnlyPolicySnapshot | undefined;
  },
): boolean {
  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  const matchedPolicies = resolveMatchedPolicies(options?.cwd, snapshot);
  if (matchedPolicies.length === 0) {
    return false;
  }

  const segments = parseSafeShellSegments(command);
  if (segments === null) return false;

  const allowBuiltInReadOnlyCommands = matchedPolicies.some(
    (policy) => policy.allowBuiltInReadOnlyCommands,
  );
  const extraSensitivePatterns = collectExtraSensitivePathPatterns(matchedPolicies);

  return segments.every((segment) =>
    isSafeReadOnlySegment(
      segment,
      matchedPolicies,
      allowBuiltInReadOnlyCommands,
      extraSensitivePatterns,
    ),
  );
}

const READ_ONLY_T3_CODE_TOOLS = new Set([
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
  "t3_environment_read",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_worktree_list",
  "t3_worktree_status",
]);

function isSafeT3CodeMcpTool(
  tool: string,
  toolInput: Record<string, unknown> | undefined,
  snapshot: ReadOnlyPolicySnapshot,
): boolean {
  if (tool === TOOL_CALL) {
    const target = typeof toolInput?.name === "string" ? toolInput.name.trim() : "";
    if (target.length === 0 || target === TOOL_CALL || target === TOOL_SEARCH) {
      return false;
    }
    return READ_ONLY_T3_CODE_TOOLS.has(target) || snapshot.pluginReadOnlyMcpTools.has(target);
  }
  return READ_ONLY_T3_CODE_TOOLS.has(tool) || snapshot.pluginReadOnlyMcpTools.has(tool);
}

export function isSafeReadOnlyMcpTool(
  serverName: string,
  toolName: string,
  options?: ReadOnlyPolicyEvaluationOptions,
): boolean {
  const server = serverName.trim().toLowerCase();
  const tool = toolName.trim();
  if (!server || !tool) return false;

  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  if (server === "t3-code") {
    return isSafeT3CodeMcpTool(tool, options?.toolInput, snapshot);
  }

  const matchedPolicies = resolveMatchedPolicies(options?.cwd, snapshot);
  for (const policy of matchedPolicies) {
    for (const rule of policy.mcpTools) {
      if (!rule.servers.has(server)) continue;
      if (rule.tools.has(tool)) return true;
      if (rule.toolPrefixRegex !== null && rule.toolPrefixRegex.test(tool)) return true;
    }
  }
  return false;
}

const ANTIGRAVITY_DIRECT_MCP_TITLE = /^Run mcp_(?<rest>[A-Za-z0-9_-]+)\??$/;
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;
const CLAUDE_MCP_TOOL_NAME = /^mcp__(?<server>[A-Za-z0-9_-]+)__(?<tool>[A-Za-z0-9_]+)$/;

function normalizeCommandValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const parts: Array<string> = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      parts.push(entry.trim());
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractAcpCommandLine(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  const rawInput = unknownRecord(request.toolCall.rawInput);
  if (rawInput !== undefined) {
    const fromCommandLine = normalizeCommandValue(rawInput.CommandLine);
    if (fromCommandLine) return fromCommandLine;
    const fromCommand = normalizeCommandValue(rawInput.command);
    if (fromCommand) return fromCommand;
    const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
    const args = normalizeCommandValue(rawInput.args);
    if (executable && args) return `${executable} ${args}`;
    if (executable) return executable;
  }
  if (request.toolCall.kind === "execute" && typeof request.toolCall.title === "string") {
    const match = /`([^`]+)`/.exec(request.toolCall.title);
    return match?.[1]?.trim() || undefined;
  }
  return undefined;
}

function isSafeReadOnlyAcpMcpRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
  cwd: string | null | undefined,
  snapshot: ReadOnlyPolicySnapshot,
): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      typeof rawInput?.ServerName === "string" &&
      rawInput.ToolName === proxiedTool &&
      isSafeReadOnlyMcpTool(rawInput.ServerName, proxiedTool, {
        cwd,
        snapshot,
        toolInput: unknownRecord(rawInput.Arguments),
      })
    );
  }
  if (typeof rawInput?.CommandLine === "string") return false;
  const rest = ANTIGRAVITY_DIRECT_MCP_TITLE.exec(title)?.groups?.rest;
  if (!rest) return false;
  const lowerRest = rest.toLowerCase();
  for (const server of snapshot.knownMcpServers) {
    if (!lowerRest.startsWith(`${server}_`)) continue;
    const tool = rest.slice(server.length + 1);
    if (tool.length === 0 || !/^[A-Za-z0-9_]+$/.test(tool)) {
      return false;
    }
    return isSafeReadOnlyMcpTool(server, tool, {
      cwd,
      snapshot,
      toolInput: rawInput,
    });
  }
  return false;
}

/**
 * Allows verified read-only commands and read-only MCP calls declared by enabled plugins (or
 * built-in `t3-code` read-only tools) in `approval-required` / `auto-accept-edits` / `auto` modes
 * without requiring `full-access`.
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
  if (isSafeReadOnlyAcpMcpRequest(request, policy.cwd, snapshot)) {
    return true;
  }
  if (request.toolCall.kind !== "execute") {
    return false;
  }
  const command = extractAcpCommandLine(request);
  if (!command) return false;
  return isSafeReadOnlyCommand(command, { cwd: policy.cwd, snapshot });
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
  const snapshot = options?.snapshot ?? getReadOnlyPolicySnapshot();
  if (toolName === "Bash") {
    const input = unknownRecord(toolInput);
    const command = typeof input?.command === "string" ? input.command : "";
    return command.length > 0 && isSafeReadOnlyCommand(command, { cwd: policy.cwd, snapshot });
  }
  const mcp = CLAUDE_MCP_TOOL_NAME.exec(toolName)?.groups;
  if (mcp?.server && mcp.tool) {
    return isSafeReadOnlyMcpTool(mcp.server, mcp.tool, {
      cwd: policy.cwd,
      snapshot,
      toolInput: unknownRecord(toolInput),
    });
  }
  return false;
}
