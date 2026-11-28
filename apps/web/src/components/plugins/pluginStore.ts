import { msg } from "gt-react";
import { create } from "zustand";

import { m } from "~/i18n/messages";

import {
  inspectPluginSource as inspectPluginSourceApi,
  installPlugin as installPluginApi,
  listPlugins as listPluginsApi,
  reloadPluginRemote as reloadPluginRemoteApi,
  setPluginEnabled as setPluginEnabledApi,
  uninstallPlugin as uninstallPluginApi,
  updatePlugin as updatePluginApi,
} from "./pluginClient";
import { createPluginHostSdk } from "./pluginHostBridge";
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
  PluginInspectRequest,
  PluginInspectResult,
  PluginInstallRequest,
  PluginNavigationEvent,
  PluginPreferredContainer,
  PluginRecordView,
  PluginUpdateResponse,
  PluginUserLayoutPreferences,
  PluginViewContainer,
  PluginVisibilitySlot,
} from "./pluginTypes";

export const PLUGIN_LAYOUT_STORAGE_KEY = "t3code:plugins:layout:v1";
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
  "sidebar",
  "headerAction",
  "sidebarFooter",
  "composerAction",
  "rightDrawer",
  "threadPanel",
  "threadBanner",
];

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
  readonly badgeCount: number;
  readonly lastLoadedAt: string | null;
}

export interface PluginNavigationRecord {
  readonly subpath?: string | undefined;
  readonly search: Record<string, string>;
  readonly nonce: number;
}

export interface PluginStoreDeps {
  readonly listPlugins: typeof listPluginsApi;
  readonly inspectPluginSource: typeof inspectPluginSourceApi;
  readonly installPlugin: typeof installPluginApi;
  readonly setPluginEnabled: typeof setPluginEnabledApi;
  readonly updatePlugin: typeof updatePluginApi;
  readonly reloadPluginRemote: typeof reloadPluginRemoteApi;
  readonly uninstallPlugin: typeof uninstallPluginApi;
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
  activatePluginRecord,
};

let storeDeps: PluginStoreDeps = DEFAULT_DEPS;

export function __setPluginStoreDepsForTests(overrides: Partial<PluginStoreDeps> | null): void {
  storeDeps = overrides ? { ...DEFAULT_DEPS, ...overrides } : DEFAULT_DEPS;
}

const activeInstances = new Map<string, LoadedPluginInstance>();
const inFlightLoads = new Map<string, Promise<void>>();
const loadGenerationById = new Map<string, number>();
const navigateListenersById = new Map<string, Set<(nav: PluginNavigationEvent) => void>>();
const pendingNavigationById = new Map<string, PluginNavigationEvent>();
let navSequence = 0;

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

export interface PluginStoreState {
  readonly plugins: ReadonlyArray<PluginRecordView>;
  readonly initialized: boolean;
  readonly loadingList: boolean;
  readonly listError: string | null;
  readonly runtimeById: Readonly<Record<string, PluginRuntimeEntry>>;
  readonly navigationById: Readonly<Record<string, PluginNavigationRecord>>;
  readonly modalPluginId: string | null;
  readonly rightDrawerOpen: boolean;
  readonly activeRightDrawerPluginId: string | null;
  readonly rightDrawerWidth: number;
  readonly layoutPreferencesById: Readonly<Record<string, PluginUserLayoutPreferences>>;
  readonly refreshPlugins: () => Promise<ReadonlyArray<PluginRecordView>>;
  readonly syncLoadedPlugins: (
    records?: ReadonlyArray<PluginRecordView>,
    options?: { readonly forceReloadIds?: ReadonlySet<string> },
  ) => Promise<void>;
  readonly reloadPlugin: (pluginId: string) => Promise<void>;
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
  readonly setPluginBadge: (pluginId: string, count: number) => void;
  readonly openPluginModal: (
    pluginId: string,
    nav?: { readonly subpath?: string | undefined; readonly search?: Record<string, string> },
  ) => void;
  readonly closePluginModal: () => void;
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
    | "rightDrawerOpen"
    | "activeRightDrawerPluginId"
  >,
): {
  readonly modalPluginId: string | null;
  readonly rightDrawerOpen: boolean;
  readonly activeRightDrawerPluginId: string | null;
  readonly layoutChanged: boolean;
  readonly modalChanged: boolean;
} {
  const nextModalPluginId =
    state.modalPluginId !== null && isPluginLoadedAndEnabled(state, state.modalPluginId)
      ? state.modalPluginId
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
    rightDrawerOpen: nextRightDrawerOpen,
    activeRightDrawerPluginId: nextActiveRightDrawerPluginId,
    modalChanged: nextModalPluginId !== state.modalPluginId,
    layoutChanged:
      nextActiveRightDrawerPluginId !== state.activeRightDrawerPluginId ||
      nextRightDrawerOpen !== state.rightDrawerOpen,
  };
}

async function deactivateLocalPlugin(pluginId: string): Promise<void> {
  nextLoadGeneration(pluginId);
  const existing = activeInstances.get(pluginId);
  if (existing) {
    activeInstances.delete(pluginId);
    await existing.deactivate();
  }
}

export const usePluginStore = create<PluginStoreState>((set, get) => {
  const initialLayout = loadPersistedPluginLayout();

  const persistCurrentLayout = () => {
    savePersistedPluginLayout(pickLayoutSnapshot(get()));
  };

  const reconcileActiveContainers = () => {
    let layoutChanged = false;
    set((state) => {
      const reconciled = computeReconciledContainerPatch(state);
      if (!reconciled.modalChanged && !reconciled.layoutChanged) return state;
      layoutChanged = reconciled.layoutChanged;
      return {
        modalPluginId: reconciled.modalPluginId,
        activeRightDrawerPluginId: reconciled.activeRightDrawerPluginId,
        rightDrawerOpen: reconciled.rightDrawerOpen,
      };
    });
    if (layoutChanged) {
      persistCurrentLayout();
    }
  };

  const setRuntimeEntry = (pluginId: string, entry: PluginRuntimeEntry) => {
    set((state) => ({
      runtimeById: {
        ...state.runtimeById,
        [pluginId]: entry,
      },
    }));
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
        rightDrawerOpen: state.rightDrawerOpen,
        activeRightDrawerPluginId: state.activeRightDrawerPluginId,
      });
      const modalChanged =
        state.modalPluginId === pluginId || reconciled.modalPluginId !== state.modalPluginId;
      layoutChanged = reconciled.layoutChanged;

      if (!hadRuntime && !modalChanged && !layoutChanged) return state;
      return {
        runtimeById: nextRuntime,
        ...(modalChanged ? { modalPluginId: reconciled.modalPluginId } : {}),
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
        badgeCount: 0,
        lastLoadedAt: existingRuntime?.lastLoadedAt ?? null,
      });

      const { host, dispose } = createPluginHostSdk(record.id, {
        setBadge: (count) => {
          if (loadGenerationById.get(record.id) !== generation) return;
          get().setPluginBadge(record.id, count);
        },
        subscribeNavigate: (handler) => get().subscribePluginNavigation(record.id, handler),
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

        activeInstances.set(record.id, instance);
        const currentBadge = get().runtimeById[record.id]?.badgeCount ?? 0;
        setRuntimeEntry(record.id, {
          status: "loaded",
          error: null,
          loadedNonce: record.reloadNonce,
          registration: instance.registration,
          host: instance.host,
          badgeCount: currentBadge,
          lastLoadedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (loadGenerationById.get(record.id) !== generation) return;
        setRuntimeEntry(record.id, {
          status: "error",
          error: errorToMessage(error),
          loadedNonce: record.reloadNonce,
          registration: null,
          host: null,
          badgeCount: 0,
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

  return {
    plugins: [],
    initialized: false,
    loadingList: false,
    listError: null,
    runtimeById: {},
    navigationById: {},
    modalPluginId: null,
    rightDrawerOpen: initialLayout.rightDrawerOpen,
    activeRightDrawerPluginId: initialLayout.activeRightDrawerPluginId,
    rightDrawerWidth: initialLayout.rightDrawerWidth,
    layoutPreferencesById: initialLayout.layoutPreferencesById,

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
                  badgeCount: 0,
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
              badgeCount: 0,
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
            badgeCount: 0,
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
        const reconciled = computeReconciledContainerPatch({
          plugins: nextPlugins,
          runtimeById: nextRuntime,
          layoutPreferencesById: nextLayoutPrefs,
          modalPluginId: state.modalPluginId === pluginId ? null : state.modalPluginId,
          rightDrawerOpen: state.rightDrawerOpen,
          activeRightDrawerPluginId: state.activeRightDrawerPluginId,
        });
        layoutChanged = reconciled.layoutChanged || hadPrefs;
        return {
          plugins: nextPlugins,
          runtimeById: nextRuntime,
          navigationById: nextNav,
          layoutPreferencesById: nextLayoutPrefs,
          modalPluginId: reconciled.modalPluginId,
          activeRightDrawerPluginId: reconciled.activeRightDrawerPluginId,
          rightDrawerOpen: reconciled.rightDrawerOpen,
        };
      });
      if (layoutChanged) {
        persistCurrentLayout();
      }
    },

    setPluginBadge: (pluginId, count) => {
      const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
      set((state) => {
        const existing = state.runtimeById[pluginId];
        if (!existing || existing.badgeCount === normalized) return state;
        return {
          runtimeById: {
            ...state.runtimeById,
            [pluginId]: { ...existing, badgeCount: normalized },
          },
        };
      });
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
      navSequence = 0;
      clearPersistedPluginLayout();
      set({
        plugins: [],
        initialized: false,
        loadingList: false,
        listError: null,
        runtimeById: {},
        navigationById: {},
        modalPluginId: null,
        rightDrawerOpen: false,
        activeRightDrawerPluginId: null,
        rightDrawerWidth: PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
        layoutPreferencesById: {},
      });
    },
  };
});
