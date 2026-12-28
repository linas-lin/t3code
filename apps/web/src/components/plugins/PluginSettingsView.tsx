import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AlertTriangleIcon, FolderGit2Icon, RefreshCwIcon } from "lucide-react";
import { useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginHint } from "./PluginHint";
import { shortcutLabelForPluginToggle } from "./pluginKeybindings";
import { PluginLayoutPreferencesSection } from "./PluginLayoutPreferencesSection";
import { PluginHealthDot } from "./PluginListRow";
import {
  pluginNeedsAttention,
  resolvePluginErrors,
  resolvePluginHealth,
  resolvePluginLayoutCapabilities,
} from "./pluginPresentation";
import { PluginIcon } from "./pluginRuntime";
import { resolvePluginTabMeta, usePluginStore } from "./pluginStore";
import type { PluginRecordView, PluginSettingsSectionKind } from "./pluginTypes";
import { PLUGIN_UI_KIT } from "./pluginUiKit";
import { isPluginWorkspaceBlocked } from "./pluginWorkspace";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";

export type PluginSettingsTab = PluginSettingsSectionKind | "layout";

function settingsTabLabel(tab: PluginSettingsTab, gt: ReturnType<typeof useGT>): string {
  switch (tab) {
    case "config":
      return gt`Configuration`;
    case "diagnostics":
      return gt`Diagnostics`;
    case "layout":
      return gt`Display & shortcuts`;
  }
}

/** Tabs a plugin's settings page offers; config comes first whenever it exists. */
export function resolvePluginSettingsTabs(options: {
  readonly hasSettingsComponent: boolean;
  readonly sections: ReadonlyArray<PluginSettingsSectionKind> | undefined;
  readonly hasLayoutOptions: boolean;
}): ReadonlyArray<PluginSettingsTab> {
  const tabs: PluginSettingsTab[] = [];
  if (options.hasSettingsComponent) {
    tabs.push("config");
    if (options.sections?.includes("diagnostics")) tabs.push("diagnostics");
  }
  if (options.hasLayoutOptions) tabs.push("layout");
  return tabs;
}

export function PluginSettingsHeader({
  title,
  hint,
  status,
  actions,
}: {
  readonly title: string;
  readonly hint?: string | null | undefined;
  readonly status?: ReactNode;
  readonly actions?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 px-5 py-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
        {hint ? <PluginHint>{hint}</PluginHint> : null}
        {status}
      </div>
      <div className="flex shrink-0 items-center gap-2">{actions}</div>
    </div>
  );
}

export function PluginSettingsView({
  plugin,
  search,
  targetNonce,
  closeButton,
  onManagePlugins,
}: {
  readonly plugin: PluginRecordView;
  readonly search: Readonly<Record<string, string>> | undefined;
  /** Set while a link leads here; a new value brings the linked tab to the front, `null` keeps the choice. */
  readonly targetNonce: number | null;
  readonly closeButton: ReactNode;
  readonly onManagePlugins: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const plugins = usePluginStore((state) => state.plugins);
  const runtime = usePluginStore((state) => state.runtimeById[plugin.id]);
  const layoutPreferences = usePluginStore((state) => state.layoutPreferencesById[plugin.id]);
  const reloading = usePluginStore((state) => state.reloadingPluginIds.includes(plugin.id));
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);
  const setPluginPreferredContainer = usePluginStore((state) => state.setPluginPreferredContainer);
  const setPluginSlotVisibility = usePluginStore((state) => state.setPluginSlotVisibility);
  const resetPluginLayoutPreferences = usePluginStore(
    (state) => state.resetPluginLayoutPreferences,
  );
  const tabsId = useId();
  const [selection, setSelection] = useState<{
    readonly tab: PluginSettingsTab;
    readonly nonce: number | null;
  } | null>(null);

  const meta = resolvePluginTabMeta(plugin, runtime);
  const health = resolvePluginHealth(plugin, runtime, gt);
  const errors = resolvePluginErrors(plugin, runtime);
  const layoutCapabilities = resolvePluginLayoutCapabilities(plugin, runtime);
  const registration = runtime?.status === "loaded" ? runtime.registration?.settings : undefined;
  const SettingsComponent = runtime?.host ? registration?.Component : undefined;
  const tabs = resolvePluginSettingsTabs({
    hasSettingsComponent: Boolean(SettingsComponent),
    sections: registration?.sections,
    hasLayoutOptions: layoutCapabilities.hasLayoutOptions,
  });
  const requestedTab =
    selection && (targetNonce === null || selection.nonce === targetNonce)
      ? selection.tab
      : search?.section === "diagnostics"
        ? "diagnostics"
        : "config";
  const activeTab = tabs.includes(requestedTab) ? requestedTab : tabs[0];
  const selectTab = (tab: PluginSettingsTab) => setSelection({ tab, nonce: targetNonce });

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = activeTab ? tabs.indexOf(activeTab) : -1;
    const next =
      event.key === "ArrowRight"
        ? tabs[(index + 1) % tabs.length]
        : event.key === "ArrowLeft"
          ? tabs[(index - 1 + tabs.length) % tabs.length]
          : event.key === "Home"
            ? tabs[0]
            : event.key === "End"
              ? tabs.at(-1)
              : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-plugin-settings-tab="${next}"]`)?.focus();
  };

  const binding = plugin.workspaceBinding ?? null;
  const showBindingCard =
    binding !== null &&
    (binding.scope === "plugin" || (binding.required && binding.status !== "bound"));
  const canConfigureShortcut =
    layoutCapabilities.availableContainers.includes("mainView") ||
    layoutCapabilities.availableContainers.includes("rightDrawer") ||
    Boolean(plugin.manifest?.contributes?.tab);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PluginSettingsHeader
        title={registration?.title ?? meta.label}
        hint={registration?.description ?? plugin.manifest?.description}
        status={<PluginHealthDot kind={health.kind} />}
        actions={
          <>
            {binding?.scope === "collection" && binding.status === "bound" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      data-slot="plugin-workspace-header-chip"
                      onClick={onManagePlugins}
                    >
                      <FolderGit2Icon className="size-3" aria-hidden />
                      <span className="max-w-44 truncate">{binding.label}</span>
                    </Button>
                  }
                />
                <TooltipPopup side="bottom">
                  {binding.root
                    ? gt`Manage shared workspace (${{ path: binding.root }})`
                    : gt`Manage shared workspace`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              disabled={reloading}
              onClick={() => void reloadPlugin(plugin.id)}
            >
              <RefreshCwIcon className={cn("size-3", reloading && "animate-spin")} aria-hidden />
              <span>{gt`Reload`}</span>
            </Button>
            {closeButton}
          </>
        }
      />

      {tabs.length > 1 ? (
        <div
          role="tablist"
          aria-label={gt`Settings sections`}
          onKeyDown={handleTabKeyDown}
          className="flex shrink-0 gap-5 border-b border-border/70 px-5"
        >
          {tabs.map((tab) => (
            <button
              key={tab}
              id={`${tabsId}-${tab}`}
              aria-controls={`${tabsId}-panel`}
              tabIndex={tab === activeTab ? 0 : -1}
              type="button"
              role="tab"
              aria-selected={tab === activeTab}
              data-plugin-settings-tab={tab}
              onClick={() => selectTab(tab)}
              className={cn(
                "-mb-px cursor-pointer border-b-2 py-2 text-xs font-medium transition-colors",
                tab === activeTab
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {settingsTabLabel(tab, gt)}
            </button>
          ))}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-background scrollbar-gutter-both p-5">
        <div
          data-slot="ct-plugins-settings-plugin"
          {...(tabs.length > 1
            ? {
                role: "tabpanel",
                id: `${tabsId}-panel`,
                "aria-labelledby": `${tabsId}-${activeTab}`,
              }
            : {})}
          data-target-plugin-id={plugin.id}
          className="mx-auto max-w-5xl space-y-5"
        >
          {showBindingCard ? (
            <PluginWorkspaceBindingCard
              key={binding.scopeKey}
              plugin={plugin}
              binding={binding}
              {...(binding.scope === "collection" ? { onManageInPlugins: onManagePlugins } : {})}
            />
          ) : null}

          {pluginNeedsAttention(health) && !isPluginWorkspaceBlocked(plugin) ? (
            <Alert variant={health.kind === "error" ? "error" : "warning"}>
              <AlertTriangleIcon className="size-4" aria-hidden />
              <AlertDescription>
                <p className="break-words whitespace-pre-wrap">
                  {errors.length > 0 ? errors.join("\n") : health.message}
                </p>
              </AlertDescription>
            </Alert>
          ) : null}

          {SettingsComponent && runtime?.host ? (
            // Stays mounted behind the layout tab so unsaved edits survive a look around.
            <div hidden={activeTab === "layout"}>
              <PluginErrorBoundary
                pluginId={plugin.id}
                pluginName={meta.label}
                slot="settings"
                resetKey={runtime.loadedNonce ?? plugin.reloadNonce}
              >
                <SettingsComponent
                  pluginId={plugin.id}
                  plugin={plugin}
                  host={runtime.host}
                  uiKit={PLUGIN_UI_KIT}
                  search={search}
                  {...(registration?.sections
                    ? {
                        section: activeTab === "diagnostics" ? "diagnostics" : "config",
                        onSectionChange: selectTab,
                      }
                    : {})}
                />
              </PluginErrorBoundary>
            </div>
          ) : null}

          {activeTab === "layout" ? (
            <PluginLayoutPreferencesSection
              pluginId={plugin.id}
              capabilities={layoutCapabilities}
              preferences={layoutPreferences}
              shortcutLabel={shortcutLabelForPluginToggle(serverKeybindings, plugins, plugin.id)}
              onConfigureShortcut={
                canConfigureShortcut
                  ? () => void navigate({ to: "/settings/keybindings" })
                  : undefined
              }
              onPreferredContainerChange={(container) =>
                setPluginPreferredContainer(plugin.id, container)
              }
              onSlotVisibilityChange={(slot, visible) =>
                setPluginSlotVisibility(plugin.id, slot, visible)
              }
              onReset={() => resetPluginLayoutPreferences(plugin.id)}
            />
          ) : null}

          {tabs.length === 0 && health.kind === "ok" && !showBindingCard ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PluginIcon name={meta.icon} />
                </EmptyMedia>
                <EmptyTitle>{gt`Nothing to set up`}</EmptyTitle>
                <EmptyDescription>
                  {gt`This plugin works as soon as it is enabled.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : null}
        </div>
      </div>
    </div>
  );
}
