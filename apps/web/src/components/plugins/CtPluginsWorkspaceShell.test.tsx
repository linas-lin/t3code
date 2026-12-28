import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { StateCreator } from "zustand";

const testState = vi.hoisted(() => ({
  navigate: vi.fn(),
  statesByInstance: new Map<string, unknown[]>(),
  currentInstance: "root",
  hookCursor: 0,
}));

const hookRuntime = {
  resetAll() {
    testState.statesByInstance.clear();
    testState.currentInstance = "root";
    testState.hookCursor = 0;
  },
  withInstance<T>(instanceKey: string, renderFn: () => T): T {
    const prevInstance = testState.currentInstance;
    const prevCursor = testState.hookCursor;
    testState.currentInstance = instanceKey;
    testState.hookCursor = 0;
    try {
      return renderFn();
    } finally {
      testState.currentInstance = prevInstance;
      testState.hookCursor = prevCursor;
    }
  },
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const key = testState.currentInstance;
    const idx = testState.hookCursor++;
    let slots = testState.statesByInstance.get(key);
    if (!slots) {
      slots = [];
      testState.statesByInstance.set(key, slots);
    }
    if (!(idx in slots)) {
      slots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const target = testState.statesByInstance.get(key);
      if (!target) return;
      const prev = target[idx] as T;
      target[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
    };
    return [slots[idx] as T, setState];
  },
};

vi.mock("react/compiler-runtime", () => ({
  c: (size: number) => new Array(size),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => hookRuntime.useState(initial),
    useEffect: () => {},
    useRef: <T,>(current: T) => ({ current }),
  };
});

vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zustand")>();
  const createImpl = <T,>(initializer: StateCreator<T>) => {
    const api = actual.createStore<T>()(initializer);
    const useBoundStore = <U = T,>(selector?: (state: T) => U): U =>
      selector ? selector(api.getState()) : (api.getState() as unknown as U);
    return Object.assign(useBoundStore, api);
  };
  return {
    ...actual,
    create: <T,>(initializer?: StateCreator<T>) =>
      initializer ? createImpl(initializer) : createImpl,
  };
});

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => testState.navigate,
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return {
    ...gt,
    T: ({ children }: { children?: ReactNode }) => children ?? null,
    Var: ({ children }: { children?: ReactNode }) => children ?? null,
    useGT: () => sourceGT,
  };
});

vi.mock("../ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/tooltip")>()),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  TooltipTrigger: ({ render }: { render?: ReactElement }) =>
    render && isValidElement(render) ? render : null,
  TooltipPopup: () => null,
}));

vi.mock("../ui/menu", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/menu")>()),
  Menu: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  MenuTrigger: ({ render }: { render?: ReactElement }) =>
    render && isValidElement(render) ? render : null,
  MenuPopup: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  MenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement("div", { role: "menuitem", onClick }, children),
  MenuItemLabel: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));

// Reads server and settings state this suite does not set up.
vi.mock("./PluginAuthSessionSection", () => ({ PluginAuthSessionSection: () => null }));

import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { CtPluginsSettingsPanel } from "./CtPluginsSettingsPanel";
import { PluginSettingsView } from "./PluginSettingsView";
import { CtPluginsTopBar } from "./CtPluginsTopBar";
import { CtPluginsWorkspaceShell } from "./CtPluginsWorkspaceShell";
import { usePluginCommandItems } from "./pluginCommandItems";
import { PluginWorkspaceBindingCard } from "./PluginWorkspaceBindingCard";
import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import { __setPluginStoreDepsForTests, usePluginStore } from "./pluginStore";
import type {
  CtPluginRegistration,
  PluginRecordView,
  PluginWorkspaceBindingView,
} from "./pluginTypes";

function makePlugin(
  id: string,
  label: string,
  options: {
    readonly hasTab?: boolean;
    readonly enabled?: boolean;
    readonly workspaceBinding?: PluginWorkspaceBindingView;
  } = {},
): PluginRecordView {
  const { hasTab = true, enabled = true } = options;
  return {
    id,
    source: { kind: "local", path: `/plugins/${id}` },
    rootDir: `/state/plugins/${id}`,
    enabled,
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    reloadNonce: 1,
    manifest: {
      id,
      name: label,
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: hasTab
        ? { tab: { label, icon: "puzzle" }, slots: ["tab", "mainView", "settings"] }
        : { slots: ["settings"] },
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
    ...(options.workspaceBinding ? { workspaceBinding: options.workspaceBinding } : {}),
  };
}

async function seedPlugins(
  items: ReadonlyArray<{
    readonly record: PluginRecordView;
    readonly registration: CtPluginRegistration;
  }>,
) {
  const byId = new Map(items.map((item) => [item.record.id, item] as const));
  __setPluginStoreDepsForTests({
    listPlugins: async () => ({
      apiVersion: 1,
      plugins: items.map((item) => item.record),
    }),
    detectPluginWorkspace: async (pluginId) => ({
      plugin: byId.get(pluginId)!.record,
      candidates: [],
      autoBound: false,
    }),
    activatePluginRecord: async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
      const match = byId.get(options.record.id)!;
      return {
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: match.registration,
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      };
    },
  });
  await usePluginStore.getState().refreshPlugins();
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const matches: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (value: ReactNode) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isValidElement<Record<string, unknown>>(value)) return;
    if (predicate(value)) matches.push(value);
    if ("render" in value.props) {
      visit(value.props.render as ReactNode);
    }
    visit(value.props.children as ReactNode);
  };
  visit(node);
  return matches;
}

describe("CtPluginsWorkspaceShell & CtPluginsSettingsPanel", () => {
  beforeEach(async () => {
    testState.navigate.mockReset();
    hookRuntime.resetAll();
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    hookRuntime.resetAll();
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("renders unified TopBar, preserves keepAlive panes with hidden toggling, and toggles settings overlay", async () => {
    await seedPlugins([
      {
        record: makePlugin("alpha", "Alpha"),
        registration: {
          mainView: {
            keepAlive: true,
            Component: ({ active }) =>
              createElement("div", { "data-view": "alpha" }, `AlphaView:${active ? "on" : "off"}`),
          },
        },
      },
      {
        record: makePlugin("beta", "Beta"),
        registration: {
          mainView: {
            keepAlive: false,
            Component: () => createElement("div", { "data-view": "beta" }, "BetaView"),
          },
        },
      },
    ]);

    // Active on alpha: TopBar + keepAlive alpha active.
    const alphaHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "alpha",
        routeSearch: {},
      }),
    );
    expect(alphaHtml).toContain('data-slot="ct-plugins-topbar"');
    expect(alphaHtml).toContain("AlphaView:on");
    expect(alphaHtml).not.toContain("BetaView");
    expect(alphaHtml).not.toContain('data-slot="ct-plugins-settings-overlay"');

    // Switch to beta: keepAlive alpha stays mounted in DOM (hidden, active=false) while beta mounts.
    const betaHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "beta",
        routeSearch: {},
      }),
    );
    expect(betaHtml).toContain("AlphaView:off");
    expect(betaHtml).toContain("BetaView");

    // Off workspace route: keepAlive alpha still stays mounted inside hidden shell without TopBar.
    const offRouteHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: false,
        activePluginId: null,
        routeSearch: {},
      }),
    );
    expect(offRouteHtml).toContain('data-slot="ct-plugins-workspace"');
    expect(offRouteHtml).toContain('data-active="false"');
    expect(offRouteHtml).toContain("AlphaView:off");
    expect(offRouteHtml).not.toContain('data-slot="ct-plugins-topbar"');

    // Opening workspace settings renders overlay over workspace body.
    usePluginStore.getState().openWorkspaceSettings();
    const settingsOpenHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "alpha",
        routeSearch: {},
      }),
    );
    expect(settingsOpenHtml).toContain('data-slot="ct-plugins-settings-overlay"');
    expect(settingsOpenHtml).toContain('data-slot="ct-plugins-settings-panel"');
    expect(settingsOpenHtml).toContain("AlphaView:off");
  });

  it("falls back to workspace settings panel on /plugins when no plugin provides a mainView", async () => {
    await seedPlugins([
      {
        record: makePlugin("bg-relay", "BG Relay", { hasTab: false }),
        registration: {
          settings: {
            Component: () => createElement("div", null, "BG Relay Config"),
          },
        },
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: null,
        routeSearch: {},
      }),
    );
    expect(html).toContain('data-slot="ct-plugins-settings-overlay"');
    expect(html).toContain('data-settings-nav="plugin:bg-relay"');
  });

  it("updates landing mode, default plugin, tab order, tab visibility, notification muting, and renders background plugin settings in CtPluginsSettingsPanel", async () => {
    const onClose = vi.fn();
    await seedPlugins([
      {
        record: makePlugin("alpha", "Alpha"),
        registration: { mainView: { Component: () => null } },
      },
      {
        record: makePlugin("beta", "Beta"),
        registration: { mainView: { Component: () => null } },
      },
      {
        record: makePlugin("bg-relay", "BG Relay", { hasTab: false }),
        registration: {
          settings: {
            title: "Slack Relay Config",
            Component: () => createElement("div", { "data-bg-config": "true" }, "BG Config Body"),
          },
        },
      },
    ]);

    const renderPanel = () =>
      hookRuntime.withInstance("panel", () =>
        CtPluginsSettingsPanel({
          canClose: true,
          onClose,
          initialSection: { kind: "general" },
        }),
      );

    let tree = renderPanel();

    // 1. Change landing mode to lastActive and back to fixed, then set defaultPluginId to beta.
    const selects = findElements(tree, (el) => el.type === Select);
    const landingSelect = selects[0]!;
    (landingSelect.props.onValueChange as (next: string) => void)("lastActive");
    expect(usePluginStore.getState().workspacePreferences.landingMode).toBe("lastActive");

    (landingSelect.props.onValueChange as (next: string) => void)("fixed");
    tree = renderPanel();
    const defaultSelect = findElements(tree, (el) => el.type === Select)[1]!;
    (defaultSelect.props.onValueChange as (next: string) => void)("beta");
    expect(usePluginStore.getState().workspacePreferences.defaultPluginId).toBe("beta");

    // 2. Move beta up in tab order.
    tree = renderPanel();
    const moveBetaUp = findElements(tree, (el) => el.props["data-tab-move-up"] === "beta")[0]!;
    (moveBetaUp.props.onClick as () => void)();
    expect(usePluginStore.getState().workspacePreferences.tabOrder).toEqual(["beta", "alpha"]);

    // 3. Unpin alpha (move into More menu).
    tree = renderPanel();
    const alphaPinSwitch = findElements(
      tree,
      (el) => el.type === Switch && el.props["data-tab-pin-switch"] === "alpha",
    )[0]!;
    (alphaPinSwitch.props.onCheckedChange as (checked: boolean) => void)(false);
    expect(usePluginStore.getState().workspacePreferences.hiddenTabIds).toEqual(["alpha"]);

    // 4. Mute bg-relay from sidebar notification aggregation.
    tree = renderPanel();
    const muteSwitch = findElements(
      tree,
      (el) => el.type === Switch && el.props["data-notification-include-switch"] === "bg-relay",
    )[0]!;
    (muteSwitch.props.onCheckedChange as (checked: boolean) => void)(false);
    expect(usePluginStore.getState().workspacePreferences.mutedNotificationIds).toEqual([
      "bg-relay",
    ]);

    // 5. Switch left nav to background plugin ("bg-relay") and verify its custom settings component renders.
    const bgNavBtn = findElements(
      tree,
      (el) => el.props["data-settings-nav"] === "plugin:bg-relay",
    )[0]!;
    (bgNavBtn.props.onClick as () => void)();

    tree = renderPanel();
    const pluginView = findElements(tree, (el) => el.type === PluginSettingsView)[0]!;
    expect(pluginView.props.plugin).toMatchObject({ id: "bg-relay" });
    const pluginHtml = renderToStaticMarkup(pluginView);
    expect(pluginHtml).toContain('data-target-plugin-id="bg-relay"');
    expect(pluginHtml).not.toContain("data-plugin-id=");
    expect(pluginHtml).toContain("Slack Relay Config");
    expect(pluginHtml).toContain("BG Config Body");

    // 6. Close button invokes onClose.
    const closeBtn = findElements(
      pluginView.props.closeButton as ReactNode,
      (el) => el.props["data-slot"] === "ct-plugins-settings-close",
    )[0]!;
    (closeBtn.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  const workspaceBinding = (
    overrides: Partial<PluginWorkspaceBindingView> = {},
  ): PluginWorkspaceBindingView => ({
    declared: true,
    required: true,
    label: "ct-studio",
    scope: "collection",
    scopeKey: "repo:abc",
    status: "unbound",
    root: null,
    matchedRemote: null,
    bindingSource: null,
    invalidReason: null,
    repos: ["chancetop/ct-studio"],
    markers: [".agents/skills"],
    onboarding: "docs/ct-plugins-onboarding.md",
    onboardingAvailable: false,
    suggestedCloneUrl: "git@github.com:chancetop/ct-studio.git",
    suggestedCloneDir: "/home/me/projects/ct-studio",
    affectedPluginIds: ["tasks", "dashboard"],
    ...overrides,
  });

  it("replaces a required-but-unbound plugin's main view (and keepAlive layer) with the binding card", async () => {
    await seedPlugins([
      {
        record: makePlugin("tasks", "Tasks", { workspaceBinding: workspaceBinding() }),
        registration: {
          mainView: {
            keepAlive: true,
            Component: () => createElement("div", null, "TasksView"),
          },
        },
      },
      {
        record: makePlugin("dashboard", "Dashboard", {
          workspaceBinding: workspaceBinding({ status: "invalid", invalidReason: "gone" }),
        }),
        registration: {
          mainView: { Component: () => createElement("div", null, "DashboardView") },
        },
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "tasks",
        routeSearch: {},
      }),
    );
    expect(html).not.toContain("TasksView");
    expect(html).not.toContain('data-slot="plugin-keep-alive-layer"');
    expect(html).toContain('data-slot="ct-plugin-workspace-required"');
    expect(html).toContain('data-slot="plugin-workspace-binding"');
    expect(html).toContain('data-status="unbound"');
    expect(html).toContain("Tasks needs a workspace");
    expect(html).toContain("Clone repository");
    expect(html).toContain("Shared by: Tasks, Dashboard");

    const invalidHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "dashboard",
        routeSearch: {},
      }),
    );
    expect(invalidHtml).not.toContain("DashboardView");
    expect(invalidHtml).toContain("The bound directory is no longer usable: gone");
  });

  it("renders the plugin normally once bound, or when the binding is optional", async () => {
    await seedPlugins([
      {
        record: makePlugin("tasks", "Tasks", {
          workspaceBinding: workspaceBinding({ status: "bound", root: "/home/me/ct-studio" }),
        }),
        registration: {
          mainView: { Component: () => createElement("div", null, "TasksView") },
        },
      },
      {
        record: makePlugin("optional", "Optional", {
          workspaceBinding: workspaceBinding({ required: false, scopeKey: "plugin:optional" }),
        }),
        registration: {
          mainView: { Component: () => createElement("div", null, "OptionalView") },
        },
      },
    ]);

    for (const [id, text] of [
      ["tasks", "TasksView"],
      ["optional", "OptionalView"],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(CtPluginsWorkspaceShell, {
          isWorkspaceRoute: true,
          activePluginId: id,
          routeSearch: {},
        }),
      );
      expect(html).toContain(text);
      expect(html).not.toContain('data-slot="ct-plugin-workspace-required"');
    }
  });

  it("keeps plugin-scoped bound bindings compact on the plugin settings page until Manage directory is toggled", async () => {
    const ownBinding = workspaceBinding({
      scope: "plugin",
      scopeKey: "plugin:tasks",
      status: "bound",
      root: "/home/me/ct-studio",
      matchedRemote: "git@github-linas:linas-lin/ct-studio.git",
      onboardingAvailable: true,
      affectedPluginIds: ["tasks"],
    });
    const tasksPlugin = makePlugin("tasks", "Tasks", { workspaceBinding: ownBinding });
    await seedPlugins([{ record: tasksPlugin, registration: {} }]);

    const html = renderToStaticMarkup(
      createElement(CtPluginsSettingsPanel, {
        canClose: true,
        onClose: () => {},
        initialSection: { kind: "plugin", pluginId: "tasks" },
      }),
    );
    expect(html).toContain('data-slot="plugin-workspace-binding"');
    expect(html).toContain('data-status="bound"');
    expect(html).toContain("/home/me/ct-studio");
    expect(html).toContain('data-slot="plugin-workspace-onboarding"');
    expect(html).toContain('data-slot="plugin-workspace-manage-toggle"');
    // Low-frequency details/actions stay collapsed until Manage directory is expanded.
    expect(html).not.toContain("git@github-linas:linas-lin/ct-studio.git");
    expect(html).not.toContain('data-slot="plugin-workspace-unbind"');
    expect(html).not.toContain("Clone repository");

    const renderCard = () =>
      hookRuntime.withInstance("plugin-bound-card", () =>
        PluginWorkspaceBindingCard({ plugin: tasksPlugin, binding: ownBinding }),
      );
    const collapsedTree = renderCard();
    const toggle = findElements(
      collapsedTree,
      (el) => el.props["data-slot"] === "plugin-workspace-manage-toggle",
    )[0]!;
    (toggle.props.onClick as () => void)();

    const expandedTree = renderCard();
    expect(
      findElements(expandedTree, (el) => el.props["data-slot"] === "plugin-workspace-manage-panel"),
    ).toHaveLength(1);
    expect(
      findElements(expandedTree, (el) => el.props["data-slot"] === "plugin-workspace-unbind"),
    ).toHaveLength(1);
    expect(
      findElements(expandedTree, (el) => el.props["data-slot"] === "plugin-workspace-detect"),
    ).toHaveLength(1);
    expect(
      findElements(expandedTree, (el) => el.props["data-slot"] === "plugin-workspace-choose"),
    ).toHaveLength(1);
  });

  it("hides bound collection binding cards on individual plugin pages and exposes a header chip to Manage plugins", async () => {
    const shared = { affectedPluginIds: ["tasks", "inbox"] };
    await seedPlugins([
      {
        record: makePlugin("tasks", "Tasks", {
          workspaceBinding: workspaceBinding({
            ...shared,
            status: "bound",
            root: "/home/me/ct-studio",
          }),
        }),
        registration: {},
      },
      {
        record: makePlugin("inbox", "Inbox", {
          workspaceBinding: workspaceBinding({
            ...shared,
            required: false,
            status: "bound",
            root: "/home/me/ct-studio",
          }),
        }),
        registration: {},
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(CtPluginsSettingsPanel, {
        canClose: true,
        onClose: () => {},
        initialSection: { kind: "plugin", pluginId: "tasks" },
      }),
    );
    expect(html).not.toContain('data-slot="plugin-workspace-binding"');
    expect(html).toContain('data-slot="plugin-workspace-header-chip"');
    expect(html).toContain("ct-studio");

    const renderPanel = () =>
      hookRuntime.withInstance("shared-panel", () =>
        CtPluginsSettingsPanel({
          canClose: true,
          onClose: () => {},
          initialSection: { kind: "plugin", pluginId: "tasks" },
        }),
      );
    // The chip leads to the shared list, where the collection binding is managed.
    const view = findElements(renderPanel(), (el) => el.type === PluginSettingsView)[0]!;
    (view.props.onManagePlugins as () => void)();
    const manageSection = findElements(
      renderPanel(),
      (el) => el.props["data-slot"] === "ct-plugins-settings-manage",
    );
    expect(manageSection).toHaveLength(1);
  });

  it("shows binding card on plugin settings only when collection binding is required and unbound, and stays silent when optional", async () => {
    const shared = { affectedPluginIds: ["tasks", "inbox"] };
    await seedPlugins([
      {
        record: makePlugin("tasks", "Tasks", {
          workspaceBinding: workspaceBinding({ ...shared, required: true, status: "unbound" }),
        }),
        registration: {},
      },
      {
        record: makePlugin("inbox", "Inbox", {
          workspaceBinding: workspaceBinding({ ...shared, required: false, status: "unbound" }),
        }),
        registration: {},
      },
    ]);

    const reqHtml = renderToStaticMarkup(
      createElement(CtPluginsSettingsPanel, {
        canClose: true,
        onClose: () => {},
        initialSection: { kind: "plugin", pluginId: "tasks" },
      }),
    );
    expect(reqHtml).toContain('data-slot="plugin-workspace-binding"');
    expect(reqHtml).toContain('data-slot="plugin-workspace-open-manage"');
    expect(reqHtml).toContain("Clone repository");
    expect(reqHtml).not.toContain('data-slot="plugin-workspace-header-chip"');

    const optHtml = renderToStaticMarkup(
      createElement(CtPluginsSettingsPanel, {
        canClose: true,
        onClose: () => {},
        initialSection: { kind: "plugin", pluginId: "inbox" },
      }),
    );
    expect(optHtml).not.toContain('data-slot="plugin-workspace-binding"');
    expect(optHtml).not.toContain('data-slot="plugin-workspace-header-chip"');
  });

  it("hides TopBar reload-all shortcut when no plugins are enabled and invokes reloadPlugins when clicked", async () => {
    // Only disabled plugin -> shortcut hidden in TopBar.
    await seedPlugins([
      {
        record: makePlugin("off", "Off", { enabled: false }),
        registration: {},
      },
    ]);
    const disabledHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: null,
        routeSearch: {},
      }),
    );
    expect(disabledHtml).not.toContain('data-slot="ct-plugins-reload-all"');

    // Enabled plugins -> shortcut rendered before settings toggle and triggers reloadPlugins on click.
    await seedPlugins([
      {
        record: makePlugin("alpha", "Alpha"),
        registration: { mainView: { Component: () => createElement("div", null, "AlphaView") } },
      },
    ]);
    const enabledHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "alpha",
        routeSearch: {},
      }),
    );
    const reloadIdx = enabledHtml.indexOf('data-slot="ct-plugins-reload-all"');
    const settingsIdx = enabledHtml.indexOf('data-slot="ct-plugins-settings-toggle"');
    expect(reloadIdx).toBeGreaterThan(-1);
    expect(settingsIdx).toBeGreaterThan(reloadIdx);

    const onReloadAll = vi.fn();
    const topBarTree = hookRuntime.withInstance("topbar", () =>
      CtPluginsTopBar({
        isWorkspaceActive: true,
        plugins: usePluginStore.getState().plugins,
        orderedTabPlugins: usePluginStore.getState().plugins,
        runtimeById: usePluginStore.getState().runtimeById,
        hiddenTabIds: [],
        activePluginId: "alpha",
        settingsOpen: false,
        reloadingAll: false,
        onReloadAll,
        onSelectPlugin: vi.fn(),
        onOpenSettings: vi.fn(),
        onToggleSettings: vi.fn(),
      }),
    );
    const reloadBtn = findElements(
      topBarTree,
      (el) => el.props["data-slot"] === "ct-plugins-reload-all",
    )[0];
    expect(reloadBtn).toBeDefined();
    expect(reloadBtn?.props.disabled).toBe(false);
    (reloadBtn!.props.onClick as () => void)();
    expect(onReloadAll).toHaveBeenCalledTimes(1);

    // Clicking TopBar reload-all through WorkspaceShell wires directly to store.reloadPlugins.
    const originalReloadPlugins = usePluginStore.getState().reloadPlugins;
    const reloadSpy = vi.fn(async () => ({
      attempted: ["alpha"],
      succeeded: [usePluginStore.getState().plugins[0]!],
      failed: [],
    }));
    usePluginStore.setState({ reloadPlugins: reloadSpy });
    try {
      const shellTree = hookRuntime.withInstance("shell-reload", () =>
        CtPluginsWorkspaceShell({
          isWorkspaceRoute: true,
          activePluginId: "alpha",
          routeSearch: {},
        }),
      );
      const topBarEl = findElements(shellTree, (el) => el.type === CtPluginsTopBar)[0];
      expect(topBarEl?.props.reloadingAll).toBe(false);
      (topBarEl!.props.onReloadAll as () => void)();
      await Promise.resolve();
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // While reloading -> TopBar button is disabled with busy label.
      usePluginStore.setState({ reloadingPluginIds: ["alpha"] });
      const busyHtml = renderToStaticMarkup(
        createElement(CtPluginsWorkspaceShell, {
          isWorkspaceRoute: true,
          activePluginId: "alpha",
          routeSearch: {},
        }),
      );
      expect(busyHtml).toContain('data-slot="ct-plugins-reload-all"');
      expect(busyHtml).toContain('aria-label="Reloading plugins..."');
      expect(busyHtml).toContain("disabled");
    } finally {
      usePluginStore.setState({ reloadPlugins: originalReloadPlugins });
    }
  });

  it("exposes Reload all CT plugins command item only when at least one plugin is enabled", async () => {
    // No plugins -> empty array.
    const emptyItems = hookRuntime.withInstance("cmd-empty", () => usePluginCommandItems("size-4"));
    expect(emptyItems).toEqual([]);

    // Only disabled plugin -> empty array.
    await seedPlugins([
      {
        record: makePlugin("off", "Off", { enabled: false }),
        registration: {},
      },
    ]);
    const disabledItems = hookRuntime.withInstance("cmd-disabled", () =>
      usePluginCommandItems("size-4"),
    );
    expect(disabledItems).toEqual([]);

    // Enabled plugin -> includes reload-all host command.
    await seedPlugins([
      {
        record: makePlugin("alpha", "Alpha"),
        registration: {},
      },
    ]);
    const originalReloadPlugins = usePluginStore.getState().reloadPlugins;
    const reloadSpy = vi.fn(async () => ({
      attempted: ["alpha"],
      succeeded: [usePluginStore.getState().plugins[0]!],
      failed: [],
    }));
    usePluginStore.setState({ reloadPlugins: reloadSpy });
    try {
      const items = hookRuntime.withInstance("cmd-enabled", () => usePluginCommandItems("size-4"));
      const reloadItem = items.find((item) => item.value === "plugin:host:reload-all");
      expect(reloadItem).toBeDefined();
      expect(reloadItem?.title).toBe("Reload all CT plugins");
      expect(reloadItem?.description).toBe("Reload all enabled CT Code plugins");
      expect(reloadItem?.searchTerms).toContain("reload");
      expect(reloadItem?.searchTerms).toContain("重载");

      await reloadItem?.run();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      usePluginStore.setState({ reloadPlugins: originalReloadPlugins });
    }
  });

  it("syncs CtPluginsSettingsPanel section and passes search prop from workspaceSettingsTarget, clearing search on manual nav change", async () => {
    const receivedSearches: Array<Readonly<Record<string, string>> | undefined> = [];
    const OpsSettingsComp = ({
      search,
    }: {
      readonly search?: Readonly<Record<string, string>> | undefined;
    }) => {
      receivedSearches.push(search);
      return createElement("div", { "data-ops-tab": search?.tab ?? "default" }, search?.tab ?? "");
    };
    const OtherSettingsComp = ({
      search,
    }: {
      readonly search?: Readonly<Record<string, string>> | undefined;
    }) => createElement("div", { "data-other-search": JSON.stringify(search ?? null) });

    await seedPlugins([
      {
        record: makePlugin("ct-ops", "CT Ops", { hasTab: false }),
        registration: { settings: { Component: OpsSettingsComp } },
      },
      {
        record: makePlugin("ct-tasks", "Tasks"),
        registration: {
          mainView: { Component: () => null },
          settings: { Component: OtherSettingsComp },
        },
      },
    ]);

    const onClose = vi.fn();
    const renderPanel = () =>
      hookRuntime.withInstance("settings-target-panel", () =>
        CtPluginsSettingsPanel({ canClose: true, onClose }),
      );

    // 1. Targeting enabled ct-ops with search opens its section and passes search prop
    usePluginStore.getState().openWorkspaceSettings({
      section: "plugin",
      pluginId: "ct-ops",
      search: { tab: "vpn" },
    });
    let tree = renderPanel();
    const pluginView = () => findElements(tree, (el) => el.type === PluginSettingsView)[0]!;
    expect(pluginView().props.plugin).toMatchObject({ id: "ct-ops" });
    renderToStaticMarkup(pluginView());
    expect(receivedSearches).toEqual([{ tab: "vpn" }]);

    // 2. Clicking another plugin in the left nav overrides target and clears search
    const tasksNavBtn = findElements(
      tree,
      (el) => el.props["data-settings-nav"] === "plugin:ct-tasks",
    )[0]!;
    (tasksNavBtn.props.onClick as () => void)();
    tree = renderPanel();
    expect(pluginView().props.plugin).toMatchObject({ id: "ct-tasks" });
    expect(pluginView().props.search).toBeUndefined();

    // 3. Re-opening settings with a new nonce switches back to ct-ops with new search
    usePluginStore.getState().openWorkspaceSettings({
      section: "plugin",
      pluginId: "ct-ops",
      search: { tab: "logs" },
    });
    tree = renderPanel();
    expect(pluginView().props.plugin).toMatchObject({ id: "ct-ops" });
    expect(pluginView().props.search).toEqual({ tab: "logs" });

    // 4. Targeting an unavailable plugin opens Manage plugins section
    usePluginStore.getState().openWorkspaceSettings({
      section: "manage",
      search: { targetPluginId: "not-installed" },
    });
    tree = renderPanel();
    const manageSection = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-settings-manage",
    )[0];
    expect(manageSection).toBeDefined();
  });
});
