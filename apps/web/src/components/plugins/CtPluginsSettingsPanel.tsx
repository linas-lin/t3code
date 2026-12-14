import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  BellIcon,
  BlocksIcon,
  FolderGit2Icon,
  HomeIcon,
  LayoutGridIcon,
  PuzzleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import {
  PluginLayoutPreferencesSection,
  PluginManagementSections,
  resolvePluginLayoutCapabilities,
} from "./PluginsSettingsPage";
import { shortcutLabelForPluginToggle } from "./pluginKeybindings";
import { PluginNotificationIndicator, PluginStatusDot } from "./pluginNotificationBadge";
import { PluginIcon } from "./pluginRuntime";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";
import {
  resolveOrderedTabPlugins,
  resolvePluginTabMeta,
  usePluginStore,
  type CtPluginsLandingMode,
  type PluginWorkspaceSettingsTarget,
} from "./pluginStore";
import { PLUGIN_UI_KIT } from "./pluginUiKit";

export type CtPluginsSettingsSection =
  | { readonly kind: "general" }
  | { readonly kind: "manage" }
  | { readonly kind: "plugin"; readonly pluginId: string };

const FIRST_AVAILABLE_VALUE = "__first_available__";

function resolveSectionFromTarget(
  target: PluginWorkspaceSettingsTarget,
  enabledPlugins: ReadonlyArray<{ readonly id: string }>,
): CtPluginsSettingsSection {
  if (target.section === "manage") return { kind: "manage" };
  if (target.section === "general") return { kind: "general" };
  if (target.pluginId) {
    return enabledPlugins.some((plugin) => plugin.id === target.pluginId)
      ? { kind: "plugin", pluginId: target.pluginId }
      : { kind: "manage" };
  }
  return { kind: "general" };
}

export interface CtPluginsSettingsPanelProps {
  readonly canClose: boolean;
  readonly initialSection?: CtPluginsSettingsSection | undefined;
  readonly onClose: () => void;
}

export function CtPluginsSettingsPanel({
  canClose,
  initialSection,
  onClose,
}: CtPluginsSettingsPanelProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);

  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);
  const workspacePreferences = usePluginStore((state) => state.workspacePreferences);
  const workspaceSettingsTarget = usePluginStore((state) => state.workspaceSettingsTarget);
  const moveTabPlugin = usePluginStore((state) => state.moveTabPlugin);
  const setTabHidden = usePluginStore((state) => state.setTabHidden);
  const setLandingMode = usePluginStore((state) => state.setLandingMode);
  const setDefaultPluginId = usePluginStore((state) => state.setDefaultPluginId);
  const setPluginNotificationMuted = usePluginStore((state) => state.setPluginNotificationMuted);
  const resetWorkspacePreferences = usePluginStore((state) => state.resetWorkspacePreferences);
  const setPluginPreferredContainer = usePluginStore((state) => state.setPluginPreferredContainer);
  const setPluginSlotVisibility = usePluginStore((state) => state.setPluginSlotVisibility);
  const resetPluginLayoutPreferences = usePluginStore(
    (state) => state.resetPluginLayoutPreferences,
  );
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);

  const [localSelection, setLocalSelection] = useState<{
    readonly section: CtPluginsSettingsSection;
    readonly overriddenNonce: number | null;
  }>(() => ({
    section: initialSection ?? { kind: "general" },
    overriddenNonce: null,
  }));

  const selectSection = (next: CtPluginsSettingsSection) => {
    setLocalSelection({
      section: next,
      overriddenNonce: workspaceSettingsTarget?.nonce ?? null,
    });
  };

  const orderedTabPlugins = resolveOrderedTabPlugins(plugins, runtimeById, workspacePreferences);
  const enabledPlugins = plugins.filter((plugin) => plugin.enabled);
  const hiddenSet = new Set(workspacePreferences.hiddenTabIds);
  const mutedSet = new Set(workspacePreferences.mutedNotificationIds);

  const isTargetActive =
    workspaceSettingsTarget !== null &&
    workspaceSettingsTarget.nonce !== localSelection.overriddenNonce;
  const activeSection: CtPluginsSettingsSection = isTargetActive
    ? resolveSectionFromTarget(workspaceSettingsTarget, enabledPlugins)
    : localSelection.section;

  const effectiveSection: CtPluginsSettingsSection =
    activeSection.kind === "plugin" &&
    !enabledPlugins.some((plugin) => plugin.id === activeSection.pluginId)
      ? { kind: "general" }
      : activeSection;

  const activePluginSearch =
    isTargetActive &&
    effectiveSection.kind === "plugin" &&
    workspaceSettingsTarget.pluginId === effectiveSection.pluginId
      ? workspaceSettingsTarget.search
      : undefined;

  const hasCustomWorkspacePrefs =
    workspacePreferences.tabOrder.length > 0 ||
    workspacePreferences.hiddenTabIds.length > 0 ||
    workspacePreferences.landingMode !== "fixed" ||
    workspacePreferences.defaultPluginId !== null ||
    workspacePreferences.mutedNotificationIds.length > 0;

  const selectedPlugin =
    effectiveSection.kind === "plugin"
      ? (enabledPlugins.find((plugin) => plugin.id === effectiveSection.pluginId) ?? null)
      : null;
  const selectedPluginRuntime = selectedPlugin ? runtimeById[selectedPlugin.id] : undefined;
  const selectedPluginMeta = selectedPlugin
    ? resolvePluginTabMeta(selectedPlugin, selectedPluginRuntime)
    : null;
  const selectedBinding = selectedPlugin?.workspaceBinding ?? null;

  const defaultPluginSelectValue =
    workspacePreferences.defaultPluginId &&
    orderedTabPlugins.some((plugin) => plugin.id === workspacePreferences.defaultPluginId)
      ? workspacePreferences.defaultPluginId
      : FIRST_AVAILABLE_VALUE;

  const defaultPluginSelectLabel =
    defaultPluginSelectValue === FIRST_AVAILABLE_VALUE
      ? gt`First available plugin`
      : resolvePluginTabMeta(
          orderedTabPlugins.find((plugin) => plugin.id === defaultPluginSelectValue)!,
          runtimeById[defaultPluginSelectValue],
        ).label;

  const headerTitle =
    effectiveSection.kind === "general"
      ? gt`General`
      : effectiveSection.kind === "manage"
        ? gt`Manage plugins`
        : (selectedPluginRuntime?.registration?.settings?.title ??
          selectedPluginMeta?.label ??
          effectiveSection.pluginId);

  const headerDescription =
    effectiveSection.kind === "general"
      ? gt`Configure default landing plugin, tab order, visibility, and notification aggregation.`
      : effectiveSection.kind === "manage"
        ? gt`Install, link, update, reload, or remove CT Code plugins.`
        : (selectedPluginRuntime?.registration?.settings?.description ??
          selectedPlugin?.manifest?.description);

  return (
    <div
      data-slot="ct-plugins-settings-panel"
      className="flex min-h-0 flex-1 overflow-hidden bg-background"
    >
      <nav
        aria-label={gt`CT Plugins settings navigation`}
        data-slot="ct-plugins-settings-nav"
        className="flex w-56 shrink-0 flex-col gap-3 overflow-y-auto border-r border-border/70 bg-muted/20 p-2.5"
      >
        <div className="space-y-0.5">
          <div className="px-2 py-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
            {gt`Workspace`}
          </div>
          <button
            type="button"
            data-settings-nav="general"
            data-active={effectiveSection.kind === "general" ? "true" : "false"}
            onClick={() => selectSection({ kind: "general" })}
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors",
              effectiveSection.kind === "general"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{gt`General`}</span>
          </button>
          <button
            type="button"
            data-settings-nav="manage"
            data-active={effectiveSection.kind === "manage" ? "true" : "false"}
            onClick={() => selectSection({ kind: "manage" })}
            className={cn(
              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors",
              effectiveSection.kind === "manage"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <BlocksIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{gt`Manage plugins`}</span>
            </span>
            <span className="text-3xs tabular-nums text-muted-foreground">{plugins.length}</span>
          </button>
        </div>

        <Separator />

        <div className="space-y-0.5">
          <div className="px-2 py-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
            {gt`Plugin settings`}
          </div>
          {enabledPlugins.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">{gt`No enabled plugins.`}</p>
          ) : (
            enabledPlugins.map((plugin) => {
              const runtime = runtimeById[plugin.id];
              const meta = resolvePluginTabMeta(plugin, runtime);
              const isSelected =
                effectiveSection.kind === "plugin" && effectiveSection.pluginId === plugin.id;
              return (
                <button
                  key={plugin.id}
                  type="button"
                  data-settings-nav={`plugin:${plugin.id}`}
                  data-active={isSelected ? "true" : "false"}
                  onClick={() => selectSection({ kind: "plugin", pluginId: plugin.id })}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors",
                    isSelected
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PluginIcon name={meta.icon} className="size-3.5 shrink-0" />
                    <span className="truncate">{meta.label}</span>
                  </span>
                  <PluginStatusDot status={meta.status} />
                </button>
              );
            })
          )}
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 px-5 py-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="truncate text-sm font-semibold text-foreground">{headerTitle}</h2>
            {headerDescription ? (
              <p className="truncate text-xs text-muted-foreground">{headerDescription}</p>
            ) : null}
          </div>
          {canClose ? (
            <Button
              size="xs"
              variant="outline"
              data-slot="ct-plugins-settings-close"
              onClick={onClose}
            >
              <ArrowLeftIcon className="size-3" aria-hidden />
              <span>{gt`Back to plugin`}</span>
            </Button>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-background scrollbar-gutter-both p-5">
          {effectiveSection.kind === "general" ? (
            <div data-slot="ct-plugins-settings-general" className="mx-auto max-w-5xl space-y-6">
              <section className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <HomeIcon
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <div className="space-y-0.5">
                      <h3 className="text-sm font-medium text-foreground">
                        {gt`Default landing page`}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {gt`Choose which plugin opens when clicking CT Plugins in the sidebar.`}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!hasCustomWorkspacePrefs}
                    data-slot="ct-plugins-workspace-reset"
                    onClick={resetWorkspacePreferences}
                  >
                    <RotateCcwIcon className="size-3" aria-hidden />
                    <span>{gt`Reset defaults`}</span>
                  </Button>
                </div>

                <div className="grid gap-3 pt-1 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-foreground">{gt`Landing behavior`}</p>
                    <Select
                      value={workspacePreferences.landingMode}
                      onValueChange={(next) => {
                        if (next === "fixed" || next === "lastActive") {
                          setLandingMode(next as CtPluginsLandingMode);
                        }
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label={gt`Landing behavior`}
                        data-slot="ct-plugins-landing-mode-select"
                      >
                        <SelectValue>
                          {workspacePreferences.landingMode === "lastActive"
                            ? gt`Remember last opened plugin`
                            : gt`Fixed default plugin`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="start" alignItemWithTrigger={false}>
                        <SelectItem value="fixed">{gt`Fixed default plugin`}</SelectItem>
                        <SelectItem value="lastActive">
                          {gt`Remember last opened plugin`}
                        </SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>

                  {workspacePreferences.landingMode === "fixed" ? (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-foreground">{gt`Default plugin`}</p>
                      <Select
                        value={defaultPluginSelectValue}
                        disabled={orderedTabPlugins.length === 0}
                        onValueChange={(next) => {
                          if (!next) return;
                          setDefaultPluginId(next === FIRST_AVAILABLE_VALUE ? null : next);
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          aria-label={gt`Default plugin`}
                          data-slot="ct-plugins-default-plugin-select"
                        >
                          <SelectValue>{defaultPluginSelectLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          <SelectItem value={FIRST_AVAILABLE_VALUE}>
                            {gt`First available plugin`}
                          </SelectItem>
                          {orderedTabPlugins.map((plugin) => {
                            const meta = resolvePluginTabMeta(plugin, runtimeById[plugin.id]);
                            return (
                              <SelectItem key={plugin.id} value={plugin.id}>
                                {meta.label}
                              </SelectItem>
                            );
                          })}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                <div className="flex items-start gap-2.5">
                  <LayoutGridIcon
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-medium text-foreground">
                      {gt`Tab order & visibility`}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {gt`Reorder workspace tabs or hide plugins from the tab bar. Hidden tabs are omitted from the More menu, but remain enabled and reachable from Search.`}
                    </p>
                  </div>
                </div>

                {orderedTabPlugins.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {gt`No enabled plugins provide a workspace tab.`}
                  </p>
                ) : (
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/70">
                    {orderedTabPlugins.map((plugin, index) => {
                      const runtime = runtimeById[plugin.id];
                      const meta = resolvePluginTabMeta(plugin, runtime);
                      const isVisible = !hiddenSet.has(plugin.id);
                      return (
                        <div
                          key={plugin.id}
                          data-slot="ct-plugins-tab-order-row"
                          data-target-plugin-id={plugin.id}
                          className="flex items-center justify-between gap-3 px-3 py-2.5"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <PluginIcon name={meta.icon} className="size-3.5 shrink-0" />
                            <span className="truncate text-xs font-medium text-foreground">
                              {meta.label}
                            </span>
                            <span className="font-mono text-3xs text-muted-foreground">
                              {plugin.id}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <div className="flex items-center gap-0.5">
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                disabled={index === 0}
                                data-tab-move-up={plugin.id}
                                aria-label={gt`Move ${{ name: meta.label }} up`}
                                onClick={() => moveTabPlugin(plugin.id, "up")}
                              >
                                <ArrowUpIcon className="size-3" aria-hidden />
                              </Button>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                disabled={index === orderedTabPlugins.length - 1}
                                data-tab-move-down={plugin.id}
                                aria-label={gt`Move ${{ name: meta.label }} down`}
                                onClick={() => moveTabPlugin(plugin.id, "down")}
                              >
                                <ArrowDownIcon className="size-3" aria-hidden />
                              </Button>
                            </div>
                            <span className="text-3xs text-muted-foreground">
                              {isVisible ? gt`Shown` : gt`Hidden`}
                            </span>
                            <Switch
                              size="sm"
                              checked={isVisible}
                              data-tab-pin-switch={plugin.id}
                              aria-label={gt`Show ${{ name: meta.label }} in tab bar`}
                              onCheckedChange={(checked) => setTabHidden(plugin.id, !checked)}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                <div className="flex items-start gap-2.5">
                  <BellIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-medium text-foreground">
                      {gt`Notification aggregation`}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {gt`Choose which plugins contribute to the total badge count on CT Plugins in the sidebar.`}
                    </p>
                  </div>
                </div>

                {enabledPlugins.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{gt`No enabled plugins.`}</p>
                ) : (
                  <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/70">
                    {enabledPlugins.map((plugin) => {
                      const runtime = runtimeById[plugin.id];
                      const meta = resolvePluginTabMeta(plugin, runtime);
                      const included = !mutedSet.has(plugin.id);
                      return (
                        <div
                          key={plugin.id}
                          data-slot="ct-plugins-notification-row"
                          data-target-plugin-id={plugin.id}
                          className="flex items-center justify-between gap-3 px-3 py-2.5"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <PluginIcon name={meta.icon} className="size-3.5 shrink-0" />
                            <span className="truncate text-xs font-medium text-foreground">
                              {meta.label}
                            </span>
                            <PluginNotificationIndicator notification={runtime?.notification} />
                          </div>
                          <Switch
                            size="sm"
                            checked={included}
                            data-notification-include-switch={plugin.id}
                            aria-label={gt`Include ${{ name: meta.label }} in sidebar badge`}
                            onCheckedChange={(checked) =>
                              setPluginNotificationMuted(plugin.id, !checked)
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          ) : effectiveSection.kind === "manage" ? (
            <div data-slot="ct-plugins-settings-manage" className="mx-auto max-w-5xl space-y-6">
              <PluginManagementSections
                onOpenPluginConfigure={(pluginId) => selectSection({ kind: "plugin", pluginId })}
                onPluginOpened={onClose}
              />
            </div>
          ) : selectedPlugin && selectedPluginMeta ? (
            <div
              data-slot="ct-plugins-settings-plugin"
              data-target-plugin-id={selectedPlugin.id}
              className="mx-auto max-w-5xl space-y-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <PluginIcon name={selectedPluginMeta.icon} className="size-4 shrink-0" />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">
                      {selectedPluginMeta.label}
                    </span>
                    {selectedPlugin.manifest?.version ? (
                      <Badge variant="outline" size="sm">
                        <span className="font-mono">v{selectedPlugin.manifest.version}</span>
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="sm">
                      <span className="font-mono">{selectedPlugin.id}</span>
                    </Badge>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {selectedBinding?.scope === "collection" && selectedBinding.status === "bound" ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            data-slot="plugin-workspace-header-chip"
                            onClick={() => selectSection({ kind: "manage" })}
                          >
                            <FolderGit2Icon className="size-3" aria-hidden />
                            <span className="max-w-44 truncate">{selectedBinding.label}</span>
                          </Button>
                        }
                      />
                      <TooltipPopup side="bottom">
                        {selectedBinding.root
                          ? gt`Manage shared workspace (${{ path: selectedBinding.root }})`
                          : gt`Manage shared workspace`}
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void reloadPlugin(selectedPlugin.id)}
                  >
                    <RefreshCwIcon className="size-3" aria-hidden />
                    <span>{gt`Reload`}</span>
                  </Button>
                </div>
              </div>

              {selectedBinding?.scope === "plugin" ? (
                <PluginWorkspaceBindingCard
                  key={selectedBinding.scopeKey}
                  plugin={selectedPlugin}
                  binding={selectedBinding}
                />
              ) : selectedBinding?.scope === "collection" &&
                selectedBinding.status !== "bound" &&
                selectedBinding.required ? (
                <PluginWorkspaceBindingCard
                  key={selectedBinding.scopeKey}
                  plugin={selectedPlugin}
                  binding={selectedBinding}
                  onManageInPlugins={() => selectSection({ kind: "manage" })}
                />
              ) : null}

              {selectedPluginRuntime?.status === "loaded" &&
              selectedPluginRuntime.registration?.settings?.Component &&
              selectedPluginRuntime.host ? (
                (() => {
                  const SettingsComponent = selectedPluginRuntime.registration.settings.Component;
                  return (
                    <PluginErrorBoundary
                      pluginId={selectedPlugin.id}
                      pluginName={selectedPluginMeta.label}
                      slot="settings"
                      resetKey={selectedPluginRuntime.loadedNonce ?? selectedPlugin.reloadNonce}
                    >
                      <SettingsComponent
                        pluginId={selectedPlugin.id}
                        plugin={selectedPlugin}
                        host={selectedPluginRuntime.host}
                        uiKit={PLUGIN_UI_KIT}
                        search={activePluginSearch}
                      />
                    </PluginErrorBoundary>
                  );
                })()
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <PuzzleIcon />
                    </EmptyMedia>
                    <EmptyTitle>{gt`No custom settings`}</EmptyTitle>
                    <EmptyDescription>
                      {gt`This plugin does not expose a dedicated configuration panel.`}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}

              {(() => {
                const capabilities = resolvePluginLayoutCapabilities(
                  selectedPlugin,
                  selectedPluginRuntime,
                );
                if (!capabilities.hasLayoutOptions) return null;
                return (
                  <>
                    <Separator />
                    <PluginLayoutPreferencesSection
                      pluginId={selectedPlugin.id}
                      capabilities={capabilities}
                      preferences={layoutPreferencesById[selectedPlugin.id]}
                      shortcutLabel={shortcutLabelForPluginToggle(
                        serverKeybindings,
                        plugins,
                        selectedPlugin.id,
                      )}
                      onConfigureShortcut={
                        capabilities.availableContainers.includes("mainView") ||
                        capabilities.availableContainers.includes("rightDrawer") ||
                        Boolean(selectedPlugin.manifest?.contributes?.tab)
                          ? () => {
                              void navigate({ to: "/settings/keybindings" });
                            }
                          : undefined
                      }
                      onPreferredContainerChange={(container) =>
                        setPluginPreferredContainer(selectedPlugin.id, container)
                      }
                      onSlotVisibilityChange={(slot, visible) =>
                        setPluginSlotVisibility(selectedPlugin.id, slot, visible)
                      }
                      onReset={() => resetPluginLayoutPreferences(selectedPlugin.id)}
                    />
                  </>
                );
              })()}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
