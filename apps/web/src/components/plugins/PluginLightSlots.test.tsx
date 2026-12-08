import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  capturedTooltipTriggers: [] as Array<
    ReactElement<{
      onClick?: () => void;
      "data-slot"?: string;
      "aria-label"?: string;
      "aria-pressed"?: boolean;
    }>
  >,
  capturedBoundaries: [] as Array<{
    pluginId: string;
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

vi.mock("../ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/tooltip")>()),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  TooltipTrigger: ({
    render,
  }: {
    render?: ReactElement<{
      onClick?: () => void;
      "data-slot"?: string;
      "aria-label"?: string;
      "aria-pressed"?: boolean;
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
  SidebarMenuItem: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("li", props, children),
  SidebarMenuButton: ({
    children,
    size: _size,
    ...props
  }: { children?: ReactNode; size?: string } & Record<string, unknown>) =>
    createElement("button", { type: "button", ...props }, children),
}));

// Wrap PluginErrorBoundary so SSR tests can verify boundary metadata AND runtime crash isolation
// (React SSR does not invoke getDerivedStateFromError during renderToStaticMarkup).
vi.mock("./PluginErrorBoundary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./PluginErrorBoundary")>();
  const SsrSafePluginErrorBoundary = (
    props: import("./PluginErrorBoundary").PluginErrorBoundaryProps,
  ) => {
    testState.capturedBoundaries.push({
      pluginId: props.pluginId,
      ...(props.slot !== undefined ? { slot: props.slot } : {}),
      ...(props.compact !== undefined ? { compact: props.compact } : {}),
    });
    const child = props.children;
    if (isValidElement(child) && typeof child.type === "function") {
      try {
        const rendered = (child.type as (p: unknown) => ReactNode)(child.props);
        return createElement(actual.PluginErrorBoundary, props, rendered);
      } catch (error) {
        const derived = actual.PluginErrorBoundary.getDerivedStateFromError(error);
        return createElement(actual.PluginErrorFallback, {
          pluginId: props.pluginId,
          pluginName: props.pluginName,
          slot: props.slot,
          compact: props.compact,
          errorMessage: derived.errorMessage ?? "Unknown error",
          onReload: () => {},
          onDisable: () => {},
        });
      }
    }
    return createElement(actual.PluginErrorBoundary, props);
  };
  return {
    ...actual,
    PluginErrorBoundary: SsrSafePluginErrorBoundary,
  };
});

import {
  PluginComposerActionSlots,
  PluginHeaderActionSlots,
  PluginSidebarFooterSlots,
  PluginSidebarUtilitySlots,
} from "./PluginLightSlots";
import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import { __setPluginStoreDepsForTests, usePluginStore } from "./pluginStore";
import type {
  CtPluginRegistration,
  PluginComposerActionProps,
  PluginHeaderActionProps,
  PluginRecordView,
} from "./pluginTypes";

function makePlugin(id: string, overrides: Partial<PluginRecordView> = {}): PluginRecordView {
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
      name: `Plugin ${id}`,
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        slots: ["headerAction", "sidebarFooter", "composerAction", "rightDrawer"],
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
) {
  const byId = new Map(items.map((item) => [item.record.id, item] as const));
  __setPluginStoreDepsForTests({
    listPlugins: async () => ({
      apiVersion: 1,
      plugins: items.map((item) => item.record),
    }),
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

describe("PluginLightSlots", () => {
  beforeEach(async () => {
    testState.capturedTooltipTriggers = [];
    testState.capturedBoundaries = [];
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("returns null (zero DOM) across all light slots when no eligible plugins exist", () => {
    expect(renderToStaticMarkup(createElement(PluginHeaderActionSlots))).toBe("");
    expect(renderToStaticMarkup(createElement(PluginSidebarFooterSlots))).toBe("");
    expect(renderToStaticMarkup(createElement(PluginSidebarUtilitySlots))).toBe("");
    expect(renderToStaticMarkup(createElement(PluginComposerActionSlots))).toBe("");
  });

  it("renders PluginHeaderActionSlots, filters visibility, aggregates rightDrawer badge, and toggles rightDrawer", async () => {
    const receivedProps: Array<PluginHeaderActionProps> = [];
    await seedPlugins([
      {
        record: makePlugin("header-a"),
        badgeCount: 2,
        registration: {
          headerAction: (props) => {
            receivedProps.push(props);
            return createElement("button", { type: "button" }, `HeaderA:${props.threadId ?? ""}`);
          },
          rightDrawer: {
            Component: () => createElement("div", null, "DrawerA"),
          },
        },
      },
      {
        record: makePlugin("header-b"),
        badgeCount: 4,
        registration: {
          headerAction: () => createElement("button", { type: "button" }, "HeaderB"),
          rightDrawer: {
            Component: () => createElement("div", null, "DrawerB"),
          },
        },
      },
    ]);

    usePluginStore.getState().setPluginSlotVisibility("header-b", "headerAction", false);

    const html = renderToStaticMarkup(
      createElement(PluginHeaderActionSlots, {
        threadId: "thread-1",
        environmentId: "env-local",
        projectId: "proj-1",
      }),
    );

    expect(html).toContain('data-slot="plugin-header-action-slots"');
    expect(html).toContain("HeaderA:thread-1");
    expect(html).not.toContain("HeaderB");
    expect(html).toContain('data-slot="plugin-right-drawer-toggle"');
    expect(html).toContain('data-slot="plugin-right-drawer-badge"');
    expect(html).toContain('data-badge-count="6"');
    expect(receivedProps[0]).toMatchObject({
      pluginId: "header-a",
      threadId: "thread-1",
      environmentId: "env-local",
      projectId: "proj-1",
    });

    // Clicking the right-drawer toggle opens the drawer.
    const toggleBtn = testState.capturedTooltipTriggers.find(
      (el) => el.props["data-slot"] === "plugin-right-drawer-toggle",
    );
    expect(toggleBtn).toBeDefined();
    expect(toggleBtn?.props["aria-pressed"]).toBe(false);
    toggleBtn?.props.onClick?.();
    expect(usePluginStore.getState().rightDrawerOpen).toBe(true);

    // Re-rendering reflects active aria-pressed=true.
    testState.capturedTooltipTriggers = [];
    renderToStaticMarkup(createElement(PluginHeaderActionSlots));
    const activeToggleBtn = testState.capturedTooltipTriggers.find(
      (el) => el.props["data-slot"] === "plugin-right-drawer-toggle",
    );
    expect(activeToggleBtn?.props["aria-pressed"]).toBe(true);

    // Hiding rightDrawer on both plugins hides the drawer toggle button.
    usePluginStore.getState().setPluginSlotVisibility("header-a", "rightDrawer", false);
    usePluginStore.getState().setPluginSlotVisibility("header-b", "rightDrawer", false);
    const noDrawerHtml = renderToStaticMarkup(createElement(PluginHeaderActionSlots));
    expect(noDrawerHtml).not.toContain('data-slot="plugin-right-drawer-toggle"');
  });

  it("renders PluginSidebarFooterSlots and respects sidebarFooter visibility", async () => {
    await seedPlugins([
      {
        record: makePlugin("status-a"),
        registration: {
          sidebarFooter: ({ pluginId }) => createElement("div", null, `Footer:${pluginId}`),
        },
      },
      {
        record: makePlugin("status-b"),
        registration: {
          sidebarFooter: ({ pluginId }) => createElement("div", null, `Footer:${pluginId}`),
        },
      },
    ]);

    usePluginStore.getState().setPluginSlotVisibility("status-b", "sidebarFooter", false);

    const html = renderToStaticMarkup(createElement(PluginSidebarFooterSlots));
    expect(html).toContain('data-slot="plugin-sidebar-footer-slots"');
    expect(html).toContain("Footer:status-a");
    expect(html).not.toContain("Footer:status-b");
    expect(testState.capturedBoundaries).toContainEqual({
      pluginId: "status-a",
      slot: "sidebarFooter",
      compact: true,
    });
  });

  it("renders PluginSidebarUtilitySlots in order with notifications, visibility filtering, and click handling", async () => {
    const onOpenPlugin = vi.fn();
    const onAction = vi.fn();
    const customClick = vi.fn();

    await seedPlugins([
      {
        record: makePlugin("utility-second", {
          manifest: {
            id: "utility-second",
            name: "Second Utility",
            version: "1.0.0",
            apiVersion: 1,
            ui: { entry: "ui.mjs" },
            contributes: {
              sidebarUtility: { label: "Second", icon: "inbox", defaultOrder: 20 },
            },
          },
        }),
        registration: {
          sidebarUtility: {
            onClick: customClick,
          },
        },
      },
      {
        record: makePlugin("utility-first", {
          manifest: {
            id: "utility-first",
            name: "Personal Agent",
            version: "1.0.0",
            apiVersion: 1,
            ui: { entry: "ui.mjs" },
            contributes: {
              sidebarUtility: { label: "Personal Agent", icon: "brain", defaultOrder: 10 },
            },
          },
        }),
        badgeCount: 3,
        registration: {},
      },
      {
        record: makePlugin("utility-hidden", {
          manifest: {
            id: "utility-hidden",
            name: "Hidden Utility",
            version: "1.0.0",
            apiVersion: 1,
            ui: { entry: "ui.mjs" },
            contributes: {
              sidebarUtility: { label: "Hidden", icon: "bell", defaultOrder: 5 },
            },
          },
        }),
        registration: {},
      },
    ]);

    usePluginStore.getState().setPluginSlotVisibility("utility-hidden", "sidebarUtility", false);

    const html = renderToStaticMarkup(
      createElement(PluginSidebarUtilitySlots, { onOpenPlugin, onAction }),
    );
    expect(html).toContain('data-target-plugin-id="utility-first"');
    expect(html).toContain('data-target-plugin-id="utility-second"');
    expect(html).not.toContain('data-target-plugin-id="utility-hidden"');
    expect(html).not.toContain("data-plugin-id=");
    expect(html.indexOf('data-target-plugin-id="utility-first"')).toBeLessThan(
      html.indexOf('data-target-plugin-id="utility-second"'),
    );
    expect(html).toContain('data-slot="plugin-sidebar-utility-badge"');
    expect(html).toContain('data-tone="warning"');

    const buttons = testState.capturedTooltipTriggers.filter(
      (el) => el.props["data-slot"] === "plugin-sidebar-utility-button",
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.props["aria-label"]).toBe("Personal Agent (3)");
    expect(buttons[1]?.props["aria-label"]).toBe("Second");

    buttons[0]?.props.onClick?.();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onOpenPlugin).toHaveBeenCalledWith("utility-first");

    buttons[1]?.props.onClick?.();
    expect(onAction).toHaveBeenCalledTimes(2);
    expect(customClick).toHaveBeenCalledTimes(1);
  });

  it("renders PluginComposerActionSlots, forwards context + insertText callback, and respects composerAction visibility", async () => {
    const insertText = vi.fn();
    let capturedProps: PluginComposerActionProps | null = null;

    await seedPlugins([
      {
        record: makePlugin("snippets"),
        registration: {
          composerAction: (props) => {
            capturedProps = props;
            return createElement("button", { type: "button" }, "Insert Snippet");
          },
        },
      },
      {
        record: makePlugin("hidden-composer"),
        registration: {
          composerAction: () => createElement("button", { type: "button" }, "Hidden Action"),
        },
      },
    ]);

    usePluginStore.getState().setPluginSlotVisibility("hidden-composer", "composerAction", false);

    const html = renderToStaticMarkup(
      createElement(PluginComposerActionSlots, {
        threadId: "thread-9",
        environmentId: "env-1",
        projectId: "proj-42",
        worktreePath: "/tmp/wt-42",
        insertText,
      }),
    );

    expect(html).toContain('data-slot="plugin-composer-action-slots"');
    expect(html).toContain("Insert Snippet");
    expect(html).not.toContain("Hidden Action");
    expect(capturedProps).not.toBeNull();
    expect(capturedProps!).toMatchObject({
      pluginId: "snippets",
      threadId: "thread-9",
      environmentId: "env-1",
      projectId: "proj-42",
      worktreePath: "/tmp/wt-42",
    });

    capturedProps!.insertText?.("/review PROJ-123");
    expect(insertText).toHaveBeenCalledWith("/review PROJ-123");
  });

  it("isolates crashes per plugin slot via compact PluginErrorBoundary without breaking sibling plugins", async () => {
    const BrokenHeader = () => {
      throw new Error("Header action exploded");
    };
    const BrokenComposer = () => {
      throw new Error("Composer action exploded");
    };

    await seedPlugins([
      {
        record: makePlugin("broken-plugin"),
        registration: {
          headerAction: BrokenHeader,
          composerAction: BrokenComposer,
        },
      },
      {
        record: makePlugin("healthy-plugin"),
        registration: {
          headerAction: () => createElement("span", null, "HealthyHeader"),
          composerAction: () => createElement("span", null, "HealthyComposer"),
        },
      },
    ]);

    const headerHtml = renderToStaticMarkup(createElement(PluginHeaderActionSlots));
    expect(headerHtml).toContain("HealthyHeader");
    expect(headerHtml).toContain("Header action exploded");
    expect(headerHtml).toContain('data-plugin-error-boundary="broken-plugin"');
    expect(headerHtml).toContain('data-plugin-error-slot="headerAction"');

    const composerHtml = renderToStaticMarkup(createElement(PluginComposerActionSlots));
    expect(composerHtml).toContain("HealthyComposer");
    expect(composerHtml).toContain("Composer action exploded");
    expect(composerHtml).toContain('data-plugin-error-boundary="broken-plugin"');
    expect(composerHtml).toContain('data-plugin-error-slot="composerAction"');
  });
});
