import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const hookRuntime = vi.hoisted(() => {
  const states: unknown[] = [];
  let cursor = 0;
  let effects: Array<() => (() => void) | void> = [];
  return {
    reset() {
      states.length = 0;
      cursor = 0;
      effects = [];
    },
    beginRender() {
      cursor = 0;
      effects = [];
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        states[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [states[idx] as T, setState];
    },
    useEffect(fn: () => (() => void) | void) {
      effects.push(fn);
    },
    flushEffects() {
      const cleanups: Array<() => void> = [];
      for (const fn of effects) {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
      return () => {
        for (const cleanup of cleanups) cleanup();
      };
    },
  };
});

vi.mock("react/compiler-runtime", () => ({
  c: (size: number) => new Array(size),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => hookRuntime.useState(initial),
    useEffect: (fn: () => (() => void) | void) => hookRuntime.useEffect(fn),
    useRef: <T,>(current: T) => ({ current }),
  };
});

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return { ...gt, useGT: () => sourceGT };
});

import {
  CtPluginsSearchBox,
  executePluginWorkspaceSearch,
  matchPluginQuickSwitchEntries,
  PLUGIN_SEARCH_DEBOUNCE_MS,
  PLUGIN_SEARCH_TIMEOUT_MS,
  type CtPluginsSearchBoxProps,
} from "./CtPluginsSearchBox";
import type { PluginRuntimeEntry } from "./pluginStore";
import type {
  CtPluginHostSdk,
  CtPluginRegistration,
  PluginNotificationSummary,
  PluginRecordView,
} from "./pluginTypes";

function makePlugin(id: string, label: string, description?: string): PluginRecordView {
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
      ...(description ? { description } : {}),
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        tab: { label, icon: "puzzle" },
        slots: ["tab", "mainView", "search"],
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
    visit(value.props.children as ReactNode);
  };
  visit(node);
  return matches;
}

describe("CtPluginsSearchBox search engine & UI", () => {
  afterEach(() => {
    vi.useRealTimers();
    hookRuntime.reset();
  });

  it("orders active plugin results first, remaining by tabOrder, supports scope=current, and matches plugin names", async () => {
    const pA = makePlugin("alpha", "Alpha Studio", "Team workbench");
    const pB = makePlugin("beta", "Beta Metrics", "Analytics");
    const pC = makePlugin("gamma", "Gamma Relay", "Slack bridge");

    const runtimeById: Record<string, PluginRuntimeEntry> = {
      alpha: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: async (q) => [{ id: "a1", title: `Alpha hit: ${q}`, onSelect: vi.fn() }],
        },
      }),
      beta: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: async (q) => [{ id: "b1", title: `Beta hit: ${q}`, onSelect: vi.fn() }],
        },
      }),
      gamma: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: async (q) => [{ id: "g1", title: `Gamma hit: ${q}`, onSelect: vi.fn() }],
        },
      }),
    };

    const controller = new AbortController();
    const allResult = await executePluginWorkspaceSearch({
      query: "beta",
      scope: "all",
      plugins: [pA, pB, pC],
      orderedTabPlugins: [pA, pB, pC],
      runtimeById,
      activePluginId: "gamma",
      signal: controller.signal,
    });

    // Active plugin ("gamma") comes first, then remaining in tabOrder ("alpha", "beta").
    expect(allResult.groups.map((g) => g.pluginId)).toEqual(["gamma", "alpha", "beta"]);
    expect(allResult.pluginMatches.map((m) => m.plugin.id)).toEqual(["beta"]);

    // Current scope restricts to activePluginId ("gamma").
    const currentOnly = await executePluginWorkspaceSearch({
      query: "beta",
      scope: "current",
      plugins: [pA, pB, pC],
      orderedTabPlugins: [pA, pB, pC],
      runtimeById,
      activePluginId: "gamma",
      signal: controller.signal,
    });
    expect(currentOnly.groups.map((g) => g.pluginId)).toEqual(["gamma"]);
    expect(currentOnly.pluginMatches).toEqual([]);
  });

  it("isolates throwing plugins, times out hanging plugins at 1500ms, and aborts via AbortController", async () => {
    vi.useFakeTimers();

    const pHealthy = makePlugin("healthy", "Healthy");
    const pBroken = makePlugin("broken", "Broken");
    const pSlow = makePlugin("slow", "Slow");

    let slowAborted = false;
    const runtimeById: Record<string, PluginRuntimeEntry> = {
      healthy: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: async () => [{ id: "ok-1", title: "Healthy Result", onSelect: vi.fn() }],
        },
      }),
      broken: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: async () => {
            throw new Error("plugin search crashed");
          },
        },
      }),
      slow: makeRuntime({
        mainView: { Component: () => null },
        search: {
          search: (_q, ctx) =>
            new Promise((_resolve) => {
              ctx.signal.addEventListener("abort", () => {
                slowAborted = true;
              });
            }),
        },
      }),
    };

    const controller = new AbortController();
    const pending = executePluginWorkspaceSearch({
      query: "issue",
      scope: "all",
      plugins: [pHealthy, pBroken, pSlow],
      orderedTabPlugins: [pHealthy, pBroken, pSlow],
      runtimeById,
      activePluginId: "healthy",
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(PLUGIN_SEARCH_TIMEOUT_MS);
    const result = await pending;
    expect(slowAborted).toBe(true);
    expect(result.groups.map((g) => g.pluginId)).toEqual(["healthy"]);
    expect(result.groups[0]?.items[0]?.title).toBe("Healthy Result");

    // Pre-aborted signal returns immediately without invoking providers.
    const spySearch = vi.fn(async () => []);
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedResult = await executePluginWorkspaceSearch({
      query: "issue",
      scope: "all",
      plugins: [pHealthy],
      orderedTabPlugins: [pHealthy],
      runtimeById: {
        healthy: makeRuntime({ search: { search: spySearch } }),
      },
      activePluginId: "healthy",
      signal: abortedController.signal,
    });
    expect(spySearch).not.toHaveBeenCalled();
    expect(abortedResult.groups).toEqual([]);
  });

  it("renders empty-state quick switch + settings action, debounces queries, and switches tab on item select", async () => {
    vi.useFakeTimers();
    const onSelectPlugin = vi.fn();
    const onOpenSettings = vi.fn();
    const onItemSelect = vi.fn();
    const searchSpy = vi.fn(async (q: string) => [
      { id: "hit-1", title: `Ticket ${q}`, subtitle: "In Progress", onSelect: onItemSelect },
    ]);

    const pA = makePlugin("alpha", "Alpha");
    const pB = makePlugin("beta", "Beta");
    const runtimeById: Record<string, PluginRuntimeEntry> = {
      alpha: makeRuntime({ mainView: { Component: () => null } }, { count: 2, summary: "2 open" }),
      beta: makeRuntime({
        mainView: { Component: () => null },
        search: { search: searchSpy },
      }),
    };

    const props: CtPluginsSearchBoxProps = {
      isWorkspaceActive: true,
      plugins: [pA, pB],
      orderedTabPlugins: [pA, pB],
      runtimeById,
      activePluginId: "alpha",
      onSelectPlugin,
      onOpenSettings,
    };

    const renderBox = () => {
      hookRuntime.beginRender();
      return CtPluginsSearchBox(props);
    };

    // Focus input -> opens empty-state popover with quick-switch list & open settings.
    let tree = renderBox();
    const input = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    (input.props.onFocus as () => void)();

    tree = renderBox();
    const quickSwitchRows = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-quick-switch",
    );
    expect(quickSwitchRows.map((el) => el.props["data-target-plugin-id"])).toEqual([
      "alpha",
      "beta",
    ]);
    expect(quickSwitchRows.every((el) => el.props["data-plugin-id"] === undefined)).toBe(true);
    const settingsAction = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-open-settings",
    )[0];
    expect(settingsAction).toBeDefined();

    // Clicking Open plugin settings closes popover and calls onOpenSettings.
    (settingsAction!.props.onClick as () => void)();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Typing a query triggers debounced search and selecting a result switches plugin tab + calls onSelect.
    tree = renderBox();
    const input2 = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    (input2.props.onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: "PROJ-99" },
    });

    tree = renderBox();
    const cleanup = hookRuntime.flushEffects();
    expect(searchSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PLUGIN_SEARCH_DEBOUNCE_MS);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    tree = renderBox();
    const resultItem = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-item",
    )[0];
    expect(resultItem).toBeDefined();
    (resultItem!.props.onClick as () => void)();
    expect(onSelectPlugin).toHaveBeenCalledWith("beta");
    await Promise.resolve();
    expect(onItemSelect).toHaveBeenCalledTimes(1);
    cleanup();

    // matchPluginQuickSwitchEntries matches by id, label, or description.
    const matches = matchPluginQuickSwitchEntries({
      orderedPlugins: [pA, pB],
      runtimeById,
      query: "bet",
      scope: "all",
      activePluginId: "alpha",
    });
    expect(matches.map((m) => m.plugin.id)).toEqual(["beta"]);
  });

  it("isolates synchronous throws and rejected promises from search item onSelect", async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const onSelectPlugin = vi.fn();
      const onOpenSettings = vi.fn();
      const syncThrowSelect = vi.fn(() => {
        throw new Error("sync onSelect boom");
      });
      const asyncRejectSelect = vi.fn(async () => {
        throw new Error("async onSelect boom");
      });

      const pA = makePlugin("alpha", "Alpha");
      const runtimeById: Record<string, PluginRuntimeEntry> = {
        alpha: makeRuntime({
          mainView: { Component: () => null },
          search: {
            search: async () => [
              { id: "sync-err", title: "Sync Throw Item", onSelect: syncThrowSelect },
              { id: "async-err", title: "Async Reject Item", onSelect: asyncRejectSelect },
            ],
          },
        }),
      };

      const props: CtPluginsSearchBoxProps = {
        isWorkspaceActive: true,
        plugins: [pA],
        orderedTabPlugins: [pA],
        runtimeById,
        activePluginId: "alpha",
        onSelectPlugin,
        onOpenSettings,
      };

      const renderBox = () => {
        hookRuntime.beginRender();
        return CtPluginsSearchBox(props);
      };

      let tree = renderBox();
      const input = findElements(
        tree,
        (el) => el.props["data-slot"] === "ct-plugins-search-input",
      )[0]!;
      (input.props.onChange as (e: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: "boom" },
      });

      tree = renderBox();
      const cleanup = hookRuntime.flushEffects();
      await vi.advanceTimersByTimeAsync(PLUGIN_SEARCH_DEBOUNCE_MS);

      tree = renderBox();
      const items = findElements(tree, (el) => el.props["data-slot"] === "ct-plugins-search-item");
      expect(items).toHaveLength(2);

      // Synchronous throw from onSelect is isolated and does not throw synchronously or cause unhandledRejection.
      expect(() => {
        (items[0]!.props.onClick as () => void)();
      }).not.toThrow();

      // Rejected promise from onSelect is also isolated without unhandledRejection.
      expect(() => {
        (items[1]!.props.onClick as () => void)();
      }).not.toThrow();

      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();

      expect(syncThrowSelect).toHaveBeenCalledTimes(1);
      expect(asyncRejectSelect).toHaveBeenCalledTimes(1);
      expect(onSelectPlugin).toHaveBeenCalledTimes(2);
      expect(unhandledRejections).toEqual([]);
      cleanup();
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("loads and renders empty-query candidate items for the active plugin immediately on focus", async () => {
    vi.useFakeTimers();
    const onSelectPlugin = vi.fn();
    const onOpenSettings = vi.fn();
    const onCandidateSelect = vi.fn();
    const activeSearchSpy = vi.fn(async (q: string) =>
      q === ""
        ? [
            {
              id: "recent-1",
              title: "PROJ-101 Fix top bar",
              subtitle: "In Progress",
              onSelect: onCandidateSelect,
            },
          ]
        : [],
    );
    const otherSearchSpy = vi.fn(async () => [
      { id: "other-1", title: "Other plugin item", onSelect: vi.fn() },
    ]);

    const pA = makePlugin("ct-tasks", "Tasks");
    const pB = makePlugin("ct-inbox", "Inbox");
    const runtimeById: Record<string, PluginRuntimeEntry> = {
      "ct-tasks": makeRuntime({
        mainView: { Component: () => null },
        search: { search: activeSearchSpy },
      }),
      "ct-inbox": makeRuntime({
        mainView: { Component: () => null },
        search: { search: otherSearchSpy },
      }),
    };

    const props: CtPluginsSearchBoxProps = {
      isWorkspaceActive: true,
      plugins: [pA, pB],
      orderedTabPlugins: [pA, pB],
      runtimeById,
      activePluginId: "ct-tasks",
      onSelectPlugin,
      onOpenSettings,
    };

    const renderBox = () => {
      hookRuntime.beginRender();
      return CtPluginsSearchBox(props);
    };

    let tree = renderBox();
    const input = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    (input.props.onFocus as () => void)();

    tree = renderBox();
    const cleanup = hookRuntime.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    expect(activeSearchSpy).toHaveBeenCalledWith(
      "",
      expect.objectContaining({ activePluginId: "ct-tasks" }),
    );
    expect(otherSearchSpy).not.toHaveBeenCalled();

    tree = renderBox();
    const candidateItems = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-item",
    );
    expect(candidateItems).toHaveLength(1);
    expect(candidateItems[0]?.props["data-item-id"]).toBe("recent-1");

    (candidateItems[0]!.props.onClick as () => void)();
    await Promise.resolve();
    expect(onCandidateSelect).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("toggles search scope between all and current plugin when pressing Tab while open", () => {
    const pA = makePlugin("ct-tasks", "Tasks");
    const pB = makePlugin("ct-inbox", "Inbox");
    const runtimeById: Record<string, PluginRuntimeEntry> = {
      "ct-tasks": makeRuntime({
        mainView: { Component: () => null },
        search: { placeholder: "Search Jira tickets...", search: vi.fn(async () => []) },
      }),
      "ct-inbox": makeRuntime({
        mainView: { Component: () => null },
        search: { search: vi.fn(async () => []) },
      }),
    };

    const props: CtPluginsSearchBoxProps = {
      isWorkspaceActive: true,
      plugins: [pA, pB],
      orderedTabPlugins: [pA, pB],
      runtimeById,
      activePluginId: "ct-tasks",
      onSelectPlugin: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const renderBox = () => {
      hookRuntime.beginRender();
      return CtPluginsSearchBox(props);
    };

    let tree = renderBox();
    const input = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    (input.props.onFocus as () => void)();

    tree = renderBox();
    const allBtnBefore = findElements(tree, (el) => el.props["data-search-scope"] === "all")[0]!;
    const currentBtnBefore = findElements(
      tree,
      (el) => el.props["data-search-scope"] === "current",
    )[0]!;
    expect(allBtnBefore.props["aria-pressed"]).toBe(true);
    expect(currentBtnBefore.props["aria-pressed"]).toBe(false);

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const focusedInput = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    (focusedInput.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Tab",
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      preventDefault,
      stopPropagation,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    tree = renderBox();
    const allBtnAfter = findElements(tree, (el) => el.props["data-search-scope"] === "all")[0]!;
    const currentBtnAfter = findElements(
      tree,
      (el) => el.props["data-search-scope"] === "current",
    )[0]!;
    const updatedInput = findElements(
      tree,
      (el) => el.props["data-slot"] === "ct-plugins-search-input",
    )[0]!;
    expect(allBtnAfter.props["aria-pressed"]).toBe(false);
    expect(currentBtnAfter.props["aria-pressed"]).toBe(true);
    expect(updatedInput.props.placeholder).toBe("Search Jira tickets...");

    // Pressing Tab again switches back to all plugins.
    (updatedInput.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Tab",
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      preventDefault,
      stopPropagation,
    });
    tree = renderBox();
    expect(
      findElements(tree, (el) => el.props["data-search-scope"] === "all")[0]!.props["aria-pressed"],
    ).toBe(true);
  });
});
