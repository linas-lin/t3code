import { DndContext } from "@dnd-kit/core";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ThreadId, type ScopedProjectRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../../test/render";
import { DraftId } from "../../../composerDraftStore";
import { readLocalApi } from "../../../localApi";
import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";
import { useUiStateStore } from "../../../uiStateStore";
import { TooltipProvider } from "../../ui/tooltip";
import { useDraftThreadGroupStore } from "./draftThreadGroupStore";
import { threadGroupDropId, threadGroupExpansionKey } from "./threadGrouping.logic";
import { useSidebarThreadGrouping } from "./useSidebarThreadGrouping";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");
const PROJECT_KEY = "env-1:proj-1";

function makeProjectGroup(): SidebarProjectSnapshot {
  return {
    environmentId: ENV_ID,
    id: PROJECT_ID,
    projectKey: PROJECT_KEY,
    displayName: "Project One",
    groupedProjectCount: 1,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    memberProjects: [],
    memberProjectRefs: [scopeProjectRef(ENV_ID, PROJECT_ID)],
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  } as unknown as SidebarProjectSnapshot;
}

function makeGroupedThread(id: string, groupName: string | null): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    tags: groupName === null ? [] : [`group:${groupName}`],
    modelSelection: { provider: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-11-26T08:00:00.000Z",
    updatedAt: "2026-11-26T08:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    settledAt: null,
    unsettledAt: null,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    lastVisitedAt: "2026-11-26T08:00:00.000Z",
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    hasActionableProposedPlan: false,
    blockedOnThreadWait: false,
    providerInstanceId: null,
  } as unknown as EnvironmentThreadShell;
}

function ThreadGroupingProbe(props: {
  readonly projectGroup: SidebarProjectSnapshot;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeRowThreadKey: string | null;
  readonly handleNewThread: (projectRef: ScopedProjectRef) => Promise<{ draftId: DraftId } | null>;
  readonly setThreadGroup?: (
    target: ReturnType<typeof scopeThreadRef>,
    groupName: string | null,
    currentTags?: ReadonlyArray<string>,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly onGrouping?: (grouping: ReturnType<typeof useSidebarThreadGrouping>) => void;
}) {
  const grouping = useSidebarThreadGrouping({
    projectGroups: [props.projectGroup],
    searchableThreads: props.threads,
    routeRowThreadKey: props.routeRowThreadKey,
    serverConfigs: new Map(),
    isMobile: false,
    setOpenMobile: vi.fn(),
    handleNewThread: props.handleNewThread,
    setThreadGroup:
      props.setThreadGroup ??
      vi.fn(async () => ({}) as unknown as AtomCommandResult<unknown, unknown>),
    checkThreadOperations: () => true,
    settleThreads: vi.fn(),
  });
  props.onGrouping?.(grouping);

  return (
    <TooltipProvider>
      <DndContext>
        <ul>
          {grouping.renderProjectGroupedThreads({
            projectGroup: props.projectGroup,
            threads: props.threads,
            nested: false,
            dragInfo: {
              activeThread: null,
              activeSection: undefined,
              isPointerOutsideList: false,
              targetGroupDropId: null,
            },
            renderThreadRow: (thread) => (
              <li
                key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
                data-testid={`grouped-thread-${thread.id}`}
              >
                {thread.title}
              </li>
            ),
          })}
        </ul>
      </DndContext>
      {grouping.dialogElement}
    </TooltipProvider>
  );
}

it("keeps a collapsed thread group collapsed when starting a new thread and after navigating into the created thread", async () => {
  const initialUiState = useUiStateStore.getState();
  const initialDraftGroupState = useDraftThreadGroupStore.getState();
  using _restoreStores = {
    [Symbol.dispose]: () => {
      useUiStateStore.setState(initialUiState, true);
      useDraftThreadGroupStore.setState(initialDraftGroupState, true);
    },
  };

  const expansionKey = threadGroupExpansionKey(PROJECT_KEY, "PROJ-123");
  useUiStateStore.setState({
    ...initialUiState,
    threadGroupExpandedByKey: { [expansionKey]: false },
  });
  useDraftThreadGroupStore.setState({ groupNameByDraftId: {} });

  const projectGroup = makeProjectGroup();
  const existingThread = makeGroupedThread("t-1", "PROJ-123");
  const draftId = DraftId.make("draft-proj-123");
  const handleNewThread = vi.fn(async () => ({ draftId }));

  await using screen = await render(
    <ThreadGroupingProbe
      projectGroup={projectGroup}
      threads={[existingThread]}
      routeRowThreadKey={null}
      handleNewThread={handleNewThread}
    />,
    { router: false },
  );

  const groupRow = screen.container.querySelector<HTMLButtonElement>(
    `[data-sidebar-row="group:top:${PROJECT_KEY}::PROJ-123"]`,
  )!;
  expect(groupRow).not.toBeNull();
  expect(groupRow.getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[data-testid="grouped-thread-t-1"]')).toBeNull();

  // Clicking the group's "+" action opens a draft tagged for the group without expanding it.
  const newThreadButton = screen.getByRole("button", { name: "New thread in PROJ-123" });
  await act(async () => {
    (newThreadButton.element() as HTMLButtonElement).click();
  });

  expect(handleNewThread).toHaveBeenCalledTimes(1);
  expect(useDraftThreadGroupStore.getState().getDraftGroupName(draftId)).toBe("PROJ-123");
  expect(useUiStateStore.getState().threadGroupExpandedByKey[expansionKey]).toBe(false);
  expect(groupRow.getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[data-testid="grouped-thread-t-1"]')).toBeNull();

  // After sending creates the grouped thread and route navigation lands on it, keep the group collapsed.
  const createdThread = makeGroupedThread("t-2", "PROJ-123");
  const createdThreadKey = scopedThreadKey(scopeThreadRef(ENV_ID, createdThread.id));
  await screen.rerender(
    <ThreadGroupingProbe
      projectGroup={projectGroup}
      threads={[createdThread, existingThread]}
      routeRowThreadKey={createdThreadKey}
      handleNewThread={handleNewThread}
    />,
  );

  expect(useUiStateStore.getState().threadGroupExpandedByKey[expansionKey]).toBe(false);
  expect(groupRow.getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[data-testid="grouped-thread-t-1"]')).toBeNull();
  expect(screen.container.querySelector('[data-testid="grouped-thread-t-2"]')).toBeNull();
});

it("keeps a collapsed thread group collapsed when moving threads via menu, drag-drop, or dialog", async () => {
  const initialUiState = useUiStateStore.getState();
  using _restoreStore = {
    [Symbol.dispose]: () => {
      useUiStateStore.setState(initialUiState, true);
    },
  };

  const expansionKey = threadGroupExpansionKey(PROJECT_KEY, "PROJ-123");
  useUiStateStore.setState({
    ...initialUiState,
    threadGroupExpandedByKey: { [expansionKey]: false },
  });

  const projectGroup = makeProjectGroup();
  const existingThread = makeGroupedThread("t-1", "PROJ-123");
  const ungroupedA = makeGroupedThread("t-2", null);
  const ungroupedB = makeGroupedThread("t-3", null);
  const ungroupedC = makeGroupedThread("t-4", null);
  const setThreadGroup = vi.fn(async () => ({}) as unknown as AtomCommandResult<unknown, unknown>);

  let latestGrouping: ReturnType<typeof useSidebarThreadGrouping> | null = null;
  await using _screen = await render(
    <ThreadGroupingProbe
      projectGroup={projectGroup}
      threads={[existingThread, ungroupedA, ungroupedB, ungroupedC]}
      routeRowThreadKey={null}
      handleNewThread={vi.fn(async () => null)}
      setThreadGroup={setThreadGroup}
      onGrouping={(grouping) => {
        latestGrouping = grouping;
      }}
    />,
    { router: false },
  );

  // 1. Move via context menu into the collapsed group.
  await act(async () => {
    latestGrouping!.handleMenuAction({
      action: "group:set:PROJ-123",
      threads: [ungroupedA],
      projectGroup,
    });
  });
  expect(setThreadGroup).toHaveBeenCalledWith(
    scopeThreadRef(ENV_ID, ungroupedA.id),
    "PROJ-123",
    [],
  );
  expect(useUiStateStore.getState().threadGroupExpandedByKey[expansionKey]).toBe(false);

  // 2. Move via drag-and-drop onto the collapsed group header.
  await act(async () => {
    latestGrouping!.handleGroupDropEnd({
      activeThread: ungroupedB,
      overId: threadGroupDropId(PROJECT_KEY, "PROJ-123"),
    });
  });
  expect(setThreadGroup).toHaveBeenCalledWith(
    scopeThreadRef(ENV_ID, ungroupedB.id),
    "PROJ-123",
    [],
  );
  expect(useUiStateStore.getState().threadGroupExpandedByKey[expansionKey]).toBe(false);

  // 3. Move via create dialog by picking the existing collapsed group chip.
  await act(async () => {
    latestGrouping!.handleMenuAction({
      action: "group:new",
      threads: [ungroupedC],
      projectGroup,
    });
  });

  const input = document.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!;
  expect(input).not.toBeNull();
  expect(input.placeholder).toBe("e.g. PROJ-123 or Auth refactor");
  expect(input.closest("form")?.className).toContain("flex min-h-0 flex-col");

  const existingChip = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent === "PROJ-123" && button.closest('[data-slot="dialog-panel"]'),
  )!;
  expect(existingChip).not.toBeNull();
  const saveButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.type === "submit",
  )!;

  await act(async () => {
    existingChip.click();
  });
  await act(async () => {
    saveButton.click();
  });

  expect(setThreadGroup).toHaveBeenCalledWith(
    scopeThreadRef(ENV_ID, ungroupedC.id),
    "PROJ-123",
    [],
  );
  expect(useUiStateStore.getState().threadGroupExpandedByKey[expansionKey]).toBe(false);
});

it("preserves collapsed state on group rename and keeps target collapsed when merging", async () => {
  const initialUiState = useUiStateStore.getState();
  const contextMenuSpy = vi.spyOn(readLocalApi()!.contextMenu, "show");
  using _restore = {
    [Symbol.dispose]: () => {
      contextMenuSpy.mockRestore();
      useUiStateStore.setState(initialUiState, true);
    },
  };

  const collapsedKey = threadGroupExpansionKey(PROJECT_KEY, "PROJ-123");
  const renamedKey = threadGroupExpansionKey(PROJECT_KEY, "PROJ-456");
  useUiStateStore.setState({
    ...initialUiState,
    threadGroupExpandedByKey: { [collapsedKey]: false },
  });

  const projectGroup = makeProjectGroup();
  const collapsedThread = makeGroupedThread("t-1", "PROJ-123");
  const expandedThread = makeGroupedThread("t-2", "Auth refactor");
  const setThreadGroup = vi.fn(async () => ({}) as unknown as AtomCommandResult<unknown, unknown>);

  await using screen = await render(
    <ThreadGroupingProbe
      projectGroup={projectGroup}
      threads={[collapsedThread, expandedThread]}
      routeRowThreadKey={null}
      handleNewThread={vi.fn(async () => null)}
      setThreadGroup={setThreadGroup}
    />,
    { router: false },
  );

  // 1. Renaming a collapsed group to a brand-new name keeps it collapsed.
  contextMenuSpy.mockResolvedValueOnce("rename-group");
  const collapsedGroupRow = screen.container.querySelector<HTMLButtonElement>(
    `[data-sidebar-row="group:top:${PROJECT_KEY}::PROJ-123"]`,
  )!;
  await act(async () => {
    collapsedGroupRow.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
    await Promise.resolve();
  });

  const renameInput = document.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!;
  expect(renameInput).not.toBeNull();
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    valueSetter.call(renameInput, "PROJ-456");
    renameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('[data-slot="dialog-popup"] button[type="submit"]')!
      .click();
  });
  expect(useUiStateStore.getState().threadGroupExpandedByKey[renamedKey]).toBe(false);

  // 2. Merging an expanded group into an already-collapsed group keeps the target collapsed.
  contextMenuSpy.mockResolvedValueOnce("rename-group");
  const expandedGroupRow = screen.container.querySelector<HTMLButtonElement>(
    `[data-sidebar-row="group:top:${PROJECT_KEY}::Auth refactor"]`,
  )!;
  await act(async () => {
    expandedGroupRow.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
    await Promise.resolve();
  });

  const mergeInput = document.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!;
  await act(async () => {
    valueSetter.call(mergeInput, "PROJ-123");
    mergeInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('[data-slot="dialog-popup"] button[type="submit"]')!
      .click();
  });
  expect(useUiStateStore.getState().threadGroupExpandedByKey[collapsedKey]).toBe(false);
});
