import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return { ...gt, useGT: () => sourceGT };
});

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

    // Explicitly hidden tabs are excluded from both visible and overflow menus.
    const withHidden = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: ["b", "d"],
      availableWidth: 900,
    });
    expect(withHidden.visiblePlugins.map((p) => p.id)).toEqual(["a", "c", "e"]);
    expect(withHidden.overflowPlugins).toEqual([]);

    // Narrow bar with hidden tabs folds only remaining non-hidden overflow into More.
    const narrowWithHidden = partitionTabBarPlugins({
      orderedPlugins: plugins,
      hiddenTabIds: ["b"],
      availableWidth: 420,
    });
    expect(narrowWithHidden.visiblePlugins.map((p) => p.id)).toEqual(["a", "c"]);
    expect(narrowWithHidden.overflowPlugins.map((p) => p.id)).toEqual(["d", "e"]);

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

  it("omits hidden tabs from both the tab bar and More menu when remaining tabs fit", () => {
    const p1 = makePlugin("p1", "Inbox");
    const p2 = makePlugin("p2", "Tasks");
    const pHidden = makePlugin("p-hidden", "SysPulse");

    const html = renderToStaticMarkup(
      createElement(CtPluginsTabBar, {
        orderedPlugins: [p1, p2, pHidden],
        runtimeById: {
          p1: makeRuntime({}),
          p2: makeRuntime({}),
          "p-hidden": makeRuntime({}),
        },
        hiddenTabIds: ["p-hidden"],
        activePluginId: "p1",
        settingsOpen: false,
        onSelectPlugin: vi.fn(),
      }),
    );

    expect(html).toContain("Inbox");
    expect(html).toContain("Tasks");
    expect(html).not.toContain("SysPulse");
    expect(html).not.toContain('data-slot="ct-plugins-tab-overflow-trigger"');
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
    const middle = ["p2", "p3", "p4", "p5", "p6", "p7"].map((id) =>
      makePlugin(id, `Tab ${id.toUpperCase()}`),
    );
    const p8 = makePlugin("p8", "Overflow Active");
    const p9 = makePlugin("p9", "Overflow Other");
    const pHidden = makePlugin("p-hidden", "Explicitly Hidden");

    const runtimeById: Record<string, PluginRuntimeEntry> = {
      p1: makeRuntime({ tab: { render: TopbarCustomTab } }, { count: 2, tone: "info" }),
      ...Object.fromEntries(middle.map((plugin) => [plugin.id, makeRuntime({})])),
      p8: makeRuntime({ tab: { render: OverflowCustomTab } }, { count: 5, tone: "warning" }),
      p9: makeRuntime({}, { dot: true, tone: "danger" }),
      "p-hidden": makeRuntime({}, { count: 9, tone: "danger" }),
    };

    const html = renderToStaticMarkup(
      createElement(CtPluginsTabBar, {
        orderedPlugins: [p1, ...middle, p8, p9, pHidden],
        runtimeById,
        hiddenTabIds: ["p-hidden"],
        activePluginId: "p8",
        settingsOpen: false,
        onSelectPlugin: vi.fn(),
      }),
    );

    expect(html).toContain("CustomTop:bar");
    expect(html).toContain("CustomOverflow:menu");
    expect(html).not.toContain("Explicitly Hidden");
    expect(receivedTopbarProps[0]?.inOverflowMenu).toBe(false);
    expect(receivedTopbarProps[0]?.active).toBe(false);
    expect(receivedOverflowProps[0]?.inOverflowMenu).toBe(true);
    expect(receivedOverflowProps[0]?.active).toBe(true);
    expect(receivedOverflowProps[0]?.notification).toEqual({ count: 5, tone: "warning" });

    // More trigger shows active overflow plugin label and aggregated overflow notification badge (danger tone, excluding hidden tabs).
    expect(html).toContain('data-slot="ct-plugins-tab-overflow-trigger"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain("Overflow Active");
    expect(html).toContain('data-slot="ct-plugins-tab-overflow-badge"');
    expect(html).toContain('data-tone="danger"');
    expect(html).toContain('data-count="5"');

    // Host tab chrome must never carry `data-plugin-id` so unscoped plugin root CSS (`[data-plugin-id="..."]`) cannot override tab typography or colors.
    expect(html).toContain('data-target-plugin-id="p1"');
    expect(html).toContain('data-target-plugin-id="p8"');
    expect(html).not.toContain("data-plugin-id=");
  });
});
