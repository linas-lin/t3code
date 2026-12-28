import type { useGT } from "gt-react";

import {
  resolveOrderedTabPlugins,
  resolvePluginAvailableContainers,
  type CtPluginsWorkspacePreferences,
  type PluginRuntimeEntry,
} from "./pluginStore";
import type {
  CtPluginManifest,
  CtPluginPermission,
  CtPluginSlotName,
  PluginRecordView,
  PluginUserLayoutPreferences,
  PluginViewContainer,
  PluginVisibilitySlot,
} from "./pluginTypes";
import { isPluginWorkspaceBlocked } from "./pluginWorkspace";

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

export function permissionLabel(permission: CtPluginPermission): string {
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
  }
}

interface PluginCapabilityBadge {
  readonly id: string;
  readonly label: string;
}

export function resolvePluginCapabilityBadges(
  manifest: CtPluginManifest | null | undefined,
  gt: ReturnType<typeof useGT>,
): ReadonlyArray<PluginCapabilityBadge> {
  if (!manifest) return [];
  const badges: PluginCapabilityBadge[] = [];
  if (manifest.capabilities?.inbox) {
    badges.push({ id: "inbox", label: gt`Inbox provider` });
  }
  if (manifest.capabilities?.ops) {
    badges.push({ id: "ops", label: gt`Ops provider` });
  }
  return badges;
}

export function slotLabel(slot: CtPluginSlotName, gt: ReturnType<typeof useGT>): string {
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

export function resolveManifestSlots(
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

/** Whether opening this plugin's settings shows anything the user can change. */
export function hasPluginSettings(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): boolean {
  if (!plugin.enabled) return false;
  return (
    resolvePluginSlots(plugin, runtime).includes("settings") ||
    plugin.workspaceBinding?.scope === "plugin" ||
    isPluginWorkspaceBlocked(plugin) ||
    resolvePluginLayoutCapabilities(plugin, runtime).hasLayoutOptions
  );
}

export type PluginHealthKind = "error" | "warning" | "loading" | "ok" | "disabled";

export interface PluginHealth {
  readonly kind: PluginHealthKind;
  /** What is wrong, set for `error` and `warning`. */
  readonly message: string | null;
}

export function resolvePluginErrors(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): ReadonlyArray<string> {
  return Array.from(
    new Set(
      [plugin.manifestError, plugin.backend.error, runtime?.error].filter(
        (entry): entry is string => Boolean(entry?.trim()),
      ),
    ),
  );
}

export function resolvePluginHealth(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
  gt: ReturnType<typeof useGT>,
): PluginHealth {
  if (!plugin.enabled) return { kind: "disabled", message: null };
  const errors = resolvePluginErrors(plugin, runtime);
  if (errors.length > 0) return { kind: "error", message: errors[0]! };
  if (runtime?.status === "error") {
    return { kind: "error", message: gt`The plugin UI could not be loaded.` };
  }
  if (plugin.backend.status === "error") {
    return { kind: "error", message: gt`The plugin's background service stopped.` };
  }
  if (isPluginWorkspaceBlocked(plugin)) {
    return { kind: "warning", message: gt`Choose a local folder before using this plugin.` };
  }
  if (plugin.manifest?.ui?.entry && !plugin.uiReady) {
    return { kind: "warning", message: gt`The plugin UI has not been built yet.` };
  }
  if (runtime?.status === "loading" || plugin.backend.status === "starting") {
    return { kind: "loading", message: null };
  }
  return { kind: "ok", message: null };
}

export function pluginNeedsAttention(health: PluginHealth): boolean {
  return health.kind === "error" || health.kind === "warning";
}

/** Plugins with a page first, in tab order; background plugins follow. */
export function orderPluginsForSettings(
  plugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
  workspacePreferences: Pick<CtPluginsWorkspacePreferences, "tabOrder">,
): ReadonlyArray<PluginRecordView> {
  const tabs = resolveOrderedTabPlugins(plugins, runtimeById, workspacePreferences);
  const tabIds = new Set(tabs.map((plugin) => plugin.id));
  return [...tabs, ...plugins.filter((plugin) => !tabIds.has(plugin.id))];
}
