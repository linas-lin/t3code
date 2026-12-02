import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  pathname: "/",
  navigate: vi.fn(),
  navigateToMainApp: vi.fn(),
  setOpenMobile: vi.fn(),
  isMobile: false,
  capturedSidebarButtons: [] as Array<{
    isActive?: boolean;
    onClick?: () => void;
    "aria-label"?: string;
    "data-slot"?: string;
  }>,
  capturedTooltipPopups: [] as Array<ReactNode>,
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

vi.mock("@tanstack/react-router", () => ({
  useLocation: (options?: { select?: (location: { pathname: string }) => unknown }) => {
    const location = { pathname: testState.pathname };
    return options?.select ? options.select(location) : location;
  },
  useNavigate: () => testState.navigate,
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (template: string, vars?: Record<string, unknown>) =>
    vars
      ? template.replace(/\{(\w+)\}/g, (_match, key: string) => String(vars[key] ?? ""))
      : template,
}));

vi.mock("../sidebar/mainAppLocation", () => ({
  useNavigateToMainApp: () => testState.navigateToMainApp,
}));

vi.mock("../ui/sidebar", () => ({
  SidebarMenu: ({ children }: { children?: ReactNode }) => createElement("ul", null, children),
  SidebarMenuItem: ({ children }: { children?: ReactNode }) => createElement("li", null, children),
  SidebarMenuButton: ({
    children,
    isActive,
    onClick,
    "aria-label": ariaLabel,
    "data-slot": dataSlot,
  }: {
    children?: ReactNode;
    isActive?: boolean;
    onClick?: () => void;
    "aria-label"?: string;
    "data-slot"?: string;
  }) => {
    testState.capturedSidebarButtons.push({
      ...(isActive !== undefined ? { isActive } : {}),
      ...(onClick !== undefined ? { onClick } : {}),
      ...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {}),
      ...(dataSlot !== undefined ? { "data-slot": dataSlot } : {}),
    });
    return createElement(
      "button",
      {
        type: "button",
        "data-slot": dataSlot,
        "data-active": isActive ? "true" : "false",
        "aria-label": ariaLabel,
      },
      children,
    );
  },
  useSidebar: () => ({
    isMobile: testState.isMobile,
    setOpenMobile: testState.setOpenMobile,
  }),
}));

vi.mock("../ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/tooltip")>()),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  TooltipTrigger: ({ render }: { render?: ReactElement }) =>
    render && isValidElement(render) ? render : null,
  TooltipPopup: ({ children }: { children?: ReactNode }) => {
    testState.capturedTooltipPopups.push(children);
    return createElement("span", { "data-slot": "tooltip-popup" }, children);
  },
}));

import { PluginSidebarEntries } from "./PluginSidebarEntries";
import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import { __setPluginStoreDepsForTests, usePluginStore } from "./pluginStore";
import type { PluginNotificationSummary, PluginRecordView } from "./pluginTypes";

function makePlugin(
  id: string,
  name: string,
  overrides: Partial<PluginRecordView> = {},
): PluginRecordView {
  return {
    id,
    source: { kind: "local", path: `/plugins/${id}` },
    rootDir: `/state/plugins/${id}`,
    enabled: true,
    installedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    reloadNonce: 1,
    manifest: {
      id,
      name,
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        tab: { label: name, icon: "puzzle" },
        slots: ["tab", "mainView"],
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
    readonly notification?: PluginNotificationSummary | null;
    readonly failActivation?: boolean;
  }>,
) {
  const byId = new Map(items.map((item) => [item.record.id, item] as const));
  __setPluginStoreDepsForTests({
    listPlugins: async () => ({
      apiVersion: 1,
      plugins: items.map((item) => item.record),
    }),
    activatePluginRecord: async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
      const match = byId.get(options.record.id)!;
      if (match.failActivation) {
        throw new Error("activation failed");
      }
      if (match.notification) {
        options.host.ui.setNotification(match.notification);
      }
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
    },
  });
  await usePluginStore.getState().refreshPlugins();
}

describe("PluginSidebarEntries", () => {
  beforeEach(async () => {
    testState.pathname = "/";
    testState.isMobile = false;
    testState.navigate.mockReset();
    testState.navigateToMainApp.mockReset();
    testState.setOpenMobile.mockReset();
    testState.capturedSidebarButtons = [];
    testState.capturedTooltipPopups = [];
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("renders null when no plugins are enabled", async () => {
    await seedPlugins([{ record: makePlugin("disabled", "Disabled", { enabled: false }) }]);
    expect(renderToStaticMarkup(createElement(PluginSidebarEntries))).toBe("");
  });

  it("renders a single CT Plugins entry with aggregated badge, tone, tooltip details, error status dot, and toggle navigation", async () => {
    await seedPlugins([
      {
        record: makePlugin("plugin-a", "PluginA"),
        notification: { count: 4, tone: "info" },
      },
      {
        record: makePlugin("plugin-b", "PluginB"),
        notification: { count: 7, tone: "warning" },
      },
      {
        record: makePlugin("plugin-c", "PluginC"),
        notification: { count: 50, tone: "danger", includeInTotal: false },
      },
    ]);

    const html = renderToStaticMarkup(createElement(PluginSidebarEntries));
    expect(testState.capturedSidebarButtons).toHaveLength(1);
    expect(html).toContain('data-slot="ct-plugins-sidebar-entry"');
    expect(html).toContain("CT Plugins");
    expect(html).not.toContain('data-plugin-id="plugin-a"');
    expect(html).toContain('data-slot="ct-plugins-sidebar-badge"');
    expect(html).toContain('data-tone="warning"');
    expect(html).toContain('data-count="11"');
    expect(html).toContain(">11<");
    expect(testState.capturedTooltipPopups).toContain("PluginA: 4 · PluginB: 7");

    // Clicking while inactive navigates to /plugins.
    const entryBtn = testState.capturedSidebarButtons[0]!;
    expect(entryBtn.isActive).toBe(false);
    entryBtn.onClick?.();
    expect(testState.navigate).toHaveBeenCalledWith({ to: "/plugins" });

    // Active on /plugins/plugin-a and clicking again returns to main app.
    testState.pathname = "/plugins/plugin-a";
    testState.capturedSidebarButtons = [];
    renderToStaticMarkup(createElement(PluginSidebarEntries));
    const activeBtn = testState.capturedSidebarButtons[0]!;
    expect(activeBtn.isActive).toBe(true);
    activeBtn.onClick?.();
    expect(testState.navigateToMainApp).toHaveBeenCalledTimes(1);

    // Count > 99 caps at 99+ and danger tone takes precedence.
    usePluginStore.getState().setPluginNotification("plugin-b", { count: 105, tone: "danger" });
    const cappedHtml = renderToStaticMarkup(createElement(PluginSidebarEntries));
    expect(cappedHtml).toContain('data-tone="danger"');
    expect(cappedHtml).toContain("99+");
  });

  it("shows dot-only badge and error status dot when count is zero", async () => {
    await seedPlugins([
      {
        record: makePlugin("dot-plugin", "DotPlugin"),
        notification: { dot: true, tone: "info", summary: "Syncing" },
      },
      {
        record: makePlugin("broken-plugin", "Broken"),
        failActivation: true,
      },
    ]);

    const html = renderToStaticMarkup(createElement(PluginSidebarEntries));
    expect(html).toContain('data-slot="ct-plugins-sidebar-badge"');
    expect(html).toContain('data-dot="true"');
    expect(html).toContain('data-tone="info"');
    expect(html).toContain('data-slot="ct-plugins-sidebar-status-dot"');
    expect(html).toContain('data-status="error"');
    expect(testState.capturedTooltipPopups).toContain("DotPlugin: Syncing");
  });
});
