import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../ui/toast";
import { reloadAllPluginsWithToast } from "./pluginReloadAll";
import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import {
  __setPluginStoreDepsForTests,
  aggregatePluginsNotification,
  loadPersistedPluginLayout,
  loadPersistedWorkspacePreferences,
  normalizePluginNotification,
  PLUGIN_LAYOUT_STORAGE_KEY,
  PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
  PLUGIN_WORKSPACE_PREFS_STORAGE_KEY,
  resolveDefaultWorkspacePluginId,
  resolveEffectivePluginContainer,
  resolveOrderedTabPlugins,
  resolvePluginAvailableContainers,
  resolvePluginSlotVisibility,
  usePluginStore,
} from "./pluginStore";
import type { CtPluginRegistration, PluginNavigationEvent, PluginRecordView } from "./pluginTypes";

function makePlugin(id: string, overrides: Partial<PluginRecordView> = {}): PluginRecordView {
  return {
    id,
    source: {
      kind: "git",
      url: `https://example.com/${id}.git`,
      ref: "main",
      commit: "abcdef1234",
    },
    rootDir: `/state/plugins/installed/${id}`,
    enabled: true,
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    reloadNonce: 1,
    manifest: {
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        tab: { label: `Plugin ${id}`, icon: "layout-grid" },
        slots: ["tab", "mainView", "commands"],
      },
    },
    manifestError: null,
    uiReady: true,
    backend: {
      configured: false,
      activation: null,
      status: "none",
      error: null,
      startedAt: null,
    },
    ...overrides,
  };
}

describe("pluginStore", () => {
  beforeEach(async () => {
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("loads enabled plugins on refreshPlugins and isolates activation errors", async () => {
    const goodPlugin = makePlugin("good");
    const brokenPlugin = makePlugin("broken");
    const disabledPlugin = makePlugin("disabled", { enabled: false });

    const activateMock = vi.fn(
      async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
        if (options.record.id === "broken") {
          throw new Error("syntax error in broken plugin");
        }
        options.host.ui.setNotification({ count: 3, tone: "warning", summary: "3 pending" });
        return {
          pluginId: options.record.id,
          manifest: options.record.manifest!,
          reloadNonce: options.record.reloadNonce,
          registration: {
            commands: [{ id: "open", title: "Open Good", run: () => {} }],
          },
          host: options.host,
          deactivate: async () => {
            options.onCleanup?.();
          },
        };
      },
    );

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({
        apiVersion: 1,
        plugins: [goodPlugin, brokenPlugin, disabledPlugin],
      }),
      activatePluginRecord: activateMock,
    });

    await usePluginStore.getState().refreshPlugins();

    const state = usePluginStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.plugins).toHaveLength(3);
    expect(state.runtimeById.good?.status).toBe("loaded");
    expect(state.runtimeById.good?.notification).toEqual({
      count: 3,
      tone: "warning",
      summary: "3 pending",
    });
    expect(state.runtimeById.good?.registration?.commands).toHaveLength(1);
    expect(state.runtimeById.broken?.status).toBe("error");
    expect(state.runtimeById.broken?.error).toContain("syntax error");
    expect(state.runtimeById.disabled).toBeUndefined();
    expect(activateMock).toHaveBeenCalledTimes(2);
  });

  it("deactivates previous instance on reloadPlugin and activates the updated nonce", async () => {
    const initial = makePlugin("alpha", { reloadNonce: 1 });
    const reloaded = makePlugin("alpha", { reloadNonce: 2 });
    const deactivateSpies: Array<ReturnType<typeof vi.fn>> = [];

    const activateMock = vi.fn(
      async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
        const deactivateSpy = vi.fn(async () => {
          options.onCleanup?.();
        });
        deactivateSpies.push(deactivateSpy);
        return {
          pluginId: options.record.id,
          manifest: options.record.manifest!,
          reloadNonce: options.record.reloadNonce,
          registration: {},
          host: options.host,
          deactivate: deactivateSpy,
        };
      },
    );

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [initial] }),
      reloadPluginRemote: async () => ({ plugin: reloaded }),
      activatePluginRecord: activateMock,
    });

    await usePluginStore.getState().refreshPlugins();
    expect(usePluginStore.getState().runtimeById.alpha?.loadedNonce).toBe(1);

    await usePluginStore.getState().reloadPlugin("alpha");
    expect(deactivateSpies).toHaveLength(2);
    expect(deactivateSpies[0]).toHaveBeenCalledTimes(1);
    expect(usePluginStore.getState().runtimeById.alpha?.loadedNonce).toBe(2);
    expect(usePluginStore.getState().runtimeById.alpha?.status).toBe("loaded");
  });

  it("deactivates on disable and cleans up state on uninstall", async () => {
    const plugin = makePlugin("beta");
    const deactivateSpy = vi.fn();

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [plugin] }),
      setPluginEnabled: async (_id, enabled) => ({ plugin: { ...plugin, enabled } }),
      uninstallPlugin: async (id) => ({ uninstalled: id }),
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {},
        host: options.host,
        deactivate: async () => {
          deactivateSpy();
          options.onCleanup?.();
        },
      }),
    });

    await usePluginStore.getState().refreshPlugins();
    expect(usePluginStore.getState().runtimeById.beta?.status).toBe("loaded");

    await usePluginStore.getState().enablePlugin("beta", false);
    expect(deactivateSpy).toHaveBeenCalledTimes(1);
    expect(usePluginStore.getState().runtimeById.beta?.status).toBe("idle");

    await usePluginStore.getState().uninstallPlugin("beta", { removeData: true });
    expect(usePluginStore.getState().plugins).toHaveLength(0);
    expect(usePluginStore.getState().runtimeById.beta).toBeUndefined();
  });

  it("buffers navigation events before listener mounts and delivers live events afterwards", async () => {
    const received: PluginNavigationEvent[] = [];

    usePluginStore.getState().dispatchPluginNavigation("ct-studio", {
      subpath: "jira/BLUE-123",
      search: { stage: "design" },
    });

    const unsubscribe = usePluginStore.getState().subscribePluginNavigation("ct-studio", (nav) => {
      received.push(nav);
    });

    // Buffered event flushes asynchronously via queueMicrotask.
    await Promise.resolve();
    expect(received).toEqual([{ subpath: "jira/BLUE-123", search: { stage: "design" } }]);

    usePluginStore.getState().dispatchPluginNavigation("ct-studio", {
      search: { itemId: "inbox-9" },
    });
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ search: { itemId: "inbox-9" } });

    unsubscribe();
    usePluginStore.getState().dispatchPluginNavigation("ct-studio", {
      search: { itemId: "inbox-10" },
    });
    expect(received).toHaveLength(2);
  });

  it("batch-installs multiple plugins and syncs sibling commits on shared-repo update", async () => {
    const sharedRepoKey = "0123456789abcdef";
    const alpha = makePlugin("alpha", {
      source: {
        kind: "git",
        url: "https://example.com/plugins.git",
        commit: "1111111111111111111111111111111111111111",
        subpath: "plugins/alpha",
        repoKey: sharedRepoKey,
      },
    });
    const beta = makePlugin("beta", {
      source: {
        kind: "git",
        url: "https://example.com/plugins.git",
        commit: "1111111111111111111111111111111111111111",
        subpath: "plugins/beta",
        repoKey: sharedRepoKey,
      },
    });
    const newCommit = "2222222222222222222222222222222222222222";
    const updatedAlpha = makePlugin("alpha", {
      reloadNonce: 2,
      source: {
        kind: "git",
        url: "https://example.com/plugins.git",
        commit: newCommit,
        subpath: "plugins/alpha",
        repoKey: sharedRepoKey,
      },
    });

    const activateMock = vi.fn(
      async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {},
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    );

    __setPluginStoreDepsForTests({
      inspectPluginSource: async () => ({
        kind: "collection",
        source: "git",
        name: "Suite",
        hasSetupCommand: false,
        plugins: [
          {
            id: "alpha",
            path: "plugins/alpha",
            manifest: alpha.manifest,
            manifestError: null,
            installed: false,
          },
          {
            id: "beta",
            path: "plugins/beta",
            manifest: beta.manifest,
            manifestError: null,
            installed: false,
          },
        ],
      }),
      installPlugin: async () => ({
        plugin: alpha,
        plugins: [alpha, beta],
      }),
      updatePlugin: async () => ({
        plugin: updatedAlpha,
        updated: true,
        commit: newCommit,
      }),
      activatePluginRecord: activateMock,
    });

    const inspected = await usePluginStore.getState().inspectPluginSource({
      source: "git",
      url: "https://example.com/plugins.git",
    });
    expect(inspected.kind).toBe("collection");

    const installed = await usePluginStore.getState().installPlugins({
      source: "git",
      url: "https://example.com/plugins.git",
      subpaths: ["plugins/alpha", "plugins/beta"],
    });
    expect(installed).toHaveLength(2);
    expect(usePluginStore.getState().plugins).toHaveLength(2);
    expect(usePluginStore.getState().runtimeById.alpha?.status).toBe("loaded");
    expect(usePluginStore.getState().runtimeById.beta?.status).toBe("loaded");

    await usePluginStore.getState().updatePlugin("alpha");
    const betaAfter = usePluginStore.getState().plugins.find((item) => item.id === "beta");
    expect(betaAfter?.source.kind === "git" ? betaAfter.source.commit : undefined).toBe(newCommit);
  });

  it("resolves slot visibility, available containers, and effective container", () => {
    const DummyView = () => null;
    const mainOnly: CtPluginRegistration = { mainView: { Component: DummyView } };
    const drawerOnly: CtPluginRegistration = { rightDrawer: { Component: DummyView } };
    const bothViews: CtPluginRegistration = {
      mainView: { Component: DummyView },
      rightDrawer: { Component: DummyView },
    };
    const mainWithModalReg: CtPluginRegistration = {
      mainView: { Component: DummyView },
      supportedContainers: ["mainView", "modal"],
    };
    const commandsOnly: CtPluginRegistration = {
      commands: [{ id: "run", title: "Run", run: () => {} }],
    };
    const manifestWithModalAndDrawer = makePlugin("manifest-multi", {
      manifest: {
        id: "manifest-multi",
        name: "Manifest Multi",
        version: "1.0.0",
        apiVersion: 1,
        contributes: {
          slots: ["mainView"],
          supportedContainers: ["modal", "rightDrawer"],
        },
      },
    }).manifest;

    expect(resolvePluginSlotVisibility(undefined, "headerAction")).toBe(true);
    expect(
      resolvePluginSlotVisibility({ visibility: { headerAction: false } }, "headerAction"),
    ).toBe(false);
    expect(
      resolvePluginSlotVisibility({ visibility: { headerAction: false } }, "rightDrawer"),
    ).toBe(true);

    expect(resolvePluginAvailableContainers(null)).toEqual([]);
    expect(resolvePluginAvailableContainers(commandsOnly, manifestWithModalAndDrawer)).toEqual([]);
    expect(resolvePluginAvailableContainers(mainOnly)).toEqual(["mainView"]);
    expect(resolvePluginAvailableContainers(drawerOnly)).toEqual(["rightDrawer"]);
    expect(resolvePluginAvailableContainers(bothViews)).toEqual(["mainView", "rightDrawer"]);
    expect(resolvePluginAvailableContainers(mainWithModalReg)).toEqual(["mainView", "modal"]);
    expect(resolvePluginAvailableContainers(mainOnly, manifestWithModalAndDrawer)).toEqual([
      "mainView",
      "rightDrawer",
      "modal",
    ]);

    expect(resolveEffectivePluginContainer(commandsOnly, { preferredContainer: "modal" })).toBe(
      null,
    );
    expect(resolveEffectivePluginContainer(mainOnly, undefined)).toBe("mainView");
    expect(resolveEffectivePluginContainer(mainOnly, { preferredContainer: "auto" })).toBe(
      "mainView",
    );
    // Strict container check: unsupported preferredContainer falls back to the plugin's native container.
    expect(resolveEffectivePluginContainer(mainOnly, { preferredContainer: "rightDrawer" })).toBe(
      "mainView",
    );
    expect(resolveEffectivePluginContainer(mainOnly, { preferredContainer: "modal" })).toBe(
      "mainView",
    );
    expect(resolveEffectivePluginContainer(drawerOnly, undefined)).toBe("rightDrawer");
    expect(resolveEffectivePluginContainer(drawerOnly, { preferredContainer: "auto" })).toBe(
      "rightDrawer",
    );
    expect(resolveEffectivePluginContainer(drawerOnly, { preferredContainer: "modal" })).toBe(
      "rightDrawer",
    );
    expect(resolveEffectivePluginContainer(bothViews, undefined)).toBe("mainView");
    expect(resolveEffectivePluginContainer(bothViews, { preferredContainer: "rightDrawer" })).toBe(
      "rightDrawer",
    );
    expect(resolveEffectivePluginContainer(bothViews, { preferredContainer: "modal" })).toBe(
      "mainView",
    );
    expect(resolveEffectivePluginContainer(mainWithModalReg, { preferredContainer: "modal" })).toBe(
      "modal",
    );
    expect(
      resolveEffectivePluginContainer(
        mainOnly,
        { preferredContainer: "rightDrawer" },
        manifestWithModalAndDrawer,
      ),
    ).toBe("rightDrawer");
  });

  it("manages right drawer state, width clamping, layout preferences, and localStorage persistence", async () => {
    const backing = new Map<string, string>();
    const mockStorage: Storage = {
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      getItem: (key) => backing.get(key) ?? null,
      key: (index) => Array.from(backing.keys())[index] ?? null,
      removeItem: (key) => {
        backing.delete(key);
      },
      setItem: (key, value) => {
        backing.set(key, value);
      },
    };
    vi.stubGlobal("localStorage", mockStorage);

    const DummyView = () => null;
    const alpha = makePlugin("alpha");
    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [alpha] }),
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: { rightDrawer: { Component: DummyView } },
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    });
    await usePluginStore.getState().refreshPlugins();

    const store = usePluginStore.getState();
    expect(store.rightDrawerOpen).toBe(false);
    expect(store.activeRightDrawerPluginId).toBe(null);
    expect(store.rightDrawerWidth).toBe(PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH);
    expect(store.layoutPreferencesById).toEqual({});

    // Unknown/unloaded plugin ids are rejected without mutating drawer state or storage.
    store.openRightDrawer("non-existent");
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe(null);

    store.openRightDrawer("alpha", { subpath: "inbox", search: { tab: "all" } });
    expect(usePluginStore.getState().rightDrawerOpen).toBe(true);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("alpha");
    expect(usePluginStore.getState().navigationById.alpha).toMatchObject({
      subpath: "inbox",
      search: { tab: "all" },
    });

    // Non-persisting resize updates memory state without writing to localStorage.
    store.setRightDrawerWidth(512, { persist: false });
    expect(usePluginStore.getState().rightDrawerWidth).toBe(512);
    expect(loadPersistedPluginLayout().rightDrawerWidth).toBe(PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH);

    store.setRightDrawerWidth(120);
    expect(usePluginStore.getState().rightDrawerWidth).toBe(280);
    store.setRightDrawerWidth(999);
    expect(usePluginStore.getState().rightDrawerWidth).toBe(720);
    store.setRightDrawerWidth(460.4);
    expect(usePluginStore.getState().rightDrawerWidth).toBe(460);
    store.setRightDrawerWidth(Number.NaN);
    expect(usePluginStore.getState().rightDrawerWidth).toBe(460);

    store.setPluginPreferredContainer("alpha", "rightDrawer");
    store.setPluginSlotVisibility("alpha", "headerAction", false);
    store.setPluginSlotVisibility("alpha", "threadBanner", false);
    store.setPluginSlotVisibility("alpha", "threadPanel", false);
    expect(usePluginStore.getState().layoutPreferencesById.alpha).toEqual({
      preferredContainer: "rightDrawer",
      visibility: { headerAction: false, threadBanner: false, threadPanel: false },
    });

    const persisted = loadPersistedPluginLayout();
    expect(persisted).toEqual({
      rightDrawerOpen: true,
      activeRightDrawerPluginId: "alpha",
      rightDrawerWidth: 460,
      layoutPreferencesById: {
        alpha: {
          preferredContainer: "rightDrawer",
          visibility: { headerAction: false, threadBanner: false, threadPanel: false },
        },
      },
    });

    // Hiding rightDrawer visibility immediately closes the active drawer.
    store.setPluginSlotVisibility("alpha", "rightDrawer", false);
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe(null);

    store.resetPluginLayoutPreferences("alpha");
    expect(usePluginStore.getState().layoutPreferencesById.alpha).toBeUndefined();

    // Corrupt JSON and throwing storage safely fall back to defaults.
    backing.set(PLUGIN_LAYOUT_STORAGE_KEY, "{broken-json");
    expect(loadPersistedPluginLayout()).toEqual({
      rightDrawerOpen: false,
      activeRightDrawerPluginId: null,
      rightDrawerWidth: PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
      layoutPreferencesById: {},
    });

    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError: storage disabled");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    });
    expect(loadPersistedPluginLayout().rightDrawerWidth).toBe(PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH);
    expect(() => usePluginStore.getState().setRightDrawerWidth(500)).not.toThrow();
    expect(usePluginStore.getState().rightDrawerWidth).toBe(500);
  });

  it("toggles right drawer intelligently, wires HostSDK UI methods, and cleans up on disable/uninstall", async () => {
    const DummyView = () => null;
    const alpha = makePlugin("alpha");
    const dockable = makePlugin("dockable", {
      manifest: {
        id: "dockable",
        name: "Plugin dockable",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: {
          tab: { label: "Plugin dockable", icon: "layout-grid" },
          slots: ["tab", "mainView"],
          supportedContainers: ["mainView", "rightDrawer"],
        },
      },
    });
    const beta = makePlugin("beta");
    const cmdOnly = makePlugin("cmd-only");

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [cmdOnly, alpha, dockable, beta] }),
      setPluginEnabled: async (id, enabled) => {
        const target = [cmdOnly, alpha, dockable, beta].find((item) => item.id === id)!;
        return { plugin: { ...target, enabled } };
      },
      uninstallPlugin: async (id) => ({ uninstalled: id }),
      activatePluginRecord: async (options) => {
        const registration: CtPluginRegistration =
          options.record.id === "alpha" || options.record.id === "dockable"
            ? { mainView: { Component: DummyView, keepAlive: false } }
            : options.record.id === "beta"
              ? { rightDrawer: { Component: DummyView, defaultWidth: 360 } }
              : { commands: [{ id: "ping", title: "Ping", run: () => {} }] };
        return {
          pluginId: options.record.id,
          manifest: options.record.manifest!,
          reloadNonce: options.record.reloadNonce,
          registration,
          host: options.host,
          deactivate: async () => {
            options.onCleanup?.();
          },
        };
      },
    });

    await usePluginStore.getState().refreshPlugins();

    // Toggling without pluginId skips commands-only and mainView-only plugins, picking dedicated rightDrawer plugin ("beta") and applying its defaultWidth.
    usePluginStore.getState().toggleRightDrawer();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(true);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");
    expect(usePluginStore.getState().rightDrawerWidth).toBe(360);

    // HostSDK right drawer helpers reflect plugin-scoped active state; commands-only and strict mainView-only ("alpha") cannot be forced into rightDrawer.
    const alphaHost = usePluginStore.getState().runtimeById.alpha!.host!;
    const dockableHost = usePluginStore.getState().runtimeById.dockable!.host!;
    const betaHost = usePluginStore.getState().runtimeById.beta!.host!;
    const cmdHost = usePluginStore.getState().runtimeById["cmd-only"]!.host!;

    expect(betaHost.ui.isRightDrawerOpen()).toBe(true);
    expect(alphaHost.ui.isRightDrawerOpen()).toBe(false);
    cmdHost.ui.openRightDrawer();
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");
    expect(cmdHost.ui.isRightDrawerOpen()).toBe(false);

    alphaHost.ui.openRightDrawer();
    alphaHost.ui.toggleRightDrawer();
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");
    expect(alphaHost.ui.isRightDrawerOpen()).toBe(false);

    // Explicit toggleRightDrawer on a mainView plugin declaring supportedContainers=["mainView", "rightDrawer"] docks it into the right drawer.
    dockableHost.ui.toggleRightDrawer();
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("dockable");
    expect(dockableHost.ui.isRightDrawerOpen()).toBe(true);

    betaHost.ui.toggleRightDrawer("details", { id: "42" });
    expect(usePluginStore.getState().rightDrawerOpen).toBe(true);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");
    expect(betaHost.ui.isRightDrawerOpen()).toBe(true);
    expect(dockableHost.ui.isRightDrawerOpen()).toBe(false);
    expect(usePluginStore.getState().navigationById.beta).toMatchObject({
      subpath: "details",
      search: { id: "42" },
    });

    // Toggling the same active plugin closes the drawer; toggling with no id reopens last active ("beta").
    betaHost.ui.toggleRightDrawer();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(betaHost.ui.isRightDrawerOpen()).toBe(false);
    usePluginStore.getState().toggleRightDrawer();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(true);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");

    // Programmatic host.ui.openPluginModal() remains compatible for mainView-only (e.g. CT Studio) and rightDrawer-only plugins, while ignoring commands-only.
    cmdHost.ui.openPluginModal();
    expect(usePluginStore.getState().modalPluginId).toBe(null);

    alphaHost.ui.openPluginModal("overview");
    expect(usePluginStore.getState().modalPluginId).toBe("alpha");
    alphaHost.ui.closePluginModal();
    expect(usePluginStore.getState().modalPluginId).toBe(null);

    betaHost.ui.openPluginModal();
    expect(usePluginStore.getState().modalPluginId).toBe("beta");

    // Disabling the last dedicated rightDrawer plugin clears its modal and closes the drawer instead of docking unrelated mainView-only plugins.
    await usePluginStore.getState().enablePlugin("beta", false);
    expect(usePluginStore.getState().modalPluginId).toBe(null);
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe(null);

    // Uninstalling alpha clears its modal and removes persisted layoutPreferencesById entry.
    usePluginStore.getState().setPluginPreferredContainer("alpha", "rightDrawer");
    alphaHost.ui.openPluginModal();
    expect(usePluginStore.getState().modalPluginId).toBe("alpha");
    await usePluginStore.getState().uninstallPlugin("alpha");
    expect(usePluginStore.getState().modalPluginId).toBe(null);
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe(null);
    expect(usePluginStore.getState().layoutPreferencesById.alpha).toBeUndefined();

    // Calling setActiveRightDrawerPlugin("") normalizes blank strings to null and keeps drawer closed.
    usePluginStore.getState().setActiveRightDrawerPlugin("   ");
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe(null);
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
  });

  it("normalizes and aggregates plugin notifications respecting muted plugins, includeInTotal, and tone priority", async () => {
    expect(normalizePluginNotification(null)).toBeNull();
    expect(normalizePluginNotification({ count: 0, dot: false })).toBeNull();
    expect(normalizePluginNotification({ count: -3 })).toBeNull();
    expect(
      normalizePluginNotification({ count: 4.9, tone: "info", summary: "  4 items  " }),
    ).toEqual({
      count: 4,
      tone: "info",
      summary: "4 items",
    });

    const DummyView = () => null;
    const alpha = makePlugin("alpha", {
      manifest: {
        id: "alpha",
        name: "Alpha",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Alpha", defaultOrder: 1 } },
      },
    });
    const beta = makePlugin("beta", {
      manifest: {
        id: "beta",
        name: "Beta",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Beta", defaultOrder: 2 } },
      },
    });
    const gamma = makePlugin("gamma", {
      manifest: {
        id: "gamma",
        name: "Gamma",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Gamma", defaultOrder: 3 } },
      },
    });
    const bgPlugin = makePlugin("bg-relay", {
      manifest: {
        id: "bg-relay",
        name: "BG Relay",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
      },
    });

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [alpha, beta, gamma, bgPlugin] }),
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration:
          options.record.id === "bg-relay" ? {} : { mainView: { Component: DummyView } },
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    });

    await usePluginStore.getState().refreshPlugins();
    const state = usePluginStore.getState();
    state.runtimeById.alpha!.host!.ui.setNotification({ count: 4, tone: "info" });
    state.runtimeById.beta!.host!.ui.setNotification({ count: 7, tone: "warning" });
    state.runtimeById.gamma!.host!.ui.setNotification({
      count: 9,
      tone: "danger",
      includeInTotal: false,
    });
    state.runtimeById["bg-relay"]!.host!.ui.setNotification({
      dot: true,
      tone: "danger",
      summary: "Disconnected",
    });

    const agg1 = aggregatePluginsNotification(
      usePluginStore.getState().plugins,
      usePluginStore.getState().runtimeById,
      usePluginStore.getState().workspacePreferences,
    );
    expect(agg1.totalCount).toBe(11);
    expect(agg1.dot).toBe(true);
    expect(agg1.tone).toBe("danger");
    expect(agg1.items.map((item) => `${item.pluginId}:${item.count}`)).toEqual([
      "alpha:4",
      "beta:7",
      "bg-relay:0",
    ]);

    // Muting bg-relay drops its danger tone so highest tone becomes warning from beta.
    usePluginStore.getState().setPluginNotificationMuted("bg-relay", true);
    const agg2 = aggregatePluginsNotification(
      usePluginStore.getState().plugins,
      usePluginStore.getState().runtimeById,
      usePluginStore.getState().workspacePreferences,
    );
    expect(agg2.totalCount).toBe(11);
    expect(agg2.dot).toBe(false);
    expect(agg2.tone).toBe("warning");
    expect(agg2.items.map((item) => item.pluginId)).toEqual(["alpha", "beta"]);
  });

  it("persists workspace preferences, orders tabs, resolves landing fallback, and cleans up on uninstall", async () => {
    const backing = new Map<string, string>();
    const mockStorage: Storage = {
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      getItem: (key) => backing.get(key) ?? null,
      key: (index) => Array.from(backing.keys())[index] ?? null,
      removeItem: (key) => {
        backing.delete(key);
      },
      setItem: (key, value) => {
        backing.set(key, value);
      },
    };
    vi.stubGlobal("localStorage", mockStorage);

    const DummyView = () => null;
    const zeta = makePlugin("zeta", {
      manifest: {
        id: "zeta",
        name: "Zeta",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Zeta", defaultOrder: 20 } },
      },
    });
    const alpha = makePlugin("alpha", {
      manifest: {
        id: "alpha",
        name: "Alpha",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Alpha", defaultOrder: 10 } },
      },
    });
    const noOrder = makePlugin("beta", {
      manifest: {
        id: "beta",
        name: "Beta",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
        contributes: { tab: { label: "Beta" } },
      },
    });
    const bgOnly = makePlugin("bg-only", {
      manifest: {
        id: "bg-only",
        name: "BG Only",
        version: "1.0.0",
        apiVersion: 1,
        ui: { entry: "ui.mjs" },
      },
    });

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [zeta, alpha, noOrder, bgOnly] }),
      uninstallPlugin: async (id) => ({ uninstalled: id }),
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: options.record.id === "bg-only" ? {} : { mainView: { Component: DummyView } },
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    });

    await usePluginStore.getState().refreshPlugins();

    // Default ordering respects defaultOrder ascending then alphabetical label, excluding bg-only.
    expect(
      resolveOrderedTabPlugins(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ).map((p) => p.id),
    ).toEqual(["alpha", "zeta", "beta"]);

    // Moving zeta up reorders to [zeta, alpha, beta] and persists to localStorage.
    usePluginStore.getState().moveTabPlugin("zeta", "up");
    expect(usePluginStore.getState().workspacePreferences.tabOrder).toEqual([
      "zeta",
      "alpha",
      "beta",
    ]);
    expect(loadPersistedWorkspacePreferences().tabOrder).toEqual(["zeta", "alpha", "beta"]);

    // Default landing resolution: fixed vs lastActive vs fallback.
    usePluginStore.getState().setLandingMode("fixed");
    usePluginStore.getState().setDefaultPluginId("beta");
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ),
    ).toBe("beta");

    usePluginStore.getState().setLandingMode("lastActive");
    usePluginStore.getState().setLastActivePluginId("alpha");
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ),
    ).toBe("alpha");

    // Stale lastActive falls back to defaultPluginId, and stale default falls back to first ordered tab.
    usePluginStore.getState().setLastActivePluginId("removed");
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ),
    ).toBe("beta");

    usePluginStore.getState().setDefaultPluginId("also-removed");
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ),
    ).toBe("zeta");

    // Hidden tabs are skipped for default landing when visible tabs exist, and fall back gracefully if all tabs are hidden.
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        {
          ...usePluginStore.getState().workspacePreferences,
          landingMode: "fixed",
          defaultPluginId: "zeta",
          hiddenTabIds: ["zeta"],
        },
      ),
    ).toBe("alpha");
    expect(
      resolveDefaultWorkspacePluginId(
        usePluginStore.getState().plugins,
        usePluginStore.getState().runtimeById,
        {
          ...usePluginStore.getState().workspacePreferences,
          landingMode: "fixed",
          defaultPluginId: "beta",
          hiddenTabIds: ["zeta", "alpha", "beta"],
        },
      ),
    ).toBe("beta");

    // No eligible plugins returns null (falls back to workspace settings view).
    expect(
      resolveDefaultWorkspacePluginId(
        [bgOnly],
        usePluginStore.getState().runtimeById,
        usePluginStore.getState().workspacePreferences,
      ),
    ).toBeNull();

    // Workspace settings open/close/toggle and target nonce handling.
    expect(usePluginStore.getState().workspaceSettingsOpen).toBe(false);
    expect(usePluginStore.getState().workspaceSettingsTarget).toBeNull();
    usePluginStore.getState().openWorkspaceSettings();
    expect(usePluginStore.getState().workspaceSettingsOpen).toBe(true);
    expect(usePluginStore.getState().workspaceSettingsTarget).toBeNull();

    // Opening with target sets workspaceSettingsTarget and increments nonce on repeat calls.
    usePluginStore.getState().openWorkspaceSettings({
      section: "plugin",
      pluginId: "alpha",
      search: { tab: "vpn" },
    });
    const firstTarget = usePluginStore.getState().workspaceSettingsTarget;
    expect(firstTarget).toMatchObject({
      section: "plugin",
      pluginId: "alpha",
      search: { tab: "vpn" },
    });
    expect(firstTarget?.nonce).toBeGreaterThan(0);

    usePluginStore.getState().openWorkspaceSettings({
      section: "plugin",
      pluginId: "alpha",
      search: { tab: "vpn" },
    });
    const secondTarget = usePluginStore.getState().workspaceSettingsTarget;
    expect(secondTarget?.nonce).toBe((firstTarget?.nonce ?? 0) + 1);

    // Non-target objects (e.g. a DOM MouseEvent from onClick={openWorkspaceSettings}) are ignored.
    usePluginStore.getState().openWorkspaceSettings({ type: "click" } as never);
    expect(usePluginStore.getState().workspaceSettingsTarget).toEqual(secondTarget);

    // Closing / toggling off resets workspaceSettingsTarget to null.
    usePluginStore.getState().toggleWorkspaceSettings();
    expect(usePluginStore.getState().workspaceSettingsOpen).toBe(false);
    expect(usePluginStore.getState().workspaceSettingsTarget).toBeNull();

    // Hidden tabs and uninstall cleanup.
    usePluginStore.getState().setTabHidden("beta", true);
    usePluginStore.getState().setPluginNotificationMuted("beta", true);
    usePluginStore.getState().setDefaultPluginId("beta");
    await usePluginStore.getState().uninstallPlugin("beta");
    const afterUninstall = loadPersistedWorkspacePreferences();
    expect(afterUninstall.tabOrder).toEqual(["zeta", "alpha"]);
    expect(afterUninstall.hiddenTabIds).toEqual([]);
    expect(afterUninstall.mutedNotificationIds).toEqual([]);
    expect(afterUninstall.defaultPluginId).toBeNull();

    // Corrupt workspace prefs sanitize safely.
    backing.set(
      PLUGIN_WORKSPACE_PREFS_STORAGE_KEY,
      JSON.stringify({
        tabOrder: ["a", 123, "a", "  b  ", ""],
        hiddenTabIds: ["x", null, "x"],
        landingMode: "invalid-mode",
        defaultPluginId: "   ",
        lastActivePluginId: "  alpha ",
        mutedNotificationIds: ["m1", "m1"],
      }),
    );
    expect(loadPersistedWorkspacePreferences()).toEqual({
      tabOrder: ["a", "b"],
      hiddenTabIds: ["x"],
      landingMode: "fixed",
      defaultPluginId: null,
      lastActivePluginId: "alpha",
      mutedNotificationIds: ["m1"],
    });
  });

  it("supports inter-plugin services, bus events, cold-start invoke wait, and reload/disable cleanup", async () => {
    const caller = makePlugin("caller-plugin");
    const provider = makePlugin("provider-plugin");
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });

    let coldStartInvokePromise: Promise<unknown> | null = null;
    const busReceived: Array<{ from: string; topic: string; payload: unknown }> = [];
    const availabilityChanges: number[] = [];

    const activateMock = vi.fn(
      async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
        if (options.record.id === "caller-plugin") {
          options.host.bus.on("provider-plugin:*", (event) => {
            busReceived.push({ from: event.from, topic: event.topic, payload: event.payload });
          });
          options.host.plugins.subscribeAvailability(() => {
            availabilityChanges.push(options.host.plugins.listAvailable().length);
          });
          // Kick off invoke while provider-plugin is still loading.
          coldStartInvokePromise = options.host.plugins.invoke(
            "provider-plugin",
            "status.get",
            { detail: true },
            { timeoutMs: 2000 },
          );
          return {
            pluginId: options.record.id,
            manifest: options.record.manifest!,
            reloadNonce: options.record.reloadNonce,
            registration: { mainView: { Component: () => null } },
            host: options.host,
            deactivate: async () => {
              options.onCleanup?.();
            },
          };
        }

        // Delay initial activation of provider-plugin to test cold-boot wait.
        if (options.record.reloadNonce === 1) {
          await providerGate;
        }
        const nonce = options.record.reloadNonce;
        return {
          pluginId: options.record.id,
          manifest: options.record.manifest!,
          reloadNonce: nonce,
          registration: {
            mainView: { Component: () => null },
            services: {
              "status.get": (payload, ctx) => ({
                nonce,
                from: ctx.from,
                detail: (payload as { detail?: boolean } | undefined)?.detail === true,
              }),
            },
          },
          host: options.host,
          deactivate: async () => {
            options.onCleanup?.();
          },
        };
      },
    );

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [caller, provider] }),
      reloadPluginRemote: async (id) => ({
        plugin: makePlugin(id, { reloadNonce: 2 }),
      }),
      setPluginEnabled: async (id, enabled) => ({
        plugin: makePlugin(id, { enabled, reloadNonce: 2 }),
      }),
      activatePluginRecord: activateMock,
    });

    const refreshPromise = usePluginStore.getState().refreshPlugins();
    setTimeout(() => releaseProvider(), 20);
    await refreshPromise;

    const coldRes = await coldStartInvokePromise;
    expect(coldRes).toEqual({
      ok: true,
      data: { nonce: 1, from: "caller-plugin", detail: true },
    });

    const callerHost = usePluginStore.getState().runtimeById["caller-plugin"]!.host!;
    const providerHost = usePluginStore.getState().runtimeById["provider-plugin"]!.host!;
    expect(callerHost.plugins.isAvailable("provider-plugin")).toBe(true);
    expect(
      callerHost.plugins.listAvailable().find((item) => item.id === "provider-plugin")?.services,
    ).toEqual(["status.get"]);
    expect(availabilityChanges.length).toBeGreaterThan(0);

    providerHost.bus.emit("provider-plugin:updated", { seq: 1 });
    expect(busReceived).toEqual([
      { from: "provider-plugin", topic: "provider-plugin:updated", payload: { seq: 1 } },
    ]);

    // Hot reload replaces the service implementation cleanly.
    await usePluginStore.getState().reloadPlugin("provider-plugin");
    const afterReload = await callerHost.plugins.invoke("provider-plugin", "status.get", {
      detail: false,
    });
    expect(afterReload).toEqual({
      ok: true,
      data: { nonce: 2, from: "caller-plugin", detail: false },
    });

    // Disabling provider removes availability and makes invoke degrade to not_installed.
    await usePluginStore.getState().enablePlugin("provider-plugin", false);
    expect(callerHost.plugins.isAvailable("provider-plugin")).toBe(false);
    const afterDisable = await callerHost.plugins.invoke("provider-plugin", "status.get");
    expect(afterDisable).toMatchObject({ ok: false, code: "not_installed" });

    // Disabling caller cleans up its bus listeners automatically.
    await usePluginStore.getState().enablePlugin("caller-plugin", false);
    providerHost.bus.emit("provider-plugin:updated", { seq: 2 });
    expect(busReceived).toHaveLength(1);
  });

  it("reloads all enabled plugins in one sync pass while skipping disabled plugins", async () => {
    const alpha = makePlugin("alpha", { reloadNonce: 1 });
    const beta = makePlugin("beta", { reloadNonce: 1 });
    const disabled = makePlugin("gamma", { enabled: false, reloadNonce: 1 });

    const reloadRemoteMock = vi.fn(async (id: string) => ({
      plugin: makePlugin(id, { reloadNonce: 2 }),
    }));
    const activateMock = vi.fn(
      async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {},
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    );

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [alpha, beta, disabled] }),
      reloadPluginRemote: reloadRemoteMock,
      activatePluginRecord: activateMock,
    });

    await usePluginStore.getState().refreshPlugins();
    activateMock.mockClear();

    const originalSync = usePluginStore.getState().syncLoadedPlugins;
    const syncSpy = vi.fn(originalSync);
    usePluginStore.setState({ syncLoadedPlugins: syncSpy });
    try {
      const result = await usePluginStore.getState().reloadPlugins();

      expect(reloadRemoteMock).toHaveBeenCalledTimes(2);
      expect(reloadRemoteMock).toHaveBeenCalledWith("alpha");
      expect(reloadRemoteMock).toHaveBeenCalledWith("beta");
      expect(result.attempted).toEqual(["alpha", "beta"]);
      expect(result.succeeded.map((p) => p.id)).toEqual(["alpha", "beta"]);
      expect(result.failed).toEqual([]);
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy.mock.calls[0]?.[1]?.forceReloadIds).toEqual(new Set(["alpha", "beta"]));
      expect(usePluginStore.getState().runtimeById.alpha?.loadedNonce).toBe(2);
      expect(usePluginStore.getState().runtimeById.beta?.loadedNonce).toBe(2);
      expect(usePluginStore.getState().runtimeById.gamma).toBeUndefined();
      expect(usePluginStore.getState().reloadingPluginIds).toEqual([]);
    } finally {
      usePluginStore.setState({ syncLoadedPlugins: originalSync });
    }
  });

  it("handles partial and complete failures in reloadPlugins without blocking healthy plugins", async () => {
    const alpha = makePlugin("alpha", { reloadNonce: 1 });
    const broken = makePlugin("broken", { reloadNonce: 1 });

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [alpha, broken] }),
      reloadPluginRemote: async (id) => {
        if (id === "broken") {
          throw new Error("backend restart failed");
        }
        return { plugin: makePlugin(id, { reloadNonce: 2 }) };
      },
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {},
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    });

    await usePluginStore.getState().refreshPlugins();

    const originalSync = usePluginStore.getState().syncLoadedPlugins;
    const syncSpy = vi.fn(originalSync);
    usePluginStore.setState({ syncLoadedPlugins: syncSpy });
    try {
      const partial = await usePluginStore.getState().reloadPlugins();
      expect(partial.attempted).toEqual(["alpha", "broken"]);
      expect(partial.succeeded.map((p) => p.id)).toEqual(["alpha"]);
      expect(partial.failed).toEqual([{ pluginId: "broken", error: "backend restart failed" }]);
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy.mock.calls[0]?.[1]?.forceReloadIds).toEqual(new Set(["alpha"]));
      expect(usePluginStore.getState().runtimeById.alpha?.loadedNonce).toBe(2);
      expect(usePluginStore.getState().reloadingPluginIds).toEqual([]);

      // When every remote call fails, skip syncLoadedPlugins completely.
      syncSpy.mockClear();
      __setPluginStoreDepsForTests({
        reloadPluginRemote: async () => {
          throw new Error("server unreachable");
        },
      });
      const allFailed = await usePluginStore.getState().reloadPlugins();
      expect(allFailed.attempted).toEqual(["alpha", "broken"]);
      expect(allFailed.succeeded).toEqual([]);
      expect(allFailed.failed).toHaveLength(2);
      expect(syncSpy).not.toHaveBeenCalled();
      expect(usePluginStore.getState().reloadingPluginIds).toEqual([]);
    } finally {
      usePluginStore.setState({ syncLoadedPlugins: originalSync });
    }
  });

  it("no-ops when no plugins are enabled and guards against duplicate in-flight reloads", async () => {
    const disabledOnly = makePlugin("off", { enabled: false });
    const reloadRemoteMock = vi.fn(async (id: string) => ({
      plugin: makePlugin(id, { reloadNonce: 2 }),
    }));

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [disabledOnly] }),
      reloadPluginRemote: reloadRemoteMock,
    });

    await usePluginStore.getState().refreshPlugins();
    const emptyResult = await usePluginStore.getState().reloadPlugins();
    expect(emptyResult).toEqual({ attempted: [], succeeded: [], failed: [] });
    expect(reloadRemoteMock).not.toHaveBeenCalled();

    // Seed one enabled plugin and block its remote reload to test duplicate guard.
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const alpha = makePlugin("alpha", { reloadNonce: 1 });
    const gatedReloadMock = vi.fn(async (id: string) => {
      await reloadGate;
      return { plugin: makePlugin(id, { reloadNonce: 2 }) };
    });

    __setPluginStoreDepsForTests({
      listPlugins: async () => ({ apiVersion: 1, plugins: [alpha] }),
      reloadPluginRemote: gatedReloadMock,
      activatePluginRecord: async (options) => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {},
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      }),
    });

    await usePluginStore.getState().refreshPlugins();
    const firstPromise = usePluginStore.getState().reloadPlugins(["alpha", "alpha"]);
    expect(usePluginStore.getState().reloadingPluginIds).toEqual(["alpha"]);

    // Overlapping second call filters out already-reloading IDs.
    const duplicateResult = await usePluginStore.getState().reloadPlugins();
    expect(duplicateResult).toEqual({ attempted: [], succeeded: [], failed: [] });
    expect(gatedReloadMock).toHaveBeenCalledTimes(1);

    releaseReload();
    const firstResult = await firstPromise;
    expect(firstResult.attempted).toEqual(["alpha"]);
    expect(firstResult.succeeded).toHaveLength(1);
    expect(usePluginStore.getState().reloadingPluginIds).toEqual([]);
  });

  it("emits summary toasts via reloadAllPluginsWithToast for success, partial failure, all failure, and no-op", async () => {
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      // No enabled plugins -> no toast.
      const noop = await reloadAllPluginsWithToast();
      expect(noop.attempted).toEqual([]);
      expect(toastSpy).not.toHaveBeenCalled();

      const alpha = makePlugin("alpha", { reloadNonce: 1 });
      const beta = makePlugin("beta", { reloadNonce: 1 });
      __setPluginStoreDepsForTests({
        listPlugins: async () => ({ apiVersion: 1, plugins: [alpha, beta] }),
        reloadPluginRemote: async (id) => ({ plugin: makePlugin(id, { reloadNonce: 2 }) }),
        activatePluginRecord: async (options) => ({
          pluginId: options.record.id,
          manifest: options.record.manifest!,
          reloadNonce: options.record.reloadNonce,
          registration: {},
          host: options.host,
          deactivate: async () => {
            options.onCleanup?.();
          },
        }),
      });

      await usePluginStore.getState().refreshPlugins();

      // All succeeded (plural)
      await reloadAllPluginsWithToast();
      expect(toastSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "success",
          title: "Reloaded 2 plugins",
        }),
      );

      // Partial failure
      __setPluginStoreDepsForTests({
        reloadPluginRemote: async (id) => {
          if (id === "beta") throw new Error("boom");
          return { plugin: makePlugin(id, { reloadNonce: 3 }) };
        },
      });
      await reloadAllPluginsWithToast();
      expect(toastSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "Reloaded 1 of 2 plugins",
          description: "Plugin beta: boom",
        }),
      );

      // All failed
      __setPluginStoreDepsForTests({
        reloadPluginRemote: async () => {
          throw new Error("offline");
        },
      });
      await reloadAllPluginsWithToast();
      expect(toastSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Failed to reload 2 plugins",
          description: "Plugin alpha: offline; Plugin beta: offline",
        }),
      );
    } finally {
      toastSpy.mockRestore();
    }
  });
});
