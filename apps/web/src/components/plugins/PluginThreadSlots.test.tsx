import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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

const DEFAULT_THREAD_SHELL = {
  projectId: "proj-1",
  title: "Test Thread",
  branch: "main",
  worktreePath: null,
  lineage: null,
};

const useThreadShellMock = vi.hoisted(() =>
  vi.fn<
    () => {
      projectId: string;
      title: string;
      branch: string;
      worktreePath: null;
      lineage: null;
    } | null
  >(() => ({
    projectId: "proj-1",
    title: "Test Thread",
    branch: "main",
    worktreePath: null,
    lineage: null,
  })),
);

vi.mock("~/state/entities", () => ({
  useThreadShell: useThreadShellMock,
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
    useThreadShellMock.mockReturnValue(DEFAULT_THREAD_SHELL);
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

  it("orders threadPanel cards and popover rows by ascending order while preserving relative order for ties and unordered plugins", async () => {
    await seedPlugins([
      {
        record: makePlugin("ct-inbox"),
        registration: {
          threadPanel: {
            order: 20,
            Card: () => createElement("div", null, "Card Inbox"),
            PopoverRow: () => createElement("div", null, "Row Inbox"),
          },
        },
      },
      {
        record: makePlugin("ct-unordered-first"),
        registration: {
          threadPanel: {
            Card: () => createElement("div", null, "Card Unordered 1"),
            PopoverRow: () => createElement("div", null, "Row Unordered 1"),
          },
        },
      },
      {
        record: makePlugin("ct-tasks"),
        registration: {
          threadPanel: {
            order: 10,
            Card: () => createElement("div", null, "Card Tasks"),
            PopoverRow: () => createElement("div", null, "Row Tasks"),
          },
        },
      },
      {
        record: makePlugin("ct-unordered-second"),
        registration: {
          threadPanel: {
            Card: () => createElement("div", null, "Card Unordered 2"),
            PopoverRow: () => createElement("div", null, "Row Unordered 2"),
          },
        },
      },
    ]);

    const html = renderToStaticMarkup(createElement(ThreadDecorationsHarness));

    const cardTasksIndex = html.indexOf("Card Tasks");
    const cardInboxIndex = html.indexOf("Card Inbox");
    const cardUnordered1Index = html.indexOf("Card Unordered 1");
    const cardUnordered2Index = html.indexOf("Card Unordered 2");
    expect(cardTasksIndex).toBeGreaterThan(-1);
    expect(cardTasksIndex).toBeLessThan(cardInboxIndex);
    expect(cardInboxIndex).toBeLessThan(cardUnordered1Index);
    expect(cardUnordered1Index).toBeLessThan(cardUnordered2Index);

    const rowTasksIndex = html.indexOf("Row Tasks");
    const rowInboxIndex = html.indexOf("Row Inbox");
    const rowUnordered1Index = html.indexOf("Row Unordered 1");
    const rowUnordered2Index = html.indexOf("Row Unordered 2");
    expect(rowTasksIndex).toBeGreaterThan(-1);
    expect(rowTasksIndex).toBeLessThan(rowInboxIndex);
    expect(rowInboxIndex).toBeLessThan(rowUnordered1Index);
    expect(rowUnordered1Index).toBeLessThan(rowUnordered2Index);
  });

  it("passes projectId, isDraft, and branch to threadBanner plugins with shell fallbacks and hides empty banner container", async () => {
    const receivedProps: Array<{
      readonly projectId: string | undefined;
      readonly isDraft: boolean | undefined;
      readonly branch: string | null | undefined;
    }> = [];

    await seedPlugins([
      {
        record: makePlugin("banner-ctx"),
        registration: {
          threadBanner: (props) => {
            receivedProps.push({
              projectId: props.projectId,
              isDraft: props.isDraft,
              branch: props.branch,
            });
            return createElement(
              "div",
              null,
              `Banner:${props.projectId ?? "none"}:${String(props.isDraft)}:${props.branch ?? "null"}`,
            );
          },
        },
      },
    ]);

    const explicitHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, {
        threadRef: THREAD_REF,
        projectId: "proj-explicit",
        isDraft: true,
      }),
    );
    expect(explicitHtml).toContain('data-slot="plugin-thread-banners"');
    expect(explicitHtml).toContain("empty:hidden");
    expect(explicitHtml).toContain("Banner:proj-explicit:true:main");
    expect(receivedProps.at(-1)).toEqual({
      projectId: "proj-explicit",
      isDraft: true,
      branch: "main",
    });

    const fallbackHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, {
        threadRef: THREAD_REF,
      }),
    );
    expect(fallbackHtml).toContain("Banner:proj-1:false:main");
    expect(receivedProps.at(-1)).toEqual({
      projectId: "proj-1",
      isDraft: false,
      branch: "main",
    });

    useThreadShellMock.mockReturnValue(null);
    const draftFallbackHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, {
        threadRef: THREAD_REF,
        projectId: "proj-draft",
      }),
    );
    expect(draftFallbackHtml).toContain("Banner:proj-draft:true:null");
    expect(receivedProps.at(-1)).toEqual({
      projectId: "proj-draft",
      isDraft: true,
      branch: null,
    });

    const nullRefHtml = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, {
        threadRef: null,
        projectId: "proj-draft",
        isDraft: true,
      }),
    );
    expect(nullRefHtml).toBe("");
  });

  it("passes isDraft to threadPanel Card and PopoverRow based on thread shell presence", async () => {
    const receivedCardIsDraft: Array<boolean | undefined> = [];
    const receivedPopoverIsDraft: Array<boolean | undefined> = [];

    await seedPlugins([
      {
        record: makePlugin("panel-draft"),
        registration: {
          threadPanel: {
            Card: (props) => {
              receivedCardIsDraft.push(props.isDraft);
              return createElement("div", null, `Card:${String(props.isDraft)}`);
            },
            PopoverRow: (props) => {
              receivedPopoverIsDraft.push(props.isDraft);
              return createElement("div", null, `Row:${String(props.isDraft)}`);
            },
          },
        },
      },
    ]);

    const nonDraftHtml = renderToStaticMarkup(createElement(ThreadDecorationsHarness));
    expect(nonDraftHtml).toContain("Card:false");
    expect(nonDraftHtml).toContain("Row:false");
    expect(receivedCardIsDraft.at(-1)).toBe(false);
    expect(receivedPopoverIsDraft.at(-1)).toBe(false);

    useThreadShellMock.mockReturnValue(null);
    const draftHtml = renderToStaticMarkup(createElement(ThreadDecorationsHarness));
    expect(draftHtml).toContain("Card:true");
    expect(draftHtml).toContain("Row:true");
    expect(receivedCardIsDraft.at(-1)).toBe(true);
    expect(receivedPopoverIsDraft.at(-1)).toBe(true);
  });

  it("forwards insertComposerText callback to threadBanner plugins", async () => {
    const insertMock = vi.fn();
    let capturedInsert:
      | ((
          text: string,
          options?: {
            readonly onlyIfEmpty?: boolean | undefined;
            readonly focus?: boolean | undefined;
          },
        ) => void)
      | undefined;

    await seedPlugins([
      {
        record: makePlugin("banner-composer"),
        registration: {
          threadBanner: (props) => {
            capturedInsert = props.insertComposerText;
            return createElement("div", null, "Composer Banner");
          },
        },
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(PluginThreadBannerSlots, {
        threadRef: THREAD_REF,
        insertComposerText: insertMock,
      }),
    );
    expect(html).toContain("Composer Banner");
    expect(capturedInsert).toBe(insertMock);

    capturedInsert?.("Follow up on deployment", { onlyIfEmpty: true, focus: true });
    expect(insertMock).toHaveBeenCalledWith("Follow up on deployment", {
      onlyIfEmpty: true,
      focus: true,
    });
  });
});
