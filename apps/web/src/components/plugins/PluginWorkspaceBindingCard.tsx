import { useGT } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  DownloadIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  RefreshCwIcon,
  SearchIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  bindPluginWorkspace,
  clonePluginWorkspace,
  previewPluginWorkspaceClone,
  unbindPluginWorkspace,
} from "./pluginClient";
import { startHostThread } from "./pluginHostBridge";
import { usePluginStore } from "./pluginStore";
import type {
  PluginRecordView,
  PluginWorkspaceBindingView,
  PluginWorkspaceClonePreview,
} from "./pluginTypes";
import { buildWorkspaceOnboardingThread } from "./pluginWorkspace";

type BusyAction = "detect" | "bind" | "unbind" | "preview" | "clone" | "onboarding";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : String(error);
}

export interface PluginWorkspaceBindingCardProps {
  readonly plugin: PluginRecordView;
  readonly binding: PluginWorkspaceBindingView;
  readonly onManageInPlugins?: (() => void) | undefined;
}

export function PluginWorkspaceBindingCard({
  plugin,
  binding,
  onManageInPlugins,
}: PluginWorkspaceBindingCardProps) {
  const gt = useGT();
  const plugins = usePluginStore((state) => state.plugins);
  const refreshAfterWorkspaceChange = usePluginStore((state) => state.refreshAfterWorkspaceChange);
  const detectWorkspace = usePluginStore((state) => state.detectWorkspace);
  const candidates = usePluginStore(
    (state) => state.workspaceCandidatesByScope[binding.scopeKey] ?? null,
  );

  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneUrl, setCloneUrl] = useState(binding.suggestedCloneUrl ?? "");
  const [cloneDir, setCloneDir] = useState(binding.suggestedCloneDir ?? "");
  const [clonePreview, setClonePreview] = useState<PluginWorkspaceClonePreview | null>(null);
  const [clonedRoot, setClonedRoot] = useState<string | null>(null);

  const isBound = binding.status === "bound";
  const affectedNames = binding.affectedPluginIds.map(
    (id) => plugins.find((item) => item.id === id)?.manifest?.name ?? id,
  );

  const run = async (action: BusyAction, task: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(action);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(errorMessage(cause));
    }
    setBusy(null);
  };

  const refresh = () => refreshAfterWorkspaceChange(binding.affectedPluginIds);

  const handleDetect = () =>
    run("detect", async () => {
      await detectWorkspace(plugin.id);
    });

  const handleBind = (root: string) =>
    run("bind", async () => {
      await bindPluginWorkspace(plugin.id, root);
      setManualOpen(false);
      setManualPath("");
      await refresh();
    });

  const handlePickFolder = async () => {
    const localApi = readLocalApi();
    if (!localApi) return;
    try {
      const picked = await localApi.dialogs.pickFolder(
        manualPath.trim() ? { initialPath: manualPath.trim() } : undefined,
      );
      if (picked?.trim()) setManualPath(picked.trim());
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const handleUnbind = () =>
    run("unbind", async () => {
      await unbindPluginWorkspace(plugin.id);
      await refresh();
    });

  const handlePreviewClone = () =>
    run("preview", async () => {
      setClonePreview(
        await previewPluginWorkspaceClone(plugin.id, { url: cloneUrl, targetDir: cloneDir }),
      );
    });

  const handleConfirmClone = (preview: PluginWorkspaceClonePreview) =>
    run("clone", async () => {
      const result = await clonePluginWorkspace(plugin.id, {
        url: preview.url,
        targetDir: preview.targetDir,
      });
      setClonedRoot(result.root);
      setCloneOpen(false);
      setClonePreview(null);
      await refresh();
    });

  const handleOnboarding = () =>
    run("onboarding", async () => {
      if (!binding.root) return;
      const thread = buildWorkspaceOnboardingThread(binding, affectedNames);
      const result = await startHostThread({
        cwd: binding.root,
        title: thread.title,
        prompt: thread.prompt,
        focus: true,
      });
      if (!result.ok) throw new Error(result.error);
    });

  const onboardingButton =
    isBound && binding.onboardingAvailable ? (
      <Button
        size="xs"
        variant="outline"
        data-slot="plugin-workspace-onboarding"
        disabled={busy !== null}
        onClick={() => void handleOnboarding()}
      >
        {busy === "onboarding" ? <Spinner className="size-3" /> : <BotIcon aria-hidden />}
        <span>{gt`Finish setup with an agent`}</span>
      </Button>
    ) : null;

  const statusBadge =
    binding.status === "bound" ? (
      <Badge variant="success" size="sm">
        {gt({ context: "workspace binding status" })`Bound`}
      </Badge>
    ) : binding.status === "invalid" ? (
      <Badge variant="error" size="sm">
        {gt({ context: "workspace binding status" })`Invalid`}
      </Badge>
    ) : (
      <Badge variant="warning" size="sm">
        {gt({ context: "workspace binding status" })`Not bound`}
      </Badge>
    );

  const candidatesList =
    candidates !== null && (candidates.length > 1 || (isBound && candidates.length > 0)) ? (
      <div
        data-slot="plugin-workspace-candidates"
        className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/70"
      >
        {candidates.map((candidate) => (
          <div key={candidate.root} className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0 space-y-0.5">
              <p className="break-all font-mono text-xs text-foreground">{candidate.root}</p>
              <p className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                <Badge variant={candidate.rank === "exact" ? "info" : "secondary"} size="sm">
                  {candidate.rank === "exact"
                    ? gt`Same repository`
                    : candidate.rank === "name"
                      ? gt`Fork or mirror`
                      : gt`Required files present`}
                </Badge>
                {candidate.matchedRemote ? (
                  <span className="break-all font-mono">{candidate.matchedRemote}</span>
                ) : null}
              </p>
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={busy !== null || candidate.root === binding.root}
              onClick={() => void handleBind(candidate.root)}
            >
              {candidate.root === binding.root ? gt`Current` : gt`Bind`}
            </Button>
          </div>
        ))}
      </div>
    ) : candidates !== null && candidates.length === 0 && !isBound ? (
      <p className="text-xs text-muted-foreground">
        {gt`No matching checkout was found in open projects or common code folders. Choose a directory or clone the repository.`}
      </p>
    ) : null;

  const manualForm = manualOpen ? (
    <div data-slot="plugin-workspace-manual" className="flex flex-wrap items-center gap-2">
      <Input
        size="sm"
        className="min-w-64 flex-1"
        value={manualPath}
        placeholder={binding.suggestedCloneDir ?? "~/projects/repo"}
        aria-label={gt`Workspace directory`}
        onChange={(event) => setManualPath(event.target.value)}
      />
      {readLocalApi() ? (
        <Button size="xs" variant="outline" onClick={() => void handlePickFolder()}>
          {gt`Browse...`}
        </Button>
      ) : null}
      <Button
        size="xs"
        disabled={busy !== null || !manualPath.trim()}
        onClick={() => void handleBind(manualPath)}
      >
        {busy === "bind" ? <Spinner className="size-3" /> : null}
        <span>{gt`Bind`}</span>
      </Button>
    </div>
  ) : null;

  if (isBound) {
    return (
      <section
        data-slot="plugin-workspace-binding"
        data-status={binding.status}
        className="space-y-2.5 rounded-xl border border-border/70 bg-card/50 px-4 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <h3 className="text-sm font-medium text-foreground">
              {gt`Workspace: ${{ label: binding.label }}`}
            </h3>
            {statusBadge}
            {binding.root ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      data-slot="plugin-workspace-root"
                      className="min-w-0 max-w-full truncate font-mono text-3xs text-muted-foreground"
                    >
                      {binding.root}
                    </span>
                  }
                />
                <TooltipPopup side="bottom" variant="code">
                  {binding.root}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {affectedNames.length > 1 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      data-slot="plugin-workspace-shared-count"
                      className="cursor-default rounded-md bg-muted/60 px-1.5 py-0.5 text-3xs text-muted-foreground"
                    >
                      {gt`Shared by ${{ count: affectedNames.length }} plugins`}
                    </span>
                  }
                />
                <TooltipPopup side="bottom">
                  {gt`Shared by: ${{ names: affectedNames.join(", ") }}`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {clonedRoot ? null : onboardingButton}
            <Button
              size="xs"
              variant="ghost"
              data-slot="plugin-workspace-manage-toggle"
              aria-expanded={manageOpen}
              onClick={() => setManageOpen((open) => !open)}
            >
              <span>{gt`Manage directory`}</span>
              <ChevronDownIcon
                className={cn("size-3 transition-transform", manageOpen && "rotate-180")}
                aria-hidden
              />
            </Button>
          </div>
        </div>

        {clonedRoot ? (
          <Alert variant="info" data-slot="plugin-workspace-cloned-note">
            <AlertTitle>{gt`Cloned into ${{ path: clonedRoot }}`}</AlertTitle>
            <AlertDescription>
              <p>
                {gt`A fresh checkout still needs local configuration (credentials, config files) before these plugins work.`}
              </p>
              {onboardingButton ? <div className="pt-2">{onboardingButton}</div> : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {manageOpen ? (
          <div
            data-slot="plugin-workspace-manage-panel"
            className="space-y-2.5 border-t border-border/60 pt-2.5"
          >
            <div className="space-y-0.5 font-mono text-3xs text-muted-foreground">
              {binding.matchedRemote ? <p className="break-all">{binding.matchedRemote}</p> : null}
              {affectedNames.length > 1 ? (
                <p className="font-sans">{gt`Shared by: ${{ names: affectedNames.join(", ") }}`}</p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                data-slot="plugin-workspace-detect"
                disabled={busy !== null}
                onClick={() => void handleDetect()}
              >
                {busy === "detect" ? <Spinner className="size-3" /> : <RefreshCwIcon aria-hidden />}
                <span>{gt`Find other checkouts`}</span>
              </Button>
              <Button
                size="xs"
                variant="outline"
                data-slot="plugin-workspace-choose"
                disabled={busy !== null}
                onClick={() => setManualOpen((open) => !open)}
              >
                <FolderOpenIcon aria-hidden />
                <span>{gt`Change directory`}</span>
              </Button>
              <Button
                size="xs"
                variant="ghost-destructive"
                data-slot="plugin-workspace-unbind"
                disabled={busy !== null}
                onClick={() => void handleUnbind()}
              >
                <UnlinkIcon aria-hidden />
                <span>{gt`Unbind`}</span>
              </Button>
            </div>

            {candidatesList}
            {manualForm}
          </div>
        ) : null}

        {error ? (
          <p data-slot="plugin-workspace-error" className="break-words text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </section>
    );
  }

  return (
    <section
      data-slot="plugin-workspace-binding"
      data-status={binding.status}
      className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <FolderGit2Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-sm font-medium text-foreground">
                {gt`Workspace: ${{ label: binding.label }}`}
              </h3>
              {statusBadge}
              {binding.required ? (
                <Badge variant="outline" size="sm">
                  {gt({ context: "workspace binding" })`Required`}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {binding.status === "invalid" && binding.invalidReason
                ? gt`The bound directory is no longer usable: ${{ reason: binding.invalidReason }}`
                : gt`These plugins need a local checkout of ${{ label: binding.label }} on the machine running CT Code.`}
            </p>
            {affectedNames.length > 1 ? (
              <p className="text-3xs text-muted-foreground">
                {gt`Shared by: ${{ names: affectedNames.join(", ") }}`}
              </p>
            ) : null}
          </div>
        </div>
        {onManageInPlugins ? (
          <Button
            size="xs"
            variant="ghost"
            data-slot="plugin-workspace-open-manage"
            onClick={onManageInPlugins}
          >
            {gt`Manage plugins`}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          data-slot="plugin-workspace-detect"
          disabled={busy !== null}
          onClick={() => void handleDetect()}
        >
          {busy === "detect" ? <Spinner className="size-3" /> : <SearchIcon aria-hidden />}
          <span>{gt`Detect automatically`}</span>
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-slot="plugin-workspace-choose"
          disabled={busy !== null}
          onClick={() => setManualOpen((open) => !open)}
        >
          <FolderOpenIcon aria-hidden />
          <span>{gt`Choose directory`}</span>
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-slot="plugin-workspace-clone"
          disabled={busy !== null}
          onClick={() => {
            setCloneOpen((open) => !open);
            setClonePreview(null);
          }}
        >
          <DownloadIcon aria-hidden />
          <span>{gt`Clone repository`}</span>
        </Button>
      </div>

      {candidatesList}
      {manualForm}

      {cloneOpen ? (
        <div
          data-slot="plugin-workspace-clone-form"
          className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3"
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              size="sm"
              value={cloneUrl}
              placeholder="git@github.com:owner/repo.git"
              aria-label={gt`Repository URL`}
              onChange={(event) => {
                setCloneUrl(event.target.value);
                setClonePreview(null);
              }}
            />
            <Input
              size="sm"
              value={cloneDir}
              placeholder="~/projects/repo"
              aria-label={gt`Target directory`}
              onChange={(event) => {
                setCloneDir(event.target.value);
                setClonePreview(null);
              }}
            />
          </div>
          {clonePreview ? (
            <div className="space-y-2">
              <pre className="overflow-x-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-3xs text-foreground">
                {clonePreview.command.join(" ")}
              </pre>
              {clonePreview.targetExists ? (
                <p className="text-xs text-destructive">
                  {gt`The target directory already exists and is not empty.`}
                </p>
              ) : (
                <p className="text-3xs text-muted-foreground">
                  {gt`Runs on the CT Code machine with your own Git credentials.`}
                </p>
              )}
              <div className="flex items-center gap-2">
                <Button
                  size="xs"
                  data-slot="plugin-workspace-clone-confirm"
                  disabled={busy !== null || clonePreview.targetExists}
                  onClick={() => void handleConfirmClone(clonePreview)}
                >
                  {busy === "clone" ? <Spinner className="size-3" /> : null}
                  <span>{gt`Clone and bind`}</span>
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setClonePreview(null)}>
                  {gt`Edit`}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="xs"
              variant="outline"
              data-slot="plugin-workspace-clone-preview"
              disabled={busy !== null || !cloneDir.trim()}
              onClick={() => void handlePreviewClone()}
            >
              {busy === "preview" ? <Spinner className="size-3" /> : null}
              <span>{gt`Preview command`}</span>
            </Button>
          )}
        </div>
      ) : null}

      {error ? (
        <p data-slot="plugin-workspace-error" className="break-words text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
