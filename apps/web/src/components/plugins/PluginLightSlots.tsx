import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { resolvePluginSlotVisibility, usePluginStore } from "./pluginStore";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

export interface PluginHeaderActionSlotsProps {
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
}

export const PluginHeaderActionSlots = memo(function PluginHeaderActionSlots({
  threadId,
  environmentId,
  projectId,
}: PluginHeaderActionSlotsProps) {
  const gt = useGT();
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);
  const rightDrawerOpen = usePluginStore((state) => state.rightDrawerOpen);
  const toggleRightDrawer = usePluginStore((state) => state.toggleRightDrawer);

  const headerActions = plugins.flatMap((plugin) => {
    if (!plugin.enabled) return [];
    if (!resolvePluginSlotVisibility(layoutPreferencesById[plugin.id], "headerAction")) {
      return [];
    }
    const runtime = runtimeById[plugin.id];
    const HeaderAction = runtime?.registration?.headerAction;
    if (runtime?.status !== "loaded" || !HeaderAction || !runtime.host) return [];
    return [{ plugin, runtime, HeaderAction, host: runtime.host }];
  });

  const drawerPlugins = plugins.flatMap((plugin) => {
    if (!plugin.enabled) return [];
    if (!resolvePluginSlotVisibility(layoutPreferencesById[plugin.id], "rightDrawer")) {
      return [];
    }
    const runtime = runtimeById[plugin.id];
    if (runtime?.status !== "loaded" || !runtime.registration?.rightDrawer || !runtime.host) {
      return [];
    }
    return [{ plugin, runtime }];
  });

  const hasDrawerToggle = drawerPlugins.length > 0;
  if (headerActions.length === 0 && !hasDrawerToggle) {
    return null;
  }

  const totalDrawerBadge = drawerPlugins.reduce(
    (sum, item) => sum + Math.max(0, item.runtime.notification?.count ?? 0),
    0,
  );
  const hasDrawerDot = drawerPlugins.some((item) => item.runtime.notification?.dot === true);
  const drawerButtonLabel =
    totalDrawerBadge > 0
      ? gt("Toggle plugin drawer ({count})", { count: totalDrawerBadge })
      : gt("Toggle plugin drawer");

  return (
    <div data-slot="plugin-header-action-slots" className="inline-flex shrink-0 items-center gap-1">
      {headerActions.map(({ plugin, runtime, HeaderAction, host }) => (
        <PluginErrorBoundary
          key={plugin.id}
          pluginId={plugin.id}
          pluginName={plugin.manifest?.name ?? plugin.id}
          slot="headerAction"
          compact
          resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
        >
          <HeaderAction
            pluginId={plugin.id}
            threadId={threadId}
            environmentId={environmentId}
            projectId={projectId}
            host={host}
            uiKit={PLUGIN_UI_KIT}
          />
        </PluginErrorBoundary>
      ))}
      {hasDrawerToggle ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-slot="plugin-right-drawer-toggle"
                aria-label={drawerButtonLabel}
                aria-pressed={rightDrawerOpen}
                onClick={() => toggleRightDrawer()}
                className={cn(
                  "relative inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors",
                  rightDrawerOpen
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                )}
              >
                <PuzzleIcon className="size-3.5" aria-hidden />
                {totalDrawerBadge > 0 || hasDrawerDot ? (
                  <span
                    data-slot="plugin-right-drawer-badge"
                    data-badge-count={totalDrawerBadge}
                    aria-hidden
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-1 ring-background"
                  />
                ) : null}
              </button>
            }
          />
          <TooltipPopup side="bottom">{drawerButtonLabel}</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
});

export const PluginSidebarFooterSlots = memo(function PluginSidebarFooterSlots() {
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);

  const footers = plugins.flatMap((plugin) => {
    if (!plugin.enabled) return [];
    if (!resolvePluginSlotVisibility(layoutPreferencesById[plugin.id], "sidebarFooter")) {
      return [];
    }
    const runtime = runtimeById[plugin.id];
    const SidebarFooterSlot = runtime?.registration?.sidebarFooter;
    if (runtime?.status !== "loaded" || !SidebarFooterSlot || !runtime.host) return [];
    return [{ plugin, runtime, SidebarFooterSlot, host: runtime.host }];
  });

  if (footers.length === 0) {
    return null;
  }

  return (
    <div
      data-slot="plugin-sidebar-footer-slots"
      className="shrink-0 space-y-1 border-t border-border/60 px-2 py-1.5"
    >
      {footers.map(({ plugin, runtime, SidebarFooterSlot, host }) => (
        <PluginErrorBoundary
          key={plugin.id}
          pluginId={plugin.id}
          pluginName={plugin.manifest?.name ?? plugin.id}
          slot="sidebarFooter"
          compact
          resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
        >
          <SidebarFooterSlot pluginId={plugin.id} host={host} uiKit={PLUGIN_UI_KIT} />
        </PluginErrorBoundary>
      ))}
    </div>
  );
});

export interface PluginComposerActionSlotsProps {
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly insertText?: ((text: string) => void) | undefined;
}

export const PluginComposerActionSlots = memo(function PluginComposerActionSlots({
  threadId,
  environmentId,
  projectId,
  worktreePath,
  insertText,
}: PluginComposerActionSlotsProps) {
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);

  const actions = plugins.flatMap((plugin) => {
    if (!plugin.enabled) return [];
    if (!resolvePluginSlotVisibility(layoutPreferencesById[plugin.id], "composerAction")) {
      return [];
    }
    const runtime = runtimeById[plugin.id];
    const ComposerAction = runtime?.registration?.composerAction;
    if (runtime?.status !== "loaded" || !ComposerAction || !runtime.host) return [];
    return [{ plugin, runtime, ComposerAction, host: runtime.host }];
  });

  if (actions.length === 0) {
    return null;
  }

  return (
    <div
      data-slot="plugin-composer-action-slots"
      className="inline-flex shrink-0 items-center gap-0.5"
    >
      {actions.map(({ plugin, runtime, ComposerAction, host }) => (
        <PluginErrorBoundary
          key={plugin.id}
          pluginId={plugin.id}
          pluginName={plugin.manifest?.name ?? plugin.id}
          slot="composerAction"
          compact
          resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
        >
          <ComposerAction
            pluginId={plugin.id}
            threadId={threadId}
            environmentId={environmentId}
            projectId={projectId}
            worktreePath={worktreePath}
            insertText={insertText}
            host={host}
            uiKit={PLUGIN_UI_KIT}
          />
        </PluginErrorBoundary>
      ))}
    </div>
  );
});
