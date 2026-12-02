import { useGT } from "gt-react";
import {
  BotIcon,
  DownloadIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  RefreshCwIcon,
  SearchIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState } from "react";

import { readLocalApi } from "~/localApi";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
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
import { buildWorkspaceOnboardingThread, findSharedWorkspaceBindingOwner } from "./pluginWorkspace";

type BusyAction = "detect" | "bind" | "unbind" | "preview" | "clone" | "onboarding";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : String(error);
}

export interface PluginWorkspaceBindingCardProps {
  readonly plugin: PluginRecordView;
  readonly binding: PluginWorkspaceBindingView;
}

export interface PluginWorkspaceBindingSectionProps extends PluginWorkspaceBindingCardProps {
  readonly onOpenPlugin: (pluginId: string) => void;
}

/** Settings entry point: optional plugins sharing a collection binding only show its status. */
export function PluginWorkspaceBindingSection({
  plugin,
  binding,
  onOpenPlugin,
}: PluginWorkspaceBindingSectionProps) {
  const gt = useGT();
  const plugins = usePluginStore((state) => state.plugins);
  const owner = findSharedWorkspaceBindingOwner(plugin, plugins);
  if (owner === null) return <PluginWorkspaceBindingCard plugin={plugin} binding={binding} />;

  const ownerName = owner.manifest?.name ?? owner.id;
  const label = owner.workspaceBinding?.label ?? binding.label;
  return (
    <div
      data-slot="plugin-workspace-shared-status"
      data-status={binding.status}
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-xl border border-border/70 bg-card/50 px-4 py-2.5"
    >
      <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-xs text-foreground">
          {binding.status === "bound"
            ? gt("Uses the shared {label} workspace", { label })
            : gt("Optional: runs without the shared {label} workspace until it is bound", {
                label,
              })}
        </p>
        {binding.status === "bound" && binding.root ? (
          <p className="break-all font-mono text-3xs text-muted-foreground">{binding.root}</p>
        ) : null}
      </div>
      <Button
        size="xs"
        variant="ghost"
        data-slot="plugin-workspace-shared-manage"
        onClick={() => onOpenPlugin(owner.id)}
      >
        {gt("Manage in {name}", { name: ownerName })}
      </Button>
    </div>
  );
}

export function PluginWorkspaceBindingCard({ plugin, binding }: PluginWorkspaceBindingCardProps) {
  const gt = useGT();
  const plugins = usePluginStore((state) => state.plugins);
  const refreshAfterWorkspaceChange = usePluginStore((state) => state.refreshAfterWorkspaceChange);
  const detectWorkspace = usePluginStore((state) => state.detectWorkspace);
  const candidates = usePluginStore(
    (state) => state.workspaceCandidatesByScope[binding.scopeKey] ?? null,
  );

  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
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
        data-slot="plugin-workspace-onboarding"
        disabled={busy !== null}
        onClick={() => void handleOnboarding()}
      >
        {busy === "onboarding" ? <Spinner className="size-3" /> : <BotIcon aria-hidden />}
        <span>{gt("Finish setup with an agent")}</span>
      </Button>
    ) : null;

  const statusBadge =
    binding.status === "bound" ? (
      <Badge variant="success" size="sm">
        {gt("Bound", { $context: "workspace binding status" })}
      </Badge>
    ) : binding.status === "invalid" ? (
      <Badge variant="error" size="sm">
        {gt("Invalid", { $context: "workspace binding status" })}
      </Badge>
    ) : (
      <Badge variant="warning" size="sm">
        {gt("Not bound", { $context: "workspace binding status" })}
      </Badge>
    );

  return (
    <section
      data-slot="plugin-workspace-binding"
      data-status={binding.status}
      className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4"
    >
      <div className="flex items-start gap-2.5">
        <FolderGit2Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="text-sm font-medium text-foreground">
              {gt("Workspace: {label}", { label: binding.label })}
            </h3>
            {statusBadge}
            {binding.required ? (
              <Badge variant="outline" size="sm">
                {gt("Required", { $context: "workspace binding" })}
              </Badge>
            ) : null}
          </div>
          {isBound ? (
            <div className="space-y-0.5 font-mono text-3xs text-muted-foreground">
              <p className="break-all text-foreground">{binding.root}</p>
              {binding.matchedRemote ? <p className="break-all">{binding.matchedRemote}</p> : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {binding.status === "invalid" && binding.invalidReason
                ? gt("The bound directory is no longer usable: {reason}", {
                    reason: binding.invalidReason,
                  })
                : gt(
                    "These plugins need a local checkout of {label} on the machine running CT Code.",
                    { label: binding.label },
                  )}
            </p>
          )}
          {affectedNames.length > 1 ? (
            <p className="text-3xs text-muted-foreground">
              {gt("Shared by: {names}", { names: affectedNames.join(", ") })}
            </p>
          ) : null}
        </div>
      </div>

      {clonedRoot && isBound ? (
        <Alert variant="info" data-slot="plugin-workspace-cloned-note">
          <AlertTitle>{gt("Cloned into {path}", { path: clonedRoot })}</AlertTitle>
          <AlertDescription>
            <p>
              {gt(
                "A fresh checkout still needs local configuration (credentials, config files) before these plugins work.",
              )}
            </p>
            {onboardingButton ? <div className="pt-2">{onboardingButton}</div> : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {clonedRoot ? null : onboardingButton}
        <Button
          size="xs"
          variant="outline"
          data-slot="plugin-workspace-detect"
          disabled={busy !== null}
          onClick={() => void handleDetect()}
        >
          {busy === "detect" ? (
            <Spinner className="size-3" />
          ) : isBound ? (
            <RefreshCwIcon aria-hidden />
          ) : (
            <SearchIcon aria-hidden />
          )}
          <span>{isBound ? gt("Find other checkouts") : gt("Detect automatically")}</span>
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-slot="plugin-workspace-choose"
          disabled={busy !== null}
          onClick={() => setManualOpen((open) => !open)}
        >
          <FolderOpenIcon aria-hidden />
          <span>{isBound ? gt("Change directory") : gt("Choose directory")}</span>
        </Button>
        {isBound ? (
          <Button
            size="xs"
            variant="ghost-destructive"
            data-slot="plugin-workspace-unbind"
            disabled={busy !== null}
            onClick={() => void handleUnbind()}
          >
            <UnlinkIcon aria-hidden />
            <span>{gt("Unbind")}</span>
          </Button>
        ) : (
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
            <span>{gt("Clone repository")}</span>
          </Button>
        )}
      </div>

      {candidates !== null && (candidates.length > 1 || (isBound && candidates.length > 0)) ? (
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
                      ? gt("Same repository")
                      : candidate.rank === "name"
                        ? gt("Fork or mirror")
                        : gt("Required files present")}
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
                {candidate.root === binding.root ? gt("Current") : gt("Bind")}
              </Button>
            </div>
          ))}
        </div>
      ) : candidates !== null && candidates.length === 0 && !isBound ? (
        <p className="text-xs text-muted-foreground">
          {gt(
            "No matching checkout was found in open projects or common code folders. Choose a directory or clone the repository.",
          )}
        </p>
      ) : null}

      {manualOpen ? (
        <div data-slot="plugin-workspace-manual" className="flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="min-w-64 flex-1"
            value={manualPath}
            placeholder={binding.suggestedCloneDir ?? "~/projects/repo"}
            aria-label={gt("Workspace directory")}
            onChange={(event) => setManualPath(event.target.value)}
          />
          {readLocalApi() ? (
            <Button size="xs" variant="outline" onClick={() => void handlePickFolder()}>
              {gt("Browse...")}
            </Button>
          ) : null}
          <Button
            size="xs"
            disabled={busy !== null || !manualPath.trim()}
            onClick={() => void handleBind(manualPath)}
          >
            {busy === "bind" ? <Spinner className="size-3" /> : null}
            <span>{gt("Bind")}</span>
          </Button>
        </div>
      ) : null}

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
              aria-label={gt("Repository URL")}
              onChange={(event) => {
                setCloneUrl(event.target.value);
                setClonePreview(null);
              }}
            />
            <Input
              size="sm"
              value={cloneDir}
              placeholder="~/projects/repo"
              aria-label={gt("Target directory")}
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
                  {gt("The target directory already exists and is not empty.")}
                </p>
              ) : (
                <p className="text-3xs text-muted-foreground">
                  {gt("Runs on the CT Code machine with your own Git credentials.")}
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
                  <span>{gt("Clone and bind")}</span>
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setClonePreview(null)}>
                  {gt("Edit")}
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
              <span>{gt("Preview command")}</span>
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
