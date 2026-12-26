import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildPluginHostThreads,
  buildPluginNavigateHref,
  buildPluginThreadMessageId,
  collectActivePluginRootThreadIds,
  createPluginHostSdk,
  resolveCrossPluginNavigationTarget,
  resolvePluginSettingsTarget,
  resolveStartThreadTargetProject,
  startHostThread,
  syncPluginAvailabilitySnapshot,
  syncPluginMcpServersSnapshot,
  syncPluginWorkspaceSnapshot,
} from "./pluginHostBridge";
import { PluginIntercomHub } from "./pluginIntercom";
import { usePluginStore } from "./pluginStore";
import type { PluginRecordView, PluginWorkspaceBindingView } from "./pluginTypes";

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
        title: "PROJ-10400 · 开发 T1 (team)",
        settledAt: null,
      }),
      makeShell({
        id: "thr-coding",
        projectId: ProjectId.make("proj-repo"),
        title: "PROJ-10400 T1 · Coding",
        branch: "feature/PROJ-10400",
        worktreePath: "/tmp/wt/repo-PROJ-10400",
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
        title: "PROJ-10400 T1 · Review #1",
        branch: "feature/PROJ-10400",
        worktreePath: "/tmp/wt/repo-PROJ-10400",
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
      worktreePath: "/tmp/wt/repo-PROJ-10400",
      branch: "feature/PROJ-10400",
    });
  });

  it("hides settled root threads along with their settled subagents", () => {
    const rootId = ThreadId.make("thr-settled-root");
    const threads = buildPluginHostThreads([
      makeShell({
        id: "thr-settled-root",
        title: "PROJ-10399 · 开发 T1 (team)",
        settledAt: "2026-11-27T10:00:00.000Z",
      }),
      makeShell({
        id: "thr-settled-child",
        title: "PROJ-10399 T1 · Coding",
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
        title: "PROJ-10400 · 开发 T1 (team)",
      }),
      makeShell({
        id: "thr-archived-child",
        title: "PROJ-10400 T1 · Coding",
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
    const openSettingsSpy = vi.fn(() => true);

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
      openPluginSettings: openSettingsSpy,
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

    expect(callerHost.plugins.navigate("ct-tasks", "ticket", { key: "PROJ-1" })).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith("ct-tasks", "ticket", { key: "PROJ-1" });

    expect(callerHost.plugins.openSettings("ct-ops", { tab: "vpn" })).toBe(true);
    expect(openSettingsSpy).toHaveBeenCalledWith("ct-ops", { tab: "vpn" });

    const invoked = await callerHost.plugins.invoke("ct-tasks", "tickets.summary", {
      ticketKey: "PROJ-1",
    });
    expect(invoked).toEqual({
      ok: true,
      data: { caller: "ct-dashboard", ticketKey: "PROJ-1" },
    });

    providerHost.bus.emit("ct-tasks:ticket.updated", { key: "PROJ-1" });
    expect(busEvents).toEqual([{ key: "PROJ-1" }]);

    // Disposing caller automatically removes bus + availability listeners.
    disposeCaller();
    providerHost.bus.emit("ct-tasks:ticket.updated", { key: "PROJ-2" });
    expect(busEvents).toEqual([{ key: "PROJ-1" }]);

    const countBefore = availabilityCalls.length;
    syncPluginAvailabilitySnapshot([]);
    expect(availabilityCalls.length).toBe(countBefore);

    disposeProvider();
  });

  it("builds navigation href with explicit subpath precedence and resolves cross-plugin container targets", () => {
    expect(
      buildPluginNavigateHref("ct-tasks", "detail", { subpath: "ignored", ticket: "PROJ-9" }),
    ).toBe("/plugins/ct-tasks?subpath=detail&ticket=PROJ-9");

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

    // resolvePluginSettingsTarget routes enabled plugins to their settings section and disabled/missing ones to manage
    expect(resolvePluginSettingsTarget(baseState, "main-only", { tab: "vpn" })).toEqual({
      section: "plugin",
      pluginId: "main-only",
      search: { tab: "vpn" },
    });
    expect(resolvePluginSettingsTarget(baseState, "disabled-plugin", { tab: "vpn" })).toEqual({
      section: "manage",
      search: { tab: "vpn", targetPluginId: "disabled-plugin" },
    });
    expect(resolvePluginSettingsTarget(baseState, "missing")).toEqual({
      section: "manage",
      search: { targetPluginId: "missing" },
    });
    expect(resolvePluginSettingsTarget(baseState, "   ")).toBeNull();
  });

  it("exposes credential-free host.mcp summaries, notifies subscribers, and tears down on dispose", () => {
    const notifications: Array<unknown> = [];
    const { host, dispose } = createPluginHostSdk("ct-ops", {
      setNotification: (n) => notifications.push(n),
      subscribeNavigate: () => () => {},
    });

    const listener = vi.fn();
    const unsub = host.mcp?.subscribe(listener);
    expect(host.mcp?.listServers()).toEqual([]);

    syncPluginMcpServersSnapshot([
      {
        name: "datadog",
        enabled: true,
        transportType: "http",
        url: "https://mcp.us3.datadoghq.com/v1/mcp",
      },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(host.mcp?.listServers()).toEqual([
      {
        name: "datadog",
        enabled: true,
        transportType: "http",
        url: "https://mcp.us3.datadoghq.com/v1/mcp",
      },
    ]);

    dispose();
    syncPluginMcpServersSnapshot([]);
    expect(listener).toHaveBeenCalledTimes(1);
    unsub?.();
  });
});

function makeBindingView(
  overrides: Partial<PluginWorkspaceBindingView> = {},
): PluginWorkspaceBindingView {
  return {
    declared: true,
    required: true,
    label: "ct-studio",
    scope: "collection",
    scopeKey: "repo:chancetop/ct-studio",
    status: "bound",
    root: "/Users/me/ct-studio",
    matchedRemote: "https://github.com/chancetop/ct-studio.git",
    bindingSource: "auto",
    invalidReason: null,
    repos: ["chancetop/ct-studio"],
    markers: [".agents/skills"],
    onboarding: null,
    onboardingAvailable: false,
    suggestedCloneUrl: null,
    suggestedCloneDir: null,
    affectedPluginIds: ["ct-studio"],
    ...overrides,
  };
}

function makePluginRecord(
  id: string,
  workspaceBinding?: PluginWorkspaceBindingView | null,
): PluginRecordView {
  return {
    id,
    source: { kind: "local", path: `/plugins/${id}` },
    rootDir: `/plugins/${id}`,
    enabled: true,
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
    ...(workspaceBinding !== undefined ? { workspaceBinding } : {}),
  };
}

describe("plugin workspace binding in host SDK", () => {
  afterEach(() => {
    usePluginStore.setState({ plugins: [], rightDrawerOpen: false });
    syncPluginWorkspaceSnapshot({
      projects: [],
      providers: [],
      editor: { available: false },
    });
  });

  it("exposes boundWorkspaceRoot, overrides defaultProjectId when registered, caches snapshot identity, and notifies on binding changes", () => {
    syncPluginWorkspaceSnapshot({
      defaultProjectId: "proj-other",
      projects: [
        { id: "proj-other", title: "other", cwd: "/tmp/other" },
        { id: "proj-studio", title: "ct-studio", cwd: "/Users/me/ct-studio" },
      ],
      providers: [],
      editor: { available: false },
    });
    usePluginStore.setState({
      plugins: [
        makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/ct-studio/" })),
        makePluginRecord("other-plugin", makeBindingView({ status: "unbound", root: null })),
      ],
    });

    const { host, dispose } = createPluginHostSdk("ct-studio", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
    });

    const listener = vi.fn();
    host.workspace.subscribe(listener);

    const snap1 = host.workspace.getSnapshot();
    const snap2 = host.workspace.getSnapshot();
    expect(snap1).toBe(snap2);
    expect(snap1.boundWorkspaceRoot).toBe("/Users/me/ct-studio/");
    expect(snap1.defaultProjectId).toBe("proj-studio");

    // Unrelated store updates (UI state or sibling plugin) must neither notify nor churn snapshot identity.
    usePluginStore.setState({ rightDrawerOpen: true });
    usePluginStore.setState({
      plugins: [
        makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/ct-studio/" })),
        makePluginRecord(
          "other-plugin",
          makeBindingView({ status: "bound", root: "/Users/me/other" }),
        ),
      ],
    });
    expect(listener).not.toHaveBeenCalled();
    expect(host.workspace.getSnapshot()).toBe(snap1);

    // Rebinding to a directory not yet registered in sidebar projects notifies and keeps base defaultProjectId.
    usePluginStore.setState({
      plugins: [
        makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/unregistered-studio" })),
      ],
    });
    expect(listener).toHaveBeenCalledTimes(1);
    const snap3 = host.workspace.getSnapshot();
    expect(snap3).not.toBe(snap1);
    expect(snap3.boundWorkspaceRoot).toBe("/Users/me/unregistered-studio");
    expect(snap3.defaultProjectId).toBe("proj-other");
    expect(host.workspace.getSnapshot()).toBe(snap3);

    // Unbinding notifies and removes boundWorkspaceRoot.
    usePluginStore.setState({
      plugins: [makePluginRecord("ct-studio", makeBindingView({ status: "unbound", root: null }))],
    });
    expect(listener).toHaveBeenCalledTimes(2);
    const snap4 = host.workspace.getSnapshot();
    expect(snap4.boundWorkspaceRoot).toBeUndefined();
    expect(snap4.defaultProjectId).toBe("proj-other");

    // dispose() tears down both bridge and plugin-store listeners.
    dispose();
    usePluginStore.setState({
      plugins: [makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/ct-studio" }))],
    });
    syncPluginWorkspaceSnapshot({
      defaultProjectId: "proj-studio",
      projects: [{ id: "proj-studio", title: "ct-studio", cwd: "/Users/me/ct-studio" }],
      providers: [],
      editor: { available: false },
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("passes defaultWorkspaceRoot on threads.start and resolves registered or unregistered bound workspaces", async () => {
    const environmentProjects = [
      {
        id: ProjectId.make("proj-other"),
        workspaceRoot: "/tmp/other",
        defaultModelSelection: null,
      },
      {
        id: ProjectId.make("proj-studio"),
        workspaceRoot: "/Users/me/ct-studio",
        defaultModelSelection: null,
      },
    ];
    const ensureProjectForCwd = vi.fn(async (cwd: string) => ({
      projectId: ProjectId.make("proj-created"),
      workspaceRoot: cwd,
      defaultModelSelection: null,
    }));

    usePluginStore.setState({
      plugins: [makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/ct-studio" }))],
    });

    const startThreadSpy = vi.fn(async (req, options) => {
      const target = await resolveStartThreadTargetProject({
        req,
        defaultWorkspaceRoot: options?.defaultWorkspaceRoot,
        environmentProjects,
        defaultProjectId: "proj-other",
        ensureProjectForCwd,
      });
      return {
        ok: true as const,
        threadId: target?.projectId ?? "none",
        environmentId: "env-1",
      };
    });

    const { host, dispose } = createPluginHostSdk("ct-studio", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      startThread: startThreadSpy,
    });

    // Registered bound workspace: reuses existing project without calling ensureProjectForCwd.
    const registered = await host.threads.start({ title: "T1", prompt: "hello" });
    expect(startThreadSpy).toHaveBeenLastCalledWith(
      { title: "T1", prompt: "hello" },
      { pluginId: "ct-studio", defaultWorkspaceRoot: "/Users/me/ct-studio" },
    );
    expect(registered).toEqual({ ok: true, threadId: "proj-studio", environmentId: "env-1" });
    expect(ensureProjectForCwd).not.toHaveBeenCalled();

    // Unregistered bound workspace: falls through to ensureProjectForCwd.
    usePluginStore.setState({
      plugins: [
        makePluginRecord("ct-studio", makeBindingView({ root: "/Users/me/new-ct-studio" })),
      ],
    });
    const unregistered = await host.threads.start({ title: "T2", prompt: "hello" });
    expect(ensureProjectForCwd).toHaveBeenCalledWith("/Users/me/new-ct-studio");
    expect(unregistered).toEqual({ ok: true, threadId: "proj-created", environmentId: "env-1" });

    dispose();
  });

  it("respects explicit projectId or cwd over boundWorkspaceRoot", async () => {
    const environmentProjects = [
      {
        id: ProjectId.make("proj-other"),
        workspaceRoot: "/tmp/other",
        defaultModelSelection: null,
      },
      {
        id: ProjectId.make("proj-studio"),
        workspaceRoot: "/Users/me/ct-studio",
        defaultModelSelection: null,
      },
    ];
    const ensureProjectForCwd = vi.fn(async (cwd: string) => ({
      projectId: ProjectId.make("proj-explicit-cwd"),
      workspaceRoot: cwd,
      defaultModelSelection: null,
    }));

    const byProjectId = await resolveStartThreadTargetProject({
      req: { projectId: "proj-other" },
      defaultWorkspaceRoot: "/Users/me/ct-studio",
      environmentProjects,
      defaultProjectId: "proj-other",
      ensureProjectForCwd,
    });
    expect(byProjectId?.projectId).toBe("proj-other");
    expect(ensureProjectForCwd).not.toHaveBeenCalled();

    const byExplicitCwd = await resolveStartThreadTargetProject({
      req: { cwd: "/Users/me/repos/service-a" },
      defaultWorkspaceRoot: "/Users/me/ct-studio",
      environmentProjects,
      defaultProjectId: "proj-other",
      ensureProjectForCwd,
    });
    expect(ensureProjectForCwd).toHaveBeenCalledWith("/Users/me/repos/service-a");
    expect(byExplicitCwd).toMatchObject({
      projectId: "proj-explicit-cwd",
      workspaceRoot: "/Users/me/repos/service-a",
    });

    // Unknown explicit projectId without cwd does not silently hijack to boundWorkspaceRoot.
    const unknownProjectId = await resolveStartThreadTargetProject({
      req: { projectId: "proj-missing" },
      defaultWorkspaceRoot: "/Users/me/ct-studio",
      environmentProjects,
      defaultProjectId: "proj-other",
      ensureProjectForCwd,
    });
    expect(unknownProjectId?.projectId).toBe("proj-other");
  });

  it("keeps existing behavior when plugin is unbound or binding is not bound", async () => {
    syncPluginWorkspaceSnapshot({
      defaultProjectId: "proj-other",
      projects: [
        { id: "proj-other", title: "other", cwd: "/tmp/other" },
        { id: "proj-studio", title: "ct-studio", cwd: "/Users/me/ct-studio" },
      ],
      providers: [],
      editor: { available: false },
    });

    const cases: Array<PluginWorkspaceBindingView | null | undefined> = [
      undefined,
      null,
      makeBindingView({ status: "unbound", root: null }),
      makeBindingView({ status: "invalid", root: "/Users/me/ct-studio", invalidReason: "missing" }),
      makeBindingView({ status: "bound", root: "" }),
    ];

    for (const binding of cases) {
      usePluginStore.setState({
        plugins: [makePluginRecord("ct-studio", binding)],
      });
      const startThreadSpy = vi.fn(async () => ({
        ok: true as const,
        threadId: "thr-1",
        environmentId: "env-1",
      }));
      const { host, dispose } = createPluginHostSdk("ct-studio", {
        setNotification: () => {},
        subscribeNavigate: () => () => {},
        startThread: startThreadSpy,
      });

      const snapshot = host.workspace.getSnapshot();
      expect(snapshot.boundWorkspaceRoot).toBeUndefined();
      expect(snapshot.defaultProjectId).toBe("proj-other");

      await host.threads.start({ title: "T", prompt: "hi" });
      expect(startThreadSpy).toHaveBeenCalledWith(
        { title: "T", prompt: "hi" },
        { pluginId: "ct-studio" },
      );

      dispose();
    }
  });

  it("tags plugin and host thread messageIds with plugin:<id>:msg:... unless skipPersonalContext is false", async () => {
    const startedMessageIds: string[] = [];
    const sentMessageIds: string[] = [];

    const startThreadSpy = vi.fn(async (req, options) => {
      const messageId = buildPluginThreadMessageId(options?.pluginId, req.skipPersonalContext);
      startedMessageIds.push(messageId);
      return { ok: true as const, threadId: "thr-start", environmentId: "env-1" };
    });
    const sendThreadSpy = vi.fn(async (req, options) => {
      const messageId = buildPluginThreadMessageId(options?.pluginId, req.skipPersonalContext);
      sentMessageIds.push(messageId);
      return { ok: true as const, threadId: req.threadId, environmentId: "env-1" };
    });

    usePluginStore.setState({
      plugins: [makePluginRecord("ct-tasks", null)],
    });

    const { host, dispose } = createPluginHostSdk("ct-tasks", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      startThread: startThreadSpy,
      sendThread: sendThreadSpy,
    });

    // Default (omitted skipPersonalContext) -> plugin:<pluginId>:msg:<uuid>
    await host.threads.start({ title: "Task 1", prompt: "run stage" });
    expect(startThreadSpy).toHaveBeenLastCalledWith(
      { title: "Task 1", prompt: "run stage" },
      { pluginId: "ct-tasks" },
    );
    expect(startedMessageIds.at(-1)).toMatch(/^plugin:ct-tasks:msg:[0-9a-f-]+$/i);

    await host.threads.send({ threadId: "thr-start", prompt: "continue stage" });
    expect(sendThreadSpy).toHaveBeenLastCalledWith(
      { threadId: "thr-start", prompt: "continue stage" },
      { pluginId: "ct-tasks" },
    );
    expect(sentMessageIds.at(-1)).toMatch(/^plugin:ct-tasks:msg:[0-9a-f-]+$/i);

    // Explicit skipPersonalContext: false -> plain UUID (does not start with plugin:)
    await host.threads.start({
      title: "Interactive Task",
      prompt: "opt in personal context",
      skipPersonalContext: false,
    });
    expect(startedMessageIds.at(-1)?.startsWith("plugin:")).toBe(false);

    await host.threads.send({
      threadId: "thr-start",
      prompt: "opt in follow-up",
      skipPersonalContext: false,
    });
    expect(sentMessageIds.at(-1)?.startsWith("plugin:")).toBe(false);

    // Host-owned UI thread launches default to plugin:host:msg:<uuid>
    const hostStartSpy = vi.fn(async (req, options) => {
      const messageId = buildPluginThreadMessageId(options?.pluginId, req.skipPersonalContext);
      startedMessageIds.push(messageId);
      return { ok: true as const, threadId: "thr-host", environmentId: "env-1" };
    });
    await startHostThread(
      { title: "Onboarding", prompt: "setup workspace" },
      { startThread: hostStartSpy },
    );
    expect(hostStartSpy).toHaveBeenLastCalledWith(
      { title: "Onboarding", prompt: "setup workspace" },
      { pluginId: "host" },
    );
    expect(startedMessageIds.at(-1)).toMatch(/^plugin:host:msg:[0-9a-f-]+$/i);

    await startHostThread(
      { title: "Onboarding opt-in", prompt: "setup", skipPersonalContext: false },
      { startThread: hostStartSpy },
    );
    expect(startedMessageIds.at(-1)?.startsWith("plugin:")).toBe(false);

    // Missing or blank pluginId falls back to "unknown"
    expect(buildPluginThreadMessageId(undefined)).toMatch(/^plugin:unknown:msg:[0-9a-f-]+$/i);
    expect(buildPluginThreadMessageId("   ")).toMatch(/^plugin:unknown:msg:[0-9a-f-]+$/i);
    expect(buildPluginThreadMessageId(":::")).toMatch(/^plugin:unknown:msg:[0-9a-f-]+$/i);

    dispose();
  });

  it("validates openAuthBrowser inputs, enforces fail-closed proxy & profile namespace, and scopes closeAuthBrowser by plugin", async () => {
    usePluginStore.setState({
      plugins: [makePluginRecord("ct-ops", null), makePluginRecord("ct-personal", null)],
      authBrowserSession: null,
    });

    let serverBrowserAvailable = false;
    const readCookiesSpy = vi.fn(async () => ({ SessionId: "cookie-123" }));
    const ops = createPluginHostSdk("ct-ops", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      canOpenAuthBrowser: () => serverBrowserAvailable,
      readAuthBrowserCookies: readCookiesSpy,
    });
    const personal = createPluginHostSdk("ct-personal", {
      setNotification: () => {},
      subscribeNavigate: () => () => {},
      canOpenAuthBrowser: () => serverBrowserAvailable,
    });

    // Returns null gracefully when server browser is unavailable.
    expect(ops.host.ui.openAuthBrowser?.({ url: "https://login.example.com/oauth" })).toBeNull();
    expect(usePluginStore.getState().authBrowserSession).toBeNull();

    serverBrowserAvailable = true;

    // Rejects non-http(s) URLs, embedded credentials, overly long URLs, disallowed profileId, and invalid proxyServer (fail closed).
    expect(ops.host.ui.openAuthBrowser?.({ url: "file:///etc/passwd" })).toBeNull();
    expect(ops.host.ui.openAuthBrowser?.({ url: "https://user:pass@example.com/auth" })).toBeNull();
    expect(
      ops.host.ui.openAuthBrowser?.({ url: `https://example.com/?x=${"a".repeat(2100)}` }),
    ).toBeNull();
    expect(
      ops.host.ui.openAuthBrowser?.({
        url: "https://example.com/auth",
        profileId: "default",
      }),
    ).toBeNull();
    expect(
      ops.host.ui.openAuthBrowser?.({
        url: "https://example.com/auth",
        proxyServer: "socks5://127.0.0.1:99999",
      }),
    ).toBeNull();
    expect(
      ops.host.ui.openAuthBrowser?.({
        url: "https://example.com/auth",
        proxyServer: "http://user:pass@127.0.0.1:8080",
      }),
    ).toBeNull();
    expect(usePluginStore.getState().authBrowserSession).toBeNull();

    // Opens a valid session with proxyServer and allows scoped handle.close().
    const handle = ops.host.ui.openAuthBrowser?.({
      url: "https://login.example.com/oauth",
      title: "MongoDB OIDC",
      proxyServer: "socks5://127.0.0.1:1081",
    });
    expect(handle).not.toBeNull();
    expect(usePluginStore.getState().authBrowserSession).toMatchObject({
      pluginId: "ct-ops",
      url: "https://login.example.com/oauth",
      title: "MongoDB OIDC",
      proxyServer: "socks5://127.0.0.1:1081",
    });

    // Scoped cookie reader filters invalid names and targets the handle's exact threadId + initial URL.
    const cookies = await handle?.readCookies?.([
      "SessionId",
      "bad;name",
      "__proto__",
      "SessionId",
    ]);
    expect(cookies).toEqual({ SessionId: "cookie-123" });
    expect(readCookiesSpy).toHaveBeenLastCalledWith({
      threadId: expect.stringMatching(/^ct-plugin-auth:/),
      url: "https://login.example.com/oauth",
      names: ["SessionId"],
    });

    // Opening a newer session leaves the previous handle unable to close or read cookies from the newer session.
    const nextHandle = ops.host.ui.openAuthBrowser?.({
      url: "https://kibana.example.com/login",
      profileId: "ct-plugin-auth-kibana",
    });
    expect(nextHandle).not.toBeNull();
    expect(usePluginStore.getState().authBrowserSession?.profileId).toBe("ct-plugin-auth-kibana");
    expect(await handle?.readCookies?.(["SessionId"])).toBeNull();
    handle?.close();
    expect(usePluginStore.getState().authBrowserSession?.profileId).toBe("ct-plugin-auth-kibana");

    // Another plugin cannot close ct-ops's active auth browser modal.
    personal.host.ui.closeAuthBrowser?.();
    expect(usePluginStore.getState().authBrowserSession?.pluginId).toBe("ct-ops");

    // The owning plugin can close its own session.
    ops.host.ui.closeAuthBrowser?.();
    expect(usePluginStore.getState().authBrowserSession).toBeNull();

    // Disabling the owning plugin clears its active auth browser session via syncLoadedPlugins.
    ops.host.ui.openAuthBrowser?.({ url: "https://login.example.com/oauth" });
    expect(usePluginStore.getState().authBrowserSession?.pluginId).toBe("ct-ops");
    const disabledOps = { ...makePluginRecord("ct-ops", null), enabled: false };
    usePluginStore.setState({
      plugins: [disabledOps, makePluginRecord("ct-personal", null)],
    });
    await usePluginStore.getState().syncLoadedPlugins([disabledOps]);
    expect(usePluginStore.getState().authBrowserSession).toBeNull();

    ops.dispose();
    personal.dispose();
  });
});
