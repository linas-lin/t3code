import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  PanelRightIcon,
  PictureInPicture2Icon,
  PowerIcon,
  PuzzleIcon,
  RefreshCwIcon,
  SettingsIcon,
} from "lucide-react";

import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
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
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginIcon } from "./pluginRuntime";
import { resolvePluginAvailableContainers, usePluginStore } from "./pluginStore";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

export type PluginRouteSearch = Record<string, string>;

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

const PAGE_SHELL_CLASS =
  "relative flex h-dvh min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background surface-grain md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ms-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm/5 md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ms-2";

export function PluginPage({
  pluginId,
  search,
}: {
  readonly pluginId: string;
  readonly search: PluginRouteSearch;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const initialized = usePluginStore((state) => state.initialized);
  const plugin = usePluginStore((state) => state.plugins.find((item) => item.id === pluginId));
  const runtime = usePluginStore((state) => state.runtimeById[pluginId]);
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);
  const enablePlugin = usePluginStore((state) => state.enablePlugin);
  const openRightDrawer = usePluginStore((state) => state.openRightDrawer);
  const openPluginModal = usePluginStore((state) => state.openPluginModal);

  // Keep-alive main views are rendered persistently by PluginHostLayer in _chat.tsx.
  if (
    plugin?.enabled &&
    runtime?.status === "loaded" &&
    runtime.registration?.mainView?.keepAlive === true &&
    runtime.host
  ) {
    return null;
  }

  const availableContainers =
    plugin?.enabled && runtime?.status === "loaded"
      ? resolvePluginAvailableContainers(runtime.registration, plugin.manifest)
      : [];
  const supportsMainView = availableContainers.includes("mainView");
  const canDockRight = availableContainers.includes("rightDrawer");
  const canOpenModal = availableContainers.includes("modal");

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
    const pluginName =
      runtime.registration?.rightDrawer?.title ??
      plugin.manifest?.contributes?.rightDrawer?.label ??
      plugin.manifest?.name ??
      plugin.id;
    const icon =
      runtime.registration?.rightDrawer?.icon ??
      plugin.manifest?.contributes?.rightDrawer?.icon ??
      plugin.manifest?.contributes?.sidebar?.icon;
    const badgeCount = runtime.badgeCount ?? 0;

    return (
      <main data-slot="plugin-page" data-plugin-id={plugin.id} className={PAGE_SHELL_CLASS}>
        {isRightDrawerFallback ? (
          <div
            data-slot="plugin-page-toolbar"
            className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3"
          >
            <div className="flex min-w-0 items-center gap-2">
              <PluginIcon name={icon} className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-medium text-foreground">{pluginName}</span>
              {badgeCount > 0 ? (
                <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-md border border-warning/30 bg-warning/15 px-1 text-3xs font-medium tabular-nums text-warning">
                  {badgeCount > 99 ? "99+" : badgeCount}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {canDockRight ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-plugin-page-action="dock-right"
                        aria-label={gt("Dock {name} to right drawer", { name: pluginName })}
                        onClick={() => {
                          void navigateToMainApp();
                          openRightDrawer(plugin.id);
                        }}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <PanelRightIcon className="size-3.5" aria-hidden />
                        <span>{gt("Dock right")}</span>
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">
                    {gt("Dock {name} to right drawer", { name: pluginName })}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              {canOpenModal ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-plugin-page-action="modal"
                        aria-label={gt("Open {name} in modal", { name: pluginName })}
                        onClick={() => {
                          void navigateToMainApp();
                          openPluginModal(plugin.id);
                        }}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <PictureInPicture2Icon className="size-3.5" aria-hidden />
                        <span>{gt("Quick modal")}</span>
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">{gt("Quick modal")}</TooltipPopup>
                </Tooltip>
              ) : null}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-plugin-page-action="back"
                      aria-label={gt("Back to main workspace")}
                      onClick={() => void navigateToMainApp()}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <ArrowLeftIcon className="size-3.5" aria-hidden />
                      <span>{gt("Back")}</span>
                    </button>
                  }
                />
                <TooltipPopup side="bottom">{gt("Back to main workspace")}</TooltipPopup>
              </Tooltip>
            </div>
          </div>
        ) : null}
        <PluginErrorBoundary
          pluginId={plugin.id}
          pluginName={plugin.manifest?.name ?? plugin.id}
          slot={isRightDrawerFallback ? "rightDrawer" : "mainView"}
          resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
        >
          <ActiveView
            pluginId={plugin.id}
            active
            search={search}
            host={runtime.host}
            uiKit={PLUGIN_UI_KIT}
          />
        </PluginErrorBoundary>
      </main>
    );
  }

  if (!initialized || runtime?.status === "loading") {
    return (
      <main data-slot="plugin-page" data-plugin-id={pluginId} className={PAGE_SHELL_CLASS}>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <Spinner className="size-5" />
          <span>
            {gt("Loading plugin {name}...", { name: plugin?.manifest?.name ?? pluginId })}
          </span>
        </div>
      </main>
    );
  }

  const errorMessage = plugin?.manifestError ?? runtime?.error ?? null;
  if (plugin?.enabled && (runtime?.status === "error" || errorMessage)) {
    return (
      <main data-slot="plugin-page" data-plugin-id={pluginId} className={PAGE_SHELL_CLASS}>
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty className="max-w-md">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangleIcon className="text-destructive" />
              </EmptyMedia>
              <EmptyTitle>
                {gt("Failed to load {name}", { name: plugin.manifest?.name ?? plugin.id })}
              </EmptyTitle>
              <EmptyDescription>
                {errorMessage || gt("The plugin UI could not be loaded.")}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" onClick={() => void reloadPlugin(plugin.id)}>
                  <RefreshCwIcon className="size-3.5" aria-hidden />
                  <span>{gt("Reload plugin")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void navigate({ to: "/settings/plugins" })}
                >
                  <SettingsIcon className="size-3.5" aria-hidden />
                  <span>{gt("Plugin settings")}</span>
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      </main>
    );
  }

  if (plugin && !plugin.enabled) {
    return (
      <main data-slot="plugin-page" data-plugin-id={pluginId} className={PAGE_SHELL_CLASS}>
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty className="max-w-md">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PuzzleIcon />
              </EmptyMedia>
              <EmptyTitle>
                {gt("{name} is disabled", { name: plugin.manifest?.name ?? plugin.id })}
              </EmptyTitle>
              <EmptyDescription>
                {gt("Enable this plugin to open its workspace view.")}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" onClick={() => void enablePlugin(plugin.id, true)}>
                  <PowerIcon className="size-3.5" aria-hidden />
                  <span>{gt("Enable plugin")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void navigate({ to: "/settings/plugins" })}
                >
                  <SettingsIcon className="size-3.5" aria-hidden />
                  <span>{gt("Plugin settings")}</span>
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      </main>
    );
  }

  return (
    <main data-slot="plugin-page" data-plugin-id={pluginId} className={PAGE_SHELL_CLASS}>
      <div className="flex flex-1 items-center justify-center p-6">
        <Empty className="max-w-md">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PuzzleIcon />
            </EmptyMedia>
            <EmptyTitle>
              {plugin
                ? gt("{name} has no main view", { name: plugin.manifest?.name ?? plugin.id })
                : gt("Plugin not found")}
            </EmptyTitle>
            <EmptyDescription>
              {plugin
                ? gt("This plugin does not register a workspace page.")
                : gt("No installed plugin matches {id}.", { id: pluginId })}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/plugins" })}
            >
              <SettingsIcon className="size-3.5" aria-hidden />
              <span>{gt("Manage plugins")}</span>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </main>
  );
}
