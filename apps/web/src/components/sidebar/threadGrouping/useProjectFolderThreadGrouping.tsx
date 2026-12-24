import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { readLocalApi } from "~/localApi";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { openThreadGroupDialog } from "../../ThreadGroupDialog";
import { joinMenuGroups } from "../../threadActionMenu.logic";
import type { SidebarSection } from "../../Sidebar.logic";
import { ProjectFolderThreadGroupHeader } from "./ProjectFolderThreadGroupHeader";
import {
  hasProjectFolderGroupedThreads,
  partitionProjectFolderThreads,
} from "./projectFolderGrouping.logic";

const COLLAPSED_GROUPS_STORAGE_KEY = "t3code:ct-studio:folder-group-collapsed:v1";
const ROW_ID_PREFIX = "ct-folder-group:";

export const PROJECT_FOLDER_GROUP_LIST_CLASS =
  "[&>li:has([data-sidebar-parent^='ct-folder-group:'])]:pl-3";

type CollapsedMap = Readonly<Record<string, true>>;

const listeners = new Set<() => void>();
let collapsedSnapshot: CollapsedMap = readInitialCollapsedMap();

function readInitialCollapsedMap(): CollapsedMap {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const next: Record<string, true> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true) {
        next[key] = true;
      }
    }
    return next;
  } catch {
    return {};
  }
}

function toggleFolderGroupCollapsed(key: string): void {
  const next: Record<string, true> = { ...collapsedSnapshot };
  if (next[key]) {
    delete next[key];
  } else {
    next[key] = true;
  }
  collapsedSnapshot = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }
  for (const listener of listeners) {
    listener();
  }
}

function subscribeCollapsed(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getCollapsedSnapshot(): CollapsedMap {
  return collapsedSnapshot;
}

function threadShellKey(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function folderGroupKey(projectKey: string, groupId: string): string {
  return `${projectKey}\u0000${groupId}`;
}

export interface UseProjectFolderThreadGroupingInput {
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly routeRowThreadKey: string | null;
  readonly isMobile: boolean;
  readonly setOpenMobile: (open: boolean) => void;
  readonly handleNewThread: (
    projectRef: ScopedProjectRef,
    options?: { readonly group?: ThreadGroup },
  ) => Promise<unknown>;
  readonly checkThreadOperations: (
    threads: readonly EnvironmentThreadShell[],
    triageOnly?: boolean,
  ) => boolean;
  readonly settleThreads: (threadKeys: readonly string[]) => void;
}

export function useProjectFolderThreadGrouping(input: UseProjectFolderThreadGroupingInput) {
  const gt = useGT();
  const collapsedByKey = useSyncExternalStore(
    subscribeCollapsed,
    getCollapsedSnapshot,
    getCollapsedSnapshot,
  );

  const openGroupContextMenu = useStableCallback(
    (
      projectGroup: SidebarProjectSnapshot,
      group: ThreadGroup,
      folderMembers: readonly EnvironmentThreadShell[],
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const allGroupMembers = input.allThreads.filter(
          (thread) => thread.group?.id === group.id && thread.archivedAt === null,
        );
        const editTargets = allGroupMembers.length > 0 ? allGroupMembers : folderMembers;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            joinMenuGroups([
              [
                {
                  id: "new-thread",
                  label: gt`New thread in group`,
                },
              ],
              [
                {
                  id: "settle-all",
                  label: gt`Settle group`,
                  disabled: folderMembers.length === 0,
                },
              ],
              [
                {
                  id: "rename",
                  label: gt`Rename group`,
                  disabled: editTargets.length === 0,
                },
                {
                  id: "dissolve",
                  label: gt`Ungroup threads`,
                  disabled: editTargets.length === 0,
                },
              ],
            ]),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        switch (clicked.value) {
          case "new-thread": {
            if (input.isMobile) input.setOpenMobile(false);
            void input.handleNewThread(
              scopeProjectRef(projectGroup.environmentId, projectGroup.id),
              { group },
            );
            return;
          }
          case "settle-all": {
            if (!input.checkThreadOperations(folderMembers, true)) return;
            input.settleThreads(folderMembers.map(threadShellKey));
            return;
          }
          case "rename":
          case "dissolve": {
            if (!input.checkThreadOperations(editTargets)) return;
            openThreadGroupDialog({
              kind: clicked.value,
              group,
              threads: editTargets,
            });
            return;
          }
        }
      })();
    },
  );

  const expansionLayoutKey = Object.keys(collapsedByKey).toSorted().join("\n");

  const renderFolderThreads = (params: {
    readonly projectGroup: SidebarProjectSnapshot;
    readonly threads: readonly EnvironmentThreadShell[];
    readonly folderRowId: string;
    readonly renderThreadRow: (
      thread: EnvironmentThreadShell,
      section: SidebarSection,
      parentRow?: string,
    ) => ReactNode;
  }): ReactNode[] | null => {
    if (!hasProjectFolderGroupedThreads(params.threads)) {
      return null;
    }
    const { groups, ungrouped } = partitionProjectFolderThreads(params.threads);
    const nodes: ReactNode[] = [];

    for (const bucket of groups) {
      const storageKey = folderGroupKey(params.projectGroup.projectKey, bucket.group.id);
      const collapsed = collapsedByKey[storageKey] === true;
      const rowId = `${ROW_ID_PREFIX}${params.projectGroup.projectKey}:${bucket.group.id}`;
      const containsActiveThread =
        input.routeRowThreadKey !== null &&
        bucket.threads.some((thread) => threadShellKey(thread) === input.routeRowThreadKey);

      nodes.push(
        <ProjectFolderThreadGroupHeader
          key={rowId}
          projectKey={params.projectGroup.projectKey}
          groupName={bucket.group.name}
          rowId={rowId}
          parentRowId={params.folderRowId}
          collapsed={collapsed}
          containsActiveThread={containsActiveThread}
          totalCount={bucket.threads.length}
          hiddenThreads={collapsed ? bucket.threads : []}
          onToggle={() => toggleFolderGroupCollapsed(storageKey)}
          onNewThread={() => {
            if (input.isMobile) input.setOpenMobile(false);
            void input.handleNewThread(
              scopeProjectRef(params.projectGroup.environmentId, params.projectGroup.id),
              { group: bucket.group },
            );
          }}
          onContextMenu={(position, source) =>
            openGroupContextMenu(
              params.projectGroup,
              bucket.group,
              bucket.threads,
              position,
              source,
            )
          }
        />,
      );

      if (!collapsed) {
        for (const thread of bucket.threads) {
          nodes.push(params.renderThreadRow(thread, "active", rowId));
        }
      }
    }

    for (const thread of ungrouped) {
      nodes.push(params.renderThreadRow(thread, "active", params.folderRowId));
    }

    return nodes;
  };

  return {
    expansionLayoutKey,
    renderFolderThreads,
  };
}
