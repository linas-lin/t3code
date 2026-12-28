import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, PlusIcon, PuzzleIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { PluginAuthSessionSection } from "./PluginAuthSessionSection";
import { PluginInstallDialog } from "./PluginInstallDialog";
import { PluginListRow } from "./PluginListRow";
import {
  orderPluginsForSettings,
  pluginNeedsAttention,
  resolvePluginHealth,
} from "./pluginPresentation";
import { reloadAllPluginsWithToast } from "./pluginReloadAll";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";
import { resolveEffectivePluginContainer, usePluginStore } from "./pluginStore";
import type { PluginRecordView } from "./pluginTypes";
import { collectCollectionWorkspaceBindings } from "./pluginWorkspace";

export interface PluginManagementSectionsProps {
  readonly onOpenPluginConfigure?: ((pluginId: string) => void) | undefined;
  readonly onPluginOpened?: (() => void) | undefined;
}

export function PluginManagementSections({
  onOpenPluginConfigure,
  onPluginOpened,
}: PluginManagementSectionsProps = {}) {
  const gt = useGT();
  const navigate = useNavigate();
  const plugins = usePluginStore((state) => state.plugins);
  const initialized = usePluginStore((state) => state.initialized);
  const loadingList = usePluginStore((state) => state.loadingList);
  const listError = usePluginStore((state) => state.listError);
  const reloadingPluginIds = usePluginStore((state) => state.reloadingPluginIds);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);
  const workspacePreferences = usePluginStore((state) => state.workspacePreferences);
  const refreshPlugins = usePluginStore((state) => state.refreshPlugins);
  const enablePlugin = usePluginStore((state) => state.enablePlugin);
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);
  const updatePlugin = usePluginStore((state) => state.updatePlugin);
  const uninstallPlugin = usePluginStore((state) => state.uninstallPlugin);
  const openRightDrawer = usePluginStore((state) => state.openRightDrawer);
  const openPluginModal = usePluginStore((state) => state.openPluginModal);
  const openWorkspaceSettings = usePluginStore((state) => state.openWorkspaceSettings);

  const [installOpen, setInstallOpen] = useState(false);
  const [busyById, setBusyById] = useState<Record<string, string | null>>({});
  const [uninstallTarget, setUninstallTarget] = useState<PluginRecordView | null>(null);
  const [uninstallRemoveData, setUninstallRemoveData] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes plugin list when opening the Plugins settings page
  useEffect(() => {
    void refreshPlugins();
  }, [refreshPlugins]);

  const setPluginBusy = (pluginId: string, action: string | null) => {
    setBusyById((prev) => ({ ...prev, [pluginId]: action }));
  };

  const handleToggleEnabled = async (plugin: PluginRecordView, enabled: boolean) => {
    setPluginBusy(plugin.id, "enable");
    try {
      await enablePlugin(plugin.id, enabled);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update plugin state`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleReload = async (plugin: PluginRecordView) => {
    setPluginBusy(plugin.id, "reload");
    try {
      await reloadPlugin(plugin.id);
      toastManager.add({
        type: "success",
        title: gt`Reloaded ${{ name: plugin.manifest?.name ?? plugin.id }}`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to reload ${{ name: plugin.manifest?.name ?? plugin.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleUpdate = async (plugin: PluginRecordView, runBuild: boolean) => {
    setPluginBusy(plugin.id, "update");
    try {
      const result = await updatePlugin(plugin.id, { runBuild });
      toastManager.add({
        type: "success",
        title: result.updated
          ? gt`Updated ${{ name: result.plugin.manifest?.name ?? plugin.id }}`
          : gt`${{ name: result.plugin.manifest?.name ?? plugin.id }} is already up to date`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update ${{ name: plugin.manifest?.name ?? plugin.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleConfirmUninstall = async () => {
    if (!uninstallTarget) return;
    const target = uninstallTarget;
    const removeData = uninstallRemoveData;
    setUninstallTarget(null);
    setUninstallRemoveData(false);
    setPluginBusy(target.id, "uninstall");
    try {
      await uninstallPlugin(target.id, { removeData });
      toastManager.add({
        type: "success",
        title: gt`Uninstalled ${{ name: target.manifest?.name ?? target.id }}`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to uninstall ${{ name: target.manifest?.name ?? target.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(target.id, null);
    }
  };

  const openPlugin = (plugin: PluginRecordView) => {
    const container = resolveEffectivePluginContainer(
      runtimeById[plugin.id]?.registration,
      layoutPreferencesById[plugin.id],
      plugin.manifest,
    );
    onPluginOpened?.();
    if (container === "rightDrawer") {
      openRightDrawer(plugin.id);
    } else if (container === "modal") {
      openPluginModal(plugin.id);
    } else {
      void navigate({ to: "/plugins/$pluginId", params: { pluginId: plugin.id } });
    }
  };

  const configurePlugin = (pluginId: string) => {
    if (onOpenPluginConfigure) {
      onOpenPluginConfigure(pluginId);
      return;
    }
    // Every entry point configures a plugin on the same page.
    openWorkspaceSettings({ section: "plugin", pluginId });
    void navigate({ to: "/plugins" });
  };

  const enabledPlugins = plugins.filter((plugin) => plugin.enabled);
  const collectionWorkspaceBindings = collectCollectionWorkspaceBindings(plugins);
  const reloadingSet = new Set(reloadingPluginIds);
  const isReloadingAll =
    enabledPlugins.length > 0 && enabledPlugins.every((plugin) => reloadingSet.has(plugin.id));

  const entries = orderPluginsForSettings(plugins, runtimeById, workspacePreferences).map(
    (plugin) => ({ plugin, health: resolvePluginHealth(plugin, runtimeById[plugin.id], gt) }),
  );
  const groups = [
    {
      id: "attention",
      title: gt`Needs attention`,
      entries: entries.filter((entry) => pluginNeedsAttention(entry.health)),
    },
    {
      id: "enabled",
      title: gt`Enabled`,
      entries: entries.filter(
        (entry) => entry.plugin.enabled && !pluginNeedsAttention(entry.health),
      ),
    },
    {
      id: "disabled",
      title: gt`Disabled`,
      entries: entries.filter((entry) => !entry.plugin.enabled),
    },
  ].filter((group) => group.entries.length > 0);
  // A heading over the only group would just repeat the section title.
  const showGroupTitles = groups.length > 1 || groups[0]?.id === "attention";

  return (
    <>
      {listError ? (
        <Alert variant="error">
          <AlertTriangleIcon className="size-4" aria-hidden />
          <AlertTitle>
            <T>Unable to load plugins</T>
          </AlertTitle>
          <AlertDescription>
            <span>{listError}</span>
            <Button
              size="xs"
              variant="outline"
              className="w-fit"
              disabled={loadingList}
              onClick={() => void refreshPlugins()}
            >
              {gt`Retry`}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        id="plugins-installed"
        title={gt`Installed plugins`}
        headerAction={
          <div className="flex items-center gap-2">
            {plugins.length > 0 ? (
              <Button
                size="xs"
                variant="outline"
                data-plugin-reload-all="true"
                disabled={enabledPlugins.length === 0 || isReloadingAll}
                onClick={() => void reloadAllPluginsWithToast()}
              >
                <RefreshCwIcon
                  className={cn("size-3", isReloadingAll && "animate-spin")}
                  aria-hidden
                />
                <span>{isReloadingAll ? gt`Reloading...` : gt`Reload all`}</span>
              </Button>
            ) : null}
            <Button size="xs" data-plugin-add="true" onClick={() => setInstallOpen(true)}>
              <PlusIcon className="size-3" aria-hidden />
              <span>{gt`Add plugin`}</span>
            </Button>
          </div>
        }
      >
        {!initialized && loadingList ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            <span>
              <T>Loading installed plugins...</T>
            </span>
          </div>
        ) : plugins.length === 0 ? (
          <div className="py-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PuzzleIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No plugins installed</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Add one from a Git repository or a local folder.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {groups.map((group) => (
              <div key={group.id} data-plugin-group={group.id} className="py-1">
                {showGroupTitles ? (
                  <h3 className="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground sm:px-4">
                    {group.title}
                  </h3>
                ) : null}
                {group.entries.map(({ plugin, health }) => (
                  <PluginListRow
                    key={plugin.id}
                    plugin={plugin}
                    runtime={runtimeById[plugin.id]}
                    health={health}
                    busyAction={
                      busyById[plugin.id] ?? (reloadingSet.has(plugin.id) ? "reload" : null)
                    }
                    onSetEnabled={(enabled) => void handleToggleEnabled(plugin, enabled)}
                    onReload={() => void handleReload(plugin)}
                    onUpdate={(runBuild) => void handleUpdate(plugin, runBuild)}
                    onOpen={() => openPlugin(plugin)}
                    onConfigure={() => configurePlugin(plugin.id)}
                    onRequestUninstall={() => {
                      setUninstallRemoveData(false);
                      setUninstallTarget(plugin);
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      {collectionWorkspaceBindings.length > 0 ? (
        <SettingsSection
          id="plugins-workspace-bindings"
          title={gt`Workspace bindings`}
          variant="plain"
        >
          <div data-slot="plugins-workspace-bindings" className="space-y-2.5">
            {collectionWorkspaceBindings.map((entry) => (
              <PluginWorkspaceBindingCard
                key={entry.scopeKey}
                plugin={entry.plugin}
                binding={entry.binding}
              />
            ))}
          </div>
        </SettingsSection>
      ) : null}

      <PluginAuthSessionSection />

      <PluginInstallDialog open={installOpen} onOpenChange={setInstallOpen} />

      <AlertDialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Uninstall <Var>{uninstallTarget?.manifest?.name ?? uninstallTarget?.id ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {uninstallTarget?.source.kind === "local" ? (
                <T>
                  This unregisters the linked plugin and stops its backend process. Your local
                  source folder will not be deleted.
                </T>
              ) : (
                <T>This stops the plugin backend process and deletes the installed plugin files.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="px-6 py-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={uninstallRemoveData}
                onCheckedChange={(checked) => setUninstallRemoveData(Boolean(checked))}
              />
              <span>
                <T>Also remove isolated plugin data directory</T>
              </span>
            </label>
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={() => void handleConfirmUninstall()}>
              <T>Uninstall</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function PluginsSettingsPage() {
  return (
    <SettingsPageContainer>
      <PluginManagementSections />
    </SettingsPageContainer>
  );
}
