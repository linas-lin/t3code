import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  formatAggregatedNotificationSummary,
  formatNotificationCount,
  notificationBadgeToneClass,
  notificationDotToneClass,
} from "./pluginNotificationBadge";
import { aggregatePluginsNotification, usePluginStore } from "./pluginStore";

export function isPluginsWorkspacePathname(pathname: string): boolean {
  return pathname === "/plugins" || pathname.startsWith("/plugins/");
}

export const PluginSidebarEntries = memo(function PluginSidebarEntries() {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const workspacePreferences = usePluginStore((state) => state.workspacePreferences);

  const hasEnabledPlugins = plugins.some((plugin) => plugin.enabled);
  if (!hasEnabledPlugins) {
    return null;
  }

  const isActive = isPluginsWorkspacePathname(pathname);
  const aggregated = aggregatePluginsNotification(plugins, runtimeById, workspacePreferences);
  const tooltipSummary = formatAggregatedNotificationSummary(aggregated.items);
  const label = gt("CT Plugins");
  const statusDotClass = aggregated.hasError
    ? "bg-destructive"
    : aggregated.isLoading
      ? "bg-warning"
      : null;

  const ariaLabel =
    aggregated.totalCount > 0
      ? gt("{label} ({count})", { label, count: aggregated.totalCount })
      : label;

  const handleClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    if (isActive) {
      void navigateToMainApp();
      return;
    }
    void navigate({ to: "/plugins" });
  };

  return (
    <div
      data-slot="plugin-sidebar-entries"
      className="shrink-0 border-b border-border/60 px-2 py-1.5"
    >
      <SidebarMenu>
        <SidebarMenuItem>
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  data-slot="ct-plugins-sidebar-entry"
                  isActive={isActive}
                  onClick={handleClick}
                  aria-label={ariaLabel}
                  className="justify-between"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PuzzleIcon className="size-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{label}</span>
                    {statusDotClass ? (
                      <span
                        data-slot="ct-plugins-sidebar-status-dot"
                        data-status={aggregated.hasError ? "error" : "loading"}
                        className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)}
                        aria-hidden
                      />
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {aggregated.totalCount > 0 ? (
                      <span
                        data-slot="ct-plugins-sidebar-badge"
                        data-tone={aggregated.tone}
                        data-count={aggregated.totalCount}
                        className={cn(
                          "inline-flex h-4 min-w-4 items-center justify-center rounded-md border px-1.5 text-3xs leading-none font-medium tabular-nums",
                          notificationBadgeToneClass(aggregated.tone),
                        )}
                      >
                        {formatNotificationCount(aggregated.totalCount)}
                      </span>
                    ) : aggregated.dot ? (
                      <span
                        data-slot="ct-plugins-sidebar-badge"
                        data-tone={aggregated.tone}
                        data-dot="true"
                        aria-hidden
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          notificationDotToneClass(aggregated.tone),
                        )}
                      />
                    ) : null}
                  </span>
                </SidebarMenuButton>
              }
            />
            <TooltipPopup side="right">{tooltipSummary ?? label}</TooltipPopup>
          </Tooltip>
        </SidebarMenuItem>
      </SidebarMenu>
    </div>
  );
});
