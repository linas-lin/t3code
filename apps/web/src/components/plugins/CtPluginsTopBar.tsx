import { useGT } from "gt-react";
import { RefreshCwIcon, SettingsIcon } from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CtPluginsSearchBox } from "./CtPluginsSearchBox";
import { CtPluginsTabBar } from "./CtPluginsTabBar";
import type { PluginRuntimeEntry } from "./pluginStore";
import type { PluginRecordView } from "./pluginTypes";

export interface CtPluginsTopBarProps {
  readonly isWorkspaceActive: boolean;
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly orderedTabPlugins: ReadonlyArray<PluginRecordView>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly hiddenTabIds: ReadonlyArray<string>;
  readonly activePluginId: string | null;
  readonly settingsOpen: boolean;
  readonly reloadingAll?: boolean;
  readonly onReloadAll?: () => void;
  readonly onSelectPlugin: (pluginId: string) => void;
  readonly onOpenSettings: () => void;
  readonly onToggleSettings: () => void;
}

export function CtPluginsTopBar({
  isWorkspaceActive,
  plugins,
  orderedTabPlugins,
  runtimeById,
  hiddenTabIds,
  activePluginId,
  settingsOpen,
  reloadingAll = false,
  onReloadAll,
  onSelectPlugin,
  onOpenSettings,
  onToggleSettings,
}: CtPluginsTopBarProps) {
  const gt = useGT();
  const enabledPluginCount = plugins.filter((plugin) => plugin.enabled).length;
  const canReloadAll = enabledPluginCount > 0 && Boolean(onReloadAll);
  const reloadAllTooltip = reloadingAll ? gt`Reloading plugins...` : gt`Reload all plugins`;
  const settingsTooltip = settingsOpen ? gt`Close CT Plugins settings` : gt`CT Plugins settings`;

  return (
    <header
      data-slot="ct-plugins-topbar"
      className={cn(
        "drag-region relative z-30 flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-border/70 bg-background/85 px-2.5 backdrop-blur-xs",
        isElectron && "wco:pr-(--workspace-native-controls-inset)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
    >
      <CtPluginsTabBar
        orderedPlugins={orderedTabPlugins}
        runtimeById={runtimeById}
        hiddenTabIds={hiddenTabIds}
        activePluginId={activePluginId}
        settingsOpen={settingsOpen}
        onSelectPlugin={onSelectPlugin}
      />

      <CtPluginsSearchBox
        isWorkspaceActive={isWorkspaceActive}
        plugins={plugins}
        orderedTabPlugins={orderedTabPlugins}
        runtimeById={runtimeById}
        activePluginId={activePluginId}
        onSelectPlugin={onSelectPlugin}
        onOpenSettings={onOpenSettings}
      />

      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {canReloadAll ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-slot="ct-plugins-reload-all"
                  aria-label={reloadAllTooltip}
                  disabled={reloadingAll}
                  onClick={onReloadAll}
                  className={cn(
                    "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors",
                    reloadingAll
                      ? "cursor-default opacity-60"
                      : "cursor-pointer hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <RefreshCwIcon
                    className={cn("size-3.5", reloadingAll && "animate-spin")}
                    aria-hidden
                  />
                </button>
              }
            />
            <TooltipPopup side="bottom">{reloadAllTooltip}</TooltipPopup>
          </Tooltip>
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-slot="ct-plugins-settings-toggle"
                aria-label={settingsTooltip}
                aria-pressed={settingsOpen}
                onClick={onToggleSettings}
                className={cn(
                  "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors",
                  settingsOpen
                    ? "bg-accent text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <SettingsIcon className="size-3.5" aria-hidden />
              </button>
            }
          />
          <TooltipPopup side="bottom">{settingsTooltip}</TooltipPopup>
        </Tooltip>
      </div>
    </header>
  );
}
