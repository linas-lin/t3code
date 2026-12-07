import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  DownloadIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  FolderTreeIcon,
  GitBranchIcon,
  InfoIcon,
  KeyboardIcon,
  LayoutGridIcon,
  PuzzleIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { shortcutLabelForPluginToggle } from "./pluginKeybindings";
import { reloadAllPluginsWithToast } from "./pluginReloadAll";
import { PluginIcon } from "./pluginRuntime";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";
import {
  resolveEffectivePluginContainer,
  resolvePluginAvailableContainers,
  resolvePluginSlotVisibility,
  usePluginStore,
  type PluginRuntimeEntry,
} from "./pluginStore";
import type {
  CtPluginManifest,
  CtPluginPermission,
  CtPluginSlotName,
  PluginInspectResult,
  PluginPreferredContainer,
  PluginRecordView,
  PluginUserLayoutPreferences,
  PluginViewContainer,
  PluginVisibilitySlot,
} from "./pluginTypes";
import { PLUGIN_UI_KIT } from "./pluginUiKit";
import { collectCollectionWorkspaceBindings } from "./pluginWorkspace";

const ALL_PLUGIN_SLOTS: ReadonlyArray<CtPluginSlotName> = [
  "tab",
  "mainView",
  "search",
  "settings",
  "rightDrawer",
  "headerAction",
  "sidebarFooter",
  "sidebarUtility",
  "composerAction",
  "threadPanel",
  "threadBanner",
  "commands",
];

const ALL_PLUGIN_VIEW_CONTAINERS: ReadonlyArray<PluginViewContainer> = [
  "mainView",
  "rightDrawer",
  "modal",
];
const VALID_PLUGIN_VIEW_CONTAINERS = new Set<string>(ALL_PLUGIN_VIEW_CONTAINERS);

export interface PluginLayoutCapabilities {
  readonly availableContainers: ReadonlyArray<PluginViewContainer>;
  readonly canConfigureContainer: boolean;
  readonly visibilitySlots: ReadonlyArray<PluginVisibilitySlot>;
  readonly hasLayoutOptions: boolean;
}

function permissionLabel(permission: CtPluginPermission): string {
  switch (permission) {
    case "threads":
      return "threads";
    case "workspace":
      return "workspace";
    case "backend":
      return "backend";
    case "network":
      return "network";
    case "mcp":
      return "mcp";
    case "host-callback":
      return "host-callback";
    case "read-only-policy":
      return "read-only-policy";
  }
}

function permissionHint(
  permission: CtPluginPermission,
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (permission) {
    case "read-only-policy":
      return gt`Declares workspace-scoped read-only command and MCP tool allowlist rules.`;
    default:
      return null;
  }
}

interface PluginCapabilityBadge {
  readonly id: string;
  readonly label: string;
}

function resolvePluginCapabilityBadges(
  manifest: CtPluginManifest | null | undefined,
  gt: ReturnType<typeof useGT>,
): ReadonlyArray<PluginCapabilityBadge> {
  if (!manifest) return [];
  const badges: PluginCapabilityBadge[] = [];
  if (manifest.contributes?.readOnlyPolicy) {
    badges.push({ id: "readOnlyPolicy", label: gt`Read-only policy` });
  }
  if (manifest.contributes?.codeExplorer?.repoCollections?.length) {
    badges.push({ id: "codeExplorer", label: gt`Code Explorer` });
  }
  if (manifest.capabilities?.inbox) {
    badges.push({ id: "inbox", label: gt`Inbox provider` });
  }
  if (manifest.capabilities?.ops) {
    badges.push({ id: "ops", label: gt`Ops provider` });
  }
  return badges;
}

function slotLabel(slot: CtPluginSlotName, gt: ReturnType<typeof useGT>): string {
  switch (slot) {
    case "tab":
      return gt`Workspace tab`;
    case "mainView":
      return gt`Main view`;
    case "search":
      return gt`Search`;
    case "settings":
      return gt`Settings`;
    case "rightDrawer":
      return gt`Right drawer`;
    case "headerAction":
      return gt`Header action`;
    case "sidebarFooter":
      return gt`Sidebar footer`;
    case "sidebarUtility":
      return gt`Sidebar utility`;
    case "composerAction":
      return gt`Composer action`;
    case "threadPanel":
      return gt`Thread panel`;
    case "threadBanner":
      return gt`Thread banner`;
    case "commands":
      return gt`Commands`;
  }
}

function preferredContainerLabel(
  container: PluginPreferredContainer,
  gt: ReturnType<typeof useGT>,
): string {
  switch (container) {
    case "auto":
      return gt`Auto`;
    case "mainView":
      return gt`Full page (mainView)`;
    case "rightDrawer":
      return gt`Right drawer`;
    case "modal":
      return gt`Quick modal`;
  }
}

function visibilitySlotCopy(
  slot: PluginVisibilitySlot,
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly description: string } {
  switch (slot) {
    case "rightDrawer":
      return {
        label: gt`Right drawer`,
        description: gt`Allow this plugin to appear in the right-side drawer.`,
      };
    case "headerAction":
      return {
        label: gt`Header action`,
        description: gt`Show this plugin's quick action button in the chat header.`,
      };
    case "sidebarFooter":
      return {
        label: gt`Sidebar footer`,
        description: gt`Show this plugin's status widget in the sidebar footer.`,
      };
    case "sidebarUtility":
      return {
        label: gt`Sidebar utility icon`,
        description: gt`Show this plugin's icon button in the bottom-left sidebar utility bar.`,
      };
    case "composerAction":
      return {
        label: gt`Composer action`,
        description: gt`Show this plugin's shortcut action in the message composer.`,
      };
    case "threadPanel":
      return {
        label: gt`Thread panel`,
        description: gt`Show this plugin's status card and details in the thread sidebar.`,
      };
    case "threadBanner":
      return {
        label: gt`Thread banner`,
        description: gt`Show this plugin's banner strip above the thread composer.`,
      };
  }
}

function resolveManifestSlots(
  manifest: CtPluginManifest | null | undefined,
): ReadonlyArray<CtPluginSlotName> {
  if (!manifest) return [];
  const collected = new Set<CtPluginSlotName>(manifest.contributes?.slots ?? []);
  if (manifest.contributes?.tab) {
    collected.add("tab");
  }
  if (manifest.contributes?.rightDrawer) {
    collected.add("rightDrawer");
  }
  if (manifest.contributes?.sidebarUtility) {
    collected.add("sidebarUtility");
  }
  return ALL_PLUGIN_SLOTS.filter((slot) => collected.has(slot));
}

export function resolvePluginSlots(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): ReadonlyArray<CtPluginSlotName> {
  const collected = new Set<CtPluginSlotName>(resolveManifestSlots(plugin.manifest));
  const registration = runtime?.registration;
  if (registration) {
    if (registration.tab) collected.add("tab");
    if (registration.mainView) collected.add("mainView");
    if (registration.search) collected.add("search");
    if (registration.settings) collected.add("settings");
    if (registration.rightDrawer) collected.add("rightDrawer");
    if (registration.headerAction) collected.add("headerAction");
    if (registration.sidebarFooter) collected.add("sidebarFooter");
    if (registration.sidebarUtility) collected.add("sidebarUtility");
    if (registration.composerAction) collected.add("composerAction");
    if (registration.threadPanel?.Card || registration.threadPanel?.PopoverRow) {
      collected.add("threadPanel");
    }
    if (registration.threadBanner) collected.add("threadBanner");
    if (registration.commands && registration.commands.length > 0) {
      collected.add("commands");
    }
  }
  return ALL_PLUGIN_SLOTS.filter((slot) => collected.has(slot));
}

function isPluginViewContainer(value: unknown): value is PluginViewContainer {
  return typeof value === "string" && VALID_PLUGIN_VIEW_CONTAINERS.has(value);
}

function resolvePluginAvailableContainersForSettings(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): ReadonlyArray<PluginViewContainer> {
  if (runtime?.registration) {
    return resolvePluginAvailableContainers(runtime.registration, plugin.manifest);
  }
  const manifest = plugin.manifest;
  if (!manifest) return [];
  const declaredSlots = new Set<CtPluginSlotName>(manifest.contributes?.slots ?? []);
  const hasMainView = declaredSlots.has("mainView");
  const hasRightDrawer =
    declaredSlots.has("rightDrawer") || Boolean(manifest.contributes?.rightDrawer);
  const declaredContainers = manifest.contributes?.supportedContainers;
  if (!hasMainView && !hasRightDrawer && !declaredContainers?.length) {
    return [];
  }
  const supported = new Set<PluginViewContainer>();
  if (hasMainView) {
    supported.add("mainView");
  }
  if (hasRightDrawer) {
    supported.add("rightDrawer");
  }
  if (Array.isArray(declaredContainers)) {
    for (const container of declaredContainers) {
      if (isPluginViewContainer(container)) {
        supported.add(container);
      }
    }
  }
  return ALL_PLUGIN_VIEW_CONTAINERS.filter((container) => supported.has(container));
}

export function resolvePluginLayoutCapabilities(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): PluginLayoutCapabilities {
  const manifest = plugin.manifest;
  const declaredSlots = new Set<CtPluginSlotName>(manifest?.contributes?.slots ?? []);
  const registration = runtime?.registration;

  const availableContainers = resolvePluginAvailableContainersForSettings(plugin, runtime);
  const canConfigureContainer = availableContainers.length >= 2;

  const visibilitySlots: PluginVisibilitySlot[] = [];
  if (
    Boolean(registration?.rightDrawer) ||
    Boolean(manifest?.contributes?.rightDrawer) ||
    declaredSlots.has("rightDrawer") ||
    availableContainers.includes("rightDrawer")
  ) {
    visibilitySlots.push("rightDrawer");
  }
  if (Boolean(registration?.headerAction) || declaredSlots.has("headerAction")) {
    visibilitySlots.push("headerAction");
  }
  if (Boolean(registration?.sidebarFooter) || declaredSlots.has("sidebarFooter")) {
    visibilitySlots.push("sidebarFooter");
  }
  if (
    Boolean(registration?.sidebarUtility) ||
    Boolean(manifest?.contributes?.sidebarUtility) ||
    declaredSlots.has("sidebarUtility")
  ) {
    visibilitySlots.push("sidebarUtility");
  }
  if (Boolean(registration?.composerAction) || declaredSlots.has("composerAction")) {
    visibilitySlots.push("composerAction");
  }
  if (
    Boolean(registration?.threadPanel?.Card) ||
    Boolean(registration?.threadPanel?.PopoverRow) ||
    declaredSlots.has("threadPanel")
  ) {
    visibilitySlots.push("threadPanel");
  }
  if (Boolean(registration?.threadBanner) || declaredSlots.has("threadBanner")) {
    visibilitySlots.push("threadBanner");
  }

  return {
    availableContainers,
    canConfigureContainer,
    visibilitySlots,
    hasLayoutOptions: canConfigureContainer || visibilitySlots.length > 0,
  };
}

export function hasCustomPluginLayoutPreferences(
  prefs: PluginUserLayoutPreferences | undefined,
): boolean {
  if (!prefs) return false;
  if (prefs.preferredContainer && prefs.preferredContainer !== "auto") {
    return true;
  }
  if (prefs.visibility) {
    for (const visible of Object.values(prefs.visibility)) {
      if (visible === false) return true;
    }
  }
  return false;
}

function backendBadgeVariant(
  status: PluginRecordView["backend"]["status"],
): "success" | "warning" | "error" | "secondary" {
  switch (status) {
    case "running":
      return "success";
    case "starting":
      return "warning";
    case "error":
      return "error";
    case "stopped":
    case "none":
      return "secondary";
  }
}

type PluginInspectCollectionResult = Extract<PluginInspectResult, { kind: "collection" }>;

function getDefaultCollectionSelection(collection: PluginInspectCollectionResult): Set<string> {
  return new Set(
    collection.plugins
      .filter((item) => !item.installed && item.manifest !== null)
      .map((item) => item.path),
  );
}

function PluginCollectionPicker({
  collection,
  selectedSubpaths,
  installing,
  onToggleSubpath,
  onSelectAll,
  onClearSelection,
  onInstallSelected,
  onDismiss,
}: {
  readonly collection: PluginInspectCollectionResult;
  readonly selectedSubpaths: ReadonlySet<string>;
  readonly installing: boolean;
  readonly onToggleSubpath: (subpath: string, checked: boolean) => void;
  readonly onSelectAll: () => void;
  readonly onClearSelection: () => void;
  readonly onInstallSelected: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const installableItems = collection.plugins.filter(
    (item) => !item.installed && item.manifest !== null,
  );
  const selectedCount = installableItems.filter((item) => selectedSubpaths.has(item.path)).length;
  const allSelected = installableItems.length > 0 && selectedCount === installableItems.length;

  return (
    <div
      data-plugin-collection-picker={collection.source}
      className="mt-1 space-y-3 rounded-xl border border-border/80 bg-muted/25 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">{collection.name}</span>
            <Badge variant="secondary" size="sm">
              {gt`${{ count: collection.plugins.length }} plugins`}
            </Badge>
            {collection.hasSetupCommand ? (
              <Badge variant="outline" size="sm">
                {gt`Includes setup script`}
              </Badge>
            ) : null}
          </div>
          {collection.description ? (
            <p className="text-xs text-muted-foreground">{collection.description}</p>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {installableItems.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={installing}
              onClick={allSelected ? onClearSelection : onSelectAll}
            >
              <span>{allSelected ? gt`Clear selection` : gt`Select all`}</span>
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={installing}
            aria-label={gt`Dismiss plugin selection`}
            onClick={onDismiss}
          >
            <XIcon className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>

      <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/80">
        {collection.plugins.map((item) => {
          const disabled = installing || item.installed || item.manifest === null;
          const checked = !disabled && selectedSubpaths.has(item.path);
          const displayName = item.manifest?.name ?? item.id;
          const permissions = item.manifest?.permissions ?? [];
          const manifestSlots = resolveManifestSlots(item.manifest);
          const capabilityBadges = resolvePluginCapabilityBadges(item.manifest, gt);
          return (
            <label
              key={`${item.id}:${item.path}`}
              className={cn(
                "flex items-start gap-2.5 px-3 py-2.5 text-xs",
                disabled ? "cursor-default opacity-75" : "cursor-pointer hover:bg-muted/30",
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={item.installed ? true : checked}
                disabled={disabled}
                onCheckedChange={(next) => onToggleSubpath(item.path, Boolean(next))}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{displayName}</span>
                  {item.manifest?.version ? (
                    <Badge variant="outline" size="sm">
                      <span className="font-mono">v{item.manifest.version}</span>
                    </Badge>
                  ) : null}
                  <Badge variant="secondary" size="sm">
                    <span className="font-mono">{item.id}</span>
                  </Badge>
                  {item.installed ? (
                    <Badge variant="success" size="sm">
                      {gt`Installed`}
                    </Badge>
                  ) : null}
                  {item.manifestError ? (
                    <Badge variant="error" size="sm">
                      {gt`Invalid manifest`}
                    </Badge>
                  ) : null}
                </div>
                <div className="inline-flex items-center gap-1 font-mono text-3xs text-muted-foreground">
                  <FolderTreeIcon className="size-3 shrink-0" aria-hidden />
                  <span>{item.path}</span>
                </div>
                {item.manifest?.description ? (
                  <p className="text-xs leading-normal text-muted-foreground">
                    {item.manifest.description}
                  </p>
                ) : null}
                {item.manifestError ? (
                  <p className="font-mono text-3xs text-destructive break-words">
                    {item.manifestError}
                  </p>
                ) : null}
                {permissions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {permissions.map((permission) => {
                      const hint = permissionHint(permission, gt);
                      const badge = (
                        <Badge key={permission} variant="outline" size="sm">
                          <span className="font-mono">{permissionLabel(permission)}</span>
                        </Badge>
                      );
                      if (!hint) return badge;
                      return (
                        <Tooltip key={permission}>
                          <TooltipTrigger render={badge} />
                          <TooltipPopup side="top">{hint}</TooltipPopup>
                        </Tooltip>
                      );
                    })}
                  </div>
                ) : null}
                {manifestSlots.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {manifestSlots.map((slot) => (
                      <Badge key={slot} variant="secondary" size="sm">
                        <span>{slotLabel(slot, gt)}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
                {capabilityBadges.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {capabilityBadges.map((cap) => (
                      <Badge
                        key={cap.id}
                        variant="secondary"
                        size="sm"
                        data-plugin-capability-badge={cap.id}
                      >
                        <span>{cap.label}</span>
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-3xs text-muted-foreground">
          {installableItems.length === 0
            ? gt`All valid plugins in this repository are already installed.`
            : gt`${{ selected: selectedCount }} of ${{ total: installableItems.length }} available selected`}
        </span>
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={installing} onClick={onDismiss}>
            <span>{gt`Cancel`}</span>
          </Button>
          <Button
            size="xs"
            disabled={installing || selectedCount === 0}
            onClick={onInstallSelected}
          >
            {installing ? (
              <Spinner className="size-3" />
            ) : (
              <DownloadIcon className="size-3" aria-hidden />
            )}
            <span>
              {installing ? gt`Installing...` : gt`Install selected (${{ count: selectedCount }})`}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface PluginLayoutPreferencesSectionProps {
  readonly pluginId: string;
  readonly capabilities: PluginLayoutCapabilities;
  readonly preferences: PluginUserLayoutPreferences | undefined;
  readonly shortcutLabel?: string | null | undefined;
  readonly onConfigureShortcut?: (() => void) | undefined;
  readonly onPreferredContainerChange: (container: PluginPreferredContainer) => void;
  readonly onSlotVisibilityChange: (slot: PluginVisibilitySlot, visible: boolean) => void;
  readonly onReset: () => void;
}

export function PluginLayoutPreferencesSection({
  pluginId,
  capabilities,
  preferences,
  shortcutLabel,
  onConfigureShortcut,
  onPreferredContainerChange,
  onSlotVisibilityChange,
  onReset,
}: PluginLayoutPreferencesSectionProps) {
  const gt = useGT();
  const preferredContainer: PluginPreferredContainer = preferences?.preferredContainer ?? "auto";
  const containerOptions: ReadonlyArray<PluginPreferredContainer> = [
    "auto",
    ...capabilities.availableContainers,
  ];
  const selectedContainer: PluginPreferredContainer =
    preferredContainer === "auto" || capabilities.availableContainers.includes(preferredContainer)
      ? preferredContainer
      : "auto";
  const hasCustomLayout = hasCustomPluginLayoutPreferences(preferences);

  if (!capabilities.hasLayoutOptions) {
    return null;
  }

  return (
    <div data-plugin-layout-section={pluginId} className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <h4 className="text-sm font-medium text-foreground">{gt`Layout & visibility`}</h4>
          {hasCustomLayout ? (
            <Badge variant="secondary" size="sm">
              {gt`Customized`}
            </Badge>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={!hasCustomLayout}
          data-plugin-layout-reset={pluginId}
          onClick={onReset}
        >
          <RotateCcwIcon className="size-3" aria-hidden />
          <span>{gt`Reset layout`}</span>
        </Button>
      </div>

      <div
        data-slot="plugin-layout-card"
        className="divide-y divide-border/60 rounded-xl border border-border/70 bg-muted/20"
      >
        {capabilities.canConfigureContainer ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <span className="text-xs font-medium text-foreground">{gt`Default view`}</span>
            <Select
              value={selectedContainer}
              onValueChange={(next) => {
                if (next) {
                  onPreferredContainerChange(next as PluginPreferredContainer);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-52 shrink-0"
                aria-label={gt`Default view`}
                data-plugin-container-select={pluginId}
              >
                <SelectValue>{preferredContainerLabel(selectedContainer, gt)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {containerOptions.map((option) => (
                  <SelectItem key={option} value={option}>
                    {preferredContainerLabel(option, gt)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}

        {onConfigureShortcut ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <span className="text-xs font-medium text-foreground">{gt`Toggle shortcut`}</span>
            <div className="flex shrink-0 items-center gap-2">
              {!shortcutLabel ? (
                <span className="text-xs text-muted-foreground">{gt`Not set`}</span>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                data-plugin-shortcut-configure={pluginId}
                onClick={onConfigureShortcut}
              >
                <KeyboardIcon className="size-3" aria-hidden />
                <span>{shortcutLabel ? shortcutLabel : gt`Configure`}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {capabilities.visibilitySlots.length > 0 ? (
          <>
            {capabilities.canConfigureContainer || onConfigureShortcut ? (
              <div className="bg-muted/30 px-3.5 py-1.5 text-3xs font-medium text-muted-foreground">
                {gt`Slot visibility`}
              </div>
            ) : null}
            {capabilities.visibilitySlots.map((slot) => {
              const copy = visibilitySlotCopy(slot, gt);
              const visible = resolvePluginSlotVisibility(preferences, slot);
              return (
                <div
                  key={slot}
                  data-plugin-visibility-slot={slot}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{copy.label}</span>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            tabIndex={0}
                            aria-label={copy.description}
                            className="inline-flex cursor-help items-center text-muted-foreground/70 hover:text-muted-foreground"
                          >
                            <InfoIcon className="size-3" aria-hidden />
                          </span>
                        }
                      />
                      <TooltipPopup side="top">{copy.description}</TooltipPopup>
                    </Tooltip>
                  </div>
                  <Switch
                    size="sm"
                    checked={visible}
                    onCheckedChange={(checked) => onSlotVisibilityChange(slot, Boolean(checked))}
                    aria-label={gt`Show ${{ slot: copy.label }}`}
                  />
                </div>
              );
            })}
          </>
        ) : null}
      </div>
    </div>
  );
}

function PluginRowCard({
  plugin,
  runtime,
  layoutPreferences,
  busyAction,
  onToggleEnabled,
  onReload,
  onUpdate,
  onOpenMainView,
  onConfigure,
  onRequestUninstall,
}: {
  readonly plugin: PluginRecordView;
  readonly runtime: PluginRuntimeEntry | undefined;
  readonly layoutPreferences: PluginUserLayoutPreferences | undefined;
  readonly busyAction: string | null;
  readonly onToggleEnabled: (enabled: boolean) => void;
  readonly onReload: () => void;
  readonly onUpdate: (runBuild: boolean) => void;
  readonly onOpenMainView: () => void;
  readonly onConfigure: () => void;
  readonly onRequestUninstall: () => void;
}) {
  const gt = useGT();
  const [updateRunBuild, setUpdateRunBuild] = useState(true);
  const manifest = plugin.manifest;
  const displayName = manifest?.name ?? plugin.id;
  const permissions = manifest?.permissions ?? [];
  const slots = resolvePluginSlots(plugin, runtime);
  const capabilityBadges = resolvePluginCapabilityBadges(manifest, gt);
  const hasOpenableView = Boolean(
    runtime?.registration?.mainView || runtime?.registration?.rightDrawer,
  );
  const hasSettingsSection = Boolean(
    plugin.enabled &&
    runtime?.status === "loaded" &&
    runtime.registration?.settings?.Component &&
    runtime.host,
  );
  const layoutCapabilities = resolvePluginLayoutCapabilities(plugin, runtime);
  const canOpenConfigDialog =
    plugin.enabled && (hasSettingsSection || layoutCapabilities.hasLayoutOptions);
  const hasCustomLayout = hasCustomPluginLayoutPreferences(layoutPreferences);
  const errors = Array.from(
    new Set(
      [plugin.manifestError, plugin.backend.error, runtime?.error].filter(
        (entry): entry is string => Boolean(entry && entry.trim()),
      ),
    ),
  );
  const isBusy = busyAction !== null;

  return (
    <div data-plugin-card={plugin.id} className="space-y-3 rounded-xl px-3 py-3.5 sm:px-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground">
            <PluginIcon
              name={
                runtime?.registration?.tab?.icon ??
                manifest?.contributes?.tab?.icon ??
                manifest?.contributes?.rightDrawer?.icon ??
                runtime?.registration?.rightDrawer?.icon ??
                manifest?.icon
              }
              className="size-4"
            />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-sm font-medium text-foreground">{displayName}</h3>
              {manifest?.version ? (
                <Badge variant="outline" size="sm">
                  <span className="font-mono">v{manifest.version}</span>
                </Badge>
              ) : null}
              <Badge variant="secondary" size="sm">
                <span className="font-mono">{plugin.id}</span>
              </Badge>
              <Badge variant={plugin.source.kind === "git" ? "info" : "outline"} size="sm">
                {plugin.source.kind === "git" ? gt`Git` : gt`Dev Link`}
              </Badge>
              {plugin.enabled ? (
                runtime?.status === "loaded" ? (
                  <Badge variant="success" size="sm">
                    {gt`Loaded`}
                  </Badge>
                ) : runtime?.status === "loading" ? (
                  <Badge variant="warning" size="sm">
                    {gt`Loading`}
                  </Badge>
                ) : runtime?.status === "error" || plugin.manifestError ? (
                  <Badge variant="error" size="sm">
                    {gt`Load error`}
                  </Badge>
                ) : (
                  <Badge variant="secondary" size="sm">
                    {gt`Enabled`}
                  </Badge>
                )
              ) : (
                <Badge variant="secondary" size="sm">
                  {gt`Disabled`}
                </Badge>
              )}
              {plugin.backend.configured ? (
                <Badge variant={backendBadgeVariant(plugin.backend.status)} size="sm">
                  {gt`Backend: ${{ status: plugin.backend.status }}`}
                </Badge>
              ) : null}
              {plugin.workspaceBinding ? (
                <Badge
                  variant={
                    plugin.workspaceBinding.status === "bound"
                      ? "success"
                      : plugin.workspaceBinding.required
                        ? "warning"
                        : "secondary"
                  }
                  size="sm"
                  data-slot="plugin-workspace-badge"
                >
                  {plugin.workspaceBinding.status === "bound"
                    ? gt`Workspace bound`
                    : gt`Workspace needed`}
                </Badge>
              ) : null}
              {manifest?.ui?.entry && !plugin.uiReady ? (
                <Badge variant="warning" size="sm">
                  {gt`UI not built`}
                </Badge>
              ) : null}
              {capabilityBadges.map((cap) => (
                <Badge
                  key={cap.id}
                  variant="outline"
                  size="sm"
                  data-plugin-capability-badge={cap.id}
                >
                  <span>{cap.label}</span>
                </Badge>
              ))}
            </div>
            {manifest?.description ? (
              <p className="text-xs leading-normal text-muted-foreground">{manifest.description}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-3xs text-muted-foreground">
              {plugin.source.kind === "git" ? (
                <>
                  <span className="inline-flex items-center gap-1 break-all">
                    <FolderGit2Icon className="size-3 shrink-0" aria-hidden />
                    {plugin.source.url}
                  </span>
                  {plugin.source.subpath ? (
                    <span className="inline-flex items-center gap-1 break-all">
                      <FolderTreeIcon className="size-3 shrink-0" aria-hidden />
                      {plugin.source.subpath}
                    </span>
                  ) : null}
                  {plugin.source.ref ? (
                    <span className="inline-flex items-center gap-1">
                      <GitBranchIcon className="size-3 shrink-0" aria-hidden />
                      {plugin.source.ref}
                    </span>
                  ) : null}
                  {plugin.source.commit ? <span>{plugin.source.commit.slice(0, 8)}</span> : null}
                </>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1 break-all">
                    <FolderOpenIcon className="size-3 shrink-0" aria-hidden />
                    {plugin.source.path}
                  </span>
                  {plugin.source.subpath ? (
                    <span className="inline-flex items-center gap-1 break-all">
                      <FolderTreeIcon className="size-3 shrink-0" aria-hidden />
                      {plugin.source.subpath}
                    </span>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={plugin.enabled}
            disabled={isBusy}
            onCheckedChange={(checked) => onToggleEnabled(Boolean(checked))}
            aria-label={gt`Enable ${{ name: displayName }}`}
          />
        </div>
      </div>

      {permissions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-11">
          <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
            <ShieldAlertIcon className="size-3" aria-hidden />
            <T>Permissions:</T>
          </span>
          {permissions.map((permission) => {
            const hint = permissionHint(permission, gt);
            const badge = (
              <Badge key={permission} variant="outline" size="sm">
                <span className="font-mono">{permissionLabel(permission)}</span>
              </Badge>
            );
            if (!hint) return badge;
            return (
              <Tooltip key={permission}>
                <TooltipTrigger render={badge} />
                <TooltipPopup side="top">{hint}</TooltipPopup>
              </Tooltip>
            );
          })}
        </div>
      ) : null}

      {slots.length > 0 ? (
        <div data-plugin-slots={plugin.id} className="flex flex-wrap items-center gap-1.5 pl-11">
          <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
            <LayoutGridIcon className="size-3" aria-hidden />
            <T>Slots:</T>
          </span>
          {slots.map((slot) => (
            <Badge key={slot} variant="outline" size="sm" data-plugin-slot-badge={slot}>
              <span>{slotLabel(slot, gt)}</span>
            </Badge>
          ))}
        </div>
      ) : null}

      {errors.length > 0 ? (
        <div className="pl-11">
          <Alert variant="error">
            <AlertTriangleIcon className="size-4" aria-hidden />
            <AlertTitle>
              <T>Plugin error</T>
            </AlertTitle>
            <AlertDescription>
              <div className="space-y-1 font-mono text-xs break-words">
                {errors.map((entry) => (
                  <div key={entry}>{entry}</div>
                ))}
              </div>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pl-11">
        <div className="flex flex-wrap items-center gap-1.5">
          {plugin.enabled && hasOpenableView ? (
            <Button size="xs" variant="outline" disabled={isBusy} onClick={onOpenMainView}>
              <ArrowUpRightIcon className="size-3" aria-hidden />
              <span>{gt`Open`}</span>
            </Button>
          ) : null}
          {canOpenConfigDialog ? (
            <Button
              size="xs"
              variant="outline"
              disabled={isBusy}
              title={hasCustomLayout ? gt`Custom layout applied` : undefined}
              data-plugin-configure-button={plugin.id}
              onClick={onConfigure}
            >
              <Settings2Icon className="size-3" aria-hidden />
              <span>{gt`Configure`}</span>
            </Button>
          ) : null}
          <Button size="xs" variant="outline" disabled={isBusy} onClick={onReload}>
            <RefreshCwIcon
              className={cn("size-3", busyAction === "reload" && "animate-spin")}
              aria-hidden
            />
            <span>{busyAction === "reload" ? gt`Reloading...` : gt`Reload`}</span>
          </Button>
          {plugin.source.kind === "git" ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={isBusy}
                onClick={() => onUpdate(updateRunBuild)}
              >
                <DownloadIcon className="size-3" aria-hidden />
                <span>{busyAction === "update" ? gt`Updating...` : gt`Pull update`}</span>
              </Button>
              {manifest?.build?.command?.length ? (
                <label className="ml-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={updateRunBuild}
                    onCheckedChange={(checked) => setUpdateRunBuild(Boolean(checked))}
                  />
                  <span>{gt`Rebuild`}</span>
                </label>
              ) : null}
            </>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="destructive-outline"
          disabled={isBusy}
          onClick={onRequestUninstall}
        >
          <Trash2Icon className="size-3" aria-hidden />
          <span>{gt`Uninstall`}</span>
        </Button>
      </div>
    </div>
  );
}

export interface PluginManagementSectionsProps {
  readonly onOpenPluginConfigure?: ((pluginId: string) => void) | undefined;
  readonly onPluginOpened?: (() => void) | undefined;
}

export function PluginManagementSections({
  onOpenPluginConfigure,
  onPluginOpened,
}: PluginManagementSectionsProps = {}) {
  const gt = useGT();
  const navigate = useNavigate();
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const plugins = usePluginStore((state) => state.plugins);
  const initialized = usePluginStore((state) => state.initialized);
  const loadingList = usePluginStore((state) => state.loadingList);
  const listError = usePluginStore((state) => state.listError);
  const reloadingPluginIds = usePluginStore((state) => state.reloadingPluginIds);
  const runtimeById = usePluginStore((state) => state.runtimeById);
  const layoutPreferencesById = usePluginStore((state) => state.layoutPreferencesById);
  const refreshPlugins = usePluginStore((state) => state.refreshPlugins);
  const inspectPluginSource = usePluginStore((state) => state.inspectPluginSource);
  const installPlugins = usePluginStore((state) => state.installPlugins);
  const enablePlugin = usePluginStore((state) => state.enablePlugin);
  const reloadPlugin = usePluginStore((state) => state.reloadPlugin);
  const updatePlugin = usePluginStore((state) => state.updatePlugin);
  const uninstallPlugin = usePluginStore((state) => state.uninstallPlugin);
  const setPluginPreferredContainer = usePluginStore((state) => state.setPluginPreferredContainer);
  const setPluginSlotVisibility = usePluginStore((state) => state.setPluginSlotVisibility);
  const resetPluginLayoutPreferences = usePluginStore(
    (state) => state.resetPluginLayoutPreferences,
  );
  const openRightDrawer = usePluginStore((state) => state.openRightDrawer);
  const openPluginModal = usePluginStore((state) => state.openPluginModal);

  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitRunBuild, setGitRunBuild] = useState(false);
  const [gitInstalling, setGitInstalling] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [gitCollection, setGitCollection] = useState<{
    readonly result: PluginInspectCollectionResult;
    readonly url: string;
    readonly ref?: string | undefined;
  } | null>(null);
  const [gitSelectedSubpaths, setGitSelectedSubpaths] = useState<Set<string>>(() => new Set());

  const canPickNativeFolder = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const [localPath, setLocalPath] = useState("");
  const [localPickingFolder, setLocalPickingFolder] = useState(false);
  const [localRunBuild, setLocalRunBuild] = useState(false);
  const [localInstalling, setLocalInstalling] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localCollection, setLocalCollection] = useState<{
    readonly result: PluginInspectCollectionResult;
    readonly path: string;
  } | null>(null);
  const [localSelectedSubpaths, setLocalSelectedSubpaths] = useState<Set<string>>(() => new Set());

  const inspectSeqRef = useRef({ git: 0, local: 0 });
  const [busyById, setBusyById] = useState<Record<string, string | null>>({});
  const [uninstallTarget, setUninstallTarget] = useState<PluginRecordView | null>(null);
  const [uninstallRemoveData, setUninstallRemoveData] = useState(false);
  const [configurePluginId, setConfigurePluginId] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes plugin list when opening the Plugins settings page
  useEffect(() => {
    void refreshPlugins();
  }, [refreshPlugins]);

  const setPluginBusy = (pluginId: string, action: string | null) => {
    setBusyById((prev) => ({ ...prev, [pluginId]: action }));
  };

  const handleInstallGit = async () => {
    const trimmedUrl = gitUrl.trim();
    if (!trimmedUrl) {
      setGitError(gt`Enter a Git repository URL.`);
      return;
    }
    const seq = ++inspectSeqRef.current.git;
    setGitInstalling(true);
    setGitError(null);
    try {
      const trimmedRef = gitRef.trim();
      const inspected = await inspectPluginSource({
        source: "git",
        url: trimmedUrl,
        ...(trimmedRef ? { ref: trimmedRef } : {}),
      });
      if (inspectSeqRef.current.git !== seq) {
        return;
      }
      if (inspected.kind === "collection") {
        setGitCollection({
          result: inspected,
          url: trimmedUrl,
          ...(trimmedRef ? { ref: trimmedRef } : {}),
        });
        setGitSelectedSubpaths(getDefaultCollectionSelection(inspected));
        return;
      }

      setGitCollection(null);
      setGitSelectedSubpaths(new Set());
      const installed = await installPlugins({
        source: "git",
        url: trimmedUrl,
        ...(trimmedRef ? { ref: trimmedRef } : {}),
        runBuild: gitRunBuild,
      });
      const first = installed[0];
      if (inspectSeqRef.current.git === seq) {
        setGitUrl("");
        setGitRef("");
      }
      toastManager.add({
        type: "success",
        title: gt`Installed plugin ${{ name: first?.manifest?.name ?? first?.id ?? "" }}`,
      });
    } catch (error) {
      if (inspectSeqRef.current.git !== seq) {
        return;
      }
      setGitError(error instanceof Error ? error.message : String(error));
    } finally {
      if (inspectSeqRef.current.git === seq) {
        setGitInstalling(false);
      }
    }
  };

  const handleInstallGitCollection = async () => {
    if (!gitCollection) return;
    const currentUrl = gitUrl.trim();
    const currentRef = gitRef.trim() || undefined;
    if (gitCollection.url !== currentUrl || (gitCollection.ref ?? undefined) !== currentRef) {
      setGitCollection(null);
      setGitSelectedSubpaths(new Set());
      setGitError(gt`Source changed since preview. Click Install to inspect the updated source.`);
      return;
    }
    const subpaths = gitCollection.result.plugins
      .filter(
        (item) => !item.installed && item.manifest !== null && gitSelectedSubpaths.has(item.path),
      )
      .map((item) => item.path);
    if (subpaths.length === 0) return;

    const seq = ++inspectSeqRef.current.git;
    setGitInstalling(true);
    setGitError(null);
    try {
      const installed = await installPlugins({
        source: "git",
        url: gitCollection.url,
        ...(gitCollection.ref ? { ref: gitCollection.ref } : {}),
        subpaths,
        runBuild: gitRunBuild,
      });
      if (inspectSeqRef.current.git === seq) {
        setGitCollection(null);
        setGitSelectedSubpaths(new Set());
        setGitUrl("");
        setGitRef("");
      }
      await refreshPlugins();
      toastManager.add({
        type: "success",
        title:
          installed.length === 1
            ? gt`Installed plugin ${{ name: installed[0]?.manifest?.name ?? installed[0]?.id ?? "" }}`
            : gt`Installed ${{ count: installed.length }} plugins`,
      });
    } catch (error) {
      if (inspectSeqRef.current.git === seq) {
        setGitError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (inspectSeqRef.current.git === seq) {
        setGitInstalling(false);
      }
    }
  };

  const handleLinkLocal = async (overridePath?: string) => {
    const trimmedPath = (overridePath ?? localPath).trim();
    if (!trimmedPath) {
      setLocalError(gt`Enter the absolute path to a plugin directory.`);
      return;
    }
    const seq = ++inspectSeqRef.current.local;
    setLocalInstalling(true);
    setLocalError(null);
    try {
      const inspected = await inspectPluginSource({
        source: "local",
        path: trimmedPath,
      });
      if (inspectSeqRef.current.local !== seq) {
        return;
      }
      if (inspected.kind === "collection") {
        setLocalCollection({
          result: inspected,
          path: trimmedPath,
        });
        setLocalSelectedSubpaths(getDefaultCollectionSelection(inspected));
        return;
      }

      setLocalCollection(null);
      setLocalSelectedSubpaths(new Set());
      const linked = await installPlugins({
        source: "local",
        path: trimmedPath,
        runBuild: localRunBuild,
      });
      const first = linked[0];
      if (inspectSeqRef.current.local === seq) {
        setLocalPath("");
      }
      toastManager.add({
        type: "success",
        title: gt`Linked local plugin ${{ name: first?.manifest?.name ?? first?.id ?? "" }}`,
      });
    } catch (error) {
      if (inspectSeqRef.current.local !== seq) {
        return;
      }
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (inspectSeqRef.current.local === seq) {
        setLocalInstalling(false);
      }
    }
  };

  const handlePickLocalFolder = async () => {
    const localApi = readLocalApi();
    if (!localApi || localInstalling || localPickingFolder) {
      return;
    }
    setLocalPickingFolder(true);
    setLocalError(null);
    let picked: string | null = null;
    try {
      const initialPath = localPath.trim() || undefined;
      picked = await localApi.dialogs.pickFolder(initialPath ? { initialPath } : undefined);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      setLocalPickingFolder(false);
    }
    if (!picked) {
      return;
    }
    const trimmedPicked = picked.trim();
    if (!trimmedPicked) {
      return;
    }
    setLocalPath(trimmedPicked);
    setLocalCollection(null);
    setLocalSelectedSubpaths(new Set());
    await handleLinkLocal(trimmedPicked);
  };

  const handleInstallLocalCollection = async () => {
    if (!localCollection) return;
    if (localCollection.path !== localPath.trim()) {
      setLocalCollection(null);
      setLocalSelectedSubpaths(new Set());
      setLocalError(
        gt`Directory path changed since preview. Click Link folder to inspect the updated path.`,
      );
      return;
    }
    const subpaths = localCollection.result.plugins
      .filter(
        (item) => !item.installed && item.manifest !== null && localSelectedSubpaths.has(item.path),
      )
      .map((item) => item.path);
    if (subpaths.length === 0) return;

    const seq = ++inspectSeqRef.current.local;
    setLocalInstalling(true);
    setLocalError(null);
    try {
      const linked = await installPlugins({
        source: "local",
        path: localCollection.path,
        subpaths,
        runBuild: localRunBuild,
      });
      if (inspectSeqRef.current.local === seq) {
        setLocalCollection(null);
        setLocalSelectedSubpaths(new Set());
        setLocalPath("");
      }
      await refreshPlugins();
      toastManager.add({
        type: "success",
        title:
          linked.length === 1
            ? gt`Linked local plugin ${{ name: linked[0]?.manifest?.name ?? linked[0]?.id ?? "" }}`
            : gt`Linked ${{ count: linked.length }} local plugins`,
      });
    } catch (error) {
      if (inspectSeqRef.current.local === seq) {
        setLocalError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (inspectSeqRef.current.local === seq) {
        setLocalInstalling(false);
      }
    }
  };

  const handleToggleEnabled = async (plugin: PluginRecordView, enabled: boolean) => {
    if (!enabled && configurePluginId === plugin.id) {
      setConfigurePluginId(null);
    }
    setPluginBusy(plugin.id, "enable");
    try {
      await enablePlugin(plugin.id, enabled);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update plugin state`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleReload = async (plugin: PluginRecordView) => {
    setPluginBusy(plugin.id, "reload");
    try {
      await reloadPlugin(plugin.id);
      toastManager.add({
        type: "success",
        title: gt`Reloaded ${{ name: plugin.manifest?.name ?? plugin.id }}`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to reload ${{ name: plugin.manifest?.name ?? plugin.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleUpdate = async (plugin: PluginRecordView, runBuild: boolean) => {
    setPluginBusy(plugin.id, "update");
    try {
      const result = await updatePlugin(plugin.id, { runBuild });
      toastManager.add({
        type: "success",
        title: result.updated
          ? gt`Updated ${{ name: result.plugin.manifest?.name ?? plugin.id }}`
          : gt`${{ name: result.plugin.manifest?.name ?? plugin.id }} is already up to date`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update ${{ name: plugin.manifest?.name ?? plugin.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(plugin.id, null);
    }
  };

  const handleConfirmUninstall = async () => {
    if (!uninstallTarget) return;
    const target = uninstallTarget;
    const removeData = uninstallRemoveData;
    setUninstallTarget(null);
    setUninstallRemoveData(false);
    if (configurePluginId === target.id) {
      setConfigurePluginId(null);
    }
    setPluginBusy(target.id, "uninstall");
    try {
      await uninstallPlugin(target.id, { removeData });
      toastManager.add({
        type: "success",
        title: gt`Uninstalled ${{ name: target.manifest?.name ?? target.id }}`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to uninstall ${{ name: target.manifest?.name ?? target.id }}`,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPluginBusy(target.id, null);
    }
  };

  const enabledPlugins = plugins.filter((plugin) => plugin.enabled);
  const collectionWorkspaceBindings = collectCollectionWorkspaceBindings(plugins);
  const reloadingSet = new Set(reloadingPluginIds);
  const isReloadingAll =
    enabledPlugins.length > 0 && enabledPlugins.every((plugin) => reloadingSet.has(plugin.id));

  const configureTarget = (() => {
    if (!configurePluginId) return null;
    const plugin = plugins.find((item) => item.id === configurePluginId);
    if (!plugin?.enabled) return null;
    const runtime = runtimeById[plugin.id];
    const hasLoadedSection = Boolean(
      runtime?.status === "loaded" && runtime.registration?.settings?.Component && runtime.host,
    );
    const Section = hasLoadedSection ? (runtime?.registration?.settings?.Component ?? null) : null;
    const host = hasLoadedSection ? (runtime?.host ?? null) : null;
    const layoutCapabilities = resolvePluginLayoutCapabilities(plugin, runtime);
    if (!Section && !layoutCapabilities.hasLayoutOptions) return null;
    return { plugin, runtime, Section, host, layoutCapabilities };
  })();

  return (
    <>
      {listError ? (
        <Alert variant="error">
          <AlertTriangleIcon className="size-4" aria-hidden />
          <AlertTitle>
            <T>Unable to load plugins</T>
          </AlertTitle>
          <AlertDescription>{listError}</AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        id="plugins-install"
        title={gt`Install plugin`}
        headerAction={
          <Button
            size="xs"
            variant="ghost"
            disabled={loadingList}
            onClick={() => void refreshPlugins()}
          >
            <RefreshCwIcon className={cn("size-3.5", loadingList && "animate-spin")} aria-hidden />
            <span>{gt`Refresh`}</span>
          </Button>
        }
      >
        <SettingsRow
          id="plugins-install-git"
          title={gt`Install from Git repository`}
          description={
            <T>
              Clone a plugin or plugin collection repository (ct-plugin.json or
              ct-plugin-repo.json).
            </T>
          }
          status={
            gitError ? (
              <span className="text-destructive">{gitError}</span>
            ) : (
              <span>
                <T>
                  Plugins run with local permissions declared in ct-plugin.json. Build scripts only
                  run when checked below.
                </T>
              </span>
            )
          }
        >
          <div className="mt-2.5 flex flex-col gap-2.5 pb-2">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={gitUrl}
                onChange={(event) => {
                  inspectSeqRef.current.git += 1;
                  setGitInstalling(false);
                  setGitUrl(event.target.value);
                  setGitError(null);
                  setGitCollection(null);
                  setGitSelectedSubpaths(new Set());
                }}
                placeholder="https://github.com/org/my-plugin.git"
                aria-label={gt`Plugin Git repository URL`}
                className="flex-1"
              />
              <Input
                value={gitRef}
                onChange={(event) => {
                  inspectSeqRef.current.git += 1;
                  setGitInstalling(false);
                  setGitRef(event.target.value);
                  setGitError(null);
                  setGitCollection(null);
                  setGitSelectedSubpaths(new Set());
                }}
                placeholder={gt`Branch or tag (optional)`}
                aria-label={gt`Git ref (optional)`}
                className="sm:w-44"
              />
              <Button
                size="sm"
                disabled={gitInstalling || !gitUrl.trim()}
                onClick={() => void handleInstallGit()}
                className="shrink-0"
              >
                {gitInstalling ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <DownloadIcon className="size-3.5" aria-hidden />
                )}
                <span>{gitInstalling ? gt`Installing...` : gt`Install`}</span>
              </Button>
            </div>
            <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={gitRunBuild}
                onCheckedChange={(checked) => setGitRunBuild(Boolean(checked))}
              />
              <span>
                <T>Run plugin build command after cloning if UI bundle is missing</T>
              </span>
            </label>
            {gitCollection ? (
              <PluginCollectionPicker
                collection={gitCollection.result}
                selectedSubpaths={gitSelectedSubpaths}
                installing={gitInstalling}
                onToggleSubpath={(subpath, checked) => {
                  setGitSelectedSubpaths((prev) => {
                    const next = new Set(prev);
                    if (checked) {
                      next.add(subpath);
                    } else {
                      next.delete(subpath);
                    }
                    return next;
                  });
                }}
                onSelectAll={() =>
                  setGitSelectedSubpaths(getDefaultCollectionSelection(gitCollection.result))
                }
                onClearSelection={() => setGitSelectedSubpaths(new Set())}
                onInstallSelected={() => void handleInstallGitCollection()}
                onDismiss={() => {
                  setGitCollection(null);
                  setGitSelectedSubpaths(new Set());
                }}
              />
            ) : null}
          </div>
        </SettingsRow>

        <SettingsRow
          id="plugins-install-local"
          title={gt`Link local directory (Dev Link)`}
          description={
            <T>
              Mount a local plugin or plugin collection folder for development without copying
              files.
            </T>
          }
          status={
            localError ? (
              <span className="text-destructive">{localError}</span>
            ) : (
              <span>
                <T>
                  Uninstalling a linked folder only unregisters it and never deletes source files.
                </T>
              </span>
            )
          }
        >
          <div className="mt-2.5 flex flex-col gap-2.5 pb-2">
            {canPickNativeFolder ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={localInstalling || localPickingFolder}
                  data-plugin-install-local-submit="true"
                  onClick={handlePickLocalFolder}
                  className="shrink-0"
                >
                  {localInstalling || localPickingFolder ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <FolderOpenIcon className="size-3.5" aria-hidden />
                  )}
                  <span>
                    {localInstalling
                      ? gt`Linking...`
                      : localPickingFolder
                        ? gt`Choosing...`
                        : gt`Choose folder...`}
                  </span>
                </Button>
                {localPath.trim() ? (
                  <span className="min-w-0 break-all font-mono text-xs text-muted-foreground">
                    {localPath}
                  </span>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={localPath}
                  onChange={(event) => {
                    inspectSeqRef.current.local += 1;
                    setLocalInstalling(false);
                    setLocalPath(event.target.value);
                    setLocalError(null);
                    setLocalCollection(null);
                    setLocalSelectedSubpaths(new Set());
                  }}
                  placeholder="/path/to/plugin-directory"
                  aria-label={gt`Local plugin directory path`}
                  className="flex-1"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={localInstalling || !localPath.trim()}
                  data-plugin-install-local-submit="true"
                  onClick={() => void handleLinkLocal()}
                  className="shrink-0"
                >
                  {localInstalling ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <FolderOpenIcon className="size-3.5" aria-hidden />
                  )}
                  <span>{localInstalling ? gt`Linking...` : gt`Link folder`}</span>
                </Button>
              </div>
            )}
            <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={localRunBuild}
                onCheckedChange={(checked) => setLocalRunBuild(Boolean(checked))}
              />
              <span>
                <T>Run plugin build command if UI bundle is missing</T>
              </span>
            </label>
            {localCollection ? (
              <PluginCollectionPicker
                collection={localCollection.result}
                selectedSubpaths={localSelectedSubpaths}
                installing={localInstalling}
                onToggleSubpath={(subpath, checked) => {
                  setLocalSelectedSubpaths((prev) => {
                    const next = new Set(prev);
                    if (checked) {
                      next.add(subpath);
                    } else {
                      next.delete(subpath);
                    }
                    return next;
                  });
                }}
                onSelectAll={() =>
                  setLocalSelectedSubpaths(getDefaultCollectionSelection(localCollection.result))
                }
                onClearSelection={() => setLocalSelectedSubpaths(new Set())}
                onInstallSelected={() => void handleInstallLocalCollection()}
                onDismiss={() => {
                  setLocalCollection(null);
                  setLocalSelectedSubpaths(new Set());
                }}
              />
            ) : null}
          </div>
        </SettingsRow>
      </SettingsSection>

      {collectionWorkspaceBindings.length > 0 ? (
        <SettingsSection
          id="plugins-workspace-bindings"
          title={gt`Workspace bindings`}
          variant="plain"
        >
          <div data-slot="plugins-workspace-bindings" className="space-y-2.5">
            {collectionWorkspaceBindings.map((entry) => (
              <PluginWorkspaceBindingCard
                key={entry.scopeKey}
                plugin={entry.plugin}
                binding={entry.binding}
              />
            ))}
          </div>
        </SettingsSection>
      ) : null}

      <SettingsSection
        id="plugins-installed"
        title={gt`Installed plugins`}
        headerAction={
          plugins.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              data-plugin-reload-all="true"
              disabled={enabledPlugins.length === 0 || isReloadingAll}
              onClick={() => void reloadAllPluginsWithToast()}
            >
              <RefreshCwIcon
                className={cn("size-3", isReloadingAll && "animate-spin")}
                aria-hidden
              />
              <span>{isReloadingAll ? gt`Reloading...` : gt`Reload all`}</span>
            </Button>
          ) : undefined
        }
      >
        {!initialized && loadingList ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            <span>
              <T>Loading installed plugins...</T>
            </span>
          </div>
        ) : plugins.length === 0 ? (
          <div className="py-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PuzzleIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No plugins installed</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Install a plugin from a Git URL or link a local plugin directory above.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {plugins.map((plugin) => (
              <PluginRowCard
                key={plugin.id}
                plugin={plugin}
                runtime={runtimeById[plugin.id]}
                layoutPreferences={layoutPreferencesById[plugin.id]}
                busyAction={busyById[plugin.id] ?? (reloadingSet.has(plugin.id) ? "reload" : null)}
                onToggleEnabled={(enabled) => void handleToggleEnabled(plugin, enabled)}
                onReload={() => void handleReload(plugin)}
                onUpdate={(runBuild) => void handleUpdate(plugin, runBuild)}
                onOpenMainView={() => {
                  const runtime = runtimeById[plugin.id];
                  const effective = resolveEffectivePluginContainer(
                    runtime?.registration,
                    layoutPreferencesById[plugin.id],
                    plugin.manifest,
                  );
                  if (effective === "rightDrawer") {
                    openRightDrawer(plugin.id);
                    onPluginOpened?.();
                    return;
                  }
                  if (effective === "modal") {
                    openPluginModal(plugin.id);
                    onPluginOpened?.();
                    return;
                  }
                  onPluginOpened?.();
                  void navigate({
                    to: "/plugins/$pluginId",
                    params: { pluginId: plugin.id },
                  });
                }}
                onConfigure={() => {
                  if (onOpenPluginConfigure) {
                    onOpenPluginConfigure(plugin.id);
                  } else {
                    setConfigurePluginId(plugin.id);
                  }
                }}
                onRequestUninstall={() => {
                  setUninstallRemoveData(false);
                  setUninstallTarget(plugin);
                }}
              />
            ))}
          </div>
        )}
      </SettingsSection>

      <Dialog
        open={configureTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfigurePluginId(null);
        }}
      >
        {configureTarget ? (
          <DialogPopup className={configureTarget.Section ? "max-w-5xl" : "max-w-xl"}>
            <DialogHeader>
              <div className="flex items-start gap-3 pr-8">
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-foreground">
                  <PluginIcon
                    name={
                      configureTarget.runtime?.registration?.tab?.icon ??
                      configureTarget.plugin.manifest?.contributes?.tab?.icon ??
                      configureTarget.plugin.manifest?.contributes?.rightDrawer?.icon ??
                      configureTarget.runtime?.registration?.rightDrawer?.icon ??
                      configureTarget.plugin.manifest?.icon
                    }
                    className="size-4"
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <DialogTitle>
                      {configureTarget.plugin.manifest?.name ?? configureTarget.plugin.id}
                    </DialogTitle>
                    {configureTarget.plugin.manifest?.version ? (
                      <Badge variant="outline" size="sm">
                        <span className="font-mono">
                          v{configureTarget.plugin.manifest.version}
                        </span>
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="sm">
                      <span className="font-mono">{configureTarget.plugin.id}</span>
                    </Badge>
                  </div>
                  {configureTarget.plugin.manifest?.description ? (
                    <DialogDescription>
                      {configureTarget.plugin.manifest.description}
                    </DialogDescription>
                  ) : null}
                </div>
              </div>
            </DialogHeader>
            <div className="h-[75vh] overflow-y-auto [scrollbar-gutter:stable] border-t border-border/60 px-6 py-4">
              {configureTarget.Section && configureTarget.host ? (
                <PluginErrorBoundary
                  pluginId={configureTarget.plugin.id}
                  pluginName={configureTarget.plugin.manifest?.name ?? configureTarget.plugin.id}
                  slot="settings"
                  resetKey={
                    configureTarget.runtime?.loadedNonce ?? configureTarget.plugin.reloadNonce
                  }
                >
                  <configureTarget.Section
                    pluginId={configureTarget.plugin.id}
                    plugin={configureTarget.plugin}
                    host={configureTarget.host}
                    uiKit={PLUGIN_UI_KIT}
                  />
                </PluginErrorBoundary>
              ) : null}
              {configureTarget.Section && configureTarget.layoutCapabilities.hasLayoutOptions ? (
                <Separator className="my-5" />
              ) : null}
              {configureTarget.layoutCapabilities.hasLayoutOptions ? (
                <PluginLayoutPreferencesSection
                  pluginId={configureTarget.plugin.id}
                  capabilities={configureTarget.layoutCapabilities}
                  preferences={layoutPreferencesById[configureTarget.plugin.id]}
                  shortcutLabel={shortcutLabelForPluginToggle(
                    serverKeybindings,
                    plugins,
                    configureTarget.plugin.id,
                  )}
                  onConfigureShortcut={
                    configureTarget.plugin.enabled &&
                    (configureTarget.layoutCapabilities.availableContainers.includes("mainView") ||
                      configureTarget.layoutCapabilities.availableContainers.includes(
                        "rightDrawer",
                      ) ||
                      Boolean(configureTarget.plugin.manifest?.contributes?.tab))
                      ? () => {
                          setConfigurePluginId(null);
                          void navigate({ to: "/settings/keybindings" });
                        }
                      : undefined
                  }
                  onPreferredContainerChange={(container) =>
                    setPluginPreferredContainer(configureTarget.plugin.id, container)
                  }
                  onSlotVisibilityChange={(slot, visible) =>
                    setPluginSlotVisibility(configureTarget.plugin.id, slot, visible)
                  }
                  onReset={() => resetPluginLayoutPreferences(configureTarget.plugin.id)}
                />
              ) : null}
            </div>
          </DialogPopup>
        ) : null}
      </Dialog>

      <AlertDialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Uninstall <Var>{uninstallTarget?.manifest?.name ?? uninstallTarget?.id ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {uninstallTarget?.source.kind === "local" ? (
                <T>
                  This unregisters the linked plugin and stops its backend process. Your local
                  source folder will not be deleted.
                </T>
              ) : (
                <T>This stops the plugin backend process and deletes the installed plugin files.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="px-6 py-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={uninstallRemoveData}
                onCheckedChange={(checked) => setUninstallRemoveData(Boolean(checked))}
              />
              <span>
                <T>Also remove isolated plugin data directory</T>
              </span>
            </label>
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={() => void handleConfirmUninstall()}>
              <T>Uninstall</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function PluginsSettingsPage() {
  return (
    <SettingsPageContainer>
      <PluginManagementSections />
    </SettingsPageContainer>
  );
}
