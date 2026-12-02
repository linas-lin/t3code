import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (template: string, vars?: Record<string, unknown>) =>
    vars
      ? template.replace(/\{(\w+)\}/g, (_match, key: string) => String(vars[key] ?? ""))
      : template,
}));

vi.mock("../ui/menu", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/menu")>()),
  Menu: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-mock-menu": "true" }, children),
  MenuTrigger: ({ render }: { render?: ReactElement }) =>
    render && isValidElement(render) ? render : null,
  MenuPopup: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-slot": "mock-menu-popup" }, children),
  MenuItem: ({
    children,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    [key: string]: unknown;
  }) => createElement("div", { role: "menuitem", ...rest, onClick }, children),
  MenuItemLabel: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));

import {
  CtPluginsTabBar,
  partitionTabBarPlugins,
  summarizeOverflowNotifications,
} from "./CtPluginsTabBar";
import type { PluginRuntimeEntry } from "./pluginStore";
import type {
  CtPluginHostSdk,
  CtPluginRegistration,
  PluginNotificationSummary,
  PluginRecordView,
  PluginTabRenderProps,
} from "./pluginTypes";

function makePlugin(id: string, label: string): PluginRecordView {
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
      name: label,
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        tab: { label, icon: "puzzle" },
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
  };
}

function makeRuntime(
  registration: CtPluginRegistration,
  notification: PluginNotificationSummary | null = null,
): PluginRuntimeEntry {
  return {
    status: "loaded",
    error: null,
    loadedNonce: 1,
    registration,
    host: {} as CtPluginHostSdk,
    notification,
    lastLoadedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("CtPluginsTabBar", () => {
  it("partitions visible and overflow tabs based on availableWidth, maxVisibleTabs, and hiddenTabIds", () => {
    const plugins = ["a", "b", "c", "d", "e"].map((id) =>
      makePlugin(id, `Plugin ${id.toUpperCase()}`),
    );

    // Wide bar fits all 5 when none are hidden.
    const allFit = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: [],
      availableWidth: 900,
    });
    expect(allFit.visiblePlugins.map((p) => p.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(allFit.overflowPlugins).toEqual([]);

    // Narrow bar reserves More button width and folds excess into overflow.
    const narrow = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: [],
      availableWidth: 420,
    });
    expect(narrow.visiblePlugins.map((p) => p.id)).toEqual(["a", "b"]);
    expect(narrow.overflowPlugins.map((p) => p.id)).toEqual(["c", "d", "e"]);

    // Explicitly hidden tabs always move into overflow even when width is ample.
    const withHidden = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: ["b", "d"],
      availableWidth: 900,
    });
    expect(withHidden.visiblePlugins.map((p) => p.id)).toEqual(["a", "c", "e"]);
    expect(withHidden.overflowPlugins.map((p) => p.id)).toEqual(["b", "d"]);

    // Max visible cap folds excess even when availableWidth is null.
    const capped = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: [],
      availableWidth: null,
      maxVisibleTabs: 3,
    });
    expect(capped.visiblePlugins.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(capped.overflowPlugins.map((p) => p.id)).toEqual(["d", "e"]);
  });

  it("summarizes overflow notifications across hidden/overflow plugins", () => {
    const plugins = [makePlugin("a", "A"), makePlugin("b", "B")];
    const runtimeById: Record<string, PluginRuntimeEntry> = {
      a: makeRuntime({}, { count: 3, tone: "info" }),
      b: makeRuntime({}, { count: 4, dot: true, tone: "danger" }),
    };
    expect(summarizeOverflowNotifications(plugins, runtimeById)).toEqual({
      count: 7,
      dot: true,
      tone: "danger",
    });
  });

  it("renders custom tab.render with inOverflowMenu=false in topbar and inOverflowMenu=true in overflow menu, plus highlights active overflow tab", () => {
    const receivedTopbarProps: PluginTabRenderProps[] = [];
    const receivedOverflowProps: PluginTabRenderProps[] = [];

    const TopbarCustomTab = (props: PluginTabRenderProps) => {
      receivedTopbarProps.push(props);
      return createElement("span", null, `CustomTop:${props.inOverflowMenu ? "menu" : "bar"}`);
    };
    const OverflowCustomTab = (props: PluginTabRenderProps) => {
      receivedOverflowProps.push(props);
      return createElement("span", null, `CustomOverflow:${props.inOverflowMenu ? "menu" : "bar"}`);
    };

    const p1 = makePlugin("p1", "Pinned Custom");
    const p2 = makePlugin("p2", "Hidden Active");
    const p3 = makePlugin("p3", "Hidden Other");

    const runtimeById: Record<string, PluginRuntimeEntry> = {
      p1: makeRuntime({ tab: { render: TopbarCustomTab } }, { count: 2, tone: "info" }),
      p2: makeRuntime({ tab: { render: OverflowCustomTab } }, { count: 5, tone: "warning" }),
      p3: makeRuntime({}, { dot: true, tone: "danger" }),
    };

    const html = renderToStaticMarkup(
      createElement(CtPluginsTabBar, {
        orderedPlugins: [p1, p2, p3],
        runtimeById,
        hiddenTabIds: ["p2", "p3"],
        activePluginId: "p2",
        settingsOpen: false,
        onSelectPlugin: vi.fn(),
      }),
    );

    expect(html).toContain("CustomTop:bar");
    expect(html).toContain("CustomOverflow:menu");
    expect(receivedTopbarProps[0]?.inOverflowMenu).toBe(false);
    expect(receivedTopbarProps[0]?.active).toBe(false);
    expect(receivedOverflowProps[0]?.inOverflowMenu).toBe(true);
    expect(receivedOverflowProps[0]?.active).toBe(true);
    expect(receivedOverflowProps[0]?.notification).toEqual({ count: 5, tone: "warning" });

    // More trigger shows active overflow plugin label and aggregated overflow notification badge (danger tone).
    expect(html).toContain('data-slot="ct-plugins-tab-overflow-trigger"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain("Hidden Active");
    expect(html).toContain('data-slot="ct-plugins-tab-overflow-badge"');
    expect(html).toContain('data-tone="danger"');
    expect(html).toContain('data-count="5"');
  });
});
