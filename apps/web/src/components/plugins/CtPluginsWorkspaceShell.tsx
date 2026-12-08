import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  PowerIcon,
  PuzzleIcon,
  RefreshCwIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { cn } from "~/lib/utils";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { CtPluginsSettingsPanel } from "./CtPluginsSettingsPanel";
import { CtPluginsTopBar } from "./CtPluginsTopBar";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { reloadAllPluginsWithToast } from "./pluginReloadAll";
import {
  isTabEligiblePlugin,
  resolveDefaultWorkspacePluginId,
  resolveOrderedTabPlugins,
  resolvePluginAvailableContainers,
  usePluginStore,
} from "./pluginStore";
import { PLUGIN_UI_KIT } from "./pluginUiKit";
import { isPluginWorkspaceBlocked } from "./pluginWorkspace";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";

export type PluginRouteSearch = Record<string, string>;

const EMPTY_SEARCH: Record<string, string> = {};

const WORKSPACE_SHELL_CLASS =
  "relative flex h-dvh min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background surface-grain md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ms-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm/5 md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ms-2";

export function parsePluginSearchString(searchStr: string): PluginRouteSearch {
  const result: Record<string, string> = {};
  if (!searchStr) return result;
  const params = new URLSearchParams(searchStr.startsWith("?") ? searchStr.slice(1) : searchStr);
  params.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

export function pluginSearchFromRaw(raw: unknown): PluginRouteSearch {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return result;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      result[key] = String(value);
    }
  }
  return result;
}

export interface CtPluginsWorkspaceShellProps {
  readonly isWorkspaceRoute: boolean;
  readonly activePluginId: string | null;
  readonly routeSearch: PluginRouteSearch;
}

export function CtPluginsWorkspaceShell({
  isWorkspaceRoute,
  activePluginId,
  routeSearch,
}: CtPluginsWorkspaceShellProps) {
  const gt = useGT();
  const navigate = useNavigate();

  const plugins = usePluginStore((state) => state.plugins);
  const initialized = usePluginStore((state) => state.initialized);
  const reloadingPluginIds = usePluginStore((state) => state.reloadingPluginIds);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const navigationById = usePluginStore((state) => state.navigationById);
  const modalPluginId = usePluginStore((state) => state.modalPluginId);
  const rightDrawerOpen = usePluginStore((state) => state.rightDrawerOpen);
  const activeRightDrawerPluginId = usePluginStore((state) => state.activeRightDrawerPluginId);
  const workspacePreferences = usePluginStore((state) => state.workspacePreferences);
  const workspaceSettingsOpen = usePluginStore((state) => state.workspaceSettingsOpen);
  const openWorkspaceSettings = usePluginStore((state) => state.openWorkspaceSettings);
  const closeWorkspaceSettings = usePluginStore((state) => state.closeWorkspaceSettings);
  const toggleWorkspaceSettings = usePluginStore((state) => state.toggleWorkspaceSettings);
  const setLastActivePluginId = usePluginStore((state) => state.setLastActivePluginId);
  const closeRightDrawer = usePluginStore((state) => state.closeRightDrawer);
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);
  const enablePlugin = usePluginStore((state) => state.enablePlugin);

  const orderedTabPlugins = resolveOrderedTabPlugins(plugins, runtimeById, workspacePreferences);
  const enabledPlugins = plugins.filter((plugin) => plugin.enabled);
  const reloadingSet = new Set(reloadingPluginIds);
  const isReloadingAll =
    enabledPlugins.length > 0 && enabledPlugins.every((plugin) => reloadingSet.has(plugin.id));
  const defaultLandingPluginId = resolveDefaultWorkspacePluginId(
    plugins,
    runtimeById,
    workspacePreferences,
  );
  const anyEnabledLoading = plugins.some(
    (plugin) => plugin.enabled && runtimeById[plugin.id]?.status === "loading",
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves /plugins landing route to the configured default or last-active plugin tab
  useEffect(() => {
    if (!isWorkspaceRoute || activePluginId !== null || !initialized || workspaceSettingsOpen) {
      return;
    }
    if (defaultLandingPluginId !== null) {
      closeWorkspaceSettings();
      void navigate({
        to: "/plugins/$pluginId",
        params: { pluginId: defaultLandingPluginId },
        replace: true,
      });
    }
  }, [
    isWorkspaceRoute,
    activePluginId,
    initialized,
    workspaceSettingsOpen,
    defaultLandingPluginId,
    navigate,
    closeWorkspaceSettings,
  ]);

  const activePluginRecord =
    activePluginId !== null ? plugins.find((plugin) => plugin.id === activePluginId) : undefined;
  const activePluginRuntime = activePluginId !== null ? runtimeById[activePluginId] : undefined;
  const isActivePluginTabEligible =
    activePluginRecord !== undefined &&
    isTabEligiblePlugin(activePluginRecord, activePluginRuntime);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the most recently visited workspace plugin tab for lastActive landing mode
  useEffect(() => {
    if (!isWorkspaceRoute || activePluginId === null || !isActivePluginTabEligible) return;
    setLastActivePluginId(activePluginId);
  }, [isWorkspaceRoute, activePluginId, isActivePluginTabEligible, setLastActivePluginId]);

  const forcedSettingsForEmptyLanding =
    isWorkspaceRoute &&
    activePluginId === null &&
    initialized &&
    !anyEnabledLoading &&
    defaultLandingPluginId === null;
  const showSettingsOverlay =
    isWorkspaceRoute && (workspaceSettingsOpen || forcedSettingsForEmptyLanding);
  const canCloseSettings = activePluginId !== null || defaultLandingPluginId !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the in-workspace settings overlay on Escape
  useEffect(() => {
    if (!showSettingsOverlay || !canCloseSettings) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      if (
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      closeWorkspaceSettings();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showSettingsOverlay, canCloseSettings, closeWorkspaceSettings]);

  const keepAliveEntries = plugins.flatMap((plugin) => {
    if (!plugin.enabled || isPluginWorkspaceBlocked(plugin)) return [];
    const runtime = runtimeById[plugin.id];
    const mainView = runtime?.registration?.mainView;
    if (runtime?.status !== "loaded" || !mainView?.keepAlive || !runtime.host) return [];
    const isHostedInRightDrawer =
      !runtime.registration?.rightDrawer &&
      rightDrawerOpen &&
      activeRightDrawerPluginId === plugin.id &&
      !(isWorkspaceRoute && activePluginId === plugin.id);
    const isHostedInExternalModal = !isWorkspaceRoute && modalPluginId === plugin.id;
    if (isHostedInRightDrawer || isHostedInExternalModal) return [];
    return [{ plugin, runtime, Component: mainView.Component, host: runtime.host }];
  });

  if (!isWorkspaceRoute && keepAliveEntries.length === 0) {
    return null;
  }

  const keepAliveIdSet = new Set(keepAliveEntries.map((entry) => entry.plugin.id));

  const handleSelectPlugin = (pluginId: string) => {
    closeWorkspaceSettings();
    const targetRuntime = runtimeById[pluginId];
    if (
      rightDrawerOpen &&
      activeRightDrawerPluginId === pluginId &&
      (!targetRuntime?.registration?.rightDrawer || !targetRuntime?.registration?.mainView)
    ) {
      closeRightDrawer();
    }
    void navigate({
      to: "/plugins/$pluginId",
      params: { pluginId },
    });
  };

  const handleCloseSettings = () => {
    closeWorkspaceSettings();
    if (activePluginId === null && defaultLandingPluginId !== null) {
      void navigate({
        to: "/plugins/$pluginId",
        params: { pluginId: defaultLandingPluginId },
        replace: true,
      });
    }
  };

  const renderActiveTransientBody = () => {
    if (!isWorkspaceRoute || showSettingsOverlay) return null;

    if (!initialized) {
      return (
        <div
          data-slot="ct-plugins-loading"
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground"
        >
          <Spinner className="size-5" />
          <span>{gt`Loading CT Plugins...`}</span>
        </div>
      );
    }

    if (activePluginId === null) {
      return (
        <div
          data-slot="ct-plugins-loading"
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground"
        >
          <Spinner className="size-5" />
          <span>{gt`Opening CT Plugins...`}</span>
        </div>
      );
    }

    if (keepAliveIdSet.has(activePluginId)) {
      return null;
    }

    const plugin = activePluginRecord;
    const runtime = activePluginRuntime;

    if (plugin?.enabled && plugin.workspaceBinding && isPluginWorkspaceBlocked(plugin)) {
      return (
        <div
          data-slot="ct-plugin-workspace-required"
          data-target-plugin-id={plugin.id}
          className="flex flex-1 items-start justify-center overflow-y-auto scrollbar-gutter-both p-6 pt-16"
        >
          <div className="w-full max-w-xl space-y-3">
            <div className="space-y-1 text-center">
              <h2 className="text-sm font-semibold text-foreground">
                {gt`${{ name: plugin.manifest?.name ?? plugin.id }} needs a workspace`}
              </h2>
              <p className="text-xs text-muted-foreground">
                {gt`Bind a local checkout of ${{ label: plugin.workspaceBinding.label }} so this plugin's backend can start.`}
              </p>
            </div>
            <PluginWorkspaceBindingCard
              key={plugin.workspaceBinding.scopeKey}
              plugin={plugin}
              binding={plugin.workspaceBinding}
            />
          </div>
        </div>
      );
    }

    const availableContainers =
      plugin?.enabled && runtime?.status === "loaded"
        ? resolvePluginAvailableContainers(runtime.registration, plugin.manifest)
        : [];
    const supportsMainView = availableContainers.includes("mainView");
    const primaryViewComponent =
      runtime?.registration?.mainView?.Component ?? runtime?.registration?.rightDrawer?.Component;
    const isRightDrawerFallback =
      Boolean(runtime?.registration?.rightDrawer) && !runtime?.registration?.mainView;

    if (
      plugin?.enabled &&
      runtime?.status === "loaded" &&
      supportsMainView &&
      primaryViewComponent &&
      runtime.host
    ) {
      const ActiveView = primaryViewComponent;
      const mergedSearch =
        Object.keys(routeSearch).length > 0
          ? routeSearch
          : (navigationById[plugin.id]?.search ?? EMPTY_SEARCH);
      return (
        <div
          data-slot="ct-plugin-active-view"
          data-target-plugin-id={plugin.id}
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <PluginErrorBoundary
            pluginId={plugin.id}
            pluginName={plugin.manifest?.name ?? plugin.id}
            slot={isRightDrawerFallback ? "rightDrawer" : "mainView"}
            resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
          >
            <ActiveView
              pluginId={plugin.id}
              active
              container="mainView"
              search={mergedSearch}
              host={runtime.host}
              uiKit={PLUGIN_UI_KIT}
            />
          </PluginErrorBoundary>
        </div>
      );
    }

    if (runtime?.status === "loading") {
      return (
        <div
          data-slot="ct-plugins-loading"
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground"
        >
          <Spinner className="size-5" />
          <span>{gt`Loading plugin ${{ name: plugin?.manifest?.name ?? activePluginId }}...`}</span>
        </div>
      );
    }

    const errorMessage = plugin?.manifestError ?? runtime?.error ?? null;
    if (plugin?.enabled && (runtime?.status === "error" || errorMessage)) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty className="max-w-md">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangleIcon className="text-destructive" />
              </EmptyMedia>
              <EmptyTitle>
                {gt`Failed to load ${{ name: plugin.manifest?.name ?? plugin.id }}`}
              </EmptyTitle>
              <EmptyDescription>
                {errorMessage || gt`The plugin UI could not be loaded.`}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" onClick={() => void reloadPlugin(plugin.id)}>
                  <RefreshCwIcon className="size-3.5" aria-hidden />
                  <span>{gt`Reload plugin`}</span>
                </Button>
                <Button size="sm" variant="outline" onClick={() => openWorkspaceSettings()}>
                  <SettingsIcon className="size-3.5" aria-hidden />
                  <span>{gt`Plugin settings`}</span>
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      );
    }

    if (plugin && !plugin.enabled) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty className="max-w-md">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PuzzleIcon />
              </EmptyMedia>
              <EmptyTitle>
                {gt`${{ name: plugin.manifest?.name ?? plugin.id }} is disabled`}
              </EmptyTitle>
              <EmptyDescription>
                {gt`Enable this plugin to open its workspace view.`}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" onClick={() => void enablePlugin(plugin.id, true)}>
                  <PowerIcon className="size-3.5" aria-hidden />
                  <span>{gt`Enable plugin`}</span>
                </Button>
                <Button size="sm" variant="outline" onClick={() => openWorkspaceSettings()}>
                  <SettingsIcon className="size-3.5" aria-hidden />
                  <span>{gt`Plugin settings`}</span>
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      );
    }

    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <Empty className="max-w-md">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PuzzleIcon />
            </EmptyMedia>
            <EmptyTitle>
              {plugin
                ? gt`${{ name: plugin.manifest?.name ?? plugin.id }} has no main view`
                : gt`Plugin not found`}
            </EmptyTitle>
            <EmptyDescription>
              {plugin
                ? gt`This plugin does not register a workspace page.`
                : gt`No installed plugin matches ${{ id: activePluginId }}.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={() => openWorkspaceSettings()}>
              <SettingsIcon className="size-3.5" aria-hidden />
              <span>{gt`Plugin settings`}</span>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  };

  return (
    <main
      data-slot="ct-plugins-workspace"
      data-active={isWorkspaceRoute ? "true" : "false"}
      data-active-plugin-id={activePluginId ?? undefined}
      aria-hidden={!isWorkspaceRoute}
      className={cn(isWorkspaceRoute ? WORKSPACE_SHELL_CLASS : "hidden")}
    >
      {isWorkspaceRoute ? (
        <CtPluginsTopBar
          isWorkspaceActive={isWorkspaceRoute}
          plugins={plugins}
          orderedTabPlugins={orderedTabPlugins}
          runtimeById={runtimeById}
          hiddenTabIds={workspacePreferences.hiddenTabIds}
          activePluginId={activePluginId}
          settingsOpen={showSettingsOverlay}
          reloadingAll={isReloadingAll}
          onReloadAll={() => void reloadAllPluginsWithToast()}
          onSelectPlugin={handleSelectPlugin}
          onOpenSettings={() => openWorkspaceSettings()}
          onToggleSettings={() => {
            if (showSettingsOverlay && !canCloseSettings) return;
            toggleWorkspaceSettings();
          }}
        />
      ) : null}

      <div
        data-slot="ct-plugins-workspace-body"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {keepAliveEntries.map(({ plugin, runtime, Component, host }) => {
          const isVisible =
            isWorkspaceRoute && !showSettingsOverlay && activePluginId === plugin.id;
          const navRecord = navigationById[plugin.id];
          const activeSearch =
            isVisible && Object.keys(routeSearch).length > 0
              ? routeSearch
              : (navRecord?.search ?? EMPTY_SEARCH);
          return (
            <div
              key={plugin.id}
              data-slot="plugin-keep-alive-layer"
              data-target-plugin-id={plugin.id}
              data-active={isVisible ? "true" : "false"}
              aria-hidden={!isVisible}
              className={cn(
                "relative flex min-h-0 flex-1 flex-col overflow-hidden",
                !isVisible && "hidden",
              )}
            >
              <PluginErrorBoundary
                pluginId={plugin.id}
                pluginName={plugin.manifest?.name ?? plugin.id}
                slot="mainView"
                resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
              >
                <Component
                  pluginId={plugin.id}
                  active={isVisible}
                  container="mainView"
                  search={activeSearch}
                  host={host}
                  uiKit={PLUGIN_UI_KIT}
                />
              </PluginErrorBoundary>
            </div>
          );
        })}

        {renderActiveTransientBody()}

        {showSettingsOverlay ? (
          <div
            data-slot="ct-plugins-settings-overlay"
            className="absolute inset-0 z-20 flex min-h-0 flex-col bg-background"
          >
            <CtPluginsSettingsPanel canClose={canCloseSettings} onClose={handleCloseSettings} />
          </div>
        ) : null}
      </div>
    </main>
  );
}
