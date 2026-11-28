import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

vi.mock("~/state/entities", () => ({
  useThreadShell: () => ({
    projectId: "proj-1",
    title: "Test Thread",
    branch: "main",
    worktreePath: null,
    lineage: null,
  }),
}));

import type { ActivatePluginOptions, LoadedPluginInstance } from "./pluginRuntime";
import { __setPluginStoreDepsForTests, usePluginStore } from "./pluginStore";
import { PluginThreadBannerSlots, useThreadPluginDecorations } from "./PluginThreadSlots";
import type { CtPluginRegistration, PluginRecordView } from "./pluginTypes";

const THREAD_REF: ScopedThreadRef = {
  environmentId: "env-1" as EnvironmentId,
  threadId: "thread-1" as ThreadId,
};

function makePlugin(id: string): PluginRecordView {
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
        slots: ["threadBanner", "threadPanel"],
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
    activatePluginRecord: async (options: ActivatePluginOptions): Promise<LoadedPluginInstance> => {
      const entry = byId.get(options.record.id);
      if (!entry) {
        throw new Error(`Unexpected plugin ${options.record.id}`);
      }
      return {
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: entry.registration,
        host: options.host,
        deactivate: async () => {
          options.onCleanup?.();
        },
      };
    },
  });
  await usePluginStore.getState().refreshPlugins();
}

function ThreadDecorationsHarness() {
  const { belowCard, popoverFooter } = useThreadPluginDecorations({ threadRef: THREAD_REF });
  return createElement(
    "div",
    null,
    createElement("div", { "data-slot": "below-card" }, belowCard ?? null),
    createElement("div", { "data-slot": "popover-footer" }, popoverFooter ?? null),
  );
}

describe("PluginThreadSlots visibility preferences", () => {
  beforeEach(async () => {
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  afterEach(async () => {
    __setPluginStoreDepsForTests(null);
    await usePluginStore.getState().resetForTests();
  });

  it("respects threadBanner visibility preference in PluginThreadBannerSlots", async () => {
    await seedPlugins([
      {
        record: makePlugin("banner-a"),
        registration: {
          threadBanner: () => createElement("div", null, "Banner A"),
        },
      },
      {
        record: makePlugin("banner-b"),
        registration: {
          threadBanner: () => createElement("div", null, "Banner B"),
        },
      },
    ]);

    const initialHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, { threadRef: THREAD_REF }),
    );
    expect(initialHtml).toContain("Banner A");
    expect(initialHtml).toContain("Banner B");

    usePluginStore.getState().setPluginSlotVisibility("banner-a", "threadBanner", false);
    const hiddenOneHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, { threadRef: THREAD_REF }),
    );
    expect(hiddenOneHtml).not.toContain("Banner A");
    expect(hiddenOneHtml).toContain("Banner B");

    usePluginStore.getState().setPluginSlotVisibility("banner-b", "threadBanner", false);
    const hiddenAllHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, { threadRef: THREAD_REF }),
    );
    expect(hiddenAllHtml).toBe("");

    usePluginStore.getState().setPluginSlotVisibility("banner-a", "threadBanner", true);
    const restoredHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, { threadRef: THREAD_REF }),
    );
    expect(restoredHtml).toContain("Banner A");
    expect(restoredHtml).not.toContain("Banner B");
  });

  it("respects threadPanel visibility preference in useThreadPluginDecorations", async () => {
    await seedPlugins([
      {
        record: makePlugin("panel-a"),
        registration: {
          threadPanel: {
            Card: () => createElement("div", null, "Card A"),
            PopoverRow: () => createElement("div", null, "Row A"),
          },
        },
      },
    ]);

    const initialHtml = renderToStaticMarkup(createElement(ThreadDecorationsHarness));
    expect(initialHtml).toContain("Card A");
    expect(initialHtml).toContain("Row A");

    usePluginStore.getState().setPluginSlotVisibility("panel-a", "threadPanel", false);
    const hiddenHtml = renderToStaticMarkup(createElement(ThreadDecorationsHarness));
    expect(hiddenHtml).not.toContain("Card A");
    expect(hiddenHtml).not.toContain("Row A");

    usePluginStore.getState().setPluginSlotVisibility("panel-a", "threadPanel", true);
    const restoredHtml = renderToStaticMarkup(createElement(ThreadDecorationsHarness));
    expect(restoredHtml).toContain("Card A");
    expect(restoredHtml).toContain("Row A");
  });
});
