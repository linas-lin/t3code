import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import {
  formatNotificationCount,
  notificationBadgeToneClass,
  notificationDotToneClass,
} from "./pluginNotificationBadge";
import { PluginIcon } from "./pluginRuntime";
import { resolvePluginSlotVisibility, usePluginStore } from "./pluginStore";
import type { PluginNotificationSummary, PluginSidebarUtilityBadgeStyle } from "./pluginTypes";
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
      ? gt`Toggle plugin drawer (${{ count: totalDrawerBadge }})`
      : gt`Toggle plugin drawer`;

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

export interface PluginSidebarUtilitySlotsProps {
  readonly onOpenPlugin?: ((pluginId: string) => void) | undefined;
  readonly onAction?: (() => void) | undefined;
}

function formatSidebarUtilityTooltip(
  label: string,
  notification: PluginNotificationSummary | null | undefined,
  badgeStyle: PluginSidebarUtilityBadgeStyle,
): string {
  if (!notification || badgeStyle === "none") return label;
  const summary = notification.summary?.trim();
  if (summary) {
    return `${label} · ${summary}`;
  }
  const count = Math.max(0, Math.floor(notification.count ?? 0));
  if (count > 0) {
    return `${label} (${formatNotificationCount(count)})`;
  }
  return label;
}

export const PluginSidebarUtilitySlots = memo(function PluginSidebarUtilitySlots({
  onOpenPlugin,
  onAction,
}: PluginSidebarUtilitySlotsProps) {
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);

  const items = plugins
    .flatMap((plugin) => {
      if (!plugin.enabled) return [];
      if (!resolvePluginSlotVisibility(layoutPreferencesById[plugin.id], "sidebarUtility")) {
        return [];
      }
      const runtime = runtimeById[plugin.id];
      const regUtility =
        runtime?.status === "loaded" ? runtime.registration?.sidebarUtility : undefined;
      const manifestUtility = plugin.manifest?.contributes?.sidebarUtility;
      const declaredSlots = plugin.manifest?.contributes?.slots ?? [];
      if (!regUtility && !manifestUtility && !declaredSlots.includes("sidebarUtility")) {
        return [];
      }

      const label =
        regUtility?.label?.trim() ||
        manifestUtility?.label?.trim() ||
        plugin.manifest?.name?.trim() ||
        plugin.id;
      const icon =
        regUtility?.icon ??
        manifestUtility?.icon ??
        plugin.manifest?.contributes?.tab?.icon ??
        plugin.manifest?.icon ??
        "puzzle";
      const order = regUtility?.order ?? manifestUtility?.defaultOrder ?? 100;
      const badgeStyle: PluginSidebarUtilityBadgeStyle = regUtility?.badgeStyle ?? "dot";
      const notification = runtime?.notification ?? null;

      return [
        {
          plugin,
          runtime,
          label,
          icon,
          order,
          badgeStyle,
          notification,
          onClick: regUtility?.onClick,
        },
      ];
    })
    .sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      const labelCompare = a.label.localeCompare(b.label);
      return labelCompare !== 0 ? labelCompare : a.plugin.id.localeCompare(b.plugin.id);
    });

  if (items.length === 0) {
    return null;
  }

  return (
    <>
      {items.map(({ plugin, runtime, label, icon, badgeStyle, notification, onClick }) => {
        const tooltipLabel = formatSidebarUtilityTooltip(label, notification, badgeStyle);
        const count = Math.max(0, Math.floor(notification?.count ?? 0));
        const hasNotification =
          badgeStyle !== "none" &&
          notification !== null &&
          (count > 0 || notification.dot === true);
        const showCountBadge = hasNotification && badgeStyle === "count" && count > 0;
        const tone = notification?.tone ?? "neutral";

        const handleClick = () => {
          onAction?.();
          if (onClick) {
            try {
              void Promise.resolve(onClick()).catch(() => {});
            } catch {
              // Isolate plugin click errors from sidebar navigation chrome.
            }
            return;
          }
          if (onOpenPlugin) {
            onOpenPlugin(plugin.id);
            return;
          }
          runtime?.host?.ui?.navigateToPlugin();
        };

        return (
          <SidebarMenuItem key={plugin.id} className="shrink-0">
            <SharedTooltipTrigger
              render={
                <SidebarMenuButton
                  aria-label={tooltipLabel}
                  data-slot="plugin-sidebar-utility-button"
                  data-target-plugin-id={plugin.id}
                  onClick={handleClick}
                  size="icon"
                  className="relative"
                >
                  <PluginIcon name={icon} />
                  {showCountBadge ? (
                    <span
                      data-slot="plugin-sidebar-utility-badge"
                      data-tone={tone}
                      data-count={count}
                      aria-hidden
                      className={cn(
                        "pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full border px-1 text-3xs leading-none font-medium tabular-nums",
                        notificationBadgeToneClass(tone),
                      )}
                    >
                      {formatNotificationCount(count)}
                    </span>
                  ) : hasNotification ? (
                    <span
                      data-slot="plugin-sidebar-utility-badge"
                      data-tone={tone}
                      data-dot="true"
                      aria-hidden
                      className={cn(
                        "pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full ring-1 ring-sidebar",
                        notificationDotToneClass(tone),
                      )}
                    />
                  ) : null}
                </SidebarMenuButton>
              }
              label={tooltipLabel}
            />
          </SidebarMenuItem>
        );
      })}
    </>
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
