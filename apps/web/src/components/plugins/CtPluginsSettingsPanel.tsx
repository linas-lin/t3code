import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  BellIcon,
  BlocksIcon,
  HomeIcon,
  LayoutGridIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { Switch } from "../ui/switch";
import { PluginHint } from "./PluginHint";
import {
  hasPluginSettings,
  orderPluginsForSettings,
  pluginNeedsAttention,
  resolvePluginHealth,
} from "./pluginPresentation";
import { PluginHealthDot } from "./PluginListRow";
import { PluginSettingsHeader, PluginSettingsView } from "./PluginSettingsView";
import { PluginManagementSections } from "./PluginsSettingsPage";
import { PluginNotificationIndicator } from "./pluginNotificationBadge";
import { PluginIcon } from "./pluginRuntime";
import {
  resolveOrderedTabPlugins,
  resolvePluginTabMeta,
  usePluginStore,
  type CtPluginsLandingMode,
  type PluginWorkspaceSettingsTarget,
} from "./pluginStore";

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
  return { kind: "manage" };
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
  const plugins = usePluginStore((state) => state.plugins);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const workspacePreferences = usePluginStore((state) => state.workspacePreferences);
  const workspaceSettingsTarget = usePluginStore((state) => state.workspaceSettingsTarget);
  const moveTabPlugin = usePluginStore((state) => state.moveTabPlugin);
  const setTabHidden = usePluginStore((state) => state.setTabHidden);
  const setLandingMode = usePluginStore((state) => state.setLandingMode);
  const setDefaultPluginId = usePluginStore((state) => state.setDefaultPluginId);
  const setPluginNotificationMuted = usePluginStore((state) => state.setPluginNotificationMuted);
  const resetWorkspacePreferences = usePluginStore((state) => state.resetWorkspacePreferences);

  const [localSelection, setLocalSelection] = useState<{
    readonly section: CtPluginsSettingsSection;
    readonly overriddenNonce: number | null;
  }>(() => ({
    section: initialSection ?? { kind: "manage" },
    overriddenNonce: null,
  }));

  const selectSection = (next: CtPluginsSettingsSection) => {
    setLocalSelection({
      section: next,
      overriddenNonce: workspaceSettingsTarget?.nonce ?? null,
    });
  };

  const orderedTabPlugins = resolveOrderedTabPlugins(plugins, runtimeById, workspacePreferences);
  const enabledPlugins = orderPluginsForSettings(
    plugins.filter((plugin) => plugin.enabled),
    runtimeById,
    workspacePreferences,
  );
  const configurablePlugins = enabledPlugins.filter((plugin) =>
    hasPluginSettings(plugin, runtimeById[plugin.id]),
  );
  const attentionCount = enabledPlugins.filter((plugin) =>
    pluginNeedsAttention(resolvePluginHealth(plugin, runtimeById[plugin.id], gt)),
  ).length;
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
      ? { kind: "manage" }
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

  const closeButton = canClose ? (
    <Button size="xs" variant="outline" data-slot="ct-plugins-settings-close" onClick={onClose}>
      <ArrowLeftIcon className="size-3" aria-hidden />
      <span>{gt`Back to plugin`}</span>
    </Button>
  ) : null;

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
            {attentionCount > 0 ? (
              <span
                aria-label={gt`${{ count: attentionCount }} need attention`}
                className="inline-flex h-4 min-w-4 items-center justify-center rounded-md border border-warning/35 bg-warning/15 px-1 text-3xs tabular-nums text-warning"
              >
                {attentionCount}
              </span>
            ) : (
              <span className="text-3xs tabular-nums text-muted-foreground">{plugins.length}</span>
            )}
          </button>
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
        </div>

        <Separator />

        <div className="space-y-0.5">
          <div className="px-2 py-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
            {gt`Plugin settings`}
          </div>
          {configurablePlugins.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">{gt`No enabled plugins.`}</p>
          ) : (
            configurablePlugins.map((plugin) => {
              const runtime = runtimeById[plugin.id];
              const meta = resolvePluginTabMeta(plugin, runtime);
              const health = resolvePluginHealth(plugin, runtime, gt);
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
                  <PluginHealthDot kind={health.kind} />
                </button>
              );
            })
          )}
        </div>
      </nav>

      {selectedPlugin ? (
        <PluginSettingsView
          key={selectedPlugin.id}
          plugin={selectedPlugin}
          search={activePluginSearch}
          targetNonce={isTargetActive ? workspaceSettingsTarget.nonce : null}
          closeButton={closeButton}
          onManagePlugins={() => selectSection({ kind: "manage" })}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <PluginSettingsHeader
            title={effectiveSection.kind === "manage" ? gt`Manage plugins` : gt`General`}
            actions={closeButton}
          />
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-background scrollbar-gutter-both p-5">
            {effectiveSection.kind === "manage" ? (
              <div data-slot="ct-plugins-settings-manage" className="mx-auto max-w-5xl space-y-6">
                <PluginManagementSections
                  onOpenPluginConfigure={(pluginId) => selectSection({ kind: "plugin", pluginId })}
                  onPluginOpened={onClose}
                />
              </div>
            ) : (
              <div data-slot="ct-plugins-settings-general" className="mx-auto max-w-5xl space-y-6">
                <section className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <HomeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <div className="flex items-center gap-1">
                        <h3 className="text-sm font-medium text-foreground">{gt`Default landing page`}</h3>
                        <PluginHint>{gt`The plugin that opens when you click CT Plugins in the sidebar.`}</PluginHint>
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
                  <div className="flex items-center gap-2.5">
                    <LayoutGridIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="flex items-center gap-1">
                      <h3 className="text-sm font-medium text-foreground">{gt`Tab order & visibility`}</h3>
                      <PluginHint>{gt`Hidden plugins stay enabled and can still be opened from Search.`}</PluginHint>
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
                  <div className="flex items-center gap-2.5">
                    <BellIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="flex items-center gap-1">
                      <h3 className="text-sm font-medium text-foreground">{gt`Notification aggregation`}</h3>
                      <PluginHint>{gt`Plugins turned on here count toward the CT Plugins badge in the sidebar.`}</PluginHint>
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
            )}
          </div>
        </div>
      )}
    </div>
  );
}
