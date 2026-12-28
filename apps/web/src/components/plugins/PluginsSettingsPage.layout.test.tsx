import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { StateCreator } from "zustand";

const hookRuntime = vi.hoisted(() => {
  const statesByInstance = new Map<string, unknown[]>();
  let currentInstance = "root";
  let hookCursor = 0;

  return {
    resetAll() {
      statesByInstance.clear();
      currentInstance = "root";
      hookCursor = 0;
    },
    withInstance<T>(instanceKey: string, renderFn: () => T): T {
      const prevInstance = currentInstance;
      const prevCursor = hookCursor;
      currentInstance = instanceKey;
      hookCursor = 0;
      try {
        return renderFn();
      } finally {
        currentInstance = prevInstance;
        hookCursor = prevCursor;
      }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const key = currentInstance;
      const index = hookCursor++;
      let slots = statesByInstance.get(key);
      if (!slots) {
        slots = [];
        statesByInstance.set(key, slots);
      }
      if (!(index in slots)) {
        slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const target = statesByInstance.get(key);
        if (!target) return;
        const prev = target[index] as T;
        target[index] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [slots[index] as T, setState];
    },
  };
});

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
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(factory: () => T) => factory(),
    useRef: <T,>(current: T) => ({ current }),
    useId: () => "test-id",
    useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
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

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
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
  Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
  TooltipTrigger: ({ render }: { render?: ReactElement }) =>
    render && isValidElement(render) ? render : null,
  TooltipPopup: () => null,
}));

import { Input } from "../ui/input";
import { MenuItem } from "../ui/menu";
import { Select, SelectItem } from "../ui/select";
import { Switch } from "../ui/switch";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginLayoutPreferencesSection } from "./PluginLayoutPreferencesSection";
import {
  hasCustomPluginLayoutPreferences,
  hasPluginSettings,
  resolvePluginHealth,
  resolvePluginLayoutCapabilities,
  resolvePluginSlots,
} from "./pluginPresentation";
import { PluginSettingsView } from "./PluginSettingsView";
import { PluginsSettingsPage } from "./PluginsSettingsPage";
import {
  __setPluginStoreDepsForTests,
  resolvePluginSlotVisibility,
  usePluginStore,
  type PluginRuntimeEntry,
} from "./pluginStore";
import type {
  CtPluginHostSdk,
  CtPluginManifest,
  CtPluginRegistration,
  PluginPreferredContainer,
  PluginRecordView,
  PluginVisibilitySlot,
} from "./pluginTypes";

const DummyComponent = () => null;
const CustomSettingsSection = () => <div data-custom-settings="true">Custom settings</div>;

function makePlugin(
  id: string,
  manifestOverrides: Partial<CtPluginManifest> = {},
  recordOverrides: Partial<PluginRecordView> = {},
): PluginRecordView {
  const manifest: CtPluginManifest = {
    id,
    name: `Plugin ${id}`,
    version: "1.0.0",
    apiVersion: 1,
    ui: { entry: "ui.mjs" },
    ...manifestOverrides,
  };
  return {
    id,
    source: {
      kind: "local",
      path: `/plugins/${id}`,
    },
    rootDir: `/plugins/${id}`,
    enabled: true,
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    reloadNonce: 1,
    manifest,
    manifestError: null,
    uiReady: true,
    backend: {
      configured: false,
      activation: null,
      status: "none",
      error: null,
      startedAt: null,
    },
    ...recordOverrides,
  };
}

function makeRuntime(registration: CtPluginRegistration | null): PluginRuntimeEntry {
  return {
    status: "loaded",
    error: null,
    loadedNonce: 1,
    registration,
    host: {} as CtPluginHostSdk,
    notification: null,
    lastLoadedAt: "2026-01-01T00:00:00.000Z",
  };
}

const EXPANDABLE_COMPONENTS = new Set<string>([
  "PluginsSettingsPage",
  "PluginManagementSections",
  "PluginListRow",
  "PluginDetails",
  "DetailRow",
  "PluginInstallDialog",
  "PluginInstallForms",
  "InstallSource",
  "PluginSettingsView",
  "PluginLayoutPreferencesSection",
  "PluginWorkspaceBindingCard",
  "Tooltip",
  "TooltipTrigger",
  "TooltipPopup",
]);

function expandNode(node: ReactNode, path = "root"): ReactNode {
  if (Array.isArray(node)) {
    return node.map((child, idx) => expandNode(child, `${path}[${idx}]`));
  }
  if (!isValidElement<Record<string, unknown>>(node)) {
    return node;
  }

  if (typeof node.type === "function") {
    const fn = node.type as ((props: Record<string, unknown>) => ReactNode) & {
      displayName?: string;
      name?: string;
    };
    const name = fn.displayName ?? fn.name ?? "";
    if (EXPANDABLE_COMPONENTS.has(name)) {
      const instanceKey = `${path}/${name}:${node.key ?? ""}`;
      const rendered = hookRuntime.withInstance(instanceKey, () => fn(node.props));
      return expandNode(rendered, instanceKey);
    }
  }

  if ("children" in node.props) {
    return {
      ...node,
      props: {
        ...node.props,
        children: expandNode(node.props.children as ReactNode, `${path}.children`),
      },
    };
  }
  return node;
}

function renderPage(): ReactNode {
  return expandNode(
    hookRuntime.withInstance("root/PluginsSettingsPage", () => PluginsSettingsPage()),
    "root/PluginsSettingsPage",
  );
}

function renderSettings(pluginId: string, targetNonce: number | null = null): ReactNode {
  const plugin = usePluginStore.getState().plugins.find((item) => item.id === pluginId)!;
  return expandNode(
    <PluginSettingsView
      plugin={plugin}
      search={undefined}
      targetNonce={targetNonce}
      closeButton={null}
      onManagePlugins={() => {}}
    />,
    "root/settings",
  );
}

function click(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean) {
  const target = findFirstElement(node, predicate);
  expect(target).toBeDefined();
  (target!.props.onClick as () => void)();
}

const settingsTab = (tab: string) => (el: ReactElement<Record<string, unknown>>) =>
  el.props["data-plugin-settings-tab"] === tab;

/** Renders the list with every plugin's technical details unfolded. */
function renderPageWithDetails(): ReactNode {
  for (const item of findElements(renderPage(), (el) => el.type === MenuItem)) {
    if (extractText(item) === "Show details") (item.props.onClick as () => void)();
  }
  return renderPage();
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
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
    if (predicate(value)) {
      matches.push(value);
    }
    if ("headerAction" in value.props) {
      visit(value.props.headerAction as ReactNode);
    }
    visit(value.props.children as ReactNode);
  };
  visit(node);
  return matches;
}

function findFirstElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  return findElements(node, predicate)[0];
}

describe("PluginsSettingsPage layout preferences and slot labels", () => {
  beforeEach(async () => {
    hookRuntime.resetAll();
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    __setPluginStoreDepsForTests(null);
    hookRuntime.resetAll();
    await usePluginStore.getState().resetForTests();
  });

  it("uses the native Dev Link folder picker on desktop and offers path input on web", async () => {
    const path = "/Users/dev/demo-local";
    const plugin = makePlugin(
      "demo-local",
      { name: "Demo Local Plugin", ui: undefined },
      {
        source: { kind: "local", path },
        rootDir: path,
        uiReady: false,
      },
    );
    const inspectPluginSource = vi.fn(async () => ({
      kind: "single" as const,
      source: "local" as const,
      name: "Demo Local Plugin",
      plugin: {
        id: plugin.id,
        path: ".",
        manifest: plugin.manifest,
        manifestError: null,
        installed: false,
      },
    }));
    const installPlugin = vi.fn(async () => ({ apiVersion: 1, plugin, plugins: [plugin] }));
    __setPluginStoreDepsForTests({ inspectPluginSource, installPlugin });
    usePluginStore.setState({ initialized: true });

    const findPathInput = (tree: ReactNode) =>
      findFirstElement(
        tree,
        (el) => el.type === Input && el.props["aria-label"] === "Local plugin directory path",
      );
    const findLinkButton = (tree: ReactNode) =>
      findFirstElement(tree, (el) => el.props["data-plugin-install-local-submit"] === "true");

    vi.stubGlobal("window", {});
    let tree = renderPage();
    expect(findPathInput(tree)).toBeDefined();
    expect(extractText(findLinkButton(tree))).toContain("Link folder");

    const pickFolder = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(path);
    vi.stubGlobal("window", { desktopBridge: { pickFolder } });
    tree = renderPage();
    expect(findPathInput(tree)).toBeUndefined();
    expect(extractText(findLinkButton(tree))).toContain("Choose folder...");

    await (findLinkButton(tree)?.props.onClick as (() => Promise<void>) | undefined)?.();
    expect(pickFolder).toHaveBeenCalledTimes(1);
    expect(inspectPluginSource).not.toHaveBeenCalled();
    expect(installPlugin).not.toHaveBeenCalled();

    await (findLinkButton(renderPage())?.props.onClick as (() => Promise<void>) | undefined)?.();
    expect(pickFolder).toHaveBeenCalledTimes(2);
    expect(inspectPluginSource).toHaveBeenCalledWith({ source: "local", path });
    expect(installPlugin).toHaveBeenCalledWith({ source: "local", path, runBuild: false });
  });

  it("renders human-readable labels for the new slots on plugin cards", () => {
    const plugin = makePlugin("multi-slot", {
      contributes: {
        slots: ["rightDrawer", "headerAction", "sidebarFooter", "sidebarUtility", "composerAction"],
        sidebarUtility: { label: "Quick Access", icon: "brain" },
      },
    });
    usePluginStore.setState({
      initialized: true,
      plugins: [plugin],
      runtimeById: {
        "multi-slot": makeRuntime({
          rightDrawer: { Component: DummyComponent },
          headerAction: DummyComponent,
          sidebarFooter: DummyComponent,
          sidebarUtility: { label: "Quick Access", icon: "brain" },
          composerAction: DummyComponent,
        }),
      },
    });

    expect(resolvePluginSlots(plugin, usePluginStore.getState().runtimeById["multi-slot"])).toEqual(
      ["rightDrawer", "headerAction", "sidebarFooter", "sidebarUtility", "composerAction"],
    );

    const tree = renderPageWithDetails();
    const badges = findElements(
      tree,
      (el) => typeof el.props["data-plugin-slot-badge"] === "string",
    );
    const labelsBySlot = Object.fromEntries(
      badges.map((el) => [String(el.props["data-plugin-slot-badge"]), extractText(el)]),
    );

    expect(labelsBySlot).toEqual({
      rightDrawer: "Right drawer",
      headerAction: "Header action",
      sidebarFooter: "Sidebar footer",
      sidebarUtility: "Sidebar utility",
      composerAction: "Composer action",
    });

    expect(
      resolvePluginLayoutCapabilities(plugin, usePluginStore.getState().runtimeById["multi-slot"])
        .visibilitySlots,
    ).toContain("sidebarUtility");
  });

  it("opens the layout dialog for UI-only plugins without settings and hides button for commands-only plugins", () => {
    const uiOnly = makePlugin("ui-only", {
      contributes: {
        tab: { label: "UI Only" },
        slots: ["tab", "mainView", "rightDrawer", "headerAction"],
      },
    });
    const withSettings = makePlugin("with-settings", {
      contributes: {
        tab: { label: "With Settings" },
        slots: ["tab", "mainView", "settings", "headerAction"],
      },
    });
    const cmdOnly = makePlugin("cmd-only", {
      contributes: {
        slots: ["commands"],
      },
    });

    usePluginStore.setState({
      initialized: true,
      plugins: [uiOnly, withSettings, cmdOnly],
      runtimeById: {
        "ui-only": makeRuntime({
          mainView: { Component: DummyComponent },
          rightDrawer: { Component: DummyComponent },
          headerAction: DummyComponent,
        }),
        "with-settings": makeRuntime({
          mainView: { Component: DummyComponent },
          headerAction: DummyComponent,
          settings: { Component: CustomSettingsSection },
        }),
        "cmd-only": makeRuntime({
          commands: [{ id: "run", title: "Run", run: () => {} }],
        }),
      },
    });

    let tree = renderPage();

    const uiOnlyBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-configure-button"] === "ui-only",
    );
    const withSettingsBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-configure-button"] === "with-settings",
    );
    const cmdOnlyBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-configure-button"] === "cmd-only",
    );

    expect(uiOnlyBtn).toBeDefined();
    expect(extractText(uiOnlyBtn)).toBe("Configure");
    expect(withSettingsBtn).toBeDefined();
    expect(extractText(withSettingsBtn)).toBe("Configure");
    expect(cmdOnlyBtn).toBeUndefined();

    // Configure leads to the one settings page every other entry point uses.
    navigate.mockClear();
    (withSettingsBtn!.props.onClick as () => void)();
    expect(usePluginStore.getState().workspaceSettingsTarget).toMatchObject({
      section: "plugin",
      pluginId: "with-settings",
    });
    expect(navigate).toHaveBeenCalledWith({ to: "/plugins" });

    // A plugin without its own settings goes straight to display options, without a lone tab.
    tree = renderSettings("ui-only");
    expect(findFirstElement(tree, (el) => el.props.role === "tab")).toBeUndefined();
    expect(
      findFirstElement(tree, (el) => el.props["data-plugin-layout-section"] === "ui-only"),
    ).toBeDefined();

    // With both, settings come first and stay mounted behind the display tab.
    const settingsPane = (node: ReactNode) =>
      findFirstElement(
        node,
        (el) => el.type === "div" && isValidElement(el.props.children) && "hidden" in el.props,
      );
    tree = renderSettings("with-settings");
    expect(settingsPane(tree)?.props.hidden).toBe(false);
    expect(
      findFirstElement(tree, (el) => el.props["data-plugin-layout-section"] === "with-settings"),
    ).toBeUndefined();
    click(tree, settingsTab("layout"));
    tree = renderSettings("with-settings");
    expect(settingsPane(tree)?.props.hidden).toBe(true);
    expect(findFirstElement(tree, (el) => el.type === PluginErrorBoundary)).toBeDefined();
    expect(
      findFirstElement(tree, (el) => el.props["data-plugin-layout-section"] === "with-settings"),
    ).toBeDefined();
  });

  it("gives diagnostics its own tab only when the plugin declares it", () => {
    const Sectioned = () => null;
    const withSections = makePlugin("sectioned", { contributes: { slots: ["settings"] } });
    const plain = makePlugin("plain", { contributes: { slots: ["settings"] } });
    usePluginStore.setState({
      initialized: true,
      plugins: [withSections, plain],
      runtimeById: {
        sectioned: makeRuntime({
          settings: { Component: Sectioned, sections: ["config", "diagnostics"] },
        }),
        plain: makeRuntime({ settings: { Component: Sectioned } }),
      },
    });
    const component = (node: ReactNode) => findFirstElement(node, (el) => el.type === Sectioned);

    let tree = renderSettings("sectioned");
    expect(component(tree)?.props.section).toBe("config");
    click(tree, settingsTab("diagnostics"));
    tree = renderSettings("sectioned");
    expect(component(tree)?.props.section).toBe("diagnostics");
    // A failed check can send the user back to the setting that fixes it.
    (component(tree)!.props.onSectionChange as (section: string) => void)("config");
    expect(component(renderSettings("sectioned"))?.props.section).toBe("config");

    // Clicking the already open plugin in the nav drops the link target but keeps the chosen tab;
    // only a new link moves it.
    click(renderSettings("sectioned", 1), settingsTab("diagnostics"));
    expect(component(renderSettings("sectioned", null))?.props.section).toBe("diagnostics");
    expect(component(renderSettings("sectioned", 2))?.props.section).toBe("config");

    hookRuntime.resetAll();
    tree = renderSettings("plain");
    expect(component(tree)?.props).not.toHaveProperty("section");
    expect(findFirstElement(tree, (el) => el.props.role === "tab")).toBeUndefined();
  });

  it("lists broken plugins first, disabled ones last, and explains what is wrong", () => {
    const gt = ((strings: TemplateStringsArray) => strings.join("")) as unknown as Parameters<
      typeof resolvePluginHealth
    >[2];
    const healthy = makePlugin("healthy", { contributes: { slots: ["commands"] } });
    const off = makePlugin("off", {}, { enabled: false });
    const broken = makePlugin(
      "broken",
      {},
      {
        backend: {
          configured: true,
          activation: "startup",
          status: "error",
          error: "port in use",
          startedAt: null,
        },
      },
    );
    const unbuilt = makePlugin("unbuilt", {}, { uiReady: false });
    usePluginStore.setState({
      initialized: true,
      plugins: [off, healthy, broken, unbuilt],
      runtimeById: { healthy: makeRuntime({}), broken: makeRuntime({}) },
    });

    const tree = renderPage();
    const groups = findElements(tree, (el) => typeof el.props["data-plugin-group"] === "string");
    expect(
      groups.map((group) => [
        group.props["data-plugin-group"],
        findElements(group, (el) => typeof el.props["data-plugin-card"] === "string").map(
          (el) => el.props["data-plugin-card"],
        ),
      ]),
    ).toEqual([
      ["attention", ["broken", "unbuilt"]],
      ["enabled", ["healthy"]],
      ["disabled", ["off"]],
    ]);
    expect(extractText(groups[0])).toContain("port in use");
    expect(hasPluginSettings(healthy, makeRuntime({}))).toBe(false);
    expect(resolvePluginHealth(healthy, makeRuntime({}), gt).kind).toBe("ok");
    expect(resolvePluginHealth(off, undefined, gt).kind).toBe("disabled");
  });

  it("updates usePluginStore when changing default container, toggling all visibility slots, and resetting layout", () => {
    const fullPlugin = makePlugin("full-plugin", {
      contributes: {
        tab: { label: "Full Plugin" },
        rightDrawer: { label: "Full Drawer" },
        slots: [
          "tab",
          "mainView",
          "rightDrawer",
          "headerAction",
          "sidebarFooter",
          "composerAction",
          "threadPanel",
          "threadBanner",
        ],
        supportedContainers: ["mainView", "rightDrawer", "modal"],
      },
    });

    usePluginStore.setState({
      initialized: true,
      plugins: [fullPlugin],
      runtimeById: {
        "full-plugin": makeRuntime({
          mainView: { Component: DummyComponent },
          rightDrawer: { Component: DummyComponent },
          headerAction: DummyComponent,
          sidebarFooter: DummyComponent,
          composerAction: DummyComponent,
          threadPanel: { Card: DummyComponent, PopoverRow: DummyComponent },
          threadBanner: DummyComponent,
        }),
      },
    });

    let tree = renderSettings("full-plugin");

    // Initially Reset is disabled and container is "auto"
    const initialResetBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-layout-reset"] === "full-plugin",
    );
    expect(initialResetBtn?.props.disabled).toBe(true);

    const selectEl = findFirstElement(tree, (el) => el.type === Select);
    expect(selectEl?.props.value).toBe("auto");
    const selectItems = findElements(selectEl, (el) => el.type === SelectItem).map((el) =>
      String(el.props.value),
    );
    expect(selectItems).toEqual(["auto", "mainView", "rightDrawer", "modal"]);

    // Switch default container: auto -> rightDrawer -> modal -> mainView
    const onValueChange = selectEl?.props.onValueChange as (
      next: PluginPreferredContainer | null,
    ) => void;
    for (const nextContainer of ["rightDrawer", "modal", "mainView"] as const) {
      onValueChange(nextContainer);
      expect(
        usePluginStore.getState().layoutPreferencesById["full-plugin"]?.preferredContainer,
      ).toBe(nextContainer);

      tree = renderSettings("full-plugin");
      const updatedSelect = findFirstElement(tree, (el) => el.type === Select);
      expect(updatedSelect?.props.value).toBe(nextContainer);
    }

    // Toggle every visibility slot off and verify store updates
    const allVisibilitySlots: ReadonlyArray<PluginVisibilitySlot> = [
      "rightDrawer",
      "headerAction",
      "sidebarFooter",
      "composerAction",
      "threadPanel",
      "threadBanner",
    ];
    for (const slot of allVisibilitySlots) {
      tree = renderSettings("full-plugin");
      const slotRow = findFirstElement(
        tree,
        (el) => el.props["data-plugin-visibility-slot"] === slot,
      );
      expect(slotRow).toBeDefined();
      const switchEl = findFirstElement(slotRow, (el) => el.type === Switch);
      expect(switchEl?.props.checked).toBe(true);

      const onCheckedChange = switchEl?.props.onCheckedChange as
        | ((checked: boolean) => void)
        | undefined;
      expect(onCheckedChange).toBeTypeOf("function");
      onCheckedChange?.(false);
      expect(
        resolvePluginSlotVisibility(
          usePluginStore.getState().layoutPreferencesById["full-plugin"],
          slot,
        ),
      ).toBe(false);

      tree = renderSettings("full-plugin");
      const updatedRow = findFirstElement(
        tree,
        (el) => el.props["data-plugin-visibility-slot"] === slot,
      );
      const updatedSwitch = findFirstElement(updatedRow, (el) => el.type === Switch);
      expect(updatedSwitch?.props.checked).toBe(false);
    }

    // Reset layout button is now enabled and restores defaults
    tree = renderSettings("full-plugin");
    expect(
      hasCustomPluginLayoutPreferences(
        usePluginStore.getState().layoutPreferencesById["full-plugin"],
      ),
    ).toBe(true);
    const activeResetBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-layout-reset"] === "full-plugin",
    );
    expect(activeResetBtn?.props.disabled).toBe(false);
    const onResetClick = activeResetBtn?.props.onClick as (() => void) | undefined;
    expect(onResetClick).toBeTypeOf("function");
    onResetClick?.();

    expect(usePluginStore.getState().layoutPreferencesById["full-plugin"]).toBeUndefined();

    tree = renderSettings("full-plugin");
    expect(findFirstElement(tree, (el) => el.type === Select)?.props.value).toBe("auto");
    expect(
      findFirstElement(tree, (el) => el.props["data-plugin-layout-reset"] === "full-plugin")?.props
        .disabled,
    ).toBe(true);
    for (const slot of allVisibilitySlots) {
      const slotRow = findFirstElement(
        tree,
        (el) => el.props["data-plugin-visibility-slot"] === slot,
      );
      expect(findFirstElement(slotRow, (el) => el.type === Switch)?.props.checked).toBe(true);
    }
  });

  it("renders only the relevant controls for each plugin's declared/registered slots and supported containers", () => {
    const headerOnly = makePlugin("header-only", {
      contributes: {
        slots: ["headerAction"],
      },
    });
    const headerOnlyRuntime = makeRuntime({ headerAction: DummyComponent });
    const headerCaps = resolvePluginLayoutCapabilities(headerOnly, headerOnlyRuntime);
    expect(headerCaps).toEqual({
      availableContainers: [],
      canConfigureContainer: false,
      visibilitySlots: ["headerAction"],
      hasLayoutOptions: true,
    });

    const headerSectionTree = expandNode(
      <PluginLayoutPreferencesSection
        pluginId="header-only"
        capabilities={headerCaps}
        preferences={undefined}
        onPreferredContainerChange={vi.fn()}
        onSlotVisibilityChange={vi.fn()}
        onReset={vi.fn()}
      />,
      "header-only-test",
    );
    expect(findFirstElement(headerSectionTree, (el) => el.type === Select)).toBeUndefined();
    const headerVisibleSlots = findElements(
      headerSectionTree,
      (el) => typeof el.props["data-plugin-visibility-slot"] === "string",
    ).map((el) => String(el.props["data-plugin-visibility-slot"]));
    expect(headerVisibleSlots).toEqual(["headerAction"]);

    // Strict mainView-only plugin (1 container) has no layout options since workspace tab visibility lives in CT Plugins settings.
    const mainViewOnly = makePlugin("main-only", {
      contributes: {
        tab: { label: "Main Only" },
        slots: ["tab", "mainView"],
      },
    });
    const mainOnlyRuntime = makeRuntime({ mainView: { Component: DummyComponent } });
    const mainCaps = resolvePluginLayoutCapabilities(mainViewOnly, mainOnlyRuntime);
    expect(mainCaps).toEqual({
      availableContainers: ["mainView"],
      canConfigureContainer: false,
      visibilitySlots: [],
      hasLayoutOptions: false,
    });

    // Strict rightDrawer-only plugin (1 container) hides Default view select while keeping rightDrawer visibility.
    const drawerOnly = makePlugin("drawer-only", {
      contributes: {
        rightDrawer: { label: "Drawer Only" },
      },
    });
    const drawerOnlyRuntime = makeRuntime({ rightDrawer: { Component: DummyComponent } });
    const drawerCaps = resolvePluginLayoutCapabilities(drawerOnly, drawerOnlyRuntime);
    expect(drawerCaps).toEqual({
      availableContainers: ["rightDrawer"],
      canConfigureContainer: false,
      visibilitySlots: ["rightDrawer"],
      hasLayoutOptions: true,
    });

    // Multi-container via explicit supportedContainers (2 containers) shows Default view select with ONLY Auto + supported containers.
    const mainWithModal = makePlugin("main-with-modal", {
      contributes: {
        tab: { label: "Main With Modal" },
        slots: ["tab", "mainView"],
        supportedContainers: ["mainView", "modal"],
      },
    });
    const mainWithModalRuntime = makeRuntime({ mainView: { Component: DummyComponent } });
    const mainWithModalCaps = resolvePluginLayoutCapabilities(mainWithModal, mainWithModalRuntime);
    expect(mainWithModalCaps).toEqual({
      availableContainers: ["mainView", "modal"],
      canConfigureContainer: true,
      visibilitySlots: [],
      hasLayoutOptions: true,
    });

    const mainWithModalTree = expandNode(
      <PluginLayoutPreferencesSection
        pluginId="main-with-modal"
        capabilities={mainWithModalCaps}
        preferences={undefined}
        onPreferredContainerChange={vi.fn()}
        onSlotVisibilityChange={vi.fn()}
        onReset={vi.fn()}
      />,
      "main-with-modal-test",
    );
    const mainWithModalSelect = findFirstElement(mainWithModalTree, (el) => el.type === Select);
    expect(mainWithModalSelect).toBeDefined();
    expect(
      findElements(mainWithModalSelect, (el) => el.type === SelectItem).map((el) =>
        String(el.props.value),
      ),
    ).toEqual(["auto", "mainView", "modal"]);

    // Unloaded plugins infer availableContainers from manifest slots + rightDrawer + supportedContainers.
    expect(resolvePluginLayoutCapabilities(mainViewOnly, undefined)).toEqual({
      availableContainers: ["mainView"],
      canConfigureContainer: false,
      visibilitySlots: [],
      hasLayoutOptions: false,
    });
    expect(resolvePluginLayoutCapabilities(mainWithModal, undefined)).toEqual({
      availableContainers: ["mainView", "modal"],
      canConfigureContainer: true,
      visibilitySlots: [],
      hasLayoutOptions: true,
    });

    const threadSlotsOnly = makePlugin("thread-slots-only", {
      contributes: {
        slots: ["threadPanel", "threadBanner"],
      },
    });
    expect(resolvePluginLayoutCapabilities(threadSlotsOnly, undefined)).toEqual({
      availableContainers: [],
      canConfigureContainer: false,
      visibilitySlots: ["threadPanel", "threadBanner"],
      hasLayoutOptions: true,
    });
  });

  it("treats auto container and all-true visibility overrides as default when computing reset state", () => {
    expect(hasCustomPluginLayoutPreferences(undefined)).toBe(false);
    expect(hasCustomPluginLayoutPreferences({ preferredContainer: "auto" })).toBe(false);
    expect(
      hasCustomPluginLayoutPreferences({
        preferredContainer: "auto",
        visibility: { rightDrawer: true, headerAction: true },
      }),
    ).toBe(false);
    expect(hasCustomPluginLayoutPreferences({ preferredContainer: "modal" })).toBe(true);
    expect(hasCustomPluginLayoutPreferences({ visibility: { composerAction: false } })).toBe(true);
  });

  it("renders Reload all button in Installed plugins header, disables when no enabled plugins exist, and triggers reloadPlugins", async () => {
    // 0 installed plugins -> Reload all button omitted.
    usePluginStore.setState({ plugins: [], initialized: true, loadingList: false });
    let tree = renderPage();
    expect(
      findFirstElement(tree, (el) => el.props["data-plugin-reload-all"] === "true"),
    ).toBeUndefined();

    // Only disabled plugins -> Reload all button rendered disabled.
    const disabledPlugin = makePlugin("disabled-only", {}, { enabled: false });
    usePluginStore.setState({
      plugins: [disabledPlugin],
      initialized: true,
      loadingList: false,
      reloadingPluginIds: [],
    });
    tree = renderPage();
    const disabledBtn = findFirstElement(
      tree,
      (el) => el.props["data-plugin-reload-all"] === "true",
    );
    expect(disabledBtn).toBeDefined();
    expect(disabledBtn?.props.disabled).toBe(true);

    // Enabled plugin -> Reload all button enabled and calls reloadPlugins on click.
    const alpha = makePlugin("alpha", {}, { enabled: true });
    const originalReloadPlugins = usePluginStore.getState().reloadPlugins;
    const reloadSpy = vi.fn(async () => ({
      attempted: ["alpha"],
      succeeded: [alpha],
      failed: [],
    }));
    usePluginStore.setState({
      plugins: [alpha, disabledPlugin],
      initialized: true,
      loadingList: false,
      reloadingPluginIds: [],
      reloadPlugins: reloadSpy,
    });
    try {
      tree = renderPage();
      const reloadAllBtn = findFirstElement(
        tree,
        (el) => el.props["data-plugin-reload-all"] === "true",
      );
      expect(reloadAllBtn).toBeDefined();
      expect(reloadAllBtn?.props.disabled).toBe(false);
      expect(extractText(reloadAllBtn)).toContain("Reload all");

      const onClick = reloadAllBtn?.props.onClick as (() => void) | undefined;
      onClick?.();
      await Promise.resolve();
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // While reloadingPluginIds includes all enabled plugins -> button disabled with Reloading... and card shows reloading state.
      usePluginStore.setState({ reloadingPluginIds: ["alpha"] });
      tree = renderPage();
      const busyBtn = findFirstElement(tree, (el) => el.props["data-plugin-reload-all"] === "true");
      expect(busyBtn?.props.disabled).toBe(true);
      expect(extractText(busyBtn)).toContain("Reloading...");
      const alphaCard = findFirstElement(tree, (el) => el.props["data-plugin-card"] === "alpha");
      expect(extractText(alphaCard)).toContain("Reloading...");
    } finally {
      usePluginStore.setState({ reloadPlugins: originalReloadPlugins });
    }
  });

  it("renders deduplicated collection workspace bindings in Manage plugins and keeps layout section compact", () => {
    const sharedBinding = {
      declared: true as const,
      required: true,
      label: "ct-studio",
      scope: "collection" as const,
      scopeKey: "repo:ct-studio",
      status: "bound" as const,
      root: "/Users/dev/ct-studio",
      matchedRemote: "git@github.com:chancetop/ct-studio.git",
      bindingSource: "auto" as const,
      invalidReason: null,
      repos: ["chancetop/ct-studio"],
      markers: [".agents/skills"],
      onboarding: "docs/ct-plugins-onboarding.md",
      onboardingAvailable: true,
      suggestedCloneUrl: "git@github.com:chancetop/ct-studio.git",
      suggestedCloneDir: "/Users/dev/projects/ct-studio",
      affectedPluginIds: ["ct-tasks", "ct-inbox"],
    };
    const ownBinding = {
      ...sharedBinding,
      scope: "plugin" as const,
      scopeKey: "plugin:solo",
      label: "Solo WS",
      affectedPluginIds: ["solo"],
    };

    const tasks = makePlugin("ct-tasks", { name: "Tasks" }, { workspaceBinding: sharedBinding });
    const inbox = makePlugin(
      "ct-inbox",
      { name: "Inbox" },
      { workspaceBinding: { ...sharedBinding, required: false } },
    );
    const solo = makePlugin("solo", { name: "Solo" }, { workspaceBinding: ownBinding });

    usePluginStore.setState({
      initialized: true,
      plugins: [inbox, tasks, solo],
    });

    const tree = renderPage();
    const bindingSection = findFirstElement(
      tree,
      (el) => el.props["data-slot"] === "plugins-workspace-bindings",
    );
    expect(bindingSection).toBeDefined();
    const cards = findElements(
      bindingSection,
      (el) => el.props["data-slot"] === "plugin-workspace-binding",
    );
    // Collection bindings are deduplicated to 1 card; plugin-scoped bindings are excluded here.
    expect(cards).toHaveLength(1);
    expect(extractText(cards[0])).toContain("Workspace: ct-studio");
    expect(extractText(cards[0])).toContain("/Users/dev/ct-studio");
    expect(extractText(cards[0])).toContain("Shared by 2 plugins");
    expect(extractText(cards[0])).toContain("Manage directory");
    expect(extractText(cards[0])).not.toContain("Solo WS");

    // Layout & visibility renders one compact card with concise "Not set" shortcut copy.
    const layoutTree = expandNode(
      <PluginLayoutPreferencesSection
        pluginId="ct-tasks"
        capabilities={{
          availableContainers: ["mainView", "rightDrawer"],
          canConfigureContainer: true,
          visibilitySlots: ["headerAction"],
          hasLayoutOptions: true,
        }}
        preferences={undefined}
        shortcutLabel={null}
        onConfigureShortcut={vi.fn()}
        onPreferredContainerChange={vi.fn()}
        onSlotVisibilityChange={vi.fn()}
        onReset={vi.fn()}
      />,
      "compact-layout-test",
    );
    expect(
      findElements(layoutTree, (el) => el.props["data-slot"] === "plugin-layout-card"),
    ).toHaveLength(1);
    const layoutText = extractText(layoutTree);
    expect(layoutText).toContain("Not set");
    expect(layoutText).not.toContain(
      "Choose where this plugin opens and which interface entries remain visible.",
    );
    expect(layoutText).not.toContain("Choose the default container when opening this plugin.");
    expect(layoutText).not.toContain("Bind a key in Keybindings settings");
  });

  it("renders minimal declarative plugins cleanly without UI-not-built or backend badges", () => {
    const declarative = makePlugin(
      "metadata-only",
      {
        name: "Metadata Only",
        ui: undefined,
        backend: undefined,
        permissions: ["workspace"],
      },
      {
        uiReady: false,
        backend: {
          configured: false,
          activation: null,
          status: "none",
          error: null,
          startedAt: null,
        },
      },
    );

    usePluginStore.setState({
      initialized: true,
      plugins: [declarative],
      runtimeById: {
        "metadata-only": makeRuntime({}),
      },
    });

    const tree = renderPageWithDetails();
    const card = findFirstElement(tree, (el) => el.props["data-plugin-card"] === "metadata-only");
    expect(card).toBeDefined();
    const text = extractText(card);
    expect(text).toContain("Metadata Only");
    expect(text).toContain("workspace");
    expect(text).not.toContain("not been built");
    expect(text).not.toContain("Background service");
  });

  it("renders Ops provider capability badge in plugin details", () => {
    const opsPlugin = makePlugin("ct-ops", {
      name: "CT Ops",
      backend: { activation: "lazy", command: ["node", "server.mjs"] },
      capabilities: { ops: { apiVersion: 1, basePath: "/api/capabilities/ops" } },
      contributes: { slots: ["settings"] },
    });

    usePluginStore.setState({
      initialized: true,
      plugins: [opsPlugin],
      runtimeById: {
        "ct-ops": makeRuntime({
          settings: { Component: CustomSettingsSection },
        }),
      },
    });

    const tree = renderPageWithDetails();
    const card = findFirstElement(tree, (el) => el.props["data-plugin-card"] === "ct-ops");
    expect(card).toBeDefined();
    expect(extractText(card)).toContain("Ops provider");
  });
});
