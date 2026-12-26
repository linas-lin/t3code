import { msg } from "gt-react";
import { create } from "zustand";

import { m } from "./pluginI18n";

import {
  detectPluginWorkspace as detectPluginWorkspaceApi,
  inspectPluginSource as inspectPluginSourceApi,
  installPlugin as installPluginApi,
  listPlugins as listPluginsApi,
  reloadPluginRemote as reloadPluginRemoteApi,
  setPluginEnabled as setPluginEnabledApi,
  uninstallPlugin as uninstallPluginApi,
  updatePlugin as updatePluginApi,
} from "./pluginClient";
import {
  createPluginHostSdk,
  listHostProjectDirs,
  syncPluginAvailabilitySnapshot,
} from "./pluginHostBridge";
import { pluginIntercom, type TargetPluginLookup } from "./pluginIntercom";
import {
  activatePluginRecord,
  ensurePluginRuntimeGlobal,
  type ActivatePluginOptions,
  type LoadedPluginInstance,
} from "./pluginRuntime";
import type {
  CtPluginHostSdk,
  CtPluginManifest,
  CtPluginRegistration,
  PluginAvailabilityInfo,
  PluginInspectRequest,
  PluginInspectResult,
  PluginInstallRequest,
  PluginNavigationEvent,
  PluginNotificationSummary,
  PluginNotificationTone,
  PluginOpenAuthBrowserRequest,
  PluginPreferredContainer,
  PluginRecordView,
  PluginTabBadgeStyle,
  PluginTabRuntimeStatus,
  PluginUpdateResponse,
  PluginUserLayoutPreferences,
  PluginViewContainer,
  PluginVisibilitySlot,
  PluginWorkspaceCandidate,
  PluginWorkspaceDetectResponse,
} from "./pluginTypes";

export const PLUGIN_LAYOUT_STORAGE_KEY = "t3code:plugins:layout:v1";
export const PLUGIN_WORKSPACE_PREFS_STORAGE_KEY = "t3code:plugins:workspace:v1";
export const PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH = 400;
export const PLUGIN_RIGHT_DRAWER_MIN_WIDTH = 280;
export const PLUGIN_RIGHT_DRAWER_MAX_WIDTH = 720;

const ALL_PLUGIN_VIEW_CONTAINERS: ReadonlyArray<PluginViewContainer> = [
  "mainView",
  "rightDrawer",
  "modal",
];
const VALID_PLUGIN_VIEW_CONTAINERS = new Set<string>(ALL_PLUGIN_VIEW_CONTAINERS);
const EMPTY_PLUGIN_VIEW_CONTAINERS: ReadonlyArray<PluginViewContainer> = [];

const VALID_PREFERRED_CONTAINERS = new Set<string>(["auto", "mainView", "rightDrawer", "modal"]);
const VALID_VISIBILITY_SLOTS: ReadonlyArray<PluginVisibilitySlot> = [
  "headerAction",
  "sidebarFooter",
  "sidebarUtility",
  "composerAction",
  "rightDrawer",
  "threadPanel",
  "threadBanner",
];

const NOTIFICATION_TONE_PRIORITY: Readonly<Record<PluginNotificationTone, number>> = {
  neutral: 0,
  info: 1,
  warning: 2,
  danger: 3,
};

function isValidNotificationTone(value: unknown): value is PluginNotificationTone {
  return value === "neutral" || value === "info" || value === "warning" || value === "danger";
}

export type CtPluginsLandingMode = "fixed" | "lastActive";

export interface CtPluginsWorkspacePreferences {
  readonly tabOrder: ReadonlyArray<string>;
  readonly hiddenTabIds: ReadonlyArray<string>;
  readonly landingMode: CtPluginsLandingMode;
  readonly defaultPluginId: string | null;
  readonly lastActivePluginId: string | null;
  readonly mutedNotificationIds: ReadonlyArray<string>;
}

const DEFAULT_WORKSPACE_PREFERENCES: CtPluginsWorkspacePreferences = {
  tabOrder: [],
  hiddenTabIds: [],
  landingMode: "fixed",
  defaultPluginId: null,
  lastActivePluginId: null,
  mutedNotificationIds: [],
};

export interface PersistedPluginLayoutState {
  readonly rightDrawerOpen: boolean;
  readonly activeRightDrawerPluginId: string | null;
  readonly rightDrawerWidth: number;
  readonly layoutPreferencesById: Readonly<Record<string, PluginUserLayoutPreferences>>;
}

const DEFAULT_PERSISTED_LAYOUT: PersistedPluginLayoutState = {
  rightDrawerOpen: false,
  activeRightDrawerPluginId: null,
  rightDrawerWidth: PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
  layoutPreferencesById: {},
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampRightDrawerWidth(width: unknown): number {
  if (typeof width !== "number" || !Number.isFinite(width)) {
    return PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH;
  }
  return Math.min(
    PLUGIN_RIGHT_DRAWER_MAX_WIDTH,
    Math.max(PLUGIN_RIGHT_DRAWER_MIN_WIDTH, Math.round(width)),
  );
}

function sanitizeLayoutPreferencesById(
  raw: unknown,
): Readonly<Record<string, PluginUserLayoutPreferences>> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, PluginUserLayoutPreferences> = {};
  for (const [pluginId, rawPref] of Object.entries(raw)) {
    if (!pluginId || !isPlainRecord(rawPref)) continue;
    let preferredContainer: PluginPreferredContainer | undefined;
    if (
      typeof rawPref.preferredContainer === "string" &&
      VALID_PREFERRED_CONTAINERS.has(rawPref.preferredContainer)
    ) {
      preferredContainer = rawPref.preferredContainer as PluginPreferredContainer;
    }
    let visibility: Partial<Record<PluginVisibilitySlot, boolean>> | undefined;
    if (isPlainRecord(rawPref.visibility)) {
      const nextVis: Partial<Record<PluginVisibilitySlot, boolean>> = {};
      let hasAny = false;
      for (const slot of VALID_VISIBILITY_SLOTS) {
        if (typeof rawPref.visibility[slot] === "boolean") {
          nextVis[slot] = rawPref.visibility[slot];
          hasAny = true;
        }
      }
      if (hasAny) {
        visibility = nextVis;
      }
    }
    if (preferredContainer !== undefined || visibility !== undefined) {
      result[pluginId] = {
        ...(preferredContainer !== undefined ? { preferredContainer } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
      };
    }
  }
  return result;
}

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadPersistedPluginLayout(): PersistedPluginLayoutState {
  const storage = getSafeLocalStorage();
  if (!storage) return DEFAULT_PERSISTED_LAYOUT;
  try {
    const raw = storage.getItem(PLUGIN_LAYOUT_STORAGE_KEY);
    if (!raw) return DEFAULT_PERSISTED_LAYOUT;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return DEFAULT_PERSISTED_LAYOUT;
    const rightDrawerOpen =
      typeof parsed.rightDrawerOpen === "boolean" ? parsed.rightDrawerOpen : false;
    const activeRightDrawerPluginId =
      typeof parsed.activeRightDrawerPluginId === "string" &&
      parsed.activeRightDrawerPluginId.trim().length > 0
        ? parsed.activeRightDrawerPluginId
        : null;
    const rightDrawerWidth = clampRightDrawerWidth(parsed.rightDrawerWidth);
    const layoutPreferencesById = sanitizeLayoutPreferencesById(parsed.layoutPreferencesById);
    return {
      rightDrawerOpen: activeRightDrawerPluginId !== null ? rightDrawerOpen : false,
      activeRightDrawerPluginId,
      rightDrawerWidth,
      layoutPreferencesById,
    };
  } catch {
    return DEFAULT_PERSISTED_LAYOUT;
  }
}

function savePersistedPluginLayout(layout: PersistedPluginLayoutState): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(PLUGIN_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Ignore storage quota / privacy mode write errors.
  }
}

function clearPersistedPluginLayout(): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(PLUGIN_LAYOUT_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in privacy mode / SSR.
  }
}

function sanitizeStringIdList(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sanitizeOptionalPluginId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeWorkspacePreferences(raw: unknown): CtPluginsWorkspacePreferences {
  if (!isPlainRecord(raw)) return DEFAULT_WORKSPACE_PREFERENCES;
  const landingMode: CtPluginsLandingMode =
    raw.landingMode === "lastActive" ? "lastActive" : "fixed";
  return {
    tabOrder: sanitizeStringIdList(raw.tabOrder),
    hiddenTabIds: sanitizeStringIdList(raw.hiddenTabIds),
    landingMode,
    defaultPluginId: sanitizeOptionalPluginId(raw.defaultPluginId),
    lastActivePluginId: sanitizeOptionalPluginId(raw.lastActivePluginId),
    mutedNotificationIds: sanitizeStringIdList(raw.mutedNotificationIds),
  };
}

export function loadPersistedWorkspacePreferences(): CtPluginsWorkspacePreferences {
  const storage = getSafeLocalStorage();
  if (!storage) return DEFAULT_WORKSPACE_PREFERENCES;
  try {
    const raw = storage.getItem(PLUGIN_WORKSPACE_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_WORKSPACE_PREFERENCES;
    return sanitizeWorkspacePreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_WORKSPACE_PREFERENCES;
  }
}

function savePersistedWorkspacePreferences(prefs: CtPluginsWorkspacePreferences): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(PLUGIN_WORKSPACE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / privacy mode write errors.
  }
}

function clearPersistedWorkspacePreferences(): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(PLUGIN_WORKSPACE_PREFS_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in privacy mode / SSR.
  }
}

export function normalizePluginNotification(
  summary: PluginNotificationSummary | null | undefined,
): PluginNotificationSummary | null {
  if (!summary || typeof summary !== "object") return null;
  const count =
    typeof summary.count === "number" && Number.isFinite(summary.count)
      ? Math.max(0, Math.floor(summary.count))
      : undefined;
  const dot = typeof summary.dot === "boolean" ? summary.dot : undefined;
  const tone = isValidNotificationTone(summary.tone) ? summary.tone : undefined;
  const trimmedSummary = typeof summary.summary === "string" ? summary.summary.trim() : "";
  const summaryText = trimmedSummary.length > 0 ? trimmedSummary : undefined;
  const includeInTotal =
    typeof summary.includeInTotal === "boolean" ? summary.includeInTotal : undefined;

  if ((count === undefined || count === 0) && dot !== true && summaryText === undefined) {
    return null;
  }

  return {
    ...(count !== undefined && count > 0 ? { count } : {}),
    ...(dot !== undefined ? { dot } : {}),
    ...(tone !== undefined ? { tone } : {}),
    ...(summaryText !== undefined ? { summary: summaryText } : {}),
    ...(includeInTotal !== undefined ? { includeInTotal } : {}),
  };
}

function notificationsEqual(
  a: PluginNotificationSummary | null,
  b: PluginNotificationSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.count === b.count &&
    a.dot === b.dot &&
    a.tone === b.tone &&
    a.summary === b.summary &&
    a.includeInTotal === b.includeInTotal
  );
}

export interface ResolvedPluginTabMeta {
  readonly label: string;
  readonly icon: string | undefined;
  readonly badgeStyle: PluginTabBadgeStyle;
  readonly status: PluginTabRuntimeStatus;
}

export function resolvePluginTabMeta(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): ResolvedPluginTabMeta {
  const label =
    runtime?.registration?.tab?.label?.trim() ||
    plugin.manifest?.contributes?.tab?.label?.trim() ||
    plugin.manifest?.name ||
    plugin.id;
  const icon =
    runtime?.registration?.tab?.icon ??
    plugin.manifest?.contributes?.tab?.icon ??
    runtime?.registration?.rightDrawer?.icon ??
    plugin.manifest?.contributes?.rightDrawer?.icon ??
    plugin.manifest?.icon;
  const badgeStyle: PluginTabBadgeStyle = runtime?.registration?.tab?.badgeStyle ?? "count";
  const hasError =
    Boolean(plugin.manifestError) ||
    runtime?.status === "error" ||
    plugin.backend.status === "error";
  const isLoading = runtime?.status === "loading" || plugin.backend.status === "starting";
  const status: PluginTabRuntimeStatus = hasError
    ? "error"
    : isLoading
      ? "loading"
      : runtime?.status === "loaded"
        ? "ready"
        : "idle";
  return { label, icon, badgeStyle, status };
}

export function isTabEligiblePlugin(
  plugin: PluginRecordView,
  runtime: PluginRuntimeEntry | undefined,
): boolean {
  if (!plugin.enabled) return false;
  if (runtime?.registration?.mainView) return true;
  if (plugin.manifest?.contributes?.tab) return true;
  if (runtime?.status !== "loaded") {
    const slots = plugin.manifest?.contributes?.slots;
    if (slots?.includes("mainView") || slots?.includes("tab")) {
      return true;
    }
  }
  return false;
}

export function resolveOrderedTabPlugins(
  plugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
  workspacePrefs: Pick<CtPluginsWorkspacePreferences, "tabOrder">,
): ReadonlyArray<PluginRecordView> {
  const eligible = plugins.filter((plugin) => isTabEligiblePlugin(plugin, runtimeById[plugin.id]));
  if (eligible.length <= 1) return eligible;

  const orderIndex = new Map<string, number>();
  workspacePrefs.tabOrder.forEach((id, index) => {
    orderIndex.set(id, index);
  });

  return [...eligible].toSorted((a, b) => {
    const aIdx = orderIndex.get(a.id);
    const bIdx = orderIndex.get(b.id);
    if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
    if (aIdx !== undefined) return -1;
    if (bIdx !== undefined) return 1;

    const aDefault = a.manifest?.contributes?.tab?.defaultOrder ?? Number.POSITIVE_INFINITY;
    const bDefault = b.manifest?.contributes?.tab?.defaultOrder ?? Number.POSITIVE_INFINITY;
    if (aDefault !== bDefault) return aDefault - bDefault;

    const aLabel = resolvePluginTabMeta(a, runtimeById[a.id]).label;
    const bLabel = resolvePluginTabMeta(b, runtimeById[b.id]).label;
    const labelDiff = aLabel.localeCompare(bLabel, undefined, { sensitivity: "base" });
    if (labelDiff !== 0) return labelDiff;
    return a.id.localeCompare(b.id);
  });
}

export function resolveDefaultWorkspacePluginId(
  plugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
  workspacePrefs: Pick<
    CtPluginsWorkspacePreferences,
    "tabOrder" | "landingMode" | "defaultPluginId" | "lastActivePluginId"
  > &
    Partial<Pick<CtPluginsWorkspacePreferences, "hiddenTabIds">>,
): string | null {
  const ordered = resolveOrderedTabPlugins(plugins, runtimeById, workspacePrefs);
  if (ordered.length === 0) return null;
  const hiddenSet = new Set(workspacePrefs.hiddenTabIds ?? []);
  const visibleOrdered =
    hiddenSet.size > 0 ? ordered.filter((plugin) => !hiddenSet.has(plugin.id)) : ordered;
  const candidates = visibleOrdered.length > 0 ? visibleOrdered : ordered;
  const availableIds = new Set(candidates.map((plugin) => plugin.id));

  if (workspacePrefs.landingMode === "lastActive") {
    if (
      workspacePrefs.lastActivePluginId !== null &&
      availableIds.has(workspacePrefs.lastActivePluginId)
    ) {
      return workspacePrefs.lastActivePluginId;
    }
    if (
      workspacePrefs.defaultPluginId !== null &&
      availableIds.has(workspacePrefs.defaultPluginId)
    ) {
      return workspacePrefs.defaultPluginId;
    }
    return candidates[0]?.id ?? null;
  }

  if (workspacePrefs.defaultPluginId !== null && availableIds.has(workspacePrefs.defaultPluginId)) {
    return workspacePrefs.defaultPluginId;
  }
  return candidates[0]?.id ?? null;
}

export interface AggregatedPluginNotificationItem {
  readonly pluginId: string;
  readonly label: string;
  readonly count: number;
  readonly dot: boolean;
  readonly tone: PluginNotificationTone;
  readonly summary?: string | undefined;
}

export interface AggregatedPluginsNotification {
  readonly totalCount: number;
  readonly dot: boolean;
  readonly tone: PluginNotificationTone;
  readonly items: ReadonlyArray<AggregatedPluginNotificationItem>;
  readonly hasError: boolean;
  readonly isLoading: boolean;
}

export function aggregatePluginsNotification(
  plugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
  workspacePrefs: Pick<CtPluginsWorkspacePreferences, "tabOrder" | "mutedNotificationIds">,
): AggregatedPluginsNotification {
  const muted = new Set(workspacePrefs.mutedNotificationIds);
  const orderedTabs = resolveOrderedTabPlugins(plugins, runtimeById, workspacePrefs);
  const orderedTabIds = new Set(orderedTabs.map((plugin) => plugin.id));
  const nonTabEnabled = plugins.filter((plugin) => plugin.enabled && !orderedTabIds.has(plugin.id));
  const orderedAllEnabled = [...orderedTabs, ...nonTabEnabled];

  let totalCount = 0;
  let hasDot = false;
  let highestTone: PluginNotificationTone = "neutral";
  let hasError = false;
  let isLoading = false;
  const items: AggregatedPluginNotificationItem[] = [];

  for (const plugin of orderedAllEnabled) {
    const runtime = runtimeById[plugin.id];
    const meta = resolvePluginTabMeta(plugin, runtime);
    if (meta.status === "error") hasError = true;
    if (meta.status === "loading") isLoading = true;

    if (muted.has(plugin.id)) continue;
    const notification = runtime?.notification;
    if (!notification || notification.includeInTotal === false) continue;

    const count = Math.max(0, Math.floor(notification.count ?? 0));
    const itemDot = notification.dot === true;
    const summary = notification.summary?.trim() || undefined;
    if (count === 0 && !itemDot && !summary) continue;

    const itemTone: PluginNotificationTone = notification.tone ?? "neutral";
    totalCount += count;
    if (itemDot) hasDot = true;
    if (NOTIFICATION_TONE_PRIORITY[itemTone] > NOTIFICATION_TONE_PRIORITY[highestTone]) {
      highestTone = itemTone;
    }

    items.push({
      pluginId: plugin.id,
      label: meta.label,
      count,
      dot: itemDot,
      tone: itemTone,
      ...(summary ? { summary } : {}),
    });
  }

  return {
    totalCount,
    dot: hasDot,
    tone: highestTone,
    items,
    hasError,
    isLoading,
  };
}

export function resolvePluginSlotVisibility(
  prefs: PluginUserLayoutPreferences | undefined,
  slot: PluginVisibilitySlot,
): boolean {
  return prefs?.visibility?.[slot] ?? true;
}

function isPluginViewContainer(value: unknown): value is PluginViewContainer {
  return typeof value === "string" && VALID_PLUGIN_VIEW_CONTAINERS.has(value);
}

export function resolvePluginAvailableContainers(
  registration: CtPluginRegistration | null | undefined,
  manifest?: CtPluginManifest | null | undefined,
): ReadonlyArray<PluginViewContainer> {
  if (!registration?.mainView && !registration?.rightDrawer) {
    return EMPTY_PLUGIN_VIEW_CONTAINERS;
  }
  const supported = new Set<PluginViewContainer>();
  if (registration.mainView) {
    supported.add("mainView");
  }
  if (registration.rightDrawer) {
    supported.add("rightDrawer");
  }
  if (Array.isArray(registration.supportedContainers)) {
    for (const container of registration.supportedContainers) {
      if (isPluginViewContainer(container)) {
        supported.add(container);
      }
    }
  }
  if (Array.isArray(manifest?.contributes?.supportedContainers)) {
    for (const container of manifest.contributes.supportedContainers) {
      if (isPluginViewContainer(container)) {
        supported.add(container);
      }
    }
  }
  return ALL_PLUGIN_VIEW_CONTAINERS.filter((container) => supported.has(container));
}

export function resolveEffectivePluginContainer(
  registration: CtPluginRegistration | null | undefined,
  prefs: PluginUserLayoutPreferences | undefined,
  manifest?: CtPluginManifest | null | undefined,
): PluginViewContainer | null {
  const available = resolvePluginAvailableContainers(registration, manifest);
  if (available.length === 0) return null;
  const preferred = prefs?.preferredContainer;
  if (preferred && preferred !== "auto" && available.includes(preferred)) {
    return preferred;
  }
  if (registration?.mainView) {
    return "mainView";
  }
  if (registration?.rightDrawer) {
    return "rightDrawer";
  }
  return available[0] ?? null;
}

export type PluginLoadStatus = "idle" | "loading" | "loaded" | "error";

export interface PluginRuntimeEntry {
  readonly status: PluginLoadStatus;
  readonly error: string | null;
  readonly loadedNonce: number | null;
  readonly registration: CtPluginRegistration | null;
  readonly host: CtPluginHostSdk | null;
  readonly notification: PluginNotificationSummary | null;
  readonly lastLoadedAt: string | null;
}

export interface PluginNavigationRecord {
  readonly subpath?: string | undefined;
  readonly search: Record<string, string>;
  readonly nonce: number;
}

export type PluginWorkspaceSettingsSectionKind = "general" | "manage" | "plugin";

export interface PluginWorkspaceSettingsTarget {
  readonly section?: PluginWorkspaceSettingsSectionKind | undefined;
  readonly pluginId?: string | undefined;
  readonly search?: Readonly<Record<string, string>> | undefined;
  readonly nonce: number;
}

export interface OpenWorkspaceSettingsInput {
  readonly section?: PluginWorkspaceSettingsSectionKind | undefined;
  readonly pluginId?: string | undefined;
  readonly search?: Readonly<Record<string, string>> | undefined;
}

function sanitizeWorkspaceSettingsTargetInput(raw: unknown): OpenWorkspaceSettingsInput | null {
  if (!isPlainRecord(raw)) return null;
  const section: PluginWorkspaceSettingsSectionKind | undefined =
    raw.section === "general" || raw.section === "manage" || raw.section === "plugin"
      ? raw.section
      : undefined;
  const pluginId =
    typeof raw.pluginId === "string" && raw.pluginId.trim().length > 0
      ? raw.pluginId.trim()
      : undefined;
  let search: Record<string, string> | undefined;
  if (isPlainRecord(raw.search)) {
    const entries: Record<string, string> = {};
    let hasEntries = false;
    for (const [key, value] of Object.entries(raw.search)) {
      if (typeof value === "string") {
        entries[key] = value;
        hasEntries = true;
      }
    }
    if (hasEntries) {
      search = entries;
    }
  }
  if (section === undefined && pluginId === undefined && search === undefined) {
    return null;
  }
  return {
    ...(section !== undefined ? { section } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(search !== undefined ? { search } : {}),
  };
}

export interface PluginStoreDeps {
  readonly listPlugins: typeof listPluginsApi;
  readonly inspectPluginSource: typeof inspectPluginSourceApi;
  readonly installPlugin: typeof installPluginApi;
  readonly setPluginEnabled: typeof setPluginEnabledApi;
  readonly updatePlugin: typeof updatePluginApi;
  readonly reloadPluginRemote: typeof reloadPluginRemoteApi;
  readonly uninstallPlugin: typeof uninstallPluginApi;
  readonly detectPluginWorkspace: typeof detectPluginWorkspaceApi;
  readonly activatePluginRecord: (options: ActivatePluginOptions) => Promise<LoadedPluginInstance>;
}

const DEFAULT_DEPS: PluginStoreDeps = {
  listPlugins: listPluginsApi,
  inspectPluginSource: inspectPluginSourceApi,
  installPlugin: installPluginApi,
  setPluginEnabled: setPluginEnabledApi,
  updatePlugin: updatePluginApi,
  reloadPluginRemote: reloadPluginRemoteApi,
  uninstallPlugin: uninstallPluginApi,
  detectPluginWorkspace: detectPluginWorkspaceApi,
  activatePluginRecord,
};

let storeDeps: PluginStoreDeps = DEFAULT_DEPS;

export function __setPluginStoreDepsForTests(overrides: Partial<PluginStoreDeps> | null): void {
  storeDeps = overrides ? { ...DEFAULT_DEPS, ...overrides } : DEFAULT_DEPS;
}

const activeInstances = new Map<string, LoadedPluginInstance>();
const autoDetectedWorkspaceScopes = new Set<string>();
const inFlightLoads = new Map<string, Promise<void>>();
const loadGenerationById = new Map<string, number>();
const navigateListenersById = new Map<string, Set<(nav: PluginNavigationEvent) => void>>();
const pendingNavigationById = new Map<string, PluginNavigationEvent>();
let navSequence = 0;
let settingsTargetSequence = 0;

function nextLoadGeneration(pluginId: string): number {
  const next = (loadGenerationById.get(pluginId) ?? 0) + 1;
  loadGenerationById.set(pluginId, next);
  return next;
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return String(error);
}

function upsertPluginRecord(
  list: ReadonlyArray<PluginRecordView>,
  next: PluginRecordView,
): ReadonlyArray<PluginRecordView> {
  const index = list.findIndex((item) => item.id === next.id);
  if (index === -1) return [...list, next];
  const copy = [...list];
  copy[index] = next;
  return copy;
}

function shouldActivateRecord(record: PluginRecordView): boolean {
  if (!record.enabled) return false;
  if (!record.manifest || record.manifestError) return false;
  return true;
}

export interface ReloadPluginsResult {
  readonly attempted: ReadonlyArray<string>;
  readonly succeeded: ReadonlyArray<PluginRecordView>;
  readonly failed: ReadonlyArray<{ readonly pluginId: string; readonly error: string }>;
}

export interface PluginAuthBrowserSession extends PluginOpenAuthBrowserRequest {
  readonly id: string;
  readonly pluginId: string;
}

export interface PluginStoreState {
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly initialized: boolean;
  readonly loadingList: boolean;
  readonly listError: string | null;
  readonly reloadingPluginIds: ReadonlyArray<string>;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly navigationById: Readonly<Record<string, PluginNavigationRecord>>;
  readonly modalPluginId: string | null;
  readonly authBrowserSession: PluginAuthBrowserSession | null;
  readonly rightDrawerOpen: boolean;
  readonly activeRightDrawerPluginId: string | null;
  readonly rightDrawerWidth: number;
  readonly layoutPreferencesById: Readonly<Record<string, PluginUserLayoutPreferences>>;
  readonly workspacePreferences: CtPluginsWorkspacePreferences;
  readonly workspaceSettingsOpen: boolean;
  readonly workspaceSettingsTarget: PluginWorkspaceSettingsTarget | null;
  /** Latest detection candidates per workspace binding scope. */
  readonly workspaceCandidatesByScope: Readonly<
    Record<string, ReadonlyArray<PluginWorkspaceCandidate>>
  >;
  readonly refreshPlugins: () => Promise<ReadonlyArray<PluginRecordView>>;
  readonly syncLoadedPlugins: (
    records?: ReadonlyArray<PluginRecordView>,
    options?: { readonly forceReloadIds?: ReadonlySet<string> },
  ) => Promise<void>;
  readonly reloadPlugin: (pluginId: string) => Promise<void>;
  readonly reloadPlugins: (pluginIds?: ReadonlyArray<string>) => Promise<ReloadPluginsResult>;
  /** A binding is shared across a collection, so every record is refreshed and affected UIs reload. */
  readonly refreshAfterWorkspaceChange: (pluginIds: ReadonlyArray<string>) => Promise<void>;
  readonly detectWorkspace: (pluginId: string) => Promise<PluginWorkspaceDetectResponse>;
  readonly enablePlugin: (pluginId: string, enabled: boolean) => Promise<PluginRecordView>;
  readonly inspectPluginSource: (request: PluginInspectRequest) => Promise<PluginInspectResult>;
  readonly installPlugin: (request: PluginInstallRequest) => Promise<PluginRecordView>;
  readonly installPlugins: (
    request: PluginInstallRequest,
  ) => Promise<ReadonlyArray<PluginRecordView>>;
  readonly updatePlugin: (
    pluginId: string,
    options?: { readonly runBuild?: boolean },
  ) => Promise<PluginUpdateResponse>;
  readonly uninstallPlugin: (
    pluginId: string,
    options?: { readonly removeData?: boolean },
  ) => Promise<void>;
  readonly setPluginNotification: (
    pluginId: string,
    summary: PluginNotificationSummary | null,
  ) => void;
  readonly openWorkspaceSettings: (target?: OpenWorkspaceSettingsInput) => void;
  readonly closeWorkspaceSettings: () => void;
  readonly toggleWorkspaceSettings: () => void;
  readonly setTabOrder: (tabOrder: ReadonlyArray<string>) => void;
  readonly moveTabPlugin: (pluginId: string, direction: "up" | "down") => void;
  readonly setTabHidden: (pluginId: string, hidden: boolean) => void;
  readonly setLandingMode: (mode: CtPluginsLandingMode) => void;
  readonly setDefaultPluginId: (pluginId: string | null) => void;
  readonly setLastActivePluginId: (pluginId: string | null) => void;
  readonly setPluginNotificationMuted: (pluginId: string, muted: boolean) => void;
  readonly resetWorkspacePreferences: () => void;
  readonly openPluginModal: (
    pluginId: string,
    nav?: { readonly subpath?: string | undefined; readonly search?: Record<string, string> },
  ) => void;
  readonly closePluginModal: () => void;
  readonly openAuthBrowser: (session: PluginAuthBrowserSession) => void;
  readonly closeAuthBrowser: (
    target?: string | { readonly sessionId?: string; readonly pluginId?: string },
  ) => void;
  readonly openRightDrawer: (
    pluginId: string,
    nav?: { readonly subpath?: string | undefined; readonly search?: Record<string, string> },
  ) => void;
  readonly closeRightDrawer: () => void;
  readonly toggleRightDrawer: (
    pluginId?: string,
    nav?: { readonly subpath?: string | undefined; readonly search?: Record<string, string> },
  ) => void;
  readonly setActiveRightDrawerPlugin: (pluginId: string | null) => void;
  readonly setRightDrawerWidth: (width: number, options?: { readonly persist?: boolean }) => void;
  readonly setPluginPreferredContainer: (
    pluginId: string,
    container: PluginPreferredContainer,
  ) => void;
  readonly setPluginSlotVisibility: (
    pluginId: string,
    slot: PluginVisibilitySlot,
    visible: boolean,
  ) => void;
  readonly resetPluginLayoutPreferences: (pluginId: string) => void;
  readonly dispatchPluginNavigation: (pluginId: string, nav: PluginNavigationEvent) => void;
  readonly subscribePluginNavigation: (
    pluginId: string,
    handler: (nav: PluginNavigationEvent) => void,
  ) => () => void;
  readonly resetForTests: () => Promise<void>;
}

function isPluginLoadedAndEnabled(
  state: Pick<PluginStoreState, "plugins" | "runtimeById">,
  pluginId: string,
): boolean {
  const plugin = state.plugins.find((item) => item.id === pluginId);
  if (!plugin?.enabled) return false;
  const runtime = state.runtimeById[pluginId];
  return runtime?.status === "loaded" && Boolean(runtime.host);
}

function canPluginOpenInRightDrawer(
  state: Pick<PluginStoreState, "plugins" | "runtimeById" | "layoutPreferencesById">,
  pluginId: string,
): boolean {
  const plugin = state.plugins.find((item) => item.id === pluginId);
  if (!plugin?.enabled) return false;
  const runtime = state.runtimeById[pluginId];
  if (runtime?.status !== "loaded" || !runtime.host) return false;
  if (!resolvePluginSlotVisibility(state.layoutPreferencesById[pluginId], "rightDrawer")) {
    return false;
  }
  return resolvePluginAvailableContainers(runtime.registration, plugin.manifest).includes(
    "rightDrawer",
  );
}

function isPluginRightDrawerDefaultEligible(
  state: Pick<PluginStoreState, "plugins" | "runtimeById" | "layoutPreferencesById">,
  pluginId: string,
): boolean {
  if (!canPluginOpenInRightDrawer(state, pluginId)) return false;
  const runtime = state.runtimeById[pluginId];
  const prefs = state.layoutPreferencesById[pluginId];
  return Boolean(runtime?.registration?.rightDrawer) || prefs?.preferredContainer === "rightDrawer";
}

function findFirstEligibleRightDrawerPluginId(
  state: Pick<PluginStoreState, "plugins" | "runtimeById" | "layoutPreferencesById">,
  excludePluginId?: string,
): string | null {
  for (const plugin of state.plugins) {
    if (excludePluginId && plugin.id === excludePluginId) continue;
    if (isPluginRightDrawerDefaultEligible(state, plugin.id)) {
      return plugin.id;
    }
  }
  return null;
}

function resolvePluginPreferredRightDrawerWidth(
  state: Pick<PluginStoreState, "plugins" | "runtimeById">,
  pluginId: string,
): number | null {
  const runtime = state.runtimeById[pluginId];
  const plugin = state.plugins.find((item) => item.id === pluginId);
  const candidate =
    runtime?.registration?.rightDrawer?.defaultWidth ??
    plugin?.manifest?.contributes?.rightDrawer?.defaultWidth;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) return null;
  return clampRightDrawerWidth(candidate);
}

function pickLayoutSnapshot(
  state: Pick<
    PluginStoreState,
    "rightDrawerOpen" | "activeRightDrawerPluginId" | "rightDrawerWidth" | "layoutPreferencesById"
  >,
): PersistedPluginLayoutState {
  return {
    rightDrawerOpen: state.rightDrawerOpen,
    activeRightDrawerPluginId: state.activeRightDrawerPluginId,
    rightDrawerWidth: state.rightDrawerWidth,
    layoutPreferencesById: state.layoutPreferencesById,
  };
}

function computeReconciledContainerPatch(
  state: Pick<
    PluginStoreState,
    | "plugins"
    | "runtimeById"
    | "layoutPreferencesById"
    | "modalPluginId"
    | "authBrowserSession"
    | "rightDrawerOpen"
    | "activeRightDrawerPluginId"
  >,
): {
  readonly modalPluginId: string | null;
  readonly authBrowserSession: PluginAuthBrowserSession | null;
  readonly rightDrawerOpen: boolean;
  readonly activeRightDrawerPluginId: string | null;
  readonly layoutChanged: boolean;
  readonly modalChanged: boolean;
  readonly authBrowserChanged: boolean;
} {
  const nextModalPluginId =
    state.modalPluginId !== null && isPluginLoadedAndEnabled(state, state.modalPluginId)
      ? state.modalPluginId
      : null;
  const nextAuthBrowserSession =
    state.authBrowserSession !== null &&
    isPluginLoadedAndEnabled(state, state.authBrowserSession.pluginId)
      ? state.authBrowserSession
      : null;

  let nextActiveRightDrawerPluginId = state.activeRightDrawerPluginId;
  let nextRightDrawerOpen = state.rightDrawerOpen;

  if (
    nextActiveRightDrawerPluginId !== null &&
    !canPluginOpenInRightDrawer(state, nextActiveRightDrawerPluginId)
  ) {
    const fallbackId = findFirstEligibleRightDrawerPluginId(state, nextActiveRightDrawerPluginId);
    if (fallbackId !== null) {
      nextActiveRightDrawerPluginId = fallbackId;
    } else {
      nextActiveRightDrawerPluginId = null;
      nextRightDrawerOpen = false;
    }
  }

  return {
    modalPluginId: nextModalPluginId,
    authBrowserSession: nextAuthBrowserSession,
    rightDrawerOpen: nextRightDrawerOpen,
    activeRightDrawerPluginId: nextActiveRightDrawerPluginId,
    modalChanged: nextModalPluginId !== state.modalPluginId,
    authBrowserChanged: nextAuthBrowserSession !== state.authBrowserSession,
    layoutChanged:
      nextActiveRightDrawerPluginId !== state.activeRightDrawerPluginId ||
      nextRightDrawerOpen !== state.rightDrawerOpen,
  };
}

function buildPluginAvailabilitySnapshot(
  plugins: ReadonlyArray<PluginRecordView>,
  runtimeById: Readonly<Record<string, PluginRuntimeEntry>>,
): ReadonlyArray<PluginAvailabilityInfo> {
  const result: PluginAvailabilityInfo[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const runtime = runtimeById[plugin.id];
    if (runtime?.status !== "loaded" || !runtime.host) continue;
    const containers = resolvePluginAvailableContainers(runtime.registration, plugin.manifest);
    result.push({
      id: plugin.id,
      name: plugin.manifest?.name ?? plugin.id,
      version: plugin.manifest?.version ?? "0.0.0",
      hasMainView: containers.includes("mainView"),
      services: pluginIntercom.getServiceNames(plugin.id),
    });
  }
  return result;
}

function resolveStoreTargetPlugin(
  state: Pick<PluginStoreState, "plugins" | "runtimeById">,
  pluginId: string,
): TargetPluginLookup {
  const plugin = state.plugins.find((item) => item.id === pluginId);
  if (!plugin?.enabled) {
    return { state: "not_installed" };
  }
  const runtime = state.runtimeById[pluginId];
  if (runtime?.status === "loaded" && runtime.host) {
    return { state: "loaded" };
  }
  const inFlight = inFlightLoads.get(pluginId);
  if (inFlight || runtime?.status === "loading") {
    return {
      state: "loading",
      waitForLoad: async () => {
        const current = inFlightLoads.get(pluginId);
        if (current) {
          await current;
        }
      },
    };
  }
  if (runtime?.status === "error") {
    return {
      state: "error",
      error: runtime.error ?? plugin.manifestError ?? m(msg("Plugin failed to load.")),
    };
  }
  return { state: "not_installed" };
}

async function deactivateLocalPlugin(pluginId: string): Promise<void> {
  nextLoadGeneration(pluginId);
  pluginIntercom.unregisterPlugin(pluginId);
  const existing = activeInstances.get(pluginId);
  if (existing) {
    activeInstances.delete(pluginId);
    await existing.deactivate();
  }
}

export const usePluginStore = create<PluginStoreState>((set, get) => {
  const initialLayout = loadPersistedPluginLayout();
  const initialWorkspacePreferences = loadPersistedWorkspacePreferences();

  const persistCurrentLayout = () => {
    savePersistedPluginLayout(pickLayoutSnapshot(get()));
  };

  const updateWorkspacePreferences = (
    updater: (current: CtPluginsWorkspacePreferences) => CtPluginsWorkspacePreferences,
  ) => {
    let changed = false;
    set((state) => {
      const next = updater(state.workspacePreferences);
      if (next === state.workspacePreferences) return state;
      changed = true;
      return { workspacePreferences: next };
    });
    if (changed) {
      savePersistedWorkspacePreferences(get().workspacePreferences);
    }
  };

  const reconcileActiveContainers = () => {
    let layoutChanged = false;
    set((state) => {
      const reconciled = computeReconciledContainerPatch(state);
      if (!reconciled.modalChanged && !reconciled.authBrowserChanged && !reconciled.layoutChanged) {
        return state;
      }
      layoutChanged = reconciled.layoutChanged;
      return {
        modalPluginId: reconciled.modalPluginId,
        authBrowserSession: reconciled.authBrowserSession,
        activeRightDrawerPluginId: reconciled.activeRightDrawerPluginId,
        rightDrawerOpen: reconciled.rightDrawerOpen,
      };
    });
    if (layoutChanged) {
      persistCurrentLayout();
    }
  };

  const syncAvailability = () => {
    const state = get();
    syncPluginAvailabilitySnapshot(
      buildPluginAvailabilitySnapshot(state.plugins, state.runtimeById),
    );
  };

  const setRuntimeEntry = (pluginId: string, entry: PluginRuntimeEntry) => {
    set((state) => ({
      runtimeById: {
        ...state.runtimeById,
        [pluginId]: entry,
      },
    }));
    syncAvailability();
  };

  const removeRuntimeEntry = (pluginId: string) => {
    let layoutChanged = false;
    set((state) => {
      const nextRuntime = { ...state.runtimeById };
      const hadRuntime = pluginId in nextRuntime;
      delete nextRuntime[pluginId];

      const reconciled = computeReconciledContainerPatch({
        plugins: state.plugins,
        runtimeById: nextRuntime,
        layoutPreferencesById: state.layoutPreferencesById,
        modalPluginId: state.modalPluginId === pluginId ? null : state.modalPluginId,
        authBrowserSession:
          state.authBrowserSession?.pluginId === pluginId ? null : state.authBrowserSession,
        rightDrawerOpen: state.rightDrawerOpen,
        activeRightDrawerPluginId: state.activeRightDrawerPluginId,
      });
      const modalChanged =
        state.modalPluginId === pluginId || reconciled.modalPluginId !== state.modalPluginId;
      const authBrowserChanged =
        state.authBrowserSession?.pluginId === pluginId ||
        reconciled.authBrowserSession !== state.authBrowserSession;
      layoutChanged = reconciled.layoutChanged;

      if (!hadRuntime && !modalChanged && !authBrowserChanged && !layoutChanged) return state;
      return {
        runtimeById: nextRuntime,
        ...(modalChanged ? { modalPluginId: reconciled.modalPluginId } : {}),
        ...(authBrowserChanged ? { authBrowserSession: reconciled.authBrowserSession } : {}),
        ...(layoutChanged
          ? {
              activeRightDrawerPluginId: reconciled.activeRightDrawerPluginId,
              rightDrawerOpen: reconciled.rightDrawerOpen,
            }
          : {}),
      };
    });
    if (layoutChanged) {
      persistCurrentLayout();
    }
    syncAvailability();
  };

  const loadSinglePlugin = async (record: PluginRecordView, forceReload = false): Promise<void> => {
    const existingRuntime = get().runtimeById[record.id];
    const existingInstance = activeInstances.get(record.id);

    if (
      !forceReload &&
      existingInstance &&
      existingRuntime?.status === "loaded" &&
      existingRuntime.loadedNonce === record.reloadNonce
    ) {
      return;
    }

    const inFlight = inFlightLoads.get(record.id);
    if (inFlight && !forceReload) {
      await inFlight;
      return;
    }

    const generation = nextLoadGeneration(record.id);

    const task = (async () => {
      if (existingInstance) {
        activeInstances.delete(record.id);
        pluginIntercom.unregisterPlugin(record.id);
        await existingInstance.deactivate();
      }

      if (loadGenerationById.get(record.id) !== generation) return;

      ensurePluginRuntimeGlobal();
      setRuntimeEntry(record.id, {
        status: "loading",
        error: null,
        loadedNonce: record.reloadNonce,
        registration: null,
        host: null,
        notification: null,
        lastLoadedAt: existingRuntime?.lastLoadedAt ?? null,
      });

      const { host, dispose } = createPluginHostSdk(record.id, {
        setNotification: (summary) => {
          if (loadGenerationById.get(record.id) !== generation) return;
          get().setPluginNotification(record.id, summary);
        },
        subscribeNavigate: (handler) => get().subscribePluginNavigation(record.id, handler),
        resolveTargetPlugin: (targetId) => resolveStoreTargetPlugin(get(), targetId),
      });

      try {
        const instance = await storeDeps.activatePluginRecord({
          record,
          host,
          onCleanup: dispose,
        });

        if (loadGenerationById.get(record.id) !== generation) {
          await instance.deactivate();
          return;
        }

        pluginIntercom.registerServices(record.id, instance.registration.services);
        activeInstances.set(record.id, instance);
        const currentNotification = get().runtimeById[record.id]?.notification ?? null;
        setRuntimeEntry(record.id, {
          status: "loaded",
          error: null,
          loadedNonce: record.reloadNonce,
          registration: instance.registration,
          host: instance.host,
          notification: currentNotification,
          lastLoadedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (loadGenerationById.get(record.id) !== generation) return;
        pluginIntercom.unregisterPlugin(record.id);
        setRuntimeEntry(record.id, {
          status: "error",
          error: errorToMessage(error),
          loadedNonce: record.reloadNonce,
          registration: null,
          host: null,
          notification: null,
          lastLoadedAt: existingRuntime?.lastLoadedAt ?? null,
        });
      }
    })();

    inFlightLoads.set(record.id, task);
    try {
      await task;
    } finally {
      if (inFlightLoads.get(record.id) === task) {
        inFlightLoads.delete(record.id);
      }
    }
  };

  // The server already detects on install and boot; this one-shot retry adds this client's open projects.
  const autoDetectUnboundWorkspaces = (records: ReadonlyArray<PluginRecordView>): void => {
    for (const record of records) {
      const binding = record.workspaceBinding;
      if (!record.enabled || !binding || binding.status === "bound") continue;
      if (autoDetectedWorkspaceScopes.has(binding.scopeKey)) continue;
      autoDetectedWorkspaceScopes.add(binding.scopeKey);
      void get()
        .detectWorkspace(record.id)
        .catch(() => undefined);
    }
  };

  return {
    plugins: [],
    initialized: false,
    loadingList: false,
    listError: null,
    reloadingPluginIds: [],
    runtimeById: {},
    navigationById: {},
    modalPluginId: null,
    authBrowserSession: null,
    rightDrawerOpen: initialLayout.rightDrawerOpen,
    activeRightDrawerPluginId: initialLayout.activeRightDrawerPluginId,
    rightDrawerWidth: initialLayout.rightDrawerWidth,
    layoutPreferencesById: initialLayout.layoutPreferencesById,
    workspacePreferences: initialWorkspacePreferences,
    workspaceSettingsOpen: false,
    workspaceSettingsTarget: null,
    workspaceCandidatesByScope: {},

    refreshPlugins: async () => {
      set({ loadingList: true, listError: null });
      try {
        const response = await storeDeps.listPlugins();
        const plugins = response.plugins;
        set({
          plugins,
          initialized: true,
          loadingList: false,
          listError: null,
        });
        await get().syncLoadedPlugins(plugins);
        autoDetectUnboundWorkspaces(plugins);
        return plugins;
      } catch (error) {
        set({
          initialized: true,
          loadingList: false,
          listError: errorToMessage(error),
        });
        return get().plugins;
      }
    },

    syncLoadedPlugins: async (records, options) => {
      const targetRecords = records ?? get().plugins;
      const byId = new Map(targetRecords.map((record) => [record.id, record] as const));
      const forceReloadIds = options?.forceReloadIds;

      const unloadPromises: Promise<void>[] = [];
      for (const loadedId of Array.from(activeInstances.keys())) {
        const record = byId.get(loadedId);
        if (!record || !shouldActivateRecord(record)) {
          unloadPromises.push(
            deactivateLocalPlugin(loadedId).then(() => {
              if (!record) {
                removeRuntimeEntry(loadedId);
              } else {
                setRuntimeEntry(loadedId, {
                  status: record.manifestError ? "error" : "idle",
                  error: record.manifestError,
                  loadedNonce: null,
                  registration: null,
                  host: null,
                  notification: null,
                  lastLoadedAt: null,
                });
              }
            }),
          );
        }
      }

      // Prune runtime entries for plugins that no longer exist in the registry.
      const existingRuntimeIds = Object.keys(get().runtimeById);
      for (const id of existingRuntimeIds) {
        if (!byId.has(id) && !activeInstances.has(id)) {
          removeRuntimeEntry(id);
        }
      }

      if (unloadPromises.length > 0) {
        await Promise.allSettled(unloadPromises);
      }

      const loadPromises: Promise<void>[] = [];
      for (const record of targetRecords) {
        if (!record.enabled) {
          const current = get().runtimeById[record.id];
          if (current && current.status !== "idle") {
            setRuntimeEntry(record.id, {
              status: "idle",
              error: null,
              loadedNonce: null,
              registration: null,
              host: null,
              notification: null,
              lastLoadedAt: current.lastLoadedAt,
            });
          }
          continue;
        }

        if (!record.manifest || record.manifestError) {
          setRuntimeEntry(record.id, {
            status: "error",
            error: record.manifestError || m(msg("Plugin manifest is invalid.")),
            loadedNonce: record.reloadNonce,
            registration: null,
            host: null,
            notification: null,
            lastLoadedAt: get().runtimeById[record.id]?.lastLoadedAt ?? null,
          });
          continue;
        }

        const forceReload = forceReloadIds?.has(record.id) === true;
        loadPromises.push(loadSinglePlugin(record, forceReload));
      }

      if (loadPromises.length > 0) {
        await Promise.allSettled(loadPromises);
      }

      reconcileActiveContainers();
    },

    reloadPlugin: async (pluginId) => {
      const alreadyReloading = get().reloadingPluginIds.includes(pluginId);
      if (!alreadyReloading) {
        set((state) =>
          state.reloadingPluginIds.includes(pluginId)
            ? state
            : { reloadingPluginIds: [...state.reloadingPluginIds, pluginId] },
        );
      }
      try {
        const response = await storeDeps.reloadPluginRemote(pluginId);
        const nextPlugins = upsertPluginRecord(get().plugins, response.plugin);
        set({ plugins: nextPlugins });
        if (response.plugin.enabled) {
          await get().syncLoadedPlugins(nextPlugins, {
            forceReloadIds: new Set([pluginId]),
          });
        } else {
          await deactivateLocalPlugin(pluginId);
          await get().syncLoadedPlugins(nextPlugins);
        }
      } finally {
        if (!alreadyReloading) {
          set((state) => ({
            reloadingPluginIds: state.reloadingPluginIds.filter((id) => id !== pluginId),
          }));
        }
      }
    },

    reloadPlugins: async (pluginIds) => {
      const rawIds =
        pluginIds !== undefined
          ? pluginIds
          : get()
              .plugins.filter((plugin) => plugin.enabled)
              .map((plugin) => plugin.id);

      const inFlightSet = new Set(get().reloadingPluginIds);
      const seen = new Set<string>();
      const targetIds: string[] = [];
      for (const rawId of rawIds) {
        const id = rawId.trim();
        if (!id || seen.has(id) || inFlightSet.has(id)) continue;
        seen.add(id);
        targetIds.push(id);
      }

      if (targetIds.length === 0) {
        return { attempted: [], succeeded: [], failed: [] };
      }

      const targetSet = new Set(targetIds);
      set((state) => ({
        reloadingPluginIds: [...state.reloadingPluginIds, ...targetIds],
      }));

      try {
        const settled = await Promise.allSettled(
          targetIds.map(async (id) => {
            const response = await storeDeps.reloadPluginRemote(id);
            return response.plugin;
          }),
        );

        const succeeded: PluginRecordView[] = [];
        const failed: Array<{ readonly pluginId: string; readonly error: string }> = [];

        for (let idx = 0; idx < settled.length; idx += 1) {
          const outcome = settled[idx];
          const pluginId = targetIds[idx];
          if (!outcome || !pluginId) continue;
          if (outcome.status === "fulfilled") {
            succeeded.push(outcome.value);
          } else {
            failed.push({
              pluginId,
              error: errorToMessage(outcome.reason),
            });
          }
        }

        if (succeeded.length > 0) {
          let nextPlugins = get().plugins;
          const disabledSucceededIds: string[] = [];
          const forceReloadIds = new Set<string>();
          for (const plugin of succeeded) {
            nextPlugins = upsertPluginRecord(nextPlugins, plugin);
            if (plugin.enabled) {
              forceReloadIds.add(plugin.id);
            } else {
              disabledSucceededIds.push(plugin.id);
            }
          }
          set({ plugins: nextPlugins });

          if (disabledSucceededIds.length > 0) {
            await Promise.allSettled(disabledSucceededIds.map((id) => deactivateLocalPlugin(id)));
          }

          await get().syncLoadedPlugins(
            nextPlugins,
            forceReloadIds.size > 0 ? { forceReloadIds } : undefined,
          );
        }

        return {
          attempted: targetIds,
          succeeded,
          failed,
        };
      } finally {
        set((state) => ({
          reloadingPluginIds: state.reloadingPluginIds.filter((id) => !targetSet.has(id)),
        }));
      }
    },

    refreshAfterWorkspaceChange: async (pluginIds) => {
      const response = await storeDeps.listPlugins();
      set({ plugins: response.plugins, initialized: true, listError: null });
      await get().syncLoadedPlugins(response.plugins, { forceReloadIds: new Set(pluginIds) });
    },

    detectWorkspace: async (pluginId) => {
      const response = await storeDeps.detectPluginWorkspace(pluginId, {
        projectDirs: listHostProjectDirs(),
      });
      const binding = response.plugin.workspaceBinding;
      if (binding) {
        set((state) => ({
          workspaceCandidatesByScope: {
            ...state.workspaceCandidatesByScope,
            [binding.scopeKey]: response.candidates,
          },
        }));
        if (response.autoBound) {
          await get().refreshAfterWorkspaceChange(binding.affectedPluginIds);
        }
      }
      return response;
    },

    enablePlugin: async (pluginId, enabled) => {
      const response = await storeDeps.setPluginEnabled(pluginId, enabled);
      const nextPlugins = upsertPluginRecord(get().plugins, response.plugin);
      set({ plugins: nextPlugins });
      if (!enabled) {
        await deactivateLocalPlugin(pluginId);
      }
      await get().syncLoadedPlugins(nextPlugins);
      return response.plugin;
    },

    inspectPluginSource: (request) => storeDeps.inspectPluginSource(request),

    installPlugins: async (request) => {
      const response = await storeDeps.installPlugin(request);
      const installed =
        response.plugins && response.plugins.length > 0 ? response.plugins : [response.plugin];
      let nextPlugins = get().plugins;
      for (const item of installed) {
        nextPlugins = upsertPluginRecord(nextPlugins, item);
      }
      set({ plugins: nextPlugins, initialized: true, listError: null });
      await get().syncLoadedPlugins(nextPlugins, {
        forceReloadIds: new Set(installed.map((item) => item.id)),
      });
      return installed;
    },

    installPlugin: async (request) => {
      const installed = await get().installPlugins(request);
      const first = installed[0];
      if (!first) {
        throw new Error(m(msg("No plugins were installed.")));
      }
      return first;
    },

    updatePlugin: async (pluginId, options) => {
      const response = await storeDeps.updatePlugin(pluginId, options);
      const updatedRepoKey =
        response.plugin.source.kind === "git" ? response.plugin.source.repoKey : undefined;
      const syncedCommit = response.commit;
      let nextPlugins = upsertPluginRecord(get().plugins, response.plugin);
      if (updatedRepoKey && syncedCommit) {
        nextPlugins = nextPlugins.map((item) => {
          if (
            item.id === pluginId ||
            item.source.kind !== "git" ||
            item.source.repoKey !== updatedRepoKey
          ) {
            return item;
          }
          return {
            ...item,
            source: {
              ...item.source,
              commit: syncedCommit,
            },
          };
        });
      }
      set({ plugins: nextPlugins });
      await get().syncLoadedPlugins(
        nextPlugins,
        response.plugin.enabled ? { forceReloadIds: new Set([pluginId]) } : undefined,
      );
      return response;
    },

    uninstallPlugin: async (pluginId, options) => {
      await deactivateLocalPlugin(pluginId);
      await storeDeps.uninstallPlugin(pluginId, options);
      navigateListenersById.delete(pluginId);
      pendingNavigationById.delete(pluginId);
      let layoutChanged = false;
      let workspacePrefsChanged = false;
      set((state) => {
        const nextPlugins = state.plugins.filter((item) => item.id !== pluginId);
        const nextRuntime = { ...state.runtimeById };
        delete nextRuntime[pluginId];
        const nextNav = { ...state.navigationById };
        delete nextNav[pluginId];
        const hadPrefs = pluginId in state.layoutPreferencesById;
        const nextLayoutPrefs = hadPrefs
          ? (() => {
              const copy = { ...state.layoutPreferencesById };
              delete copy[pluginId];
              return copy;
            })()
          : state.layoutPreferencesById;

        const prevWs = state.workspacePreferences;
        const nextTabOrder = prevWs.tabOrder.filter((id) => id !== pluginId);
        const nextHidden = prevWs.hiddenTabIds.filter((id) => id !== pluginId);
        const nextMuted = prevWs.mutedNotificationIds.filter((id) => id !== pluginId);
        const nextDefault = prevWs.defaultPluginId === pluginId ? null : prevWs.defaultPluginId;
        const nextLastActive =
          prevWs.lastActivePluginId === pluginId ? null : prevWs.lastActivePluginId;
        workspacePrefsChanged =
          nextTabOrder.length !== prevWs.tabOrder.length ||
          nextHidden.length !== prevWs.hiddenTabIds.length ||
          nextMuted.length !== prevWs.mutedNotificationIds.length ||
          nextDefault !== prevWs.defaultPluginId ||
          nextLastActive !== prevWs.lastActivePluginId;
        const nextWorkspacePrefs: CtPluginsWorkspacePreferences = workspacePrefsChanged
          ? {
              ...prevWs,
              tabOrder: nextTabOrder,
              hiddenTabIds: nextHidden,
              mutedNotificationIds: nextMuted,
              defaultPluginId: nextDefault,
              lastActivePluginId: nextLastActive,
            }
          : prevWs;

        const reconciled = computeReconciledContainerPatch({
          plugins: nextPlugins,
          runtimeById: nextRuntime,
          layoutPreferencesById: nextLayoutPrefs,
          modalPluginId: state.modalPluginId === pluginId ? null : state.modalPluginId,
          authBrowserSession:
            state.authBrowserSession?.pluginId === pluginId ? null : state.authBrowserSession,
          rightDrawerOpen: state.rightDrawerOpen,
          activeRightDrawerPluginId: state.activeRightDrawerPluginId,
        });
        layoutChanged = reconciled.layoutChanged || hadPrefs;
        return {
          plugins: nextPlugins,
          runtimeById: nextRuntime,
          navigationById: nextNav,
          layoutPreferencesById: nextLayoutPrefs,
          workspacePreferences: nextWorkspacePrefs,
          modalPluginId: reconciled.modalPluginId,
          authBrowserSession: reconciled.authBrowserSession,
          activeRightDrawerPluginId: reconciled.activeRightDrawerPluginId,
          rightDrawerOpen: reconciled.rightDrawerOpen,
        };
      });
      if (layoutChanged) {
        persistCurrentLayout();
      }
      if (workspacePrefsChanged) {
        savePersistedWorkspacePreferences(get().workspacePreferences);
      }
      syncAvailability();
    },

    setPluginNotification: (pluginId, summary) => {
      const normalized = normalizePluginNotification(summary);
      set((state) => {
        const existing = state.runtimeById[pluginId];
        if (!existing || notificationsEqual(existing.notification, normalized)) return state;
        return {
          runtimeById: {
            ...state.runtimeById,
            [pluginId]: { ...existing, notification: normalized },
          },
        };
      });
    },

    openWorkspaceSettings: (target) => {
      const sanitized = sanitizeWorkspaceSettingsTargetInput(target);
      if (sanitized !== null) {
        const nextTarget: PluginWorkspaceSettingsTarget = {
          ...sanitized,
          nonce: ++settingsTargetSequence,
        };
        set({
          workspaceSettingsOpen: true,
          workspaceSettingsTarget: nextTarget,
        });
        return;
      }
      set((state) => (state.workspaceSettingsOpen ? state : { workspaceSettingsOpen: true }));
    },

    closeWorkspaceSettings: () => {
      set((state) =>
        !state.workspaceSettingsOpen && state.workspaceSettingsTarget === null
          ? state
          : { workspaceSettingsOpen: false, workspaceSettingsTarget: null },
      );
    },

    toggleWorkspaceSettings: () => {
      set((state) =>
        state.workspaceSettingsOpen
          ? { workspaceSettingsOpen: false, workspaceSettingsTarget: null }
          : { workspaceSettingsOpen: true },
      );
    },

    setTabOrder: (tabOrder) => {
      const sanitized = sanitizeStringIdList(tabOrder);
      updateWorkspacePreferences((current) => {
        if (
          current.tabOrder.length === sanitized.length &&
          current.tabOrder.every((id, idx) => id === sanitized[idx])
        ) {
          return current;
        }
        return { ...current, tabOrder: sanitized };
      });
    },

    moveTabPlugin: (pluginId, direction) => {
      const state = get();
      const orderedIds = resolveOrderedTabPlugins(
        state.plugins,
        state.runtimeById,
        state.workspacePreferences,
      ).map((plugin) => plugin.id);
      const index = orderedIds.indexOf(pluginId);
      if (index === -1) return;
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= orderedIds.length) return;
      const nextOrder = [...orderedIds];
      const [moved] = nextOrder.splice(index, 1);
      if (!moved) return;
      nextOrder.splice(targetIndex, 0, moved);
      get().setTabOrder(nextOrder);
    },

    setTabHidden: (pluginId, hidden) => {
      const normalized = pluginId.trim();
      if (!normalized) return;
      updateWorkspacePreferences((current) => {
        const has = current.hiddenTabIds.includes(normalized);
        if (hidden === has) return current;
        const nextHidden = hidden
          ? [...current.hiddenTabIds, normalized]
          : current.hiddenTabIds.filter((id) => id !== normalized);
        return { ...current, hiddenTabIds: nextHidden };
      });
    },

    setLandingMode: (mode) => {
      const nextMode: CtPluginsLandingMode = mode === "lastActive" ? "lastActive" : "fixed";
      updateWorkspacePreferences((current) => {
        if (current.landingMode === nextMode) return current;
        return { ...current, landingMode: nextMode };
      });
    },

    setDefaultPluginId: (pluginId) => {
      const normalized = sanitizeOptionalPluginId(pluginId);
      updateWorkspacePreferences((current) => {
        if (current.defaultPluginId === normalized) return current;
        return { ...current, defaultPluginId: normalized };
      });
    },

    setLastActivePluginId: (pluginId) => {
      const normalized = sanitizeOptionalPluginId(pluginId);
      updateWorkspacePreferences((current) => {
        if (current.lastActivePluginId === normalized) return current;
        return { ...current, lastActivePluginId: normalized };
      });
    },

    setPluginNotificationMuted: (pluginId, muted) => {
      const normalized = pluginId.trim();
      if (!normalized) return;
      updateWorkspacePreferences((current) => {
        const has = current.mutedNotificationIds.includes(normalized);
        if (muted === has) return current;
        const nextMuted = muted
          ? [...current.mutedNotificationIds, normalized]
          : current.mutedNotificationIds.filter((id) => id !== normalized);
        return { ...current, mutedNotificationIds: nextMuted };
      });
    },

    resetWorkspacePreferences: () => {
      set({ workspacePreferences: DEFAULT_WORKSPACE_PREFERENCES });
      savePersistedWorkspacePreferences(DEFAULT_WORKSPACE_PREFERENCES);
    },

    openPluginModal: (pluginId, nav) => {
      let layoutChanged = false;
      set((state) => {
        const shouldCloseSharedDrawer =
          state.rightDrawerOpen &&
          state.activeRightDrawerPluginId === pluginId &&
          !state.runtimeById[pluginId]?.registration?.rightDrawer;
        if (state.modalPluginId === pluginId && !shouldCloseSharedDrawer) {
          return state;
        }
        if (shouldCloseSharedDrawer) {
          layoutChanged = true;
        }
        return {
          modalPluginId: pluginId,
          ...(shouldCloseSharedDrawer ? { rightDrawerOpen: false } : {}),
        };
      });
      if (layoutChanged) {
        persistCurrentLayout();
      }
      if (nav && (nav.subpath || (nav.search && Object.keys(nav.search).length > 0))) {
        get().dispatchPluginNavigation(pluginId, {
          ...(nav.subpath ? { subpath: nav.subpath } : {}),
          search: nav.search ? { ...nav.search } : {},
        });
      }
    },

    closePluginModal: () => {
      set((state) => (state.modalPluginId === null ? state : { modalPluginId: null }));
    },

    openAuthBrowser: (session) => {
      set({ authBrowserSession: session });
    },

    closeAuthBrowser: (target) => {
      set((state) => {
        if (!state.authBrowserSession) return state;
        if (typeof target === "string") {
          if (state.authBrowserSession.id !== target) return state;
        } else if (target) {
          if (target.sessionId !== undefined && state.authBrowserSession.id !== target.sessionId) {
            return state;
          }
          if (
            target.pluginId !== undefined &&
            state.authBrowserSession.pluginId !== target.pluginId
          ) {
            return state;
          }
        }
        return { authBrowserSession: null };
      });
    },

    openRightDrawer: (pluginId, nav) => {
      const normalizedId = pluginId.trim();
      if (!normalizedId) return;
      const current = get();
      if (!canPluginOpenInRightDrawer(current, normalizedId)) return;
      let changed = false;
      set((state) => {
        if (!canPluginOpenInRightDrawer(state, normalizedId)) return state;
        const preferredWidth =
          state.rightDrawerWidth === PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH
            ? resolvePluginPreferredRightDrawerWidth(state, normalizedId)
            : null;
        const nextWidth = preferredWidth ?? state.rightDrawerWidth;
        const shouldCloseModal = state.modalPluginId === normalizedId;
        if (
          state.rightDrawerOpen &&
          state.activeRightDrawerPluginId === normalizedId &&
          state.rightDrawerWidth === nextWidth &&
          !shouldCloseModal
        ) {
          return state;
        }
        changed =
          !state.rightDrawerOpen ||
          state.activeRightDrawerPluginId !== normalizedId ||
          state.rightDrawerWidth !== nextWidth;
        return {
          rightDrawerOpen: true,
          activeRightDrawerPluginId: normalizedId,
          rightDrawerWidth: nextWidth,
          ...(shouldCloseModal ? { modalPluginId: null } : {}),
        };
      });
      if (changed) {
        persistCurrentLayout();
      }
      if (nav && (nav.subpath || (nav.search && Object.keys(nav.search).length > 0))) {
        get().dispatchPluginNavigation(normalizedId, {
          ...(nav.subpath ? { subpath: nav.subpath } : {}),
          search: nav.search ? { ...nav.search } : {},
        });
      }
    },

    closeRightDrawer: () => {
      let changed = false;
      set((state) => {
        if (!state.rightDrawerOpen) return state;
        changed = true;
        return { rightDrawerOpen: false };
      });
      if (changed) {
        persistCurrentLayout();
      }
    },

    toggleRightDrawer: (pluginId, nav) => {
      const state = get();
      if (pluginId !== undefined) {
        const normalizedId = pluginId.trim();
        if (!normalizedId) return;
        if (state.rightDrawerOpen && state.activeRightDrawerPluginId === normalizedId) {
          get().closeRightDrawer();
        } else {
          get().openRightDrawer(normalizedId, nav);
        }
        return;
      }

      if (state.rightDrawerOpen) {
        get().closeRightDrawer();
        return;
      }

      const targetPluginId =
        state.activeRightDrawerPluginId !== null &&
        isPluginRightDrawerDefaultEligible(state, state.activeRightDrawerPluginId)
          ? state.activeRightDrawerPluginId
          : findFirstEligibleRightDrawerPluginId(state);

      if (targetPluginId !== null) {
        get().openRightDrawer(targetPluginId, nav);
      }
    },

    setActiveRightDrawerPlugin: (pluginId) => {
      const normalized = pluginId === null ? null : pluginId.trim() || null;
      let changed = false;
      set((state) => {
        const nextOpen = normalized === null ? false : state.rightDrawerOpen;
        if (state.activeRightDrawerPluginId === normalized && state.rightDrawerOpen === nextOpen) {
          return state;
        }
        changed = true;
        return {
          activeRightDrawerPluginId: normalized,
          rightDrawerOpen: nextOpen,
        };
      });
      if (changed) {
        persistCurrentLayout();
      }
    },

    setRightDrawerWidth: (width, options) => {
      if (typeof width !== "number" || !Number.isFinite(width)) return;
      const clamped = clampRightDrawerWidth(width);
      let changed = false;
      set((state) => {
        if (state.rightDrawerWidth === clamped) return state;
        changed = true;
        return { rightDrawerWidth: clamped };
      });
      if (options?.persist !== false && (changed || options?.persist === true)) {
        persistCurrentLayout();
      }
    },

    setPluginPreferredContainer: (pluginId, container) => {
      if (!pluginId) return;
      let changed = false;
      set((state) => {
        const existing = state.layoutPreferencesById[pluginId];
        if (existing?.preferredContainer === container) return state;
        changed = true;
        return {
          layoutPreferencesById: {
            ...state.layoutPreferencesById,
            [pluginId]: {
              ...existing,
              preferredContainer: container,
            },
          },
        };
      });
      if (changed) {
        persistCurrentLayout();
      }
    },

    setPluginSlotVisibility: (pluginId, slot, visible) => {
      if (!pluginId) return;
      let changed = false;
      set((state) => {
        const existing = state.layoutPreferencesById[pluginId];
        if (existing?.visibility?.[slot] === visible) return state;
        changed = true;
        return {
          layoutPreferencesById: {
            ...state.layoutPreferencesById,
            [pluginId]: {
              ...existing,
              visibility: {
                ...existing?.visibility,
                [slot]: visible,
              },
            },
          },
        };
      });
      if (changed) {
        if (slot === "rightDrawer" && !visible) {
          reconcileActiveContainers();
        }
        persistCurrentLayout();
      }
    },

    resetPluginLayoutPreferences: (pluginId) => {
      if (!pluginId) return;
      let changed = false;
      set((state) => {
        if (!(pluginId in state.layoutPreferencesById)) return state;
        changed = true;
        const next = { ...state.layoutPreferencesById };
        delete next[pluginId];
        return { layoutPreferencesById: next };
      });
      if (changed) {
        persistCurrentLayout();
      }
    },

    dispatchPluginNavigation: (pluginId, nav) => {
      const nextRecord: PluginNavigationRecord = {
        ...(nav.subpath ? { subpath: nav.subpath } : {}),
        search: { ...nav.search },
        nonce: ++navSequence,
      };
      set((state) => ({
        navigationById: {
          ...state.navigationById,
          [pluginId]: nextRecord,
        },
      }));

      const listeners = navigateListenersById.get(pluginId);
      if (!listeners || listeners.size === 0) {
        pendingNavigationById.set(pluginId, {
          ...(nav.subpath ? { subpath: nav.subpath } : {}),
          search: { ...nav.search },
        });
        return;
      }

      pendingNavigationById.delete(pluginId);
      for (const listener of Array.from(listeners)) {
        try {
          listener(nav);
        } catch (error) {
          console.error(`[ct-plugin] Navigation handler failed for "${pluginId}":`, error);
        }
      }
    },

    subscribePluginNavigation: (pluginId, handler) => {
      let listeners = navigateListenersById.get(pluginId);
      if (!listeners) {
        listeners = new Set();
        navigateListenersById.set(pluginId, listeners);
      }
      listeners.add(handler);

      const pending = pendingNavigationById.get(pluginId);
      if (pending) {
        pendingNavigationById.delete(pluginId);
        queueMicrotask(() => {
          if (navigateListenersById.get(pluginId)?.has(handler)) {
            try {
              handler(pending);
            } catch (error) {
              console.error(
                `[ct-plugin] Buffered navigation handler failed for "${pluginId}":`,
                error,
              );
            }
          }
        });
      }

      return () => {
        const current = navigateListenersById.get(pluginId);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) {
          navigateListenersById.delete(pluginId);
        }
      };
    },

    resetForTests: async () => {
      const ids = Array.from(activeInstances.keys());
      await Promise.allSettled(ids.map((id) => deactivateLocalPlugin(id)));
      activeInstances.clear();
      inFlightLoads.clear();
      loadGenerationById.clear();
      navigateListenersById.clear();
      pendingNavigationById.clear();
      pluginIntercom.resetForTests();
      autoDetectedWorkspaceScopes.clear();
      syncPluginAvailabilitySnapshot([]);
      navSequence = 0;
      settingsTargetSequence = 0;
      clearPersistedPluginLayout();
      clearPersistedWorkspacePreferences();
      set({
        plugins: [],
        initialized: false,
        loadingList: false,
        listError: null,
        reloadingPluginIds: [],
        runtimeById: {},
        navigationById: {},
        modalPluginId: null,
        authBrowserSession: null,
        rightDrawerOpen: false,
        activeRightDrawerPluginId: null,
        rightDrawerWidth: PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
        layoutPreferencesById: {},
        workspacePreferences: DEFAULT_WORKSPACE_PREFERENCES,
        workspaceSettingsOpen: false,
        workspaceSettingsTarget: null,
        workspaceCandidatesByScope: {},
      });
    },
  };
});
