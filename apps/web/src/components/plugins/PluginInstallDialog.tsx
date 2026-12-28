import { T, useGT } from "gt-react";
import { DownloadIcon, FolderOpenIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { readLocalApi } from "~/localApi";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  getDefaultCollectionSelection,
  PluginCollectionPicker,
  type PluginInspectCollectionResult,
} from "./PluginCollectionPicker";
import { PluginHint } from "./PluginHint";
import { usePluginStore } from "./pluginStore";

function InstallSource({
  id,
  title,
  hint,
  error,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly hint: string;
  readonly error: string | null;
  readonly children: ReactNode;
}) {
  return (
    <section id={id} aria-label={title}>
      <div className="flex items-center gap-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <PluginHint>{hint}</PluginHint>
      </div>
      {error ? (
        <p role="alert" className="pt-0.5 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {children}
    </section>
  );
}

function PluginInstallForms({
  urlInputRef,
  onInstalled,
}: {
  readonly urlInputRef: RefObject<HTMLInputElement | null>;
  readonly onInstalled: () => void;
}) {
  const gt = useGT();
  const refreshPlugins = usePluginStore((state) => state.refreshPlugins);
  const inspectPluginSource = usePluginStore((state) => state.inspectPluginSource);
  const installPlugins = usePluginStore((state) => state.installPlugins);

  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitRunBuild, setGitRunBuild] = useState(false);
  const [gitInstalling, setGitInstalling] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [gitCollection, setGitCollection] = useState<{
    readonly result: PluginInspectCollectionResult;
    readonly url: string;
    readonly ref?: string | undefined;
  } | null>(null);
  const [gitSelectedSubpaths, setGitSelectedSubpaths] = useState<Set<string>>(() => new Set());

  const canPickNativeFolder = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const [localPath, setLocalPath] = useState("");
  const [localPickingFolder, setLocalPickingFolder] = useState(false);
  const [localRunBuild, setLocalRunBuild] = useState(false);
  const [localInstalling, setLocalInstalling] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localCollection, setLocalCollection] = useState<{
    readonly result: PluginInspectCollectionResult;
    readonly path: string;
  } | null>(null);
  const [localSelectedSubpaths, setLocalSelectedSubpaths] = useState<Set<string>>(() => new Set());

  const inspectSeqRef = useRef({ git: 0, local: 0 });
  const closedRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closing the dialog abandons pending previews; a started install finishes and reports by toast
  useEffect(() => {
    const seq = inspectSeqRef.current;
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      seq.git += 1;
      seq.local += 1;
    };
  }, []);

  const reportFailure = (error: unknown) =>
    toastManager.add({
      type: "error",
      title: gt`Failed to install plugin`,
      description: error instanceof Error ? error.message : String(error),
    });

  const handleInstallGit = async () => {
    const trimmedUrl = gitUrl.trim();
    if (!trimmedUrl) {
      setGitError(gt`Enter a Git repository URL.`);
      return;
    }
    const seq = ++inspectSeqRef.current.git;
    let installStarted = false;
    setGitInstalling(true);
    setGitError(null);
    try {
      const trimmedRef = gitRef.trim();
      const inspected = await inspectPluginSource({
        source: "git",
        url: trimmedUrl,
        ...(trimmedRef ? { ref: trimmedRef } : {}),
      });
      if (inspectSeqRef.current.git !== seq) {
        return;
      }
      if (inspected.kind === "collection") {
        setGitCollection({
          result: inspected,
          url: trimmedUrl,
          ...(trimmedRef ? { ref: trimmedRef } : {}),
        });
        setGitSelectedSubpaths(getDefaultCollectionSelection(inspected));
        return;
      }

      setGitCollection(null);
      setGitSelectedSubpaths(new Set());
      installStarted = true;
      const installed = await installPlugins({
        source: "git",
        url: trimmedUrl,
        ...(trimmedRef ? { ref: trimmedRef } : {}),
        runBuild: gitRunBuild,
      });
      const first = installed[0];
      if (inspectSeqRef.current.git === seq) {
        setGitUrl("");
        setGitRef("");
        onInstalled();
      }
      toastManager.add({
        type: "success",
        title: gt`Installed plugin ${{ name: first?.manifest?.name ?? first?.id ?? "" }}`,
      });
    } catch (error) {
      if (inspectSeqRef.current.git !== seq) {
        if (installStarted) reportFailure(error);
        return;
      }
      setGitError(error instanceof Error ? error.message : String(error));
    } finally {
      if (inspectSeqRef.current.git === seq) {
        setGitInstalling(false);
      }
    }
  };

  const handleInstallGitCollection = async () => {
    if (!gitCollection) return;
    const currentUrl = gitUrl.trim();
    const currentRef = gitRef.trim() || undefined;
    if (gitCollection.url !== currentUrl || (gitCollection.ref ?? undefined) !== currentRef) {
      setGitCollection(null);
      setGitSelectedSubpaths(new Set());
      setGitError(gt`Source changed since preview. Click Install to inspect the updated source.`);
      return;
    }
    const subpaths = gitCollection.result.plugins
      .filter(
        (item) => !item.installed && item.manifest !== null && gitSelectedSubpaths.has(item.path),
      )
      .map((item) => item.path);
    if (subpaths.length === 0) return;

    const seq = ++inspectSeqRef.current.git;
    setGitInstalling(true);
    setGitError(null);
    try {
      const installed = await installPlugins({
        source: "git",
        url: gitCollection.url,
        ...(gitCollection.ref ? { ref: gitCollection.ref } : {}),
        subpaths,
        runBuild: gitRunBuild,
      });
      if (inspectSeqRef.current.git === seq) {
        setGitCollection(null);
        setGitSelectedSubpaths(new Set());
        setGitUrl("");
        setGitRef("");
        onInstalled();
      }
      await refreshPlugins();
      toastManager.add({
        type: "success",
        title:
          installed.length === 1
            ? gt`Installed plugin ${{ name: installed[0]?.manifest?.name ?? installed[0]?.id ?? "" }}`
            : gt`Installed ${{ count: installed.length }} plugins`,
      });
    } catch (error) {
      if (inspectSeqRef.current.git === seq) {
        setGitError(error instanceof Error ? error.message : String(error));
      } else {
        reportFailure(error);
      }
    } finally {
      if (inspectSeqRef.current.git === seq) {
        setGitInstalling(false);
      }
    }
  };

  const handleLinkLocal = async (overridePath?: string) => {
    const trimmedPath = (overridePath ?? localPath).trim();
    if (!trimmedPath) {
      setLocalError(gt`Enter the absolute path to a plugin directory.`);
      return;
    }
    const seq = ++inspectSeqRef.current.local;
    let installStarted = false;
    setLocalInstalling(true);
    setLocalError(null);
    try {
      const inspected = await inspectPluginSource({
        source: "local",
        path: trimmedPath,
      });
      if (inspectSeqRef.current.local !== seq) {
        return;
      }
      if (inspected.kind === "collection") {
        setLocalCollection({
          result: inspected,
          path: trimmedPath,
        });
        setLocalSelectedSubpaths(getDefaultCollectionSelection(inspected));
        return;
      }

      setLocalCollection(null);
      setLocalSelectedSubpaths(new Set());
      installStarted = true;
      const linked = await installPlugins({
        source: "local",
        path: trimmedPath,
        runBuild: localRunBuild,
      });
      const first = linked[0];
      if (inspectSeqRef.current.local === seq) {
        setLocalPath("");
        onInstalled();
      }
      toastManager.add({
        type: "success",
        title: gt`Linked local plugin ${{ name: first?.manifest?.name ?? first?.id ?? "" }}`,
      });
    } catch (error) {
      if (inspectSeqRef.current.local !== seq) {
        if (installStarted) reportFailure(error);
        return;
      }
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (inspectSeqRef.current.local === seq) {
        setLocalInstalling(false);
      }
    }
  };

  const handlePickLocalFolder = async () => {
    const localApi = readLocalApi();
    if (!localApi || localInstalling || localPickingFolder) {
      return;
    }
    setLocalPickingFolder(true);
    setLocalError(null);
    let picked: string | null = null;
    try {
      const initialPath = localPath.trim() || undefined;
      picked = await localApi.dialogs.pickFolder(initialPath ? { initialPath } : undefined);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      setLocalPickingFolder(false);
    }
    if (!picked || closedRef.current) {
      return;
    }
    const trimmedPicked = picked.trim();
    if (!trimmedPicked) {
      return;
    }
    setLocalPath(trimmedPicked);
    setLocalCollection(null);
    setLocalSelectedSubpaths(new Set());
    await handleLinkLocal(trimmedPicked);
  };

  const handleInstallLocalCollection = async () => {
    if (!localCollection) return;
    if (localCollection.path !== localPath.trim()) {
      setLocalCollection(null);
      setLocalSelectedSubpaths(new Set());
      setLocalError(
        gt`Directory path changed since preview. Click Link folder to inspect the updated path.`,
      );
      return;
    }
    const subpaths = localCollection.result.plugins
      .filter(
        (item) => !item.installed && item.manifest !== null && localSelectedSubpaths.has(item.path),
      )
      .map((item) => item.path);
    if (subpaths.length === 0) return;

    const seq = ++inspectSeqRef.current.local;
    setLocalInstalling(true);
    setLocalError(null);
    try {
      const linked = await installPlugins({
        source: "local",
        path: localCollection.path,
        subpaths,
        runBuild: localRunBuild,
      });
      if (inspectSeqRef.current.local === seq) {
        setLocalCollection(null);
        setLocalSelectedSubpaths(new Set());
        setLocalPath("");
        onInstalled();
      }
      await refreshPlugins();
      toastManager.add({
        type: "success",
        title:
          linked.length === 1
            ? gt`Linked local plugin ${{ name: linked[0]?.manifest?.name ?? linked[0]?.id ?? "" }}`
            : gt`Linked ${{ count: linked.length }} local plugins`,
      });
    } catch (error) {
      if (inspectSeqRef.current.local === seq) {
        setLocalError(error instanceof Error ? error.message : String(error));
      } else {
        reportFailure(error);
      }
    } finally {
      if (inspectSeqRef.current.local === seq) {
        setLocalInstalling(false);
      }
    }
  };

  return (
    <div className="space-y-5">
      <InstallSource
        id="plugins-install-git"
        title={gt`Install from Git repository`}
        hint={gt`Works with a single plugin or a collection. Plugins run on this computer with the permissions they declare, so only install sources you trust.`}
        error={gitError}
      >
        <div className="mt-2.5 flex flex-col gap-2.5 pb-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              ref={urlInputRef}
              value={gitUrl}
              onChange={(event) => {
                inspectSeqRef.current.git += 1;
                setGitInstalling(false);
                setGitUrl(event.target.value);
                setGitError(null);
                setGitCollection(null);
                setGitSelectedSubpaths(new Set());
              }}
              placeholder="https://github.com/org/my-plugin.git"
              aria-label={gt`Plugin Git repository URL`}
              className="flex-1"
            />
            <Input
              value={gitRef}
              onChange={(event) => {
                inspectSeqRef.current.git += 1;
                setGitInstalling(false);
                setGitRef(event.target.value);
                setGitError(null);
                setGitCollection(null);
                setGitSelectedSubpaths(new Set());
              }}
              placeholder={gt`Branch or tag (optional)`}
              aria-label={gt`Git ref (optional)`}
              className="sm:w-44"
            />
            <Button
              size="sm"
              disabled={gitInstalling || !gitUrl.trim()}
              onClick={() => void handleInstallGit()}
              className="shrink-0"
            >
              {gitInstalling ? (
                <Spinner className="size-3.5" />
              ) : (
                <DownloadIcon className="size-3.5" aria-hidden />
              )}
              <span>{gitInstalling ? gt`Installing...` : gt`Install`}</span>
            </Button>
          </div>
          <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={gitRunBuild}
              onCheckedChange={(checked) => setGitRunBuild(Boolean(checked))}
            />
            <span>
              <T>Run its build command if needed</T>
            </span>
          </label>
          {gitCollection ? (
            <PluginCollectionPicker
              collection={gitCollection.result}
              selectedSubpaths={gitSelectedSubpaths}
              installing={gitInstalling}
              onToggleSubpath={(subpath, checked) => {
                setGitSelectedSubpaths((prev) => {
                  const next = new Set(prev);
                  if (checked) {
                    next.add(subpath);
                  } else {
                    next.delete(subpath);
                  }
                  return next;
                });
              }}
              onSelectAll={() =>
                setGitSelectedSubpaths(getDefaultCollectionSelection(gitCollection.result))
              }
              onClearSelection={() => setGitSelectedSubpaths(new Set())}
              onInstallSelected={() => void handleInstallGitCollection()}
              onDismiss={() => {
                setGitCollection(null);
                setGitSelectedSubpaths(new Set());
              }}
            />
          ) : null}
        </div>
      </InstallSource>

      <InstallSource
        id="plugins-install-local"
        title={gt`Link local directory (Dev Link)`}
        hint={gt`Uses the folder in place without copying it. Uninstalling never deletes your source files.`}
        error={localError}
      >
        <div className="mt-2.5 flex flex-col gap-2.5 pb-2">
          {canPickNativeFolder ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={localInstalling || localPickingFolder}
                data-plugin-install-local-submit="true"
                onClick={handlePickLocalFolder}
                className="shrink-0"
              >
                {localInstalling || localPickingFolder ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <FolderOpenIcon className="size-3.5" aria-hidden />
                )}
                <span>
                  {localInstalling
                    ? gt`Linking...`
                    : localPickingFolder
                      ? gt`Choosing...`
                      : gt`Choose folder...`}
                </span>
              </Button>
              {localPath.trim() ? (
                <span className="min-w-0 break-all font-mono text-xs text-muted-foreground">
                  {localPath}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={localPath}
                onChange={(event) => {
                  inspectSeqRef.current.local += 1;
                  setLocalInstalling(false);
                  setLocalPath(event.target.value);
                  setLocalError(null);
                  setLocalCollection(null);
                  setLocalSelectedSubpaths(new Set());
                }}
                placeholder="/path/to/plugin-directory"
                aria-label={gt`Local plugin directory path`}
                className="flex-1"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={localInstalling || !localPath.trim()}
                data-plugin-install-local-submit="true"
                onClick={() => void handleLinkLocal()}
                className="shrink-0"
              >
                {localInstalling ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <FolderOpenIcon className="size-3.5" aria-hidden />
                )}
                <span>{localInstalling ? gt`Linking...` : gt`Link folder`}</span>
              </Button>
            </div>
          )}
          <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={localRunBuild}
              onCheckedChange={(checked) => setLocalRunBuild(Boolean(checked))}
            />
            <span>
              <T>Run its build command if needed</T>
            </span>
          </label>
          {localCollection ? (
            <PluginCollectionPicker
              collection={localCollection.result}
              selectedSubpaths={localSelectedSubpaths}
              installing={localInstalling}
              onToggleSubpath={(subpath, checked) => {
                setLocalSelectedSubpaths((prev) => {
                  const next = new Set(prev);
                  if (checked) {
                    next.add(subpath);
                  } else {
                    next.delete(subpath);
                  }
                  return next;
                });
              }}
              onSelectAll={() =>
                setLocalSelectedSubpaths(getDefaultCollectionSelection(localCollection.result))
              }
              onClearSelection={() => setLocalSelectedSubpaths(new Set())}
              onInstallSelected={() => void handleInstallLocalCollection()}
              onDismiss={() => {
                setLocalCollection(null);
                setLocalSelectedSubpaths(new Set());
              }}
            />
          ) : null}
        </div>
      </InstallSource>
    </div>
  );
}

/** Install forms live in the popup, so closing it discards half-typed sources. */
export function PluginInstallDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const urlInputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl" initialFocus={urlInputRef}>
        <DialogHeader>
          <DialogTitle>{gt`Add plugin`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <PluginInstallForms urlInputRef={urlInputRef} onInstalled={() => onOpenChange(false)} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
