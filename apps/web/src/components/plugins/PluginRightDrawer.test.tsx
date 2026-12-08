import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  pathname: "/",
  isWideViewport: true,
  navigate: vi.fn(),
  navigateToMainApp: vi.fn(),
  capturedTooltipTriggers: [] as Array<
    ReactElement<{
      onClick?: () => void;
      "data-plugin-drawer-action"?: string;
      "data-plugin-modal-action"?: string;
      "aria-label"?: string;
    }>
  >,
  capturedSidebarButtons: [] as Array<{
    isActive?: boolean;
    onClick?: () => void;
    "aria-label"?: string;
  }>,
  capturedErrorBoundaries: [] as Array<{
    pluginId: string;
    pluginName?: string;
    slot?: string;
    compact?: boolean;
  }>,
}));

vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zustand")>();
  const wrapStore = (store: { getState: () => unknown }) => {
    const liveHook = Object.assign((selector?: (state: unknown) => unknown) => {
      const state = store.getState();
      return selector ? selector(state) : state;
    }, store);
    return liveHook;
  };
  return {
    ...actual,
    create: ((initializer?: unknown) =>
      initializer === undefined
        ? (curriedInit: unknown) => wrapStore(actual.create(curriedInit as never))
        : wrapStore(actual.create(initializer as never))) as typeof actual.create,
  };
});

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return { ...gt, useGT: () => sourceGT };
});

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => testState.navigate,
  useLocation: <T,>(options?: { select?: (loc: { pathname: string }) => T }) =>
    options?.select
      ? options.select({ pathname: testState.pathname })
      : { pathname: testState.pathname },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [],
}));

vi.mock("~/hooks/useMediaQuery", () => ({
  useMediaQuery: () => testState.isWideViewport,
}));

vi.mock("../sidebar/mainAppLocation", () => ({
  useNavigateToMainApp: () => testState.navigateToMainApp,
}));

vi.mock("./pluginHostBridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pluginHostBridge")>()),
  useSyncPluginHostBridge: () => {},
}));

vi.mock("../ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/tooltip")>()),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  TooltipTrigger: ({
    render,
  }: {
    render?: ReactElement<{
      onClick?: () => void;
      "data-plugin-drawer-action"?: string;
      "data-plugin-modal-action"?: string;
      "aria-label"?: string;
    }>;
  }) => {
    if (render && isValidElement(render)) {
      testState.capturedTooltipTriggers.push(render);
      return render;
    }
    return null;
  },
  TooltipPopup: () => null,
}));

vi.mock("../ui/sidebar", () => ({
  SidebarMenu: ({ children }: { children?: ReactNode }) => createElement("ul", null, children),
  SidebarMenuItem: ({ children }: { children?: ReactNode }) => createElement("li", null, children),
  SidebarMenuButton: ({
    children,
    isActive,
    onClick,
    "aria-label": ariaLabel,
  }: {
    children?: ReactNode;
    isActive?: boolean;
    onClick?: () => void;
    "aria-label"?: string;
  }) => {
    testState.capturedSidebarButtons.push({
      ...(isActive !== undefined ? { isActive } : {}),
      ...(onClick !== undefined ? { onClick } : {}),
      ...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {}),
    });
    return createElement(
      "button",
      {
        type: "button",
        "data-active": isActive ? "true" : "false",
        "aria-label": ariaLabel,
      },
      children,
    );
  },
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
}));

vi.mock("./PluginErrorBoundary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./PluginErrorBoundary")>();
  const WrappedErrorBoundary = (
    props: import("./PluginErrorBoundary").PluginErrorBoundaryProps,
  ) => {
    testState.capturedErrorBoundaries.push({
      pluginId: props.pluginId,
      ...(props.pluginName !== undefined ? { pluginName: props.pluginName } : {}),
      ...(props.slot !== undefined ? { slot: props.slot } : {}),
      ...(props.compact !== undefined ? { compact: props.compact } : {}),
    });
    try {
      return createElement(actual.PluginErrorBoundary, props);
    } catch (error) {
      return createElement(actual.PluginErrorFallback, {
        pluginId: props.pluginId,
        pluginName: props.pluginName,
        slot: props.slot,
        compact: props.compact,
        errorMessage: error instanceof Error ? error.message : String(error),
        onReload: () => {},
        onDisable: () => {},
      });
    }
  };
  return {
    ...actual,
    PluginErrorBoundary: WrappedErrorBoundary,
  };
});

import { CtPluginsWorkspaceShell } from "./CtPluginsWorkspaceShell";
import { PluginHostLayer } from "./PluginHostLayer";
import {
  PluginRightDrawer,
  resolveActiveRightDrawerEntry,
  resolvePluginRightDrawerOffsetPx,
  resolveRightDrawerEntries,
  resolveRightDrawerLayoutMode,
} from "./PluginRightDrawer";
import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import {
  __setPluginStoreDepsForTests,
  PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH,
  usePluginStore,
} from "./pluginStore";
import type { CtPluginRegistration, PluginRecordView } from "./pluginTypes";

function makePlugin(id: string, overrides: Partial<PluginRecordView> = {}): PluginRecordView {
  return {
    id,
    source: {
      kind: "local",
      path: `/plugins/${id}`,
    },
    rootDir: `/state/plugins/${id}`,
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
        tab: { label: `Plugin ${id}`, icon: "puzzle" },
        slots: ["tab", "mainView", "rightDrawer"],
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

async function seedPlugins(
  items: ReadonlyArray<{
    readonly record: PluginRecordView;
    readonly registration: CtPluginRegistration;
    readonly badgeCount?: number;
  }>,
  reloadRemote?: (pluginId: string) => Promise<{ plugin: PluginRecordView }>,
) {
  const byId = new Map(items.map((item) => [item.record.id, item] as const));
  __setPluginStoreDepsForTests({
    listPlugins: async () => ({
      apiVersion: 1,
      plugins: items.map((item) => item.record),
    }),
    ...(reloadRemote ? { reloadPluginRemote: reloadRemote } : {}),
    activatePluginRecord: async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
      const match = byId.get(options.record.id);
      if (!match) {
        throw new Error(`Missing test plugin ${options.record.id}`);
      }
      if (match.badgeCount) {
        options.host.ui.setNotification({ count: match.badgeCount, tone: "warning" });
      }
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

describe("PluginRightDrawer", () => {
  beforeEach(async () => {
    testState.pathname = "/";
    testState.isWideViewport = true;
    testState.navigate.mockReset();
    testState.navigateToMainApp.mockReset();
    testState.capturedTooltipTriggers = [];
    testState.capturedSidebarButtons = [];
    testState.capturedErrorBoundaries = [];
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("renders nothing when closed and no keepAlive rightDrawer plugins exist", async () => {
    await seedPlugins([
      {
        record: makePlugin("notes"),
        registration: {
          rightDrawer: {
            title: "Notes",
            Component: () => createElement("div", null, "Notes Body"),
          },
        },
      },
    ]);

    const html = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(html).toBe("");
  });

  it("renders as side-by-side dock on wide viewports (>=1024px) and falls back to overlay sheet on narrow viewports (<1024px)", async () => {
    expect(resolveRightDrawerLayoutMode(true)).toBe("dock");
    expect(resolveRightDrawerLayoutMode(false)).toBe("sheet");

    await seedPlugins([
      {
        record: makePlugin("notes"),
        registration: {
          rightDrawer: {
            title: "Notes",
            Component: ({ active, pluginId }) =>
              createElement("div", null, `drawer:${pluginId}:${String(active)}`),
          },
        },
      },
    ]);

    usePluginStore.getState().setRightDrawerWidth(480);
    usePluginStore.getState().openRightDrawer("notes");

    // Wide viewport -> dock with width style and resize handle, no backdrop.
    testState.isWideViewport = true;
    const dockHtml = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(dockHtml).toContain('data-slot="plugin-right-drawer"');
    expect(dockHtml).toContain('data-mode="dock"');
    expect(dockHtml).toContain('data-open="true"');
    expect(dockHtml).toContain("width:480px");
    expect(dockHtml).toContain('data-slot="plugin-right-drawer-resize-handle"');
    expect(dockHtml).toContain("h-[var(--workspace-topbar-height)]");
    expect(dockHtml).not.toContain('data-slot="plugin-right-drawer-backdrop"');
    expect(dockHtml).toContain("drawer:notes:true");
    expect(resolvePluginRightDrawerOffsetPx(true, "dock", 480)).toBe(480);
    expect(resolvePluginRightDrawerOffsetPx(false, "dock", 480)).toBe(0);
    expect(resolvePluginRightDrawerOffsetPx(true, "sheet", 480)).toBe(0);
    expect(testState.capturedErrorBoundaries).toContainEqual(
      expect.objectContaining({ pluginId: "notes", slot: "rightDrawer" }),
    );

    // Narrow viewport -> fixed overlay sheet with backdrop, no resize handle.
    testState.isWideViewport = false;
    testState.capturedTooltipTriggers = [];
    const sheetHtml = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(sheetHtml).toContain('data-mode="sheet"');
    expect(sheetHtml).toContain('role="dialog"');
    expect(sheetHtml).toContain('aria-modal="true"');
    expect(sheetHtml).toContain('data-slot="plugin-right-drawer-backdrop"');
    expect(sheetHtml).not.toContain('data-slot="plugin-right-drawer-resize-handle"');
    expect(sheetHtml).toContain("fixed inset-y-0 right-0 z-[55]");
  });

  it("supports multi-plugin tabs, visibility filtering, strict rightDrawer eligibility, and keepAlive persistence", async () => {
    await seedPlugins([
      {
        record: makePlugin("alpha"),
        badgeCount: 5,
        registration: {
          rightDrawer: {
            title: "Alpha Drawer",
            keepAlive: true,
            Component: ({ active }) =>
              createElement("div", null, `alpha-content:${String(active)}`),
          },
        },
      },
      {
        record: makePlugin("beta"),
        badgeCount: 120,
        registration: {
          rightDrawer: {
            title: "Beta Drawer",
            Component: ({ active }) => createElement("div", null, `beta-content:${String(active)}`),
          },
        },
      },
      {
        record: makePlugin("hidden-drawer"),
        registration: {
          rightDrawer: {
            title: "Hidden Drawer",
            Component: () => createElement("div", null, "hidden-content"),
          },
        },
      },
      {
        record: makePlugin("main-only"),
        registration: {
          mainView: {
            Component: ({ active }) =>
              createElement("div", null, `main-only-in-drawer:${String(active)}`),
          },
        },
      },
      {
        record: makePlugin("dockable-main"),
        registration: {
          mainView: {
            Component: ({ active }) =>
              createElement("div", null, `dockable-main-in-drawer:${String(active)}`),
          },
          supportedContainers: ["mainView", "rightDrawer"],
        },
      },
    ]);

    usePluginStore.getState().setPluginSlotVisibility("hidden-drawer", "rightDrawer", false);
    usePluginStore.getState().openRightDrawer("alpha");

    // Visibility & container filtering: alpha, beta, and explicitly dockable-main shown; hidden-drawer and strict main-only excluded.
    const state1 = usePluginStore.getState();
    const entries1 = resolveRightDrawerEntries(state1);
    expect(entries1.map((entry) => entry.plugin.id)).toEqual(["alpha", "beta", "dockable-main"]);
    expect(
      resolveActiveRightDrawerEntry(entries1, state1.activeRightDrawerPluginId)?.plugin.id,
    ).toBe("alpha");

    const html1 = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(html1).toContain("Alpha Drawer");
    expect(html1).toContain("Beta Drawer");
    expect(html1).not.toContain("Hidden Drawer");
    expect(html1).not.toContain('data-plugin-drawer-tab="main-only"');
    expect(html1).toContain(">5<");
    expect(html1).toContain(">99+<");
    expect(html1).toContain("alpha-content:true");
    expect(html1).not.toContain("beta-content");
    // alpha is strictly rightDrawer-only -> full-view and modal actions must be hidden.
    expect(html1).not.toContain('data-plugin-drawer-action="full-view"');
    expect(html1).not.toContain('data-plugin-drawer-action="modal"');

    // Switch active tab to beta: alpha stays mounted (keepAlive) with active=false, beta renders active=true.
    usePluginStore.getState().setActiveRightDrawerPlugin("beta");
    const html2 = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(html2).toContain("alpha-content:false");
    expect(html2).toContain("beta-content:true");

    // Strict mainView-only plugin ("main-only") is rejected by openRightDrawer and never enters the drawer.
    usePluginStore.getState().openRightDrawer("main-only");
    expect(usePluginStore.getState().activeRightDrawerPluginId).toBe("beta");

    // Explicitly dockable mainView plugin ("dockable-main") can open in rightDrawer and renders its mainView.Component.
    usePluginStore.getState().openRightDrawer("dockable-main");
    const html3 = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(html3).toContain('data-plugin-drawer-tab="dockable-main"');
    expect(html3).toContain("dockable-main-in-drawer:true");
    // dockable-main supports mainView & rightDrawer (not modal) -> full-view visible, modal hidden.
    expect(html3).toContain('data-plugin-drawer-action="full-view"');
    expect(html3).not.toContain('data-plugin-drawer-action="modal"');

    // Closing drawer keeps keepAlive alpha mounted in hidden state (no visible header).
    usePluginStore.getState().closeRightDrawer();
    const closedHtml = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(closedHtml).toContain('data-open="false"');
    expect(closedHtml).toContain("alpha-content:false");
    expect(closedHtml).not.toContain("dockable-main-in-drawer");
  });

  it("wires one-click container switches (full view, modal, reload, close) conditionally from drawer header", async () => {
    const pluginRecord = makePlugin("alpha");
    const reloadSpy = vi.fn(async () => ({ plugin: { ...pluginRecord, reloadNonce: 2 } }));
    await seedPlugins(
      [
        {
          record: pluginRecord,
          registration: {
            mainView: { Component: () => createElement("div", null, "Main") },
            rightDrawer: {
              title: "Alpha",
              Component: () => createElement("div", null, "Drawer"),
            },
            supportedContainers: ["mainView", "rightDrawer", "modal"],
          },
        },
      ],
      reloadSpy,
    );

    usePluginStore.getState().openRightDrawer("alpha");
    renderToStaticMarkup(createElement(PluginRightDrawer));

    const findAction = (action: string) =>
      testState.capturedTooltipTriggers.find(
        (el) => el.props["data-plugin-drawer-action"] === action,
      );

    // Switch to full view -> closes drawer and navigates to /plugins/$pluginId.
    const fullViewBtn = findAction("full-view");
    expect(fullViewBtn).toBeDefined();
    fullViewBtn?.props.onClick?.();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(testState.navigate).toHaveBeenCalledWith({
      to: "/plugins/$pluginId",
      params: { pluginId: "alpha" },
    });

    // Switch to modal -> closes drawer and opens modal.
    usePluginStore.getState().openRightDrawer("alpha");
    testState.capturedTooltipTriggers = [];
    renderToStaticMarkup(createElement(PluginRightDrawer));
    const modalBtn = findAction("modal");
    expect(modalBtn).toBeDefined();
    modalBtn?.props.onClick?.();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);
    expect(usePluginStore.getState().modalPluginId).toBe("alpha");

    // Close button closes drawer.
    usePluginStore.getState().closePluginModal();
    usePluginStore.getState().openRightDrawer("alpha");
    testState.capturedTooltipTriggers = [];
    renderToStaticMarkup(createElement(PluginRightDrawer));
    const closeBtn = findAction("close");
    closeBtn?.props.onClick?.();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(false);

    // Reload button triggers reloadPlugin.
    usePluginStore.getState().openRightDrawer("alpha");
    testState.capturedTooltipTriggers = [];
    renderToStaticMarkup(createElement(PluginRightDrawer));
    const reloadBtn = findAction("reload");
    reloadBtn?.props.onClick?.();
    await Promise.resolve();
    expect(reloadSpy).toHaveBeenCalledWith("alpha");
    expect(usePluginStore.getState().rightDrawerWidth).toBe(PLUGIN_RIGHT_DRAWER_DEFAULT_WIDTH);
  });

  it("renders Quick Modal header actions conditionally by availableContainers and avoids double-mounting keepAlive mainView", async () => {
    let keepAliveMainMountCount = 0;
    const KeepAliveMain = () => {
      keepAliveMainMountCount += 1;
      return createElement("div", null, "KeepAliveMainView");
    };

    await seedPlugins([
      {
        record: makePlugin("ct-studio-main-only"),
        registration: {
          mainView: {
            keepAlive: false,
            Component: () => createElement("div", null, "CtStudioModalBody"),
          },
        },
      },
      {
        record: makePlugin("plain-main"),
        registration: {
          mainView: {
            keepAlive: false,
            Component: () => createElement("div", null, "PlainMainModalBody"),
          },
          supportedContainers: ["mainView", "rightDrawer", "modal"],
        },
      },
      {
        record: makePlugin("drawer-only"),
        registration: {
          rightDrawer: {
            title: "Drawer Only",
            Component: () => createElement("div", null, "DrawerOnlyModalBody"),
          },
        },
      },
      {
        record: makePlugin("keepalive-main"),
        registration: {
          mainView: {
            keepAlive: true,
            Component: KeepAliveMain,
          },
          supportedContainers: ["mainView", "rightDrawer"],
        },
      },
    ]);

    // 1. Strict mainView-only plugin (like CT Studio) can still open Quick Modal programmatically,
    //    rendering only the close control in the modal header.
    usePluginStore.getState().openPluginModal("ct-studio-main-only");
    const ctStudioModalHtml = renderToStaticMarkup(createElement(PluginHostLayer));
    expect(ctStudioModalHtml).toContain('data-slot="plugin-transient-modal"');
    expect(ctStudioModalHtml).toContain("CtStudioModalBody");
    expect(ctStudioModalHtml).not.toContain('data-slot="plugin-modal-header"');
    expect(ctStudioModalHtml).not.toContain('data-plugin-modal-action="dock-right"');
    expect(ctStudioModalHtml).not.toContain('data-plugin-modal-action="full-view"');
    expect(ctStudioModalHtml).toContain('data-plugin-modal-action="close"');

    // 2. Non-keepAlive mainView plugin also keeps the modal header focused on close + Esc.
    testState.capturedTooltipTriggers = [];
    usePluginStore.getState().openPluginModal("plain-main");
    const plainModalHtml = renderToStaticMarkup(createElement(PluginHostLayer));
    expect(plainModalHtml).toContain('data-slot="plugin-transient-modal"');
    expect(plainModalHtml).toContain("PlainMainModalBody");
    expect(plainModalHtml).not.toContain('data-plugin-modal-action="dock-right"');
    expect(plainModalHtml).not.toContain('data-plugin-modal-action="full-view"');
    expect(plainModalHtml).toContain('data-plugin-modal-action="close"');

    // Clicking "Close" dismisses the modal.
    const closeBtn = testState.capturedTooltipTriggers.find(
      (el) => el.props["data-plugin-modal-action"] === "close",
    );
    expect(closeBtn).toBeDefined();
    closeBtn?.props.onClick?.();
    expect(usePluginStore.getState().modalPluginId).toBe(null);

    // 3. rightDrawer-only plugin opens in transient Quick Modal with only the close button.
    usePluginStore.getState().closeRightDrawer();
    usePluginStore.getState().openPluginModal("drawer-only");
    const drawerOnlyModalHtml = renderToStaticMarkup(createElement(PluginHostLayer));
    expect(drawerOnlyModalHtml).toContain('data-slot="plugin-transient-modal"');
    expect(drawerOnlyModalHtml).toContain("DrawerOnlyModalBody");
    expect(drawerOnlyModalHtml).not.toContain('data-plugin-modal-action="dock-right"');
    expect(drawerOnlyModalHtml).not.toContain('data-plugin-modal-action="full-view"');
    expect(drawerOnlyModalHtml).toContain('data-plugin-modal-action="close"');

    // 4. keepAlive mainView plugin docked in rightDrawer mounts ONLY once (in rightDrawer, not duplicated in keepAlive layer).
    usePluginStore.getState().closePluginModal();
    usePluginStore.getState().openRightDrawer("keepalive-main");
    keepAliveMainMountCount = 0;
    const dockedHostHtml = renderToStaticMarkup(createElement(PluginHostLayer));
    expect(dockedHostHtml).toContain("KeepAliveMainView");
    expect(keepAliveMainMountCount).toBe(1);
  });

  it("gates CtPluginsWorkspaceShell full view by availableContainers and pauses rightDrawer keepAlive when open in workspace", async () => {
    let drawerRenderCount = 0;
    await seedPlugins([
      {
        record: makePlugin("strict-drawer-only"),
        registration: {
          rightDrawer: {
            title: "Strict Drawer",
            Component: () => createElement("div", null, "StrictDrawerBody"),
          },
        },
      },
      {
        record: makePlugin("drawer-with-fullview"),
        registration: {
          rightDrawer: {
            title: "Drawer KeepAlive",
            keepAlive: true,
            Component: () => {
              drawerRenderCount += 1;
              return createElement("div", null, "DrawerFullPageBody");
            },
          },
          supportedContainers: ["mainView", "rightDrawer"],
        },
      },
    ]);

    // 1. Strict rightDrawer-only plugin (without mainView in supportedContainers) shows empty state on /plugins/$id.
    testState.pathname = "/plugins/strict-drawer-only";
    const strictPageHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "strict-drawer-only",
        routeSearch: {},
      }),
    );
    expect(strictPageHtml).not.toContain("StrictDrawerBody");
    expect(strictPageHtml).toContain("has no main view");

    // 2. rightDrawer plugin explicitly declaring mainView support renders inside CtPluginsWorkspaceShell,
    //    while PluginRightDrawer pauses keepAlive to avoid double-mounting.
    testState.pathname = "/plugins/drawer-with-fullview";
    drawerRenderCount = 0;
    const pageHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "drawer-with-fullview",
        routeSearch: {},
      }),
    );
    const drawerHtml = renderToStaticMarkup(createElement(PluginRightDrawer));

    expect(pageHtml).toContain('data-slot="ct-plugins-workspace"');
    expect(pageHtml).toContain("DrawerFullPageBody");
    expect(drawerHtml).toBe("");
    expect(drawerRenderCount).toBe(1);
  });

  it("passes container prop matching modal, mainView, and rightDrawer host surfaces", async () => {
    const seen: string[] = [];
    await seedPlugins([
      {
        record: makePlugin("container-probe"),
        registration: {
          mainView: {
            Component: (props) => {
              seen.push(`main:${props.container ?? "none"}`);
              return createElement("div", null, `Main(${props.container ?? "none"})`);
            },
          },
          rightDrawer: {
            title: "Probe Drawer",
            Component: (props) => {
              seen.push(`drawer:${props.container ?? "none"}`);
              return createElement("div", null, `Drawer(${props.container ?? "none"})`);
            },
          },
          supportedContainers: ["mainView", "rightDrawer", "modal"],
        },
      },
    ]);

    testState.pathname = "/plugins/container-probe";
    const pageHtml = renderToStaticMarkup(
      createElement(CtPluginsWorkspaceShell, {
        isWorkspaceRoute: true,
        activePluginId: "container-probe",
        routeSearch: {},
      }),
    );
    expect(pageHtml).toContain("Main(mainView)");

    testState.pathname = "/";
    usePluginStore.getState().openPluginModal("container-probe");
    const modalHtml = renderToStaticMarkup(createElement(PluginHostLayer));
    expect(modalHtml).toContain("Main(modal)");

    usePluginStore.getState().closePluginModal();
    usePluginStore.getState().openRightDrawer("container-probe");
    const drawerHtml = renderToStaticMarkup(createElement(PluginRightDrawer));
    expect(drawerHtml).toContain("Drawer(rightDrawer)");
    expect(seen).toEqual(["main:mainView", "main:modal", "drawer:rightDrawer"]);
  });
});
