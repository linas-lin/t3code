import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  DEFAULT_WORKTREE_COPY_IGNORED_PATHS,
  MAX_WORKTREE_COPY_IGNORED_PATHS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  ServerSettings,
  ServerSettingsPatch,
} from "../settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("ServerSettings worktree defaults (CT)", () => {
  it("defaults worktree gitignored-file copying on with project-scoped paths", () => {
    const decoded = decodeServerSettings({});
    expect(decoded.worktreeCopyIgnoredFiles).toBe(true);
    expect(decoded.worktreeCopyIgnoredPaths).toEqual(DEFAULT_WORKTREE_COPY_IGNORED_PATHS);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("worktreeCopyIgnoredFiles");
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("worktreeCopyIgnoredPaths");

    expect(
      decodeServerSettingsPatch({
        worktreeCopyIgnoredFiles: false,
        worktreeCopyIgnoredPaths: ["  azure.properties  ", ".env.local"],
      }),
    ).toEqual({
      worktreeCopyIgnoredFiles: false,
      worktreeCopyIgnoredPaths: ["azure.properties", ".env.local"],
    });

    expect(() => decodeServerSettingsPatch({ worktreeCopyIgnoredPaths: ["   "] })).toThrow();
    expect(() =>
      decodeServerSettingsPatch({
        worktreeCopyIgnoredPaths: Array.from(
          { length: MAX_WORKTREE_COPY_IGNORED_PATHS + 1 },
          (_, index) => `file-${index}.env`,
        ),
      }),
    ).toThrow();
  });

  it("ignores legacy enablePersonalAgent keys when decoding persisted server settings", () => {
    const decoded = decodeServerSettings({ enablePersonalAgent: true });
    expect("enablePersonalAgent" in decoded).toBe(false);
    const decodedPatch = decodeServerSettingsPatch({ enablePersonalAgent: true });
    expect("enablePersonalAgent" in decodedPatch).toBe(false);
  });
});
