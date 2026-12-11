import { assert, it } from "@effect/vitest";

import { buildWorktreeDirCandidates, MAX_CLEAN_WORKTREE_DIR_BYTES } from "../worktreeDirName.ts";

const SAMPLE_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

it("uses clean branch names without hash by default and keeps deterministic hash fallback", () => {
  const ticket = buildWorktreeDirCandidates("PROJ-123", SAMPLE_HASH);
  assert.equal(ticket.clean, "PROJ-123");
  assert.equal(ticket.hashed, "PROJ-123-0123456789abcdef");

  const slashBranch = buildWorktreeDirCandidates("feature/custom-dir", SAMPLE_HASH);
  assert.equal(slashBranch.clean, "feature-custom-dir");
  assert.equal(slashBranch.hashed, "feature-custom-dir-0123456789abcdef");

  const mergeBranch = buildWorktreeDirCandidates("PROJ-123-uat", SAMPLE_HASH);
  assert.equal(mergeBranch.clean, "PROJ-123-uat");
  assert.equal(mergeBranch.hashed, "PROJ-123-uat-0123456789abcdef");
});

it("bounds UTF-8 byte length cleanly and falls back to hash for unsafe or reserved names", () => {
  const longBranch = buildWorktreeDirCandidates(
    "very-long-branch-name-exceeding-forty-utf8-bytes-cleanly",
    SAMPLE_HASH,
  );
  assert.ok(longBranch.clean !== null);
  assert.ok(Buffer.byteLength(longBranch.clean!) <= MAX_CLEAN_WORKTREE_DIR_BYTES);
  assert.equal(longBranch.hashed, "very-long-branch-name-e-0123456789abcdef");

  const multibyte = buildWorktreeDirCandidates(
    "分支/测试-工作树-名称-超长截断边界检查",
    SAMPLE_HASH,
  );
  assert.ok(multibyte.clean !== null);
  assert.ok(Buffer.byteLength(multibyte.clean!) <= MAX_CLEAN_WORKTREE_DIR_BYTES);

  for (const unsafe of ["", ".", "..", "///", "CON", "nul.txt", "COM1"]) {
    const result = buildWorktreeDirCandidates(unsafe, SAMPLE_HASH);
    assert.equal(result.clean, null, `expected null clean name for ${JSON.stringify(unsafe)}`);
    assert.match(result.hashed, /^[A-Za-z0-9_-]*[0-9a-f]{16}$/);
  }
});
