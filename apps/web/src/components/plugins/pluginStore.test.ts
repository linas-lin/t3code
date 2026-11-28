import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import {
  __setPluginStoreDepsForTests,
  loadPersistedPluginLayout,
  PLUGIN_LAYOUT_STORAGE_KEY,
  PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
  resolveEffectivePluginContainer,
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
        sidebar: { label: `Plugin ${id}`, icon: "layout-grid" },
        slots: ["mainView", "commands"],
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
        options.host.ui.setBadge(3);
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
    expect(state.runtimeById.good?.badgeCount).toBe(3);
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

    expect(resolvePluginSlotVisibility(undefined, "sidebar")).toBe(true);
    expect(resolvePluginSlotVisibility({ visibility: { sidebar: false } }, "sidebar")).toBe(false);
    expect(resolvePluginSlotVisibility({ visibility: { sidebar: false } }, "rightDrawer")).toBe(
      true,
    );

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
          sidebar: { label: "Plugin dockable", icon: "layout-grid" },
          slots: ["mainView"],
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
});
