export const MAX_CLEAN_WORKTREE_DIR_BYTES = 40;
export const MAX_HASHED_WORKTREE_PREFIX_BYTES = 23;

const UNSAFE_PATH_CHARS = /[/\\<>:"|?*\x00-\x1f]/g;
const EDGE_TRIMMABLE = /^[.\s-]+|[.\s-]+$/g;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function sliceUtf8Bytes(value: string, maxBytes: number): string {
  let result = "";
  for (const character of value) {
    if (Buffer.byteLength(result + character) > maxBytes) break;
    result += character;
  }
  return result;
}

export interface WorktreeDirCandidates {
  /** Clean branch-derived folder name preferred when no directory with the same name exists. */
  readonly clean: string | null;
  /** Deterministic hashed fallback used on collision or when the branch name is not safe as-is. */
  readonly hashed: string;
}

/**
 * Builds worktree directory name candidates for a branch:
 * 1. Prefer a readable folder name without a hash suffix (`BLUE-10518`, `feature-custom-dir`).
 * 2. Fall back to `<prefix23>-<hash16>` only on directory collision or unsafe/reserved names.
 */
export function buildWorktreeDirCandidates(branch: string, hashHex: string): WorktreeDirCandidates {
  const sanitized = branch.replace(UNSAFE_PATH_CHARS, "-");
  const cleanCandidate = sliceUtf8Bytes(sanitized, MAX_CLEAN_WORKTREE_DIR_BYTES).replace(
    EDGE_TRIMMABLE,
    "",
  );
  const clean =
    cleanCandidate.length > 0 &&
    cleanCandidate !== "." &&
    cleanCandidate !== ".." &&
    !WINDOWS_RESERVED_NAME.test(cleanCandidate)
      ? cleanCandidate
      : null;

  // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
  const rawPrefix = sliceUtf8Bytes(sanitized, MAX_HASHED_WORKTREE_PREFIX_BYTES).replace(
    EDGE_TRIMMABLE,
    "",
  );
  const prefix = rawPrefix.length > 0 && !WINDOWS_RESERVED_NAME.test(rawPrefix) ? rawPrefix : "";
  const shortHash = hashHex.slice(0, 16);
  const hashed = prefix.length > 0 ? `${prefix}-${shortHash}` : shortHash;
  return { clean, hashed };
}
