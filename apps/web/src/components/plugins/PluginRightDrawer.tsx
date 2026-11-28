import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, PictureInPicture2Icon, RefreshCwIcon, XIcon } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { cn } from "~/lib/utils";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginIcon } from "./pluginRuntime";
import {
  PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
  PLUGIN_RIGHT_DRAWER_MAX_WIDTH,
  PLUGIN_RIGHT_DRAWER_MIN_WIDTH,
  resolvePluginAvailableContainers,
  resolvePluginSlotVisibility,
  usePluginStore,
  type PluginRuntimeEntry,
} from "./pluginStore";
import type {
  CtPluginHostSdk,
  CtPluginRegistration,
  PluginRecordView,
  PluginRightDrawerProps,
  PluginUserLayoutPreferences,
  PluginViewContainer,
} from "./pluginTypes";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

const EMPTY_SEARCH: Record<string, string> = {};
const RIGHT_DRAWER_DOCK_MEDIA_QUERY = "(min-width: 1024px)";

export type PluginRightDrawerLayoutMode = "dock" | "sheet";

export interface RightDrawerPluginEntry {
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry;
  readonly host: CtPluginHostSdk;
  readonly registration: CtPluginRegistration;
  readonly availableContainers: ReadonlyArray<PluginViewContainer>;
  readonly Component: ComponentType<PluginRightDrawerProps>;
  readonly hasDedicatedDrawer: boolean;
  readonly keepAlive: boolean;
  readonly title: string;
  readonly icon: string | undefined;
  readonly badgeCount: number;
}

export function resolveRightDrawerLayoutMode(isWideViewport: boolean): PluginRightDrawerLayoutMode {
  return isWideViewport ? "dock" : "sheet";
}

export function resolvePluginRightDrawerOffsetPx(
  isDrawerVisible: boolean,
  layoutMode: PluginRightDrawerLayoutMode,
  rightDrawerWidth: number,
): number {
  if (!isDrawerVisible || layoutMode !== "dock") return 0;
  return Math.max(0, Math.round(rightDrawerWidth));
}

function extractActivePagePluginId(pathname: string): string | null {
  const match = /^\/plugins\/([^/]+)/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function resolveRightDrawerEntries(input: {
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly layoutPreferencesById: Readonly<Record<string, PluginUserLayoutPreferences>>;
  readonly activeRightDrawerPluginId?: string | null;
}): ReadonlyArray<RightDrawerPluginEntry> {
  const { plugins, runtimeById, layoutPreferencesById } = input;
  const entries: Array<RightDrawerPluginEntry> = [];

  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const runtime = runtimeById[plugin.id];
    const registration = runtime?.registration;
    if (runtime?.status !== "loaded" || !runtime.host || !registration) continue;

    const availableContainers = resolvePluginAvailableContainers(registration, plugin.manifest);
    if (!availableContainers.includes("rightDrawer")) continue;

    const Component = registration.rightDrawer?.Component ?? registration.mainView?.Component;
    if (!Component) continue;

    const hasDedicatedDrawer = Boolean(registration.rightDrawer);
    const isDrawerVisible = resolvePluginSlotVisibility(
      layoutPreferencesById[plugin.id],
      "rightDrawer",
    );
    if (!isDrawerVisible) {
      continue;
    }

    const title =
      registration.rightDrawer?.title ??
      plugin.manifest?.contributes?.rightDrawer?.label ??
      plugin.manifest?.contributes?.sidebar?.label ??
      plugin.manifest?.name ??
      plugin.id;
    const icon =
      registration.rightDrawer?.icon ??
      plugin.manifest?.contributes?.rightDrawer?.icon ??
      plugin.manifest?.contributes?.sidebar?.icon;

    entries.push({
      plugin,
      runtime,
      host: runtime.host,
      registration,
      availableContainers,
      Component,
      hasDedicatedDrawer,
      // Only dedicated rightDrawer panels stay mounted while hidden; reused mainView instances
      // belong to PluginHostLayer when not shown here so we never double-mount a mainView.
      keepAlive: hasDedicatedDrawer && Boolean(registration.rightDrawer?.keepAlive),
      title,
      icon,
      badgeCount: runtime.badgeCount ?? 0,
    });
  }

  return entries;
}

export function resolveActiveRightDrawerEntry(
  entries: ReadonlyArray<RightDrawerPluginEntry>,
  activeRightDrawerPluginId: string | null,
): RightDrawerPluginEntry | null {
  if (entries.length === 0) return null;
  if (activeRightDrawerPluginId !== null) {
    const matched = entries.find((entry) => entry.plugin.id === activeRightDrawerPluginId);
    if (matched) return matched;
  }
  return entries[0] ?? null;
}

export const PluginRightDrawer = memo(function PluginRightDrawer() {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const activePagePluginId = extractActivePagePluginId(pathname);
  const isWideViewport = useMediaQuery(RIGHT_DRAWER_DOCK_MEDIA_QUERY);
  const layoutMode = resolveRightDrawerLayoutMode(isWideViewport);

  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const navigationById = usePluginStore((state) => state.navigationById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);
  const rightDrawerOpen = usePluginStore((state) => state.rightDrawerOpen);
  const activeRightDrawerPluginId = usePluginStore((state) => state.activeRightDrawerPluginId);
  const rightDrawerWidth = usePluginStore((state) => state.rightDrawerWidth);
  const modalPluginId = usePluginStore((state) => state.modalPluginId);
  const closeRightDrawer = usePluginStore((state) => state.closeRightDrawer);
  const setActiveRightDrawerPlugin = usePluginStore((state) => state.setActiveRightDrawerPlugin);
  const setRightDrawerWidth = usePluginStore((state) => state.setRightDrawerWidth);
  const openPluginModal = usePluginStore((state) => state.openPluginModal);
  const closePluginModal = usePluginStore((state) => state.closePluginModal);
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);

  const [reloadingId, setReloadingId] = useState<string | null>(null);
  const drawerRef = useRef<HTMLElement>(null);

  const entries = resolveRightDrawerEntries({
    plugins,
    runtimeById,
    layoutPreferencesById,
    activeRightDrawerPluginId,
  });
  const activeEntry = resolveActiveRightDrawerEntry(entries, activeRightDrawerPluginId);
  const isDrawerVisible = rightDrawerOpen && activeEntry !== null;
  const dockedOffsetPx = resolvePluginRightDrawerOffsetPx(
    isDrawerVisible,
    layoutMode,
    rightDrawerWidth,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps fixed workspace titlebar controls shifted left of the docked plugin drawer so they never overlap the drawer header actions
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    if (dockedOffsetPx > 0) {
      root.style.setProperty("--plugin-right-drawer-offset", `${dockedOffsetPx}px`);
    } else {
      root.style.removeProperty("--plugin-right-drawer-offset");
    }
    return () => {
      root.style.removeProperty("--plugin-right-drawer-offset");
    };
  }, [dockedOffsetPx]);

  const resize = useResizeDrag<HTMLDivElement>(() => {
    const startWidth = usePluginStore.getState().rightDrawerWidth;
    return {
      width: startWidth,
      edge: "left",
      bounds: {
        min: PLUGIN_RIGHT_DRAWER_MIN_WIDTH,
        max: PLUGIN_RIGHT_DRAWER_MAX_WIDTH,
      },
      resize(nextWidth) {
        setRightDrawerWidth(nextWidth, { persist: false });
        return nextWidth;
      },
      finish(finalWidth) {
        setRightDrawerWidth(finalWidth, { persist: true });
      },
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the right drawer on Escape when displayed as a narrow overlay sheet or when focus is inside the drawer
  useEffect(() => {
    if (!isDrawerVisible) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      const openModalId = usePluginStore.getState().modalPluginId;
      if (openModalId !== null && openModalId !== activePagePluginId) return;
      const isInsideDrawer =
        drawerRef.current !== null &&
        event.target instanceof Node &&
        drawerRef.current.contains(event.target);
      if (!isWideViewport || isInsideDrawer) {
        event.preventDefault();
        closeRightDrawer();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isDrawerVisible, isWideViewport, activePagePluginId, closeRightDrawer]);

  const mountedEntries = entries.filter((entry) => {
    // When a rightDrawer-only plugin is currently open in full-page /plugins/$id or in modal,
    // pause its hidden keepAlive mount here so we never render two live instances simultaneously.
    const isRightDrawerOnlyHostedElsewhere =
      entry.hasDedicatedDrawer &&
      !entry.registration.mainView &&
      (activePagePluginId === entry.plugin.id || modalPluginId === entry.plugin.id);
    if (isRightDrawerOnlyHostedElsewhere) {
      return isDrawerVisible && activeEntry?.plugin.id === entry.plugin.id;
    }
    if (entry.keepAlive) return true;
    return isDrawerVisible && activeEntry?.plugin.id === entry.plugin.id;
  });

  if (!isDrawerVisible && mountedEntries.length === 0) {
    return null;
  }

  const canOpenActiveFullView = activeEntry?.availableContainers.includes("mainView") ?? false;
  const canOpenActiveModal = activeEntry?.availableContainers.includes("modal") ?? false;

  const handleOpenFullView = () => {
    if (!activeEntry || !canOpenActiveFullView) return;
    closeRightDrawer();
    void navigate({
      to: "/plugins/$pluginId",
      params: { pluginId: activeEntry.plugin.id },
    });
  };

  const handleOpenModal = () => {
    if (!activeEntry || !canOpenActiveModal) return;
    closeRightDrawer();
    openPluginModal(activeEntry.plugin.id);
  };

  const handleReloadActive = () => {
    if (!activeEntry) return;
    const targetId = activeEntry.plugin.id;
    setReloadingId(targetId);
    void reloadPlugin(targetId).finally(() => {
      setReloadingId((current) => (current === targetId ? null : current));
    });
  };

  const isActiveReloading =
    activeEntry !== null &&
    (reloadingId === activeEntry.plugin.id ||
      activeEntry.runtime.status === "loading" ||
      activeEntry.plugin.backend.status === "starting");

  return (
    <>
      {isDrawerVisible && layoutMode === "sheet" ? (
        <div
          key="plugin-right-drawer-backdrop"
          data-slot="plugin-right-drawer-backdrop"
          aria-hidden
          onClick={closeRightDrawer}
          className="fixed inset-0 z-[55] bg-black/45 backdrop-blur-xs"
        />
      ) : null}
      <aside
        key="plugin-right-drawer"
        ref={drawerRef}
        data-slot="plugin-right-drawer"
        data-mode={layoutMode}
        data-open={isDrawerVisible ? "true" : "false"}
        data-active-plugin-id={activeEntry?.plugin.id ?? undefined}
        aria-hidden={!isDrawerVisible}
        role={isDrawerVisible && layoutMode === "sheet" ? "dialog" : "complementary"}
        aria-modal={isDrawerVisible && layoutMode === "sheet" ? true : undefined}
        aria-label={activeEntry?.title ?? gt("Plugin drawer")}
        style={
          isDrawerVisible && layoutMode === "dock" ? { width: `${rightDrawerWidth}px` } : undefined
        }
        className={cn(
          !isDrawerVisible && "hidden",
          isDrawerVisible &&
            layoutMode === "dock" &&
            "relative flex h-dvh min-h-0 shrink-0 flex-col border-l border-border/80 bg-background",
          isDrawerVisible &&
            layoutMode === "sheet" &&
            "fixed inset-y-0 right-0 z-[55] flex h-dvh min-h-0 w-[min(92vw,420px)] max-w-full flex-col border-l border-border/80 bg-background shadow-2xl",
        )}
      >
        {isDrawerVisible && layoutMode === "dock" ? (
          <div
            ref={resize.ref}
            role="separator"
            aria-orientation="vertical"
            aria-label={gt("Resize plugin drawer")}
            data-slot="plugin-right-drawer-resize-handle"
            onPointerDown={resize.onPointerDown}
            onPointerMove={resize.onPointerMove}
            onPointerUp={resize.onPointerUp}
            onPointerCancel={resize.onPointerCancel}
            onLostPointerCapture={resize.onLostPointerCapture}
            onDoubleClick={() => setRightDrawerWidth(PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH)}
            className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-1/2 after:w-[2px] after:-translate-x-1/2 after:transition-colors hover:after:bg-border"
          />
        ) : null}

        {isDrawerVisible && activeEntry ? (
          <div
            data-slot="plugin-right-drawer-header"
            className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-1.5 border-b border-border/70 bg-muted/30 px-2 wco:pr-(--workspace-native-controls-inset)"
          >
            <div
              role="tablist"
              aria-label={gt("Plugin drawer tabs")}
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
              {entries.map((entry) => {
                const selected = entry.plugin.id === activeEntry.plugin.id;
                return (
                  <button
                    key={entry.plugin.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-plugin-drawer-tab={entry.plugin.id}
                    onClick={() => setActiveRightDrawerPlugin(entry.plugin.id)}
                    className={cn(
                      "inline-flex h-7 max-w-40 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors",
                      selected
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <PluginIcon name={entry.icon} className="size-3.5 shrink-0" />
                    <span className="truncate">{entry.title}</span>
                    {entry.badgeCount > 0 ? (
                      <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-md border border-warning/30 bg-warning/15 px-1 text-3xs leading-none font-medium tabular-nums text-warning">
                        {entry.badgeCount > 99 ? "99+" : entry.badgeCount}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              {canOpenActiveFullView ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-plugin-drawer-action="full-view"
                        aria-label={gt("Open {name} in full view", { name: activeEntry.title })}
                        onClick={handleOpenFullView}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <ArrowUpRightIcon className="size-3.5" aria-hidden />
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">{gt("Full view")}</TooltipPopup>
                </Tooltip>
              ) : null}

              {canOpenActiveModal ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-plugin-drawer-action="modal"
                        aria-label={gt("Open {name} in modal", { name: activeEntry.title })}
                        onClick={handleOpenModal}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <PictureInPicture2Icon className="size-3.5" aria-hidden />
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
                      data-plugin-drawer-action="reload"
                      aria-label={gt("Reload {name}", { name: activeEntry.title })}
                      onClick={handleReloadActive}
                      className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <RefreshCwIcon
                        className={cn("size-3.5", isActiveReloading && "animate-spin")}
                        aria-hidden
                      />
                    </button>
                  }
                />
                <TooltipPopup side="bottom">{gt("Reload plugin")}</TooltipPopup>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-plugin-drawer-action="close"
                      aria-label={gt("Close plugin drawer")}
                      onClick={closeRightDrawer}
                      className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <XIcon className="size-4" aria-hidden />
                    </button>
                  }
                />
                <TooltipPopup side="bottom">{gt("Close drawer")}</TooltipPopup>
              </Tooltip>
            </div>
          </div>
        ) : null}

        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {mountedEntries.map((entry) => {
            const isEntryActive = isDrawerVisible && activeEntry?.plugin.id === entry.plugin.id;
            const navRecord = navigationById[entry.plugin.id];
            const isHostedInOtherMainContainer =
              !entry.hasDedicatedDrawer &&
              (activePagePluginId === entry.plugin.id || modalPluginId === entry.plugin.id);
            const Component = entry.Component;
            return (
              <div
                key={entry.plugin.id}
                role="tabpanel"
                data-slot="plugin-right-drawer-panel"
                data-plugin-id={entry.plugin.id}
                data-active={isEntryActive ? "true" : "false"}
                aria-hidden={!isEntryActive}
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col overflow-hidden",
                  !isEntryActive && "hidden",
                )}
              >
                {isHostedInOtherMainContainer ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                    <p className="text-xs text-muted-foreground">
                      {gt("{name} is currently open in another view.", { name: entry.title })}
                    </p>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        if (modalPluginId === entry.plugin.id) {
                          closePluginModal();
                        }
                        if (activePagePluginId === entry.plugin.id) {
                          void navigateToMainApp();
                        }
                      }}
                    >
                      {gt("Show in drawer")}
                    </Button>
                  </div>
                ) : (
                  <PluginErrorBoundary
                    pluginId={entry.plugin.id}
                    pluginName={entry.title}
                    slot="rightDrawer"
                    resetKey={entry.runtime.loadedNonce ?? entry.plugin.reloadNonce}
                  >
                    <Component
                      pluginId={entry.plugin.id}
                      active={isEntryActive}
                      search={navRecord?.search ?? EMPTY_SEARCH}
                      host={entry.host}
                      uiKit={PLUGIN_UI_KIT}
                    />
                  </PluginErrorBoundary>
                )}
              </div>
            );
          })}
        </div>
      </aside>
    </>
  );
});
