import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { clearProjectSettingsOverrides, resolveProjectSettings } from "../projectSettings.ts";
import { applyServerSettingsPatch } from "../serverSettings.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

it("replaces worktreeCopyIgnoredPaths on patch and supports project overrides", () => {
  const patched = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    worktreeCopyIgnoredPaths: ["custom.properties"],
  });
  expect(patched.worktreeCopyIgnoredPaths).toEqual(["custom.properties"]);

  const emptied = applyServerSettingsPatch(patched, {
    worktreeCopyIgnoredPaths: [],
  });
  expect(emptied.worktreeCopyIgnoredPaths).toEqual([]);

  const withProjectOverride = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    projectSettingsOverrides: {
      [projectId]: {
        worktreeCopyIgnoredFiles: false,
        worktreeCopyIgnoredPaths: ["only-here.properties"],
      },
    },
  });
  expect(resolveProjectSettings(withProjectOverride, projectId).settings).toMatchObject({
    worktreeCopyIgnoredFiles: false,
    worktreeCopyIgnoredPaths: ["only-here.properties"],
  });
  expect(resolveProjectSettings(withProjectOverride, otherProjectId).settings).toMatchObject({
    worktreeCopyIgnoredFiles: true,
    worktreeCopyIgnoredPaths: DEFAULT_SERVER_SETTINGS.worktreeCopyIgnoredPaths,
  });

  const cleared = clearProjectSettingsOverrides(withProjectOverride, projectId, [
    "worktreeCopyIgnoredFiles",
    "worktreeCopyIgnoredPaths",
  ]);
  const restored = applyServerSettingsPatch(withProjectOverride, {
    projectSettingsOverrides: { [projectId]: cleared },
  });
  expect(resolveProjectSettings(restored, projectId).settings).toMatchObject({
    worktreeCopyIgnoredFiles: true,
    worktreeCopyIgnoredPaths: DEFAULT_SERVER_SETTINGS.worktreeCopyIgnoredPaths,
  });
});
