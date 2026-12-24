import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { ChevronDownIcon, FolderIcon, FolderOpenIcon, SquarePenIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../../contextMenuSource";
import { useUiStateStore } from "../../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../../Sidebar.logic";
import { Button } from "../../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

const GROUP_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info animate-pulse",
} as const;

const GROUP_DOT_LABEL = {
  attention: msg({ context: "thread group status, read after its name" })`, needs you`,
  failed: msg({ context: "thread group status, read after its name" })`, failed`,
  unread: msg({ context: "thread group status, read after its name" })`, done`,
  working: msg({ context: "thread group status, read after its name" })`, working`,
} as const;

export const ProjectFolderThreadGroupHeader = memo(function ProjectFolderThreadGroupHeader(props: {
  readonly projectKey: string;
  readonly groupName: string;
  readonly rowId: string;
  readonly parentRowId: string;
  readonly collapsed: boolean;
  readonly containsActiveThread?: boolean;
  readonly totalCount: number;
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
  readonly onToggle: () => void;
  readonly onNewThread: () => void;
  readonly onContextMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot = props.collapsed
    ? resolveSidebarFolderDot(
        props.hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const showActiveBadge = props.collapsed && props.containsActiveThread === true;

  return (
    <li
      data-testid="sidebar-thread-group"
      data-thread-group-name={props.groupName}
      data-thread-group-project={props.projectKey}
      className="group/thread-group relative mt-0.5 list-none pl-3"
    >
      <button
        type="button"
        data-sidebar-row={props.rowId}
        data-sidebar-parent={props.parentRowId}
        aria-expanded={!props.collapsed}
        onClick={props.onToggle}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        className={cn(
          "relative flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          showActiveBadge &&
            "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
        )}
      >
        {showActiveBadge ? (
          <span
            aria-hidden
            className="absolute inset-y-1.5 left-0.5 w-0.5 rounded-full bg-primary/80"
          />
        ) : null}
        {props.collapsed ? (
          <FolderIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              showActiveBadge ? "text-sidebar-foreground/90" : "text-sidebar-muted-foreground",
            )}
          />
        ) : (
          <FolderOpenIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs font-medium",
            showActiveBadge ? "text-sidebar-foreground" : "text-sidebar-foreground/85",
          )}
        >
          {props.groupName}
        </span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", GROUP_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(GROUP_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {props.collapsed && props.totalCount > 0 ? (
          <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/thread-group:invisible group-has-[[data-sidebar-action-for]:focus]/thread-group:invisible pointer-coarse:invisible">
            {props.totalCount}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            props.collapsed && "-rotate-90",
          )}
        />
      </button>
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/thread-group:opacity-100 pointer-coarse:opacity-100">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                data-sidebar-action-for={props.rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New thread in ${{ group: props.groupName }}`}
                onClick={props.onNewThread}
              />
            }
          >
            <SquarePenIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup>
            <T>
              New thread in <Var>{props.groupName}</Var>
            </T>
          </TooltipPopup>
        </Tooltip>
      </span>
    </li>
  );
});
