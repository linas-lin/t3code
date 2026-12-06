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

  let matched = true;
  for (const marker of policy.markers) {
    try {
      if (!NodeFS.statSync(NodePath.join(resolvedCwd, marker)).isFile()) {
        matched = false;
        break;
      }
    } catch {
      matched = false;
      break;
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

const SAFE_GIT_FETCH_BOOL_FLAGS = new Set([
  "--all",
  "--dry-run",
  "-n",
  "--no-tags",
  "--tags",
  "-t",
  "--quiet",
  "-q",
  "--verbose",
  "-v",
  "--porcelain",
  "--progress",
  "--no-progress",
  "--ipv4",
  "-4",
  "--ipv6",
  "-6",
]);

const SAFE_GIT_FETCH_VALUE_FLAGS = new Set(["--depth"]);

const SAFE_GIT_CAT_FILE_FLAGS = new Set(["-t", "-s", "-e", "-p"]);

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

const BASE_SENSITIVE_GLOB_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[/\\])\*?\.env[^/\\]*$/i,
  /(?:^|[/\\])[^/\\]*secrets?[^/\\]*(?:[/\\]|$)/i,
  /(?:^|[/\\])[^/\\]*\.ssh[^/\\]*(?:[/\\]|$)/i,
  /(?:^|[/\\])[^/\\]*id_(?:rsa|ed25519|ecdsa)[^/\\]*$/i,
  /(?:^|[/\\])[^/\\]*credentials?[^/\\]*(?:[/\\]|$)/i,
  /(?:^|[/\\])[^/\\]*\.netrc[^/\\]*$/i,
  /(?:^|[/\\])[^/\\]*\.aws[^/\\]*(?:[/\\]|$)/i,
  /(?:^|[/\\])[^/\\]*keychain[^/\\]*$/i,
];

const BASE_SENSITIVE_LITERALS: ReadonlyArray<string> = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "secrets",
  "secret",
  ".ssh",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials",
  "credentials.json",
  ".netrc",
  ".aws",
  "keychain",
];

interface SensitivePathCheckContext {
  readonly extraPatterns: ReadonlyArray<RegExp>;
  readonly extraLiterals: ReadonlyArray<string>;
}

function normalizeRelativeScriptPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  const withoutDotPrefix = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  if (withoutDotPrefix.includes("..")) return null;
  return withoutDotPrefix;
}

function collectSensitivePathContext(
  policies: ReadonlyArray<CompiledReadOnlyPolicy>,
): SensitivePathCheckContext {
  const extraPatterns: RegExp[] = [];
  const extraLiterals: string[] = [];
  for (const policy of policies) {
    for (const pattern of policy.sensitivePathPatterns) {
      extraPatterns.push(pattern);
    }
    for (const name of policy.sensitivePathNames) {
      extraLiterals.push(name);
    }
  }
  return { extraPatterns, extraLiterals };
}

function compileSingleSegmentGlob(segment: string): RegExp | null {
  if (segment.length > 128) return null;
  let pattern = "^";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "*") {
      pattern += "[^/\\\\]*";
      continue;
    }
    if (ch === "?") {
      pattern += "[^/\\\\]";
      continue;
    }
    if (ch === "[") {
      const closeIdx = segment.indexOf("]", i + 1);
      if (closeIdx === -1) return null;
      const body = segment.slice(i + 1, closeIdx);
      if (!body || body.includes("[") || body.includes("\\")) return null;
      const negated = body.startsWith("!") || body.startsWith("^");
      const inner = negated ? body.slice(1) : body;
      if (!inner) return null;
      const safeInner = inner.replace(/[\\\]-]/g, (m) => (m === "-" ? "-" : `\\${m}`));
      pattern += `[${negated ? "^" : ""}${safeInner}]`;
      i = closeIdx;
      continue;
    }
    pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  pattern += "$";
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

const SENSITIVE_GLOB_KEYWORDS = [
  "credential",
  "secret",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "kubeconfig",
  "git-credentials",
  "authorized_keys",
  "known_hosts",
  ".pem",
  ".p12",
  ".pfx",
  ".key",
] as const;

function parseGlobCharAtoms(segment: string): Array<RegExp | string | null> | null {
  const atoms: Array<RegExp | string | null> = [];
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "*") {
      atoms.push(null);
      continue;
    }
    if (ch === "?") {
      atoms.push(/^.$/);
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      if (end < segment.length && (segment[end] === "!" || segment[end] === "^")) end += 1;
      if (end < segment.length && segment[end] === "]") end += 1;
      while (end < segment.length && segment[end] !== "]") end += 1;
      if (end >= segment.length) {
        return null;
      }
      let inner = segment.slice(i + 1, end);
      if (inner.startsWith("!")) {
        inner = `^${inner.slice(1)}`;
      }
      try {
        atoms.push(new RegExp(`^[${inner}]$`, "i"));
      } catch {
        return null;
      }
      i = end;
      continue;
    }
    atoms.push(ch.toLowerCase());
  }
  return atoms;
}

function globSegmentContainsKeyword(segment: string, keywords: ReadonlyArray<string>): boolean {
  const atoms = parseGlobCharAtoms(segment);
  if (atoms === null) return true;
  for (const rawKeyword of keywords) {
    const keyword = rawKeyword.toLowerCase();
    if (keyword.length < 4 || keyword.length > atoms.length) continue;
    for (let start = 0; start <= atoms.length - keyword.length; start += 1) {
      let matched = true;
      for (let k = 0; k < keyword.length; k += 1) {
        const atom = atoms[start + k];
        if (atom === undefined || atom === null) {
          matched = false;
          break;
        }
        if (typeof atom === "string") {
          if (atom !== keyword[k]) {
            matched = false;
            break;
          }
        } else if (!atom.test(keyword[k]!)) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

function globSegmentMatchesSensitive(
  segment: string,
  extraLiterals: ReadonlyArray<string>,
): boolean {
  if (!/[*?[\]]/.test(segment)) return false;
  // Block any dotfile/dotdir glob probe (e.g. `.env*`, `.e*.qa`, `.en?`, `.[c]onfig`) while keeping normal globs like `*.ts` allowed.
  if (segment.startsWith(".")) {
    return true;
  }
  const regex = compileSingleSegmentGlob(segment);
  if (regex === null) {
    return true;
  }
  for (const literal of BASE_SENSITIVE_LITERALS) {
    if (regex.test(literal)) return true;
  }
  for (const literal of extraLiterals) {
    if (regex.test(literal)) return true;
  }
  // Also catch bracket/single-char wildcard smuggling on variable-suffix paths (e.g. `[c]redentials.yaml`, `[ij]d_rsa_prod`).
  if (
    /[?[\]]/.test(segment) &&
    globSegmentContainsKeyword(segment, [...SENSITIVE_GLOB_KEYWORDS, ...extraLiterals])
  ) {
    return true;
  }
  return false;
}

function isSensitivePathCandidate(candidate: string, ctx: SensitivePathCheckContext): boolean {
  if (!candidate) return false;
  for (const pattern of BASE_SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(candidate)) return true;
  }
  for (const pattern of ctx.extraPatterns) {
    if (pattern.test(candidate)) return true;
  }
  if (/[*?[\]]/.test(candidate)) {
    for (const pattern of BASE_SENSITIVE_GLOB_PATTERNS) {
      if (pattern.test(candidate)) return true;
    }
    const stripped = candidate.replace(/[*?]/g, "");
    if (stripped) {
      for (const pattern of ctx.extraPatterns) {
        if (pattern.test(stripped)) return true;
      }
    }
    for (const segment of candidate.split(/[/\\]+/)) {
      if (segment && globSegmentMatchesSensitive(segment, ctx.extraLiterals)) {
        return true;
      }
    }
  }
  return false;
}

function hasSensitivePathArg(args: ReadonlyArray<string>, ctx: SensitivePathCheckContext): boolean {
  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;
    if (isSensitivePathCandidate(trimmed, ctx)) return true;
    // Attached single or bundled short-flag value (e.g. `grep -f.env`, `rg -.f.env`, `rg -0f.config/foo.json`)
    if (trimmed.startsWith("-") && !trimmed.startsWith("--") && trimmed.length > 2) {
      for (let offset = 2; offset < trimmed.length; offset += 1) {
        const prev = trimmed[offset - 1]!;
        if (prev === "/" || prev === "\\" || prev === "=" || prev === ":") break;
        if (isSensitivePathCandidate(trimmed.slice(offset), ctx)) {
          return true;
        }
      }
    }
    const firstEq = trimmed.indexOf("=");
    if (firstEq !== -1) {
      if (isSensitivePathCandidate(trimmed.slice(firstEq + 1), ctx)) {
        return true;
      }
      const lastEq = trimmed.lastIndexOf("=");
      if (lastEq > firstEq && isSensitivePathCandidate(trimmed.slice(lastEq + 1), ctx)) {
        return true;
      }
    }
    // Git object rev:path syntax (e.g. `git show HEAD:.env`, `HEAD:.config/secret`)
    const firstColon = trimmed.indexOf(":");
    if (firstColon !== -1) {
      if (isSensitivePathCandidate(trimmed.slice(firstColon + 1), ctx)) {
        return true;
      }
      const lastColon = trimmed.lastIndexOf(":");
      if (lastColon > firstColon && isSensitivePathCandidate(trimmed.slice(lastColon + 1), ctx)) {
        return true;
      }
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
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  let continuedLine = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const startedInQuote = inSingle || inDouble;
    if ((startedInQuote || continuedLine) && line.includes("<<")) {
      return null;
    }
    if (!continuedLine && !startedInQuote) {
      hasToken = false;
    }
    const pendingTags: Array<{ readonly tag: string; readonly stripTabs: boolean }> = [];
    let rebuilt = "";
    let trailingEscape = false;

    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j]!;
      if (inSingle) {
        rebuilt += ch;
        hasToken = true;
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        rebuilt += ch;
        hasToken = true;
        if (ch === "\\") {
          if (j + 1 < line.length) {
            rebuilt += line[j + 1]!;
            j += 1;
          } else {
            trailingEscape = true;
          }
        } else if (ch === "`" || ch === "$") {
          return null;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (ch === "\\") {
        if (j + 1 < line.length) {
          rebuilt += ch + line[j + 1]!;
          hasToken = true;
          j += 1;
        } else {
          trailingEscape = true;
          rebuilt += ch;
        }
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        hasToken = true;
        rebuilt += ch;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        hasToken = true;
        rebuilt += ch;
        continue;
      }
      if (ch === "#" && !hasToken) {
        rebuilt += line.slice(j);
        break;
      }
      if (ch === "`" || ch === "$" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
        return null;
      }
      if (ch === " " || ch === "\t" || ch === ";" || ch === "|" || ch === "&") {
        hasToken = false;
        rebuilt += ch;
        continue;
      }
      if (ch === "<" && line[j + 1] === "<") {
        if (j > 0 && /[0-9]/.test(line[j - 1]!)) {
          return null;
        }
        // Reject here-strings (`<<<`), non-POSIX whitespace, trailing adjacent tokens (`<<'EOF'x`),
        // and any non-single-quoted heredoc (`<<EOF`, `<<"EOF"`).
        const rest = line.slice(j);
        const match = /^<<(-?)[ \t]*'([A-Za-z0-9_-]+)'(?=$|[ \t;|&])/.exec(rest);
        if (!match || !match[2]) {
          return null;
        }
        pendingTags.push({ tag: match[2], stripTabs: match[1] === "-" });
        rebuilt += " ";
        hasToken = false;
        j += match[0].length - 1;
        continue;
      }
      hasToken = true;
      rebuilt += ch;
    }

    if (pendingTags.length > 0 && (inSingle || inDouble || trailingEscape)) {
      return null;
    }

    continuedLine = trailingEscape;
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

  if (inSingle || inDouble) return null;
  return outLines.join("\n");
}

/**
 * Lex a shell command into segments separated by `&&`, `||`, `;`, `|`, or `\n`.
 * Rejects command substitution, process substitution, subshells, backgrounding,
 * unclosed quotes, and file redirections (other than literal `2>&1` and `2>/dev/null`).
 */
function parseSafeShellSegments(rawCommand: string): ReadonlyArray<ReadonlyArray<string>> | null {
  // Reject any CR (`\r`) BEFORE trimming/normalization so `\<CR><LF>` cannot be treated as a
  // line continuation here while POSIX shells execute the second line as a separate command.
  if (rawCommand.includes("\r")) return null;
  const normalized = rawCommand.trim();
  if (!normalized) return null;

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
        if (next === "\n") {
          // POSIX double-quoted line continuation removes both `\` and `\n`.
          i += 1;
          continue;
        }
        // POSIX double-quoted backslash escapes only `$`, `` ` ``, `"`, and `\`.
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          currentToken += next;
        } else {
          currentToken += ch + next;
        }
        hasToken = true;
        i += 1;
        continue;
      }
      if (ch === "`" || ch === "$") {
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

    // Skip POSIX shell comments starting at word boundary so `# '` cannot swallow subsequent lines.
    if (ch === "#" && !hasToken) {
      while (i < withoutHeredocs.length && withoutHeredocs[i] !== "\n") {
        i += 1;
      }
      if (i < withoutHeredocs.length && withoutHeredocs[i] === "\n") {
        flushSegment();
      }
      continue;
    }

    // Reject command/process substitution, ANSI-C quoting (`$'...'`), parameter expansion (`$VAR`),
    // subshells, and brace groups.
    if (ch === "`" || ch === "$" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }

    // Allow only exact safe stderr redirections (`2>&1`, `2>/dev/null`) as unquoted standalone tokens.
    // Skip them during lexing so quoted literal args like `'2>&1'` remain intact as real argv tokens.
    if (!hasToken && ch === "2" && next === ">") {
      if (withoutHeredocs.startsWith("2>&1", i)) {
        const after = withoutHeredocs[i + 4];
        if (after === undefined || /[ \t\n;|&]/.test(after)) {
          i += 3;
          continue;
        }
      }
      if (withoutHeredocs.startsWith("2>/dev/null", i)) {
        const after = withoutHeredocs[i + 11];
        if (after === undefined || /[ \t\n;|&]/.test(after)) {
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

const SAFE_SED_LONG_FLAGS = new Set(["--quiet", "--silent", "--regexp-extended", "--posix"]);

function isSafeSedSegment(
  args: ReadonlyArray<string>,
  sensitiveCtx: SensitivePathCheckContext,
): boolean {
  if (hasSensitivePathArg(args, sensitiveCtx)) return false;
  let hasQuietPrintFlag = false;
  let afterDoubleDash = false;
  const expressions: string[] = [];
  const positionalArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--")) {
      if (arg === "--quiet" || arg === "--silent") {
        hasQuietPrintFlag = true;
        continue;
      }
      if (SAFE_SED_LONG_FLAGS.has(arg)) {
        continue;
      }
      if (arg === "--expression") {
        const expr = args[i + 1];
        if (expr === undefined) return false;
        expressions.push(expr);
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=")) {
        expressions.push(arg.slice("--expression=".length));
        continue;
      }
      // Strict allowlist: reject unknown or abbreviated GNU sed long options (e.g. `--in-p`, `--exp=`, `--fi=`).
      return false;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k]!;
        if (ch === "n") {
          hasQuietPrintFlag = true;
          continue;
        }
        if (ch === "E" || ch === "r") {
          continue;
        }
        if (ch === "e") {
          const attached = arg.slice(k + 1);
          if (attached.length > 0) {
            expressions.push(attached);
          } else {
            const expr = args[i + 1];
            if (expr === undefined) return false;
            expressions.push(expr);
            i += 1;
          }
          break;
        }
        // Strict allowlist: reject BSD `-I`, `-i`, `-f`, and any unknown short flag.
        return false;
      }
      continue;
    }
    positionalArgs.push(arg);
  }

  if (!hasQuietPrintFlag) return false;
  if (expressions.length === 0) {
    const firstPositional = positionalArgs[0];
    if (firstPositional === undefined) return false;
    expressions.push(firstPositional);
  }
  // Disallow sed write commands (`w` / `W`) or execute (`e`) in every expression.
  return expressions.every((expr) => /^[0-9$,\s;p!=q]+$/.test(expr));
}

const SAFE_SORT_LONG_FLAGS = new Set([
  "--reverse",
  "--numeric-sort",
  "--general-numeric-sort",
  "--human-numeric-sort",
  "--month-sort",
  "--version-sort",
  "--unique",
  "--ignore-case",
  "--ignore-leading-blanks",
  "--dictionary-order",
  "--ignore-nonprinting",
  "--stable",
  "--zero-terminated",
  "--check",
]);

const SAFE_SORT_LONG_VALUE_FLAGS = new Set(["--key", "--field-separator"]);
const SAFE_SORT_SHORT_FLAGS = new Set([
  "b",
  "c",
  "C",
  "d",
  "f",
  "g",
  "h",
  "i",
  "M",
  "n",
  "r",
  "R",
  "s",
  "u",
  "V",
  "z",
]);

function isSafeSortArgs(args: ReadonlyArray<string>): boolean {
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--")) {
      if (SAFE_SORT_LONG_FLAGS.has(arg)) continue;
      if (SAFE_SORT_LONG_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= args.length) return false;
        i += 1;
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0 && SAFE_SORT_LONG_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
        continue;
      }
      // Strict allowlist: blocks `--compress-program`, `--out*`, `--output*`, `--files0-from*`, etc.
      return false;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k]!;
        if (SAFE_SORT_SHORT_FLAGS.has(ch)) continue;
        if (ch === "k" || ch === "t") {
          if (k + 1 < arg.length) {
            break;
          }
          if (i + 1 >= args.length) return false;
          i += 1;
          break;
        }
        // Blocks `-o`, `-T`, `-S`, and any other unallowlisted short flag.
        return false;
      }
    }
  }
  return true;
}

const DISALLOWED_GIT_LONG_PREFIXES = [
  "--ou",
  "--op",
  "--upload",
  "--ext-",
  "--textc",
  "--exec",
  "--receive-pack",
  "--config",
  "--git-dir",
  "--work-tree",
  "--filter",
  "--stdin",
] as const;

function isSafeGitFetchArgs(rest: ReadonlyArray<string>): boolean {
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      if (SAFE_GIT_FETCH_BOOL_FLAGS.has(token)) continue;
      if (SAFE_GIT_FETCH_VALUE_FLAGS.has(token)) {
        const val = rest[i + 1];
        if (!val || !/^[1-9][0-9]*$/.test(val)) return false;
        i += 1;
        continue;
      }
      const eqIdx = token.indexOf("=");
      if (
        eqIdx > 0 &&
        SAFE_GIT_FETCH_VALUE_FLAGS.has(token.slice(0, eqIdx)) &&
        /^[1-9][0-9]*$/.test(token.slice(eqIdx + 1))
      ) {
        continue;
      }
      // Strict allowlist: blocks `--stdin`, `--upload-pack`, `--force`, `--prune*`, `--set-upstream`, `--refmap`, etc.
      return false;
    }
    if (token.startsWith("-")) {
      if (SAFE_GIT_FETCH_BOOL_FLAGS.has(token)) continue;
      return false;
    }
    // Block `src:dst` refspecs and `ext::...` remote helper URLs.
    if (token.includes(":")) {
      return false;
    }
  }
  return true;
}

function isSafeGitCatFileArgs(rest: ReadonlyArray<string>): boolean {
  for (const token of rest) {
    if (token.startsWith("-")) {
      if (SAFE_GIT_CAT_FILE_FLAGS.has(token)) continue;
      // Strict allowlist: blocks `--batch*`, `--filters`, `--textconv`, `--buffer`, etc.
      return false;
    }
  }
  return true;
}

function isSafeGitSegment(
  args: ReadonlyArray<string>,
  sensitiveCtx: SensitivePathCheckContext,
): boolean {
  if (args.length === 0) return false;
  let idx = 0;

  while (idx < args.length) {
    const token = args[idx]!;
    if (token === "-C") {
      const dir = args[idx + 1];
      if (!dir || dir.includes("..") || hasSensitivePathArg([dir], sensitiveCtx)) {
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
  if (hasSensitivePathArg(rest, sensitiveCtx)) return false;

  if (subcommand === "branch") {
    return rest.every((token) => SAFE_GIT_BRANCH_FLAGS.has(token));
  }

  if (subcommand === "fetch") {
    return isSafeGitFetchArgs(rest);
  }

  if (subcommand === "cat-file") {
    return isSafeGitCatFileArgs(rest);
  }

  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;

  // Guard against file-writing, orderfile, pager, upload-pack, external diff/grep/textconv, and
  // abbreviated git long options across ALL arguments (never stopping early at `--` in case a
  // preceding value-taking option like `git grep -e` consumed `--`).
  for (const token of rest) {
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flagName = (eqIdx === -1 ? token : token.slice(0, eqIdx)).toLowerCase();
      if (DISALLOWED_GIT_LONG_PREFIXES.some((prefix) => flagName.startsWith(prefix))) {
        return false;
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const flags = token.slice(1);
      if (flags.includes("O")) return false;
    }
  }
  return true;
}

function hasDisallowedFlag(
  rest: ReadonlyArray<string>,
  disallowedFlags: ReadonlyArray<string>,
): boolean {
  if (disallowedFlags.length === 0) return false;
  // Scan all arguments without stopping at `--` so a value-taking flag consuming `--`
  // cannot smuggle a disallowed flag past the check.
  for (const token of rest) {
    if (!token.startsWith("-") || token === "-" || token === "--") continue;
    const isLong = token.startsWith("--");
    for (const flag of disallowedFlags) {
      if (token === flag || token.startsWith(`${flag}=`)) {
        return true;
      }
      if (!isLong && flag.length === 2 && flag.startsWith("-") && !flag.startsWith("--")) {
        if (token.slice(1).includes(flag[1]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

function matchesScriptRule(
  rule: CompiledReadOnlyScriptRule,
  normalizedScript: string,
  rest: ReadonlyArray<string>,
  sensitiveCtx: SensitivePathCheckContext,
): boolean {
  if (rule.path !== normalizedScript) return false;
  if (hasSensitivePathArg(rest, sensitiveCtx)) return false;
  if (hasDisallowedFlag(rest, rule.disallowedFlags)) return false;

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
  sensitiveCtx: SensitivePathCheckContext,
): boolean {
  const normalizedScript = normalizeRelativeScriptPath(scriptArg);
  if (!normalizedScript) return false;
  for (const policy of policies) {
    for (const rule of policy.scripts) {
      if (rule.runtime !== runtime) continue;
      if (matchesScriptRule(rule, normalizedScript, rest, sensitiveCtx)) {
        return true;
      }
    }
  }
  return false;
}

const DISALLOWED_JQ_LONG_PREFIXES = [
  "--in-place",
  "--library-path",
  "--from-file",
  "--rawfile",
  "--slurpfile",
  "--argfile",
] as const;

function isSafeJqArgs(args: ReadonlyArray<string>): boolean {
  for (const arg of args) {
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const flagName = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
      if (
        DISALLOWED_JQ_LONG_PREFIXES.some(
          (prefix) => flagName === prefix || flagName.startsWith(`${prefix}`),
        )
      ) {
        return false;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      // Block `-i` (in-place), `-L` (library search path), and `-f` (filter file, e.g. `/dev/stdin`).
      if (/[iLf]/.test(arg.slice(1))) {
        return false;
      }
    }
    // Block jq module imports (`import`/`include`) that load arbitrary `.json` files and `env`/`$ENV` process env dumps.
    if (/(?<![.\w$])(?:import|include|env)\b/.test(arg) || /\$ENV\b/.test(arg)) {
      return false;
    }
  }
  return true;
}

function isSafeReadOnlySegment(
  tokens: ReadonlyArray<string>,
  matchedPolicies: ReadonlyArray<CompiledReadOnlyPolicy>,
  allowBuiltInReadOnlyCommands: boolean,
  sensitiveCtx: SensitivePathCheckContext,
): boolean {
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
      sensitiveCtx,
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
      sensitiveCtx,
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
      sensitiveCtx,
    );
  }

  if (
    !cmd.startsWith("-") &&
    cmd.includes("/") &&
    matchesPolicyScriptSegment(matchedPolicies, "shell", cmd, args, sensitiveCtx)
  ) {
    return true;
  }

  if (!allowBuiltInReadOnlyCommands) {
    return false;
  }

  if (cmd === "git") {
    return isSafeGitSegment(args, sensitiveCtx);
  }

  if (cmd === "sed") {
    return isSafeSedSegment(args, sensitiveCtx);
  }

  if (SIMPLE_READ_ONLY_BINARIES.has(cmd)) {
    if (hasSensitivePathArg(args, sensitiveCtx)) return false;
    if (cmd === "printf") {
      // Block bash builtin `printf -v VAR ...` which can overwrite exported env vars like PATH.
      const firstArg = args[0];
      if (firstArg && firstArg.startsWith("-") && firstArg !== "--") {
        return false;
      }
    }
    if (cmd === "jq") {
      if (!isSafeJqArgs(args)) return false;
    }
    if (cmd === "rg") {
      // Scan all args without stopping at `--` so value-taking flags like `-e --` cannot smuggle `--pre`.
      for (const arg of args) {
        if (arg === "--pre" || arg.startsWith("--pre=")) return false;
      }
    }
    if (cmd === "sort") {
      if (!isSafeSortArgs(args)) return false;
    }
    if (cmd === "uniq") {
      let positionalCount = 0;
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        // On macOS/BSD getopt, any argument after the first positional operand is an output file path,
        // even if it starts with `-` (e.g. `uniq - -pwned.txt` writes `./-pwned.txt`).
        if (positionalCount >= 1) {
          return false;
        }
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
          if (
            arg === "--skip-fields" ||
            arg === "--skip-chars" ||
            arg === "--check-chars" ||
            (!arg.startsWith("--") && /^-[^-]*[fsw]$/.test(arg))
          ) {
            if (i + 1 >= args.length) return false;
            i += 1;
          }
          continue;
        }
        positionalCount += 1;
      }
    }
    return true;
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
  const sensitiveCtx = collectSensitivePathContext(matchedPolicies);

  return segments.every((segment) =>
    isSafeReadOnlySegment(segment, matchedPolicies, allowBuiltInReadOnlyCommands, sensitiveCtx),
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
  const matchedPolicies = resolveMatchedPolicies(cwd, snapshot);
  const candidateServerSet = new Set<string>(["t3-code"]);
  for (const policy of matchedPolicies) {
    for (const rule of policy.mcpTools) {
      for (const server of rule.servers) {
        candidateServerSet.add(server);
      }
    }
  }
  const candidateServers = [...candidateServerSet].toSorted(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );
  for (const server of candidateServers) {
    if (!lowerRest.startsWith(`${server}_`)) continue;
    const tool = rest.slice(server.length + 1);
    if (tool.length === 0 || !/^[A-Za-z0-9_]+$/.test(tool)) {
      continue;
    }
    if (
      isSafeReadOnlyMcpTool(server, tool, {
        cwd,
        snapshot,
        toolInput: rawInput,
      })
    ) {
      return true;
    }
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
