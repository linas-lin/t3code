import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { PluginThreadBannerSlots } from "../plugins/PluginThreadSlots";
import type { ActivatePluginOptions, LoadedPluginInstance } from "../plugins/pluginRuntime";
import { __setPluginStoreDepsForTests, usePluginStore } from "../plugins/pluginStore";
import type { PluginRecordView } from "../plugins/pluginTypes";
import type { PersonalReminderItem } from "./personalReminderClient";
import {
  __setPersonalReminderStoreDepsForTests,
  usePersonalReminderStore,
} from "./personalReminderStore";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  primarySettingsEnabled: true,
  primaryEnvironmentId: "env-primary" as EnvironmentId,
  threadShellsByKey: new Map<string, { readonly id: string; readonly title: string }>(),
  draftPrompt: "",
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => mocks.navigate,
}));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: <T,>(selector?: (settings: { enablePersonalAgent: boolean }) => T) => {
    const settings = { enablePersonalAgent: mocks.primarySettingsEnabled };
    return selector ? selector(settings) : settings;
  },
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
}));

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: (ref: ScopedThreadRef | null) => {
    if (!ref) return null;
    return mocks.threadShellsByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null;
  },
  useThreadShell: () => ({
    projectId: "proj-1",
    title: "Active Thread",
    branch: "main",
    worktreePath: null,
    lineage: null,
  }),
}));

vi.mock("../../composerDraftStore", () => ({
  useComposerDraftStore: {
    getState: () => ({
      getComposerDraft: () => ({ prompt: mocks.draftPrompt }),
    }),
  },
}));

import { PersonalReminderBanner } from "./PersonalReminderBanner";

const PRIMARY_ENV = "env-primary" as EnvironmentId;
const ACTIVE_THREAD_REF: ScopedThreadRef = {
  environmentId: PRIMARY_ENV,
  threadId: "thread-current" as ThreadId,
};

async function createTestEnv() {
  mocks.navigate.mockReset();
  mocks.primarySettingsEnabled = true;
  mocks.threadShellsByKey.clear();
  mocks.draftPrompt = "";
  __setPersonalReminderStoreDepsForTests(null);
  usePersonalReminderStore.getState().resetForTests();
  __setPluginStoreDepsForTests(null);
  await usePluginStore.getState().resetForTests();

  return {
    async [Symbol.asyncDispose]() {
      __setPersonalReminderStoreDepsForTests(null);
      usePersonalReminderStore.getState().resetForTests();
      __setPluginStoreDepsForTests(null);
      await usePluginStore.getState().resetForTests();
    },
  };
}

function makeReminder(overrides: Partial<PersonalReminderItem> = {}): PersonalReminderItem {
  return {
    id: "w-rem-1",
    priority: "high",
    scope: "global",
    reminded: false,
    status: "open",
    expiresAt: null,
    remindAt: "2026-11-30T10:00:00.000Z",
    sourceThreadIds: ["thread-origin"],
    createdAt: "2026-11-30T09:00:00.000Z",
    updatedAt: "2026-11-30T09:00:00.000Z",
    summary: "发布前核对灰度监控告警",
    ...overrides,
  };
}

function makeComposerRef(initialValue = "") {
  const focusAtEnd = vi.fn();
  const insertTextAtEnd = vi.fn(() => true);
  const handle = {
    focusAtEnd,
    insertTextAtEnd,
    readSnapshot: () => ({
      value: initialValue,
      cursor: initialValue.length,
      expandedCursor: initialValue.length,
      contextIds: [],
    }),
  } as unknown as ChatComposerHandle;
  return {
    ref: { current: handle },
    focusAtEnd,
    insertTextAtEnd,
  };
}

function makePluginRecord(id: string): PluginRecordView {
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
      name: "CT Pipeline",
      version: "1.0.0",
      apiVersion: 1,
      ui: { entry: "ui.mjs" },
      contributes: {
        slots: ["threadBanner"],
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

describe("PersonalReminderBanner", () => {
  it("renders nothing when Personal Agent is disabled and performs zero fetches", async () => {
    await using _env = await createTestEnv();
    mocks.primarySettingsEnabled = false;
    const fetchMock = vi.fn(async () => ({
      enabled: true,
      reminders: [makeReminder()],
    }));
    __setPersonalReminderStoreDepsForTests({
      fetchDuePersonalReminders: fetchMock,
    });

    const { ref } = makeComposerRef();
    await using screen = await render(
      <PersonalReminderBanner
        activeThreadRef={ACTIVE_THREAD_REF}
        composerRef={ref}
        composerDraftTarget={ACTIVE_THREAD_REF}
      />,
    );

    expect(screen.container.querySelector('[data-slot="personal-reminder-banner"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders one due reminder with +N cycling and supports snooze, done, and dismiss", async () => {
    await using _env = await createTestEnv();
    const rem1 = makeReminder({
      id: "w-1",
      summary: "第一条高优提醒：查看发布结果",
    });
    const rem2 = makeReminder({
      id: "w-2",
      priority: "medium",
      summary: "第二条提醒：回复设计评审",
    });
    const actMock = vi.fn(async (id: string) => ({
      item: id === "w-1" ? rem1 : rem2,
    }));
    __setPersonalReminderStoreDepsForTests({
      fetchDuePersonalReminders: async () => ({
        enabled: true,
        reminders: [rem1, rem2],
      }),
      actOnPersonalReminder: actMock,
    });

    const { ref } = makeComposerRef();
    await using screen = await render(
      <PersonalReminderBanner
        activeThreadRef={ACTIVE_THREAD_REF}
        composerRef={ref}
        composerDraftTarget={ACTIVE_THREAD_REF}
      />,
    );

    await expect.element(screen.getByText("第一条高优提醒：查看发布结果")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Next reminder/ }))
      .toHaveTextContent("+1");

    // Cycle to second reminder via +1 button
    await screen.getByRole("button", { name: /Next reminder/ }).click();
    await expect.element(screen.getByText("第二条提醒：回复设计评审")).toBeVisible();

    // Snooze second reminder -> calls API and falls back to remaining first reminder
    await screen.getByRole("button", { name: "Snooze 30 minutes" }).click();
    expect(actMock).toHaveBeenCalledWith("w-2", { action: "snooze", snoozeMinutes: 30 });
    await expect.element(screen.getByText("第一条高优提醒：查看发布结果")).toBeVisible();

    // Mark first reminder done -> banner collapses immediately
    await screen.getByRole("button", { name: "Mark reminder done" }).click();
    expect(actMock).toHaveBeenCalledWith("w-1", { action: "done" });
    expect(screen.container.querySelector('[data-slot="personal-reminder-banner"]')).toBeNull();
  });

  it("navigates to source thread when different, and prefills without overwriting existing draft on current thread", async () => {
    await using _env = await createTestEnv();
    mocks.threadShellsByKey.set(`${PRIMARY_ENV}:thread-origin`, {
      id: "thread-origin",
      title: "Origin Thread",
    });

    const remRemote = makeReminder({
      id: "w-remote",
      sourceThreadIds: ["thread-origin"],
      summary: "去原会话继续处理 PR",
    });
    __setPersonalReminderStoreDepsForTests({
      fetchDuePersonalReminders: async () => ({
        enabled: true,
        reminders: [remRemote],
      }),
      actOnPersonalReminder: async () => ({ item: remRemote }),
    });

    // Case 1: different thread -> navigates to sourceThreadIds[0]
    const composer1 = makeComposerRef("");
    await using screen1 = await render(
      <PersonalReminderBanner
        activeThreadRef={ACTIVE_THREAD_REF}
        composerRef={composer1.ref}
        composerDraftTarget={ACTIVE_THREAD_REF}
      />,
    );
    await expect.element(screen1.getByText("去原会话继续处理 PR")).toBeVisible();
    await screen1.getByRole("button", { name: "Handle" }).click();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: PRIMARY_ENV, threadId: "thread-origin" },
    });
    expect(composer1.insertTextAtEnd).not.toHaveBeenCalled();

    // Case 2: already on source thread & empty draft -> prefills and focuses
    const sameThreadRef: ScopedThreadRef = {
      environmentId: PRIMARY_ENV,
      threadId: "thread-origin" as ThreadId,
    };
    const composer2 = makeComposerRef("");
    await using screen2 = await render(
      <PersonalReminderBanner
        activeThreadRef={sameThreadRef}
        composerRef={composer2.ref}
        composerDraftTarget={sameThreadRef}
      />,
    );
    await expect.element(screen2.getByText("去原会话继续处理 PR")).toBeVisible();
    await screen2.getByRole("button", { name: "Handle" }).click();
    expect(composer2.insertTextAtEnd).toHaveBeenCalledWith("去原会话继续处理 PR");
    expect(composer2.focusAtEnd).toHaveBeenCalledTimes(1);

    // Case 3: user already typed draft text -> never overwrites, only focuses
    mocks.draftPrompt = "用户正在输入的内容";
    const composer3 = makeComposerRef("用户正在输入的内容");
    await using screen3 = await render(
      <PersonalReminderBanner
        activeThreadRef={sameThreadRef}
        composerRef={composer3.ref}
        composerDraftTarget={sameThreadRef}
      />,
    );
    await expect.element(screen3.getByText("去原会话继续处理 PR")).toBeVisible();
    await screen3.getByRole("button", { name: "Handle" }).click();
    expect(composer3.insertTextAtEnd).not.toHaveBeenCalled();
    expect(composer3.focusAtEnd).toHaveBeenCalledTimes(1);
  });

  it("coexists alongside PluginThreadBannerSlots without overwriting or hiding plugin banners", async () => {
    await using _env = await createTestEnv();
    const reminder = makeReminder({
      id: "w-coexist",
      summary: "记得检查定时提醒",
    });
    const dismissMock = vi.fn(async () => ({ item: reminder }));
    __setPersonalReminderStoreDepsForTests({
      fetchDuePersonalReminders: async () => ({
        enabled: true,
        reminders: [reminder],
      }),
      actOnPersonalReminder: dismissMock,
    });

    const pipelinePlugin = makePluginRecord("ct-pipeline");
    __setPluginStoreDepsForTests({
      listPlugins: async () => ({
        apiVersion: 1,
        plugins: [pipelinePlugin],
      }),
      activatePluginRecord: async (
        options: ActivatePluginOptions,
      ): Promise<LoadedPluginInstance> => ({
        pluginId: options.record.id,
        manifest: options.record.manifest!,
        reloadNonce: options.record.reloadNonce,
        registration: {
          threadBanner: () => <div data-testid="pipeline-review-banner">Pipeline 待审核</div>,
        },
        host: options.host,
        deactivate: async () => {},
      }),
    });
    await usePluginStore.getState().refreshPlugins();

    const { ref } = makeComposerRef();
    await using screen = await render(
      <div data-testid="composer-banner-stack">
        <PersonalReminderBanner
          activeThreadRef={ACTIVE_THREAD_REF}
          composerRef={ref}
          composerDraftTarget={ACTIVE_THREAD_REF}
        />
        <PluginThreadBannerSlots threadRef={ACTIVE_THREAD_REF} />
      </div>,
    );

    await expect.element(screen.getByText("记得检查定时提醒")).toBeVisible();
    await expect.element(screen.getByText("Pipeline 待审核")).toBeVisible();
    expect(screen.container.querySelector('[data-slot="personal-reminder-banner"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="plugin-thread-banners"]')).not.toBeNull();

    // Dismissing the personal reminder leaves the plugin banner completely untouched
    await screen.getByRole("button", { name: "Dismiss reminder" }).click();
    expect(dismissMock).toHaveBeenCalledWith("w-coexist", { action: "dismiss" });
    expect(screen.container.querySelector('[data-slot="personal-reminder-banner"]')).toBeNull();
    await expect.element(screen.getByText("Pipeline 待审核")).toBeVisible();
  });

  it("renders on draft threads (activeThreadRef=null) and refreshes on window focus", async () => {
    await using _env = await createTestEnv();
    let callCount = 0;
    __setPersonalReminderStoreDepsForTests({
      fetchDuePersonalReminders: async () => {
        callCount += 1;
        return {
          enabled: true,
          reminders:
            callCount === 1
              ? []
              : [
                  makeReminder({
                    id: "w-arrived-on-focus",
                    sourceThreadIds: [],
                    summary: "焦点切回后立刻出现的新提醒",
                  }),
                ],
        };
      },
    });

    const composer = makeComposerRef("");
    await using screen = await render(
      <PersonalReminderBanner
        activeThreadRef={null}
        composerRef={composer.ref}
        composerDraftTarget={"draft-new-thread" as never}
      />,
    );

    expect(screen.container.querySelector('[data-slot="personal-reminder-banner"]')).toBeNull();

    window.dispatchEvent(new Event("focus"));
    await expect.element(screen.getByText("焦点切回后立刻出现的新提醒")).toBeVisible();
  });
});
