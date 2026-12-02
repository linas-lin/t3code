import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import {
  formatNotificationCount,
  notificationBadgeToneClass,
  notificationDotToneClass,
  PluginNotificationIndicator,
  PluginStatusDot,
} from "./pluginNotificationBadge";
import { PluginIcon } from "./pluginRuntime";
import {
  resolvePluginTabMeta,
  type PluginRuntimeEntry,
  type ResolvedPluginTabMeta,
} from "./pluginStore";
import type {
  PluginNotificationSummary,
  PluginNotificationTone,
  PluginRecordView,
} from "./pluginTypes";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

const MAX_VISIBLE_WORKSPACE_TABS = 7;
const ESTIMATED_TAB_WIDTH_PX = 136;
const TAB_GAP_PX = 4;
const MORE_BUTTON_RESERVE_PX = 104;

const TONE_PRIORITY: Readonly<Record<PluginNotificationTone, number>> = {
  neutral: 0,
  info: 1,
  warning: 2,
  danger: 3,
};

export interface TabBarPartitionResult {
  readonly visiblePlugins: ReadonlyArray<PluginRecordView>;
  readonly overflowPlugins: ReadonlyArray<PluginRecordView>;
}

export function partitionTabBarPlugins(options: {
  readonly orderedPlugins: ReadonlyArray<PluginRecordView>;
  readonly hiddenTabIds: ReadonlyArray<string>;
  readonly availableWidth: number | null;
  readonly measuredWidthsById?: Readonly<Record<string, number>> | undefined;
  readonly maxVisibleTabs?: number | undefined;
}): TabBarPartitionResult {
  const {
    orderedPlugins,
    hiddenTabIds,
    availableWidth,
    measuredWidthsById,
    maxVisibleTabs = MAX_VISIBLE_WORKSPACE_TABS,
  } = options;

  const hiddenSet = new Set(hiddenTabIds);
  const pinnedCandidates: PluginRecordView[] = [];
  const explicitlyHidden: PluginRecordView[] = [];

  for (const plugin of orderedPlugins) {
    if (hiddenSet.has(plugin.id)) {
      explicitlyHidden.push(plugin);
    } else {
      pinnedCandidates.push(plugin);
    }
  }

  const widthOf = (pluginId: string): number => {
    const measured = measuredWidthsById?.[pluginId];
    return typeof measured === "number" && Number.isFinite(measured) && measured > 0
      ? measured
      : ESTIMATED_TAB_WIDTH_PX;
  };

  if (availableWidth === null || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    const visible = pinnedCandidates.slice(0, maxVisibleTabs);
    const widthOverflow = pinnedCandidates.slice(maxVisibleTabs);
    return {
      visiblePlugins: visible,
      overflowPlugins: [...widthOverflow, ...explicitlyHidden],
    };
  }

  const needsMoreAlways = explicitlyHidden.length > 0 || pinnedCandidates.length > maxVisibleTabs;

  // Check if all pinned candidates fit without a More button when none are hidden/capped.
  if (!needsMoreAlways) {
    let totalWidth = 0;
    for (let i = 0; i < pinnedCandidates.length; i += 1) {
      totalWidth += widthOf(pinnedCandidates[i]!.id) + (i > 0 ? TAB_GAP_PX : 0);
    }
    if (totalWidth <= availableWidth) {
      return {
        visiblePlugins: pinnedCandidates,
        overflowPlugins: [],
      };
    }
  }

  const budget = Math.max(0, availableWidth - MORE_BUTTON_RESERVE_PX);
  const visible: PluginRecordView[] = [];
  const widthOverflow: PluginRecordView[] = [];
  let used = 0;

  for (const plugin of pinnedCandidates) {
    if (visible.length >= maxVisibleTabs) {
      widthOverflow.push(plugin);
      continue;
    }
    const nextWidth = widthOf(plugin.id) + (visible.length > 0 ? TAB_GAP_PX : 0);
    if (used + nextWidth <= budget) {
      visible.push(plugin);
      used += nextWidth;
    } else {
      widthOverflow.push(plugin);
    }
  }

  return {
    visiblePlugins: visible,
    overflowPlugins: [...widthOverflow, ...explicitlyHidden],
  };
}

export interface OverflowNotificationSummary {
  readonly count: number;
  readonly dot: boolean;
  readonly tone: PluginNotificationTone;
}

export function summarizeOverflowNotifications(
  overflowPlugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
): OverflowNotificationSummary {
  let count = 0;
  let dot = false;
  let tone: PluginNotificationTone = "neutral";

  for (const plugin of overflowPlugins) {
    const notification = runtimeById[plugin.id]?.notification;
    if (!notification) continue;
    const itemCount = Math.max(0, Math.floor(notification.count ?? 0));
    const itemDot = notification.dot === true;
    if (itemCount === 0 && !itemDot) continue;
    count += itemCount;
    if (itemDot) dot = true;
    const itemTone: PluginNotificationTone = notification.tone ?? "neutral";
    if (TONE_PRIORITY[itemTone] > TONE_PRIORITY[tone]) {
      tone = itemTone;
    }
  }

  return { count, dot, tone };
}

function PluginTabInnerContent({
  plugin,
  runtime,
  meta,
  active,
  inOverflowMenu,
}: {
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry | undefined;
  readonly meta: ResolvedPluginTabMeta;
  readonly active: boolean;
  readonly inOverflowMenu: boolean;
}) {
  const CustomRender = runtime?.registration?.tab?.render;
  const host = runtime?.host ?? null;
  const notification: PluginNotificationSummary | null = runtime?.notification ?? null;

  if (CustomRender && host) {
    return (
      <span
        data-slot="ct-plugin-tab-custom"
        data-in-overflow-menu={inOverflowMenu ? "true" : "false"}
        className="inline-flex h-5 min-w-0 max-w-full flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap leading-none"
      >
        <PluginErrorBoundary
          pluginId={plugin.id}
          pluginName={meta.label}
          slot="tab"
          compact
          resetKey={runtime?.loadedNonce ?? plugin.reloadNonce}
        >
          <CustomRender
            pluginId={plugin.id}
            active={active}
            inOverflowMenu={inOverflowMenu}
            notification={notification}
            status={meta.status}
            host={host}
            uiKit={PLUGIN_UI_KIT}
          />
        </PluginErrorBoundary>
      </span>
    );
  }

  if (inOverflowMenu) {
    return (
      <>
        <PluginIcon name={meta.icon} className="size-3.5 shrink-0" />
        <MenuItemLabel>{meta.label}</MenuItemLabel>
        <PluginStatusDot status={meta.status} />
        <PluginNotificationIndicator
          notification={notification}
          badgeStyle={meta.badgeStyle}
          dataSlot="ct-plugin-tab-notification"
        />
        {active ? (
          <CheckIcon className="ms-auto size-3.5 shrink-0 text-foreground" aria-hidden />
        ) : null}
      </>
    );
  }

  return (
    <span className="inline-flex h-5 min-w-0 max-w-full items-center gap-1.5 overflow-hidden whitespace-nowrap leading-none">
      <PluginIcon name={meta.icon} className="size-3.5 shrink-0" />
      <span className="truncate">{meta.label}</span>
      <PluginStatusDot status={meta.status} />
      <PluginNotificationIndicator
        notification={notification}
        badgeStyle={meta.badgeStyle}
        dataSlot="ct-plugin-tab-notification"
      />
    </span>
  );
}

export interface CtPluginsTabBarProps {
  readonly orderedPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly hiddenTabIds: ReadonlyArray<string>;
  readonly activePluginId: string | null;
  readonly settingsOpen: boolean;
  readonly onSelectPlugin: (pluginId: string) => void;
}

export function CtPluginsTabBar({
  orderedPlugins,
  runtimeById,
  hiddenTabIds,
  activePluginId,
  settingsOpen,
  onSelectPlugin,
}: CtPluginsTabBarProps) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures available topbar width with observeResize to fold overflowing plugin tabs into the More menu
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const updateWidth = () => {
      const next = Math.floor(node.getBoundingClientRect().width);
      setAvailableWidth((prev) => (prev === next ? prev : next));
    };
    updateWidth();
    return observeResize(node, updateWidth);
  }, []);

  const { visiblePlugins, overflowPlugins } = partitionTabBarPlugins({
    orderedPlugins,
    hiddenTabIds,
    availableWidth,
  });

  const activeOverflowPlugin =
    activePluginId !== null && !settingsOpen
      ? (overflowPlugins.find((plugin) => plugin.id === activePluginId) ?? null)
      : null;
  const activeOverflowMeta = activeOverflowPlugin
    ? resolvePluginTabMeta(activeOverflowPlugin, runtimeById[activeOverflowPlugin.id])
    : null;
  const overflowSummary = summarizeOverflowNotifications(overflowPlugins, runtimeById);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={gt("CT Plugins")}
      data-slot="ct-plugins-tab-bar"
      className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden [-webkit-app-region:no-drag]"
    >
      {visiblePlugins.map((plugin) => {
        const runtime = runtimeById[plugin.id];
        const meta = resolvePluginTabMeta(plugin, runtime);
        const isActive = !settingsOpen && activePluginId === plugin.id;
        return (
          <button
            key={plugin.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            data-slot="ct-plugin-tab"
            data-plugin-id={plugin.id}
            data-active={isActive ? "true" : "false"}
            onClick={() => onSelectPlugin(plugin.id)}
            className={cn(
              "inline-flex h-7 max-w-[136px] shrink-0 cursor-pointer items-center overflow-hidden rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors",
              isActive
                ? "bg-accent text-foreground shadow-xs"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <PluginTabInnerContent
              plugin={plugin}
              runtime={runtime}
              meta={meta}
              active={isActive}
              inOverflowMenu={false}
            />
          </button>
        );
      })}

      {overflowPlugins.length > 0 ? (
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                data-slot="ct-plugins-tab-overflow-trigger"
                data-active={activeOverflowPlugin ? "true" : "false"}
                aria-label={
                  activeOverflowMeta
                    ? gt("More plugins ({active} active)", { active: activeOverflowMeta.label })
                    : gt("More plugins")
                }
                className={cn(
                  "inline-flex h-7 max-w-[180px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors",
                  activeOverflowPlugin
                    ? "bg-accent text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                {activeOverflowMeta ? (
                  <>
                    <PluginIcon name={activeOverflowMeta.icon} className="size-3.5 shrink-0" />
                    <span className="truncate">{activeOverflowMeta.label}</span>
                  </>
                ) : (
                  <span>{gt("More")}</span>
                )}
                {overflowSummary.count > 0 ? (
                  <span
                    data-slot="ct-plugins-tab-overflow-badge"
                    data-tone={overflowSummary.tone}
                    data-count={overflowSummary.count}
                    className={cn(
                      "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-md border px-1 text-3xs leading-none font-medium tabular-nums",
                      notificationBadgeToneClass(overflowSummary.tone),
                    )}
                  >
                    {formatNotificationCount(overflowSummary.count)}
                  </span>
                ) : overflowSummary.dot ? (
                  <span
                    data-slot="ct-plugins-tab-overflow-badge"
                    data-tone={overflowSummary.tone}
                    data-dot="true"
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      notificationDotToneClass(overflowSummary.tone),
                    )}
                  />
                ) : null}
                <ChevronDownIcon className="size-3 shrink-0 opacity-75" aria-hidden />
              </button>
            }
          />
          <MenuPopup align="start">
            {overflowPlugins.map((plugin) => {
              const runtime = runtimeById[plugin.id];
              const meta = resolvePluginTabMeta(plugin, runtime);
              const isActive = !settingsOpen && activePluginId === plugin.id;
              return (
                <MenuItem
                  key={plugin.id}
                  data-slot="ct-plugin-overflow-item"
                  data-plugin-id={plugin.id}
                  data-active={isActive ? "true" : "false"}
                  onClick={() => onSelectPlugin(plugin.id)}
                >
                  <PluginTabInnerContent
                    plugin={plugin}
                    runtime={runtime}
                    meta={meta}
                    active={isActive}
                    inOverflowMenu
                  />
                </MenuItem>
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}
