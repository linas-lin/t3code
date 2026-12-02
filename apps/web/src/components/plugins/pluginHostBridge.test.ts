import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildPluginHostThreads,
  buildPluginNavigateHref,
  collectActivePluginRootThreadIds,
  createPluginHostSdk,
  resolveCrossPluginNavigationTarget,
  syncPluginAvailabilitySnapshot,
} from "./pluginHostBridge";
import { PluginIntercomHub } from "./pluginIntercom";
import type { PluginRecordView } from "./pluginTypes";

function makeShell(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id"> & { id: string },
): EnvironmentThreadShell {
  const { id: rawId, ...rest } = overrides;
  const id = ThreadId.make(rawId);
  return {
    id,
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-studio"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    modelSelection: {
      provider: "antigravity",
      model: "gemini-4-neon",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    createdAt: "2026-11-27T07:18:15.000Z",
    updatedAt: "2026-11-27T10:13:50.000Z",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    pinnedAt: null,
    session: null,
    latestTurn: null,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    unread: false,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    ...rest,
  } as unknown as EnvironmentThreadShell;
}

describe("buildPluginHostThreads", () => {
  it("keeps auto-settled delegated subagents while their root coordinator thread is active", () => {
    const rootId = ThreadId.make("thr-coord");
    const threads = buildPluginHostThreads([
      makeShell({
        id: "thr-coord",
        title: "BLUE-10400 · 开发 T1 (team)",
        settledAt: null,
      }),
      makeShell({
        id: "thr-coding",
        projectId: ProjectId.make("proj-repo"),
        title: "BLUE-10400 T1 · Coding",
        branch: "feature/BLUE-10400",
        worktreePath: "/tmp/wt/repo-BLUE-10400",
        settledAt: "2026-11-27T09:44:51.000Z",
        lineage: {
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
        },
      }),
      makeShell({
        id: "thr-review-1",
        projectId: ProjectId.make("proj-repo"),
        title: "BLUE-10400 T1 · Review #1",
        branch: "feature/BLUE-10400",
        worktreePath: "/tmp/wt/repo-BLUE-10400",
        settledAt: "2026-11-27T09:49:51.000Z",
        lineage: {
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
        },
      }),
    ]);

    expect(threads.map((t) => t.threadId)).toEqual(["thr-coord", "thr-coding", "thr-review-1"]);
    expect(threads[1]).toMatchObject({
      parentThreadId: "thr-coord",
      rootThreadId: "thr-coord",
      relationshipToParent: "subagent",
      worktreePath: "/tmp/wt/repo-BLUE-10400",
      branch: "feature/BLUE-10400",
    });
  });

  it("hides settled root threads along with their settled subagents", () => {
    const rootId = ThreadId.make("thr-settled-root");
    const threads = buildPluginHostThreads([
      makeShell({
        id: "thr-settled-root",
        title: "BLUE-10399 · 开发 T1 (team)",
        settledAt: "2026-11-27T10:00:00.000Z",
      }),
      makeShell({
        id: "thr-settled-child",
        title: "BLUE-10399 T1 · Coding",
        settledAt: "2026-11-27T09:55:00.000Z",
        lineage: {
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
        },
      }),
    ]);

    expect(threads).toEqual([]);
  });

  it("still excludes archived subagents even when their root coordinator thread is active", () => {
    const rootId = ThreadId.make("thr-coord");
    const threads = buildPluginHostThreads([
      makeShell({
        id: "thr-coord",
        title: "BLUE-10400 · 开发 T1 (team)",
      }),
      makeShell({
        id: "thr-archived-child",
        title: "BLUE-10400 T1 · Coding",
        archivedAt: "2026-11-27T09:55:00.000Z",
        settledAt: "2026-11-27T09:50:00.000Z",
        lineage: {
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
        },
      }),
    ]);

    expect(threads.map((t) => t.threadId)).toEqual(["thr-coord"]);
  });
});

describe("collectActivePluginRootThreadIds", () => {
  it("selects only non-archived, non-settled top-level threads in the target environment", () => {
    const rootId = ThreadId.make("thr-active-root");
    const ids = collectActivePluginRootThreadIds(
      [
        makeShell({ id: "thr-active-root" }),
        makeShell({
          id: "thr-child",
          lineage: {
            rootThreadId: rootId,
            parentThreadId: rootId,
            relationshipToParent: "subagent",
          },
        }),
        makeShell({ id: "thr-settled", settledAt: "2026-11-27T10:00:00.000Z" }),
        makeShell({ id: "thr-archived", archivedAt: "2026-11-27T10:00:00.000Z" }),
        makeShell({ id: "thr-other-env", environmentId: EnvironmentId.make("env-2") }),
      ],
      EnvironmentId.make("env-1"),
    );

    expect(ids).toEqual(["thr-active-root"]);
  });
});

describe("createPluginHostSdk", () => {
  it("forwards structured ui.setNotification, clears notification on dispose, and reports zero workspace header inset", () => {
    const setNotification = vi.fn();
    const { host, dispose } = createPluginHostSdk("ct-studio", {
      setNotification,
      subscribeNavigate: () => () => {},
    });

    expect(host.ui.getHeaderInset()).toEqual({ left: 0, right: 0 });

    host.ui.setNotification({
      count: 5,
      tone: "warning",
      summary: "5 items need review",
      includeInTotal: true,
    });
    expect(setNotification).toHaveBeenLastCalledWith({
      count: 5,
      tone: "warning",
      summary: "5 items need review",
      includeInTotal: true,
    });

    host.ui.setNotification(null);
    expect(setNotification).toHaveBeenLastCalledWith(null);

    dispose();
    expect(setNotification).toHaveBeenLastCalledWith(null);
  });

  it("wires host.plugins and host.bus and automatically tears down listeners on dispose", async () => {
    const intercom = new PluginIntercomHub();
    const navigateSpy = vi.fn(() => true);

    syncPluginAvailabilitySnapshot([
      {
        id: "ct-tasks",
        name: "Tasks",
        version: "1.0.0",
        hasMainView: true,
        services: ["tickets.summary"],
      },
    ]);

    const { host: callerHost, dispose: disposeCaller } = createPluginHostSdk("ct-dashboard", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      intercom,
      navigateToTargetPlugin: navigateSpy,
      resolveTargetPlugin: (id) =>
        id === "ct-tasks" ? { state: "loaded" } : { state: "not_installed" },
    });

    const { host: providerHost, dispose: disposeProvider } = createPluginHostSdk("ct-tasks", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      intercom,
      resolveTargetPlugin: () => ({ state: "loaded" }),
    });

    intercom.registerServices("ct-tasks", {
      "tickets.summary": (payload, ctx) => ({
        caller: ctx.from,
        ticketKey: (payload as { ticketKey: string }).ticketKey,
      }),
    });

    const busEvents: unknown[] = [];
    const availabilityCalls: number[] = [];
    callerHost.bus.on("ct-tasks:ticket.updated", (ev) => busEvents.push(ev.payload));
    callerHost.plugins.subscribeAvailability(() => availabilityCalls.push(1));

    expect(callerHost.plugins.isAvailable("ct-tasks")).toBe(true);
    expect(callerHost.plugins.isAvailable("ct-missing")).toBe(false);
    expect(callerHost.plugins.listAvailable()).toHaveLength(1);

    expect(callerHost.plugins.navigate("ct-tasks", "ticket", { key: "BLUE-1" })).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith("ct-tasks", "ticket", { key: "BLUE-1" });

    const invoked = await callerHost.plugins.invoke("ct-tasks", "tickets.summary", {
      ticketKey: "BLUE-1",
    });
    expect(invoked).toEqual({
      ok: true,
      data: { caller: "ct-dashboard", ticketKey: "BLUE-1" },
    });

    providerHost.bus.emit("ct-tasks:ticket.updated", { key: "BLUE-1" });
    expect(busEvents).toEqual([{ key: "BLUE-1" }]);

    // Disposing caller automatically removes bus + availability listeners.
    disposeCaller();
    providerHost.bus.emit("ct-tasks:ticket.updated", { key: "BLUE-2" });
    expect(busEvents).toEqual([{ key: "BLUE-1" }]);

    const countBefore = availabilityCalls.length;
    syncPluginAvailabilitySnapshot([]);
    expect(availabilityCalls.length).toBe(countBefore);

    disposeProvider();
  });

  it("builds navigation href with explicit subpath precedence and resolves cross-plugin container targets", () => {
    expect(
      buildPluginNavigateHref("ct-tasks", "detail", { subpath: "ignored", ticket: "BLUE-9" }),
    ).toBe("/plugins/ct-tasks?subpath=detail&ticket=BLUE-9");

    const makeRecord = (id: string, enabled = true): PluginRecordView => ({
      id,
      source: { kind: "local", path: `/plugins/${id}` },
      rootDir: `/plugins/${id}`,
      enabled,
      installedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      reloadNonce: 1,
      manifest: { id, name: id, version: "1.0.0", apiVersion: 1 },
      manifestError: null,
      uiReady: true,
      backend: {
        configured: false,
        activation: null,
        status: "none",
        error: null,
        startedAt: null,
      },
    });

    const dummyHost = {} as ReturnType<typeof createPluginHostSdk>["host"];
    const DummyComp = () => null;

    const baseState = {
      plugins: [
        makeRecord("main-only"),
        makeRecord("drawer-only"),
        makeRecord("slot-only"),
        makeRecord("disabled-plugin", false),
      ],
      runtimeById: {
        "main-only": {
          status: "loaded" as const,
          error: null,
          loadedNonce: 1,
          registration: { mainView: { Component: DummyComp } },
          host: dummyHost,
          notification: null,
          lastLoadedAt: null,
        },
        "drawer-only": {
          status: "loaded" as const,
          error: null,
          loadedNonce: 1,
          registration: { rightDrawer: { Component: DummyComp } },
          host: dummyHost,
          notification: null,
          lastLoadedAt: null,
        },
        "slot-only": {
          status: "loaded" as const,
          error: null,
          loadedNonce: 1,
          registration: {},
          host: dummyHost,
          notification: null,
          lastLoadedAt: null,
        },
      },
      layoutPreferencesById: {},
      rightDrawerOpen: true,
      activeRightDrawerPluginId: "main-only",
    };

    expect(resolveCrossPluginNavigationTarget(baseState, "main-only")).toEqual({
      kind: "mainView",
      shouldCloseSharedDrawer: true,
    });
    expect(resolveCrossPluginNavigationTarget(baseState, "drawer-only")).toEqual({
      kind: "rightDrawer",
    });
    expect(resolveCrossPluginNavigationTarget(baseState, "slot-only")).toEqual({
      kind: "none",
    });
    expect(resolveCrossPluginNavigationTarget(baseState, "disabled-plugin")).toEqual({
      kind: "none",
    });
    expect(resolveCrossPluginNavigationTarget(baseState, "missing")).toEqual({
      kind: "none",
    });
  });
});
