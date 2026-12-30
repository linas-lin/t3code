import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_WORKTREE_COPY_IGNORED_PATH_LENGTH,
  MAX_WORKTREE_COPY_IGNORED_PATHS,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Textarea } from "../ui/textarea";
import { AdvancedSettings } from "./AdvancedSettings";
import { BranchNamingSettings } from "./BranchNamingSettings";
import { WorktreeSubmodulesRow } from "./ProjectDefaultsSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { WorktreeCleanupSection, WorktreesDirectoryRow } from "./StorageSettings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function parseCopyIgnoredPathsInput(raw: string): Array<string> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= MAX_WORKTREE_COPY_IGNORED_PATH_LENGTH)
    .slice(0, MAX_WORKTREE_COPY_IGNORED_PATHS);
}

function CopyIgnoredFilesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const enabledMixed = useScopedSettingsMixed(["worktreeCopyIgnoredFiles"]);
  const pathsMixed = useScopedSettingsMixed(["worktreeCopyIgnoredPaths"]);
  const pathsEdited = useRef(false);
  const pathsValue = settings.worktreeCopyIgnoredPaths.join("\n");

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["worktreeCopyIgnoredFiles"]}
        {...searchableSetting("worktree-copy-ignored-files")}
        description={gt`Copies matching gitignored local config files from the source checkout into each new worktree. Also reads .worktreeinclude in the repository root if present.`}
        resetAction={
          enabledMixed ||
          settings.worktreeCopyIgnoredFiles !==
            DEFAULT_UNIFIED_SETTINGS.worktreeCopyIgnoredFiles ? (
            <SettingResetButton
              ariaLabel={gt`Reset copy gitignored files to default`}
              onClick={() =>
                updateSettings({
                  worktreeCopyIgnoredFiles: DEFAULT_UNIFIED_SETTINGS.worktreeCopyIgnoredFiles,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["worktreeCopyIgnoredFiles"]}
            checked={settings.worktreeCopyIgnoredFiles}
            onCheckedChange={(checked) =>
              updateSettings({ worktreeCopyIgnoredFiles: Boolean(checked) })
            }
            aria-label={gt`Copy gitignored files into new worktrees`}
          />
        }
      />
      {enabledMixed || settings.worktreeCopyIgnoredFiles ? (
        <SettingsRow
          serverScoped
          settingKeys={["worktreeCopyIgnoredPaths"]}
          title={gt`Gitignored paths to copy`}
          description={gt`One relative path or glob per line (supports *, **, and !exclude). Only files ignored by Git are copied; existing files are never overwritten.`}
          resetAction={
            pathsMixed ||
            !stringArraysEqual(
              settings.worktreeCopyIgnoredPaths,
              DEFAULT_UNIFIED_SETTINGS.worktreeCopyIgnoredPaths,
            ) ? (
              <SettingResetButton
                ariaLabel={gt`Reset gitignored paths to default`}
                onClick={() =>
                  updateSettings({
                    worktreeCopyIgnoredPaths: [
                      ...DEFAULT_UNIFIED_SETTINGS.worktreeCopyIgnoredPaths,
                    ],
                  })
                }
              />
            ) : null
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <Textarea
              key={`${scopeKey}:${pathsMixed}:${pathsValue}`}
              aria-label={gt`Gitignored paths to copy`}
              size="sm"
              spellCheck={false}
              rows={6}
              onChange={() => {
                pathsEdited.current = true;
              }}
              defaultValue={pathsMixed ? "" : pathsValue}
              placeholder={
                pathsMixed
                  ? gt`Mixed. Enter one path per line to apply to all selected targets.`
                  : DEFAULT_UNIFIED_SETTINGS.worktreeCopyIgnoredPaths.slice(0, 3).join("\n")
              }
              onBlur={(event) => {
                const nextPaths = parseCopyIgnoredPathsInput(event.target.value);
                if (
                  pathsEdited.current &&
                  (pathsMixed || !stringArraysEqual(nextPaths, settings.worktreeCopyIgnoredPaths))
                ) {
                  updateSettings({ worktreeCopyIgnoredPaths: nextPaths });
                }
                pathsEdited.current = false;
              }}
            />
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}

function StartFromRemoteRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newWorktreesStartFromOrigin"]}
      {...searchableSetting("start-from-origin")}
      description={gt`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`}
      resetAction={
        settings.newWorktreesStartFromOrigin !==
        DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin ? (
          <SettingResetButton
            ariaLabel={gt`Reset new worktrees start from remote to default`}
            onClick={() =>
              updateSettings({
                newWorktreesStartFromOrigin: DEFAULT_UNIFIED_SETTINGS.newWorktreesStartFromOrigin,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["newWorktreesStartFromOrigin"]}
          checked={settings.newWorktreesStartFromOrigin}
          onCheckedChange={(checked) =>
            updateSettings({ newWorktreesStartFromOrigin: Boolean(checked) })
          }
          aria-label={gt`Start new worktrees from remote by default`}
        />
      }
    />
  );
}

/** Shows only when every machine in scope honors it; older Windows and Linux servers do not. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt`On Windows and Linux, prepares a new thread’s worktree while you type. If you don’t send, it’s deleted after five minutes. On a Mac, clones new worktrees from a cached checkout, which is deleted when you turn this off.`}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt`Fast worktree checkout`}
        />
      }
    />
  );
}

export function WorktreesSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="worktree-creation"
        title={gt({ context: "settings section about creating worktrees" })`Creation`}
      >
        {!isProjectScope && <WorktreesDirectoryRow />}
        <StartFromRemoteRow />
        <CopyIgnoredFilesSettings />
        <AdvancedSettings
          targetIds={[
            searchableSetting("worktree-submodules").id,
            searchableSetting("worktree-fast-checkout").id,
          ]}
        >
          <WorktreeSubmodulesRow />
          <FastWorktreeCheckoutRow />
        </AdvancedSettings>
      </SettingsSection>
      <SettingsSection id="worktree-branches" title={gt`Branches`}>
        <BranchNamingSettings />
      </SettingsSection>
      <WorktreeCleanupSection />
    </SettingsPageContainer>
  );
}
