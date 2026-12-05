import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  AlertCircleIcon,
  BookOpenIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  ListTodoIcon,
  MessageSquarePlusIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
  ShieldAlertIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  formatDateTimeTimestamp,
  formatDayAwareTimestamp,
  formatRelativeTimeLabel,
} from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  collapseSilentHeartbeats,
  formatDurationMs,
  formatTokenCount,
  parseActivityContext,
  parseActivityRefs,
  type PersonalActivityNoopGroupEntry,
} from "./personalActivity.logic";
import {
  addPersonalNote,
  fetchPersonalActivities,
  fetchPersonalOverview,
  fetchPersonalTasks,
  patchPersonalTask,
  runPersonalHeartbeatNow,
  runPersonalReflectionNow,
  triggerPersonalTask,
  type HeartbeatAutoTriageMode,
  type PersonalActivityKind,
  type PersonalActivityOutcome,
  type PersonalActivityRecord,
  type PersonalNoteTarget,
  type PersonalOverviewResponse,
  type PersonalTask,
  type PersonalTaskPriority,
  type PersonalTaskStatus,
} from "./personalApiClient";

type TrackingTab = "timeline" | "tasks_cognition";
type ActivityKindFilter = "all" | PersonalActivityKind;
type ActivityOutcomeFilter = "all" | PersonalActivityOutcome;
type TaskScopeFilter = "active" | "all";

const ACTIVITY_PAGE_SIZE = 50;

const KIND_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: ActivityKindFilter;
  readonly label: string;
}> = [
  { value: "all", label: msg("All") },
  { value: "heartbeat", label: msg("Heartbeat") },
  { value: "analyze", label: msg("Analyze") },
  { value: "reflection", label: msg("Reflection") },
  { value: "memory", label: msg("Memory") },
];

const OUTCOME_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: ActivityOutcomeFilter;
  readonly label: string;
}> = [
  { value: "all", label: msg("All outcomes") },
  { value: "acted", label: msg("Acted") },
  { value: "suppressed", label: msg("Suppressed") },
  { value: "error", label: msg("Error") },
  { value: "noop", label: msg("Noop") },
];

const KIND_LABELS: Record<PersonalActivityKind, string> = {
  heartbeat: msg("Heartbeat"),
  analyze: msg("Analyze"),
  reflection: msg("Reflection"),
  memory: msg("Memory"),
};

const OUTCOME_LABELS: Record<PersonalActivityOutcome, string> = {
  acted: msg("Acted"),
  noop: msg("Noop"),
  suppressed: msg("Suppressed"),
  error: msg("Error"),
};

const TRIAGE_MODE_LABELS: Record<HeartbeatAutoTriageMode, string> = {
  auto: msg("Auto"),
  suggest: msg("Suggest"),
  off: msg("Off"),
};

const TASK_STATUS_LABELS: Record<PersonalTaskStatus, string> = {
  pending: msg("Pending"),
  running: msg("Running"),
  ready: msg("Ready"),
  snoozed: msg("Snoozed"),
  done: msg("Done"),
  dismissed: msg("Dismissed"),
};

const TASK_PRIORITY_LABELS: Record<PersonalTaskPriority, string> = {
  high: msg("High"),
  medium: msg("Medium"),
  low: msg("Low"),
};

const NOTE_TARGET_LABELS: Record<Exclude<PersonalNoteTarget, "working">, string> = {
  lesson: msg("Lesson (scope guidance)"),
  guardrails: msg("Guardrails (hard boundary)"),
  profile: msg("Profile (focus & preferences)"),
};

function outcomeBadgeVariant(outcome: PersonalActivityOutcome) {
  switch (outcome) {
    case "acted":
      return "success" as const;
    case "suppressed":
      return "warning" as const;
    case "error":
      return "error" as const;
    case "noop":
      return "secondary" as const;
  }
}

function kindBadgeVariant(kind: PersonalActivityKind) {
  switch (kind) {
    case "analyze":
      return "info" as const;
    case "reflection":
      return "secondary" as const;
    case "memory":
      return "default" as const;
    case "heartbeat":
      return "outline" as const;
  }
}

function taskStatusBadgeVariant(status: PersonalTaskStatus) {
  switch (status) {
    case "ready":
      return "success" as const;
    case "running":
      return "info" as const;
    case "pending":
      return "warning" as const;
    case "snoozed":
      return "secondary" as const;
    case "done":
    case "dismissed":
      return "outline" as const;
  }
}

function taskPriorityBadgeVariant(priority: PersonalTaskPriority) {
  switch (priority) {
    case "high":
      return "error" as const;
    case "medium":
      return "warning" as const;
    case "low":
      return "secondary" as const;
  }
}

interface FeedbackDialogDraft {
  readonly target: Exclude<PersonalNoteTarget, "working">;
  readonly scope: string;
  readonly reason: string;
  readonly heading?: string;
}

export function PersonalTrackingPage() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const personalAgentEnabled = usePrimarySettings((settings) => settings.enablePersonalAgent);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const [activeTab, setActiveTab] = useState<TrackingTab>("timeline");
  const [kindFilter, setKindFilter] = useState<ActivityKindFilter>("all");
  const [outcomeFilter, setOutcomeFilter] = useState<ActivityOutcomeFilter>("all");
  const [collapseSilent, setCollapseSilent] = useState(true);
  const [taskScopeFilter, setTaskScopeFilter] = useState<TaskScopeFilter>("active");

  const [overview, setOverview] = useState<PersonalOverviewResponse | null>(null);
  const [activities, setActivities] = useState<ReadonlyArray<PersonalActivityRecord>>([]);
  const [activityTotal, setActivityTotal] = useState(0);
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [tasks, setTasks] = useState<ReadonlyArray<PersonalTask>>([]);

  const [loadingOverview, setLoadingOverview] = useState(false);
  const [loadingActivities, setLoadingActivities] = useState(false);
  const [loadingMoreActivities, setLoadingMoreActivities] = useState(false);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const [runningHeartbeat, setRunningHeartbeat] = useState(false);
  const [runningReflection, setRunningReflection] = useState(false);
  const [busyTaskIds, setBusyTaskIds] = useState<Readonly<Record<string, boolean>>>({});

  const [feedbackDraft, setFeedbackDraft] = useState<FeedbackDialogDraft | null>(null);
  const [feedbackContent, setFeedbackContent] = useState("");
  const [feedbackTarget, setFeedbackTarget] =
    useState<Exclude<PersonalNoteTarget, "working">>("lesson");
  const [feedbackScope, setFeedbackScope] = useState("global");
  const [feedbackReason, setFeedbackReason] = useState("");
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  const activityRequestSeqRef = useRef(0);
  const filterRef = useRef<{
    readonly kindFilter: ActivityKindFilter;
    readonly outcomeFilter: ActivityOutcomeFilter;
    readonly includeNoop: boolean;
  }>({
    kindFilter,
    outcomeFilter,
    includeNoop: true,
  });
  const taskScopeFilterRef = useRef<TaskScopeFilter>(taskScopeFilter);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps ref synchronized with active activity filters for async post-action refreshes
  useEffect(() => {
    filterRef.current = { kindFilter, outcomeFilter, includeNoop: true };
  }, [kindFilter, outcomeFilter]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps ref synchronized with active task scope filter for async post-action refreshes
  useEffect(() => {
    taskScopeFilterRef.current = taskScopeFilter;
  }, [taskScopeFilter]);

  const loadOverview = async () => {
    setLoadingOverview(true);
    try {
      const data = await fetchPersonalOverview();
      setOverview(data);
      setPageError(null);
    } catch (error) {
      setPageError(
        error instanceof Error ? error.message : gt`Failed to load Personal Agent overview.`,
      );
    } finally {
      setLoadingOverview(false);
    }
  };

  const loadActivities = async (
    options: { readonly beforeId?: number; readonly append?: boolean } = {},
  ) => {
    const activeFilter = filterRef.current;
    const isAppend = options.append === true;
    const requestSeq = isAppend
      ? activityRequestSeqRef.current
      : (activityRequestSeqRef.current += 1);
    if (isAppend) {
      setLoadingMoreActivities(true);
    } else {
      setLoadingActivities(true);
      setLoadingMoreActivities(false);
    }
    try {
      const response = await fetchPersonalActivities({
        ...(activeFilter.kindFilter !== "all" ? { kind: [activeFilter.kindFilter] } : {}),
        ...(activeFilter.outcomeFilter !== "all" ? { outcome: [activeFilter.outcomeFilter] } : {}),
        includeNoop: activeFilter.includeNoop,
        limit: ACTIVITY_PAGE_SIZE,
        ...(options.beforeId !== undefined ? { beforeId: options.beforeId } : {}),
      });
      if (requestSeq !== activityRequestSeqRef.current) {
        return;
      }
      setActivityTotal(response.total);
      setNextBeforeId(response.nextBeforeId);
      if (isAppend) {
        setActivities((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          const extra = response.items.filter((item) => !seen.has(item.id));
          return [...prev, ...extra];
        });
      } else {
        setActivities(response.items);
      }
      setPageError(null);
    } catch (error) {
      if (requestSeq !== activityRequestSeqRef.current) {
        return;
      }
      setPageError(
        error instanceof Error ? error.message : gt`Failed to load Personal Agent activities.`,
      );
    } finally {
      if (requestSeq === activityRequestSeqRef.current) {
        if (isAppend) {
          setLoadingMoreActivities(false);
        } else {
          setLoadingActivities(false);
        }
      }
    }
  };

  const loadTasks = async () => {
    setLoadingTasks(true);
    try {
      const response = await fetchPersonalTasks({
        ...(taskScopeFilterRef.current === "active"
          ? { status: ["pending", "running", "ready", "snoozed"] }
          : {}),
        limit: 100,
      });
      setTasks(response.tasks);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to load tasks`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setLoadingTasks(false);
    }
  };

  const refreshAll = async () => {
    await Promise.all([loadOverview(), loadActivities(), loadTasks()]);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Personal Agent overview and tasks when enabled or when task status filter changes
  useEffect(() => {
    if (!personalAgentEnabled) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [overviewData, tasksData] = await Promise.all([
          fetchPersonalOverview(),
          fetchPersonalTasks({
            ...(taskScopeFilter === "active"
              ? { status: ["pending", "running", "ready", "snoozed"] }
              : {}),
            limit: 100,
          }),
        ]);
        if (cancelled) return;
        setOverview(overviewData);
        setTasks(tasksData.tasks);
        setPageError(null);
      } catch (error) {
        if (cancelled) return;
        setPageError(
          error instanceof Error ? error.message : gt`Failed to load Personal Agent overview.`,
        );
      } finally {
        if (!cancelled) {
          setLoadingOverview(false);
          setLoadingTasks(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gt, personalAgentEnabled, taskScopeFilter]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Personal Agent activity timeline when enabled or when kind/outcome filters change
  useEffect(() => {
    if (!personalAgentEnabled) {
      return;
    }
    const requestSeq = (activityRequestSeqRef.current += 1);
    void (async () => {
      try {
        const response = await fetchPersonalActivities({
          ...(kindFilter !== "all" ? { kind: [kindFilter] } : {}),
          ...(outcomeFilter !== "all" ? { outcome: [outcomeFilter] } : {}),
          includeNoop: true,
          limit: ACTIVITY_PAGE_SIZE,
        });
        if (requestSeq !== activityRequestSeqRef.current) {
          return;
        }
        setActivityTotal(response.total);
        setNextBeforeId(response.nextBeforeId);
        setActivities(response.items);
        setPageError(null);
      } catch (error) {
        if (requestSeq !== activityRequestSeqRef.current) {
          return;
        }
        setPageError(
          error instanceof Error ? error.message : gt`Failed to load Personal Agent activities.`,
        );
      } finally {
        if (requestSeq === activityRequestSeqRef.current) {
          setLoadingActivities(false);
          setLoadingMoreActivities(false);
        }
      }
    })();
    return () => {
      activityRequestSeqRef.current += 1;
    };
  }, [gt, kindFilter, outcomeFilter, personalAgentEnabled]);

  const displayEntries = collapseSilentHeartbeats(activities, collapseSilent);
  const isFeedbackScopeLockedGlobal =
    feedbackTarget === "guardrails" || feedbackTarget === "profile";

  const openThread = (threadId: string) => {
    if (!primaryEnvironmentId || threadId.trim().length === 0) {
      return;
    }
    const ref = scopeThreadRef(primaryEnvironmentId, threadId as ThreadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const openFeedbackDialog = (draft: FeedbackDialogDraft) => {
    setFeedbackDraft(draft);
    setFeedbackTarget(draft.target);
    setFeedbackScope(draft.scope || "global");
    setFeedbackReason(draft.reason);
    setFeedbackContent("");
  };

  const closeFeedbackDialog = () => {
    if (submittingFeedback) {
      return;
    }
    setFeedbackDraft(null);
  };

  const handleSubmitFeedback = async () => {
    const content = feedbackContent.trim();
    if (content.length === 0 || submittingFeedback) {
      return;
    }
    const effectiveScope = isFeedbackScopeLockedGlobal
      ? "global"
      : feedbackScope.trim() || "global";
    setSubmittingFeedback(true);
    try {
      await addPersonalNote({
        target: feedbackTarget,
        scope: effectiveScope,
        content,
        ...(feedbackReason.trim().length > 0 ? { reason: feedbackReason.trim() } : {}),
      });
      toastManager.add({
        type: "success",
        title: gt`Feedback recorded`,
        description: gt`Personal Agent cognition has been updated.`,
      });
      setFeedbackDraft(null);
      setFeedbackContent("");
      await Promise.all([loadOverview(), loadActivities()]);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to record feedback`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setSubmittingFeedback(false);
    }
  };

  const handleRunHeartbeat = async () => {
    if (!personalAgentEnabled || runningHeartbeat) {
      return;
    }
    setRunningHeartbeat(true);
    try {
      const { result } = await runPersonalHeartbeatNow({ force: true });
      toastManager.add({
        type: result.outcome === "error" ? "error" : "success",
        title: result.skipped ? gt`Heartbeat skipped` : gt`Heartbeat completed`,
        description: result.skipped
          ? (result.skipReason ?? gt`Skipped`)
          : result.error
            ? result.error
            : gt`Outcome: ${{ outcome: result.outcome }} · Inbox delta: ${{ delta: result.inboxDeltaCount }} · Analyzed: ${{ analyzed: result.analyzedTasksCount }}`,
      });
      await refreshAll();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Heartbeat run failed`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setRunningHeartbeat(false);
    }
  };

  const handleRunReflection = async () => {
    if (!personalAgentEnabled || runningReflection) {
      return;
    }
    setRunningReflection(true);
    try {
      const { result } = await runPersonalReflectionNow({ mode: "incremental" });
      toastManager.add({
        type: "success",
        title: result.skipped ? gt`Reflection skipped` : gt`Reflection completed`,
        description: result.skipped
          ? (result.reason ?? gt`No new thread activity to reflect on.`)
          : gt`Reflected ${{ reflected: result.reflectedThreads }} of ${{ scanned: result.scannedThreads }} threads · Updated ${{ files: result.updatedFiles.length }} files`,
      });
      await refreshAll();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Reflection run failed`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setRunningReflection(false);
    }
  };

  const handleTriggerTask = async (task: PersonalTask) => {
    setBusyTaskIds((prev) => ({ ...prev, [task.id]: true }));
    try {
      const { result } = await triggerPersonalTask(task.id, { force: true });
      if (result.status === "ready") {
        toastManager.add({
          type: "success",
          title: gt`Task analysis completed`,
          description: result.message,
        });
      } else if (result.status === "running") {
        toastManager.add({
          type: "info",
          title: gt`Task analysis started`,
          description: result.message,
        });
      } else if (result.triggered) {
        toastManager.add({
          type: "error",
          title: gt`Task analysis failed`,
          description: result.message,
        });
      } else {
        toastManager.add({
          type: "info",
          title: gt`Task analysis skipped`,
          description: result.message,
        });
      }
      await refreshAll();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to trigger task analysis`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusyTaskIds((prev) => ({ ...prev, [task.id]: false }));
    }
  };

  const handleUpdateTaskStatus = async (task: PersonalTask, status: "done" | "dismissed") => {
    setBusyTaskIds((prev) => ({ ...prev, [task.id]: true }));
    try {
      await patchPersonalTask(task.id, { status });
      toastManager.add({
        type: "success",
        title: status === "done" ? gt`Task marked done` : gt`Task dismissed`,
      });
      await loadTasks();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update task`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setBusyTaskIds((prev) => ({ ...prev, [task.id]: false }));
    }
  };

  const stats24h = overview?.stats?.last24h ?? null;
  const total24hTokens = stats24h ? stats24h.totalInputTokens + stats24h.totalOutputTokens : 0;
  const usedToday = (stats24h?.analyzedRuns ?? 0) + (stats24h?.failedAnalyzeRuns ?? 0);
  const dailyAnalyzeLimit = overview?.config?.dailyAnalyzeLimit ?? 10;
  const autoTriageMode = overview?.config?.autoTriageMode ?? "auto";
  const intervalMs = overview?.config?.intervalMs ?? 5 * 60_000;
  const isRefreshing = loadingOverview || loadingActivities || loadingTasks;

  return (
    <SidebarInset
      className="min-h-0 flex-1 overflow-hidden"
      {...workspaceAreaProps("personal", 1, gt`Personal Agent`)}
    >
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <WorkspaceBreadcrumb ariaLabel={gt`Personal Agent`}>
          <WorkspaceBreadcrumbItem current>
            <BrainIcon className="me-1.5 size-4 shrink-0 text-primary" />
            <WorkspaceBreadcrumbText>
              <T>Personal Agent</T>
            </WorkspaceBreadcrumbText>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>

        <div className="ml-auto flex items-center gap-1.5">
          {personalAgentEnabled ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={isRefreshing}
                onClick={() => void refreshAll()}
                aria-label={gt`Refresh Personal Agent data`}
              >
                <RefreshCwIcon className={cn("size-3.5", isRefreshing && "animate-spin")} />
                <span className="max-sm:sr-only">
                  <T>Refresh</T>
                </span>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={runningHeartbeat}
                onClick={() => void handleRunHeartbeat()}
              >
                {runningHeartbeat ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <ActivityIcon className="size-3.5" />
                )}
                <T>Run heartbeat</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={runningReflection}
                onClick={() => void handleRunReflection()}
              >
                {runningReflection ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <BrainIcon className="size-3.5" />
                )}
                <T>Run reflection</T>
              </Button>
            </>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/settings/personal" })}
            aria-label={gt`Personal Agent settings`}
          >
            <SettingsIcon className="size-3.5" />
          </Button>
        </div>
      </WorkspacePageHeader>

      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer width="wide">
          {!personalAgentEnabled ? (
            <div className="rounded-xl border border-border/60 bg-card/40">
              <Empty className="min-h-[50vh]">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <BrainIcon className="size-5" />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>Personal Agent is turned off</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Enable Personal Agent in Settings to track heartbeat decisions, background
                      analyses, reflection runs, tasks, and evolving personal cognition.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <Button size="sm" onClick={() => void navigate({ to: "/settings/personal" })}>
                  <SettingsIcon className="size-3.5" />
                  <T>Open Personal Agent Settings</T>
                </Button>
              </Empty>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h1 className="text-lg font-semibold tracking-tight text-foreground">
                    <T>Activity & Cognition Tracking</T>
                  </h1>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Review what Personal Agent decided, why it acted or stayed silent, manage
                      background tasks, and steer its guardrails and lessons.
                    </T>
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    openFeedbackDialog({
                      target: "lesson",
                      scope: "global",
                      reason: "",
                      heading: gt`Add guidance or guardrail`,
                    })
                  }
                >
                  <PlusIcon className="size-3.5" />
                  <T>Add feedback / rule</T>
                </Button>
              </div>

              {pageError ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
                  <span className="flex items-center gap-2">
                    <AlertCircleIcon className="size-4 shrink-0" />
                    {pageError}
                  </span>
                  <Button size="xs" variant="outline" onClick={() => void refreshAll()}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}

              {/* 24h KPI Strip */}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-xl border border-border/60 bg-card/60 px-4 py-3">
                  <div className="text-xs text-muted-foreground">
                    <T>24h Heartbeat runs</T>
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-xl font-semibold tabular-nums text-foreground">
                      {stats24h?.totalRuns ?? 0}
                    </span>
                    {stats24h && stats24h.errorRuns > 0 ? (
                      <Badge variant="error" size="sm">
                        <T>
                          <Var>{stats24h.errorRuns}</Var> errors
                        </T>
                      </Badge>
                    ) : stats24h && stats24h.triageRuns > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        <T>
                          <Var>{stats24h.triageRuns}</Var> triaged
                        </T>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="rounded-xl border border-border/60 bg-card/60 px-4 py-3">
                  <div className="text-xs text-muted-foreground">
                    <T>24h Tokens</T>
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-xl font-semibold tabular-nums text-foreground">
                      {formatTokenCount(total24hTokens)}
                    </span>
                    {stats24h ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        <T>
                          <Var>{formatTokenCount(stats24h.totalInputTokens)}</Var> in ·{" "}
                          <Var>{formatTokenCount(stats24h.totalOutputTokens)}</Var> out
                        </T>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="rounded-xl border border-border/60 bg-card/60 px-4 py-3">
                  <div className="text-xs text-muted-foreground">
                    <T>24h analyze budget</T>
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-xl font-semibold tabular-nums text-foreground">
                      <T>
                        <Var>{usedToday}</Var> / <Var>{dailyAnalyzeLimit}</Var>
                      </T>
                    </span>
                    {usedToday >= dailyAnalyzeLimit && dailyAnalyzeLimit > 0 ? (
                      <Badge variant="warning" size="sm">
                        <T>Limit reached</T>
                      </Badge>
                    ) : null}
                  </div>
                </div>

                <div className="rounded-xl border border-border/60 bg-card/60 px-4 py-3">
                  <div className="text-xs text-muted-foreground">
                    <T>Auto-triage mode</T>
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <Badge
                      variant={
                        autoTriageMode === "auto"
                          ? "success"
                          : autoTriageMode === "suggest"
                            ? "info"
                            : "secondary"
                      }
                    >
                      {messages(TRIAGE_MODE_LABELS[autoTriageMode])}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      <T>every {<Var>{formatDurationMs(intervalMs)}</Var>}</T>
                    </span>
                  </div>
                </div>
              </div>

              {/* Primary Navigation Tabs */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-3">
                <ToggleGroup
                  value={[activeTab]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next === "timeline" || next === "tasks_cognition") {
                      setActiveTab(next);
                    }
                  }}
                >
                  <Toggle value="timeline">
                    <ActivityIcon className="size-3.5" />
                    <T>Activity Timeline</T>
                    {activityTotal > 0 ? (
                      <span className="ms-1 text-2xs opacity-70 tabular-nums">{activityTotal}</span>
                    ) : null}
                  </Toggle>
                  <Toggle value="tasks_cognition">
                    <ListTodoIcon className="size-3.5" />
                    <T>Tasks & Cognition</T>
                    {tasks.length > 0 ? (
                      <span className="ms-1 text-2xs opacity-70 tabular-nums">{tasks.length}</span>
                    ) : null}
                  </Toggle>
                </ToggleGroup>
              </div>

              {activeTab === "timeline" ? (
                <div className="space-y-4">
                  {/* Timeline Filter Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {KIND_FILTER_OPTIONS.map((option) => {
                        const selected = kindFilter === option.value;
                        return (
                          <Button
                            key={option.value}
                            size="xs"
                            variant={selected ? "default" : "outline"}
                            onClick={() => {
                              filterRef.current = {
                                ...filterRef.current,
                                kindFilter: option.value,
                              };
                              setLoadingActivities(true);
                              setLoadingMoreActivities(false);
                              setKindFilter(option.value);
                            }}
                          >
                            {messages(option.label)}
                          </Button>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <Select
                        value={outcomeFilter}
                        onValueChange={(value) => {
                          if (
                            value === "all" ||
                            value === "acted" ||
                            value === "suppressed" ||
                            value === "error" ||
                            value === "noop"
                          ) {
                            filterRef.current = {
                              ...filterRef.current,
                              outcomeFilter: value,
                            };
                            setLoadingActivities(true);
                            setLoadingMoreActivities(false);
                            setOutcomeFilter(value);
                          }
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          className="w-36"
                          aria-label={gt`Filter by outcome`}
                        >
                          <SelectValue>
                            {(value: ActivityOutcomeFilter | null) => {
                              const found = OUTCOME_FILTER_OPTIONS.find(
                                (item) => item.value === (value ?? "all"),
                              );
                              return found ? messages(found.label) : gt`All outcomes`;
                            }}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          {OUTCOME_FILTER_OPTIONS.map((option) => (
                            <SelectItem key={option.value} hideIndicator value={option.value}>
                              {messages(option.label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
                        <Switch
                          checked={collapseSilent}
                          onCheckedChange={(checked) => setCollapseSilent(Boolean(checked))}
                          aria-label={gt`Collapse silent heartbeats`}
                        />
                        <span>
                          <T>Collapse silent heartbeats</T>
                        </span>
                      </label>
                    </div>
                  </div>

                  {/* Timeline Entries */}
                  {loadingActivities && activities.length === 0 ? (
                    <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-card/40 py-14 text-sm text-muted-foreground">
                      <Spinner className="size-4" />
                      <T>Loading activity timeline...</T>
                    </div>
                  ) : displayEntries.length === 0 ? (
                    <div className="rounded-xl border border-border/60 bg-card/40">
                      <Empty size="compact">
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <ActivityIcon className="size-5" />
                          </EmptyMedia>
                          <EmptyTitle>
                            <T>No activity matches these filters</T>
                          </EmptyTitle>
                          <EmptyDescription>
                            <T>
                              Trigger a manual heartbeat or reflection above, or widen the kind and
                              outcome filters.
                            </T>
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {displayEntries.map((entry) =>
                        entry.kind === "noop_group" ? (
                          <SilentHeartbeatGroupRow
                            key={entry.id}
                            group={entry}
                            timestampFormat={timestampFormat}
                          />
                        ) : (
                          <ActivityTimelineCard
                            key={entry.item.id}
                            item={entry.item}
                            timestampFormat={timestampFormat}
                            canOpenThread={primaryEnvironmentId !== null}
                            onOpenThread={openThread}
                            onFeedback={(item) =>
                              openFeedbackDialog({
                                target: "lesson",
                                scope: item.scope || "global",
                                reason: `Activity #${item.id}: ${item.title}`,
                                heading: gt`Steer Personal Agent`,
                              })
                            }
                          />
                        ),
                      )}

                      {nextBeforeId !== null ? (
                        <div className="flex justify-center pt-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={loadingMoreActivities}
                            onClick={() =>
                              void loadActivities({ beforeId: nextBeforeId, append: true })
                            }
                          >
                            {loadingMoreActivities ? <Spinner className="size-3.5" /> : null}
                            <T>Load more</T>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-6">
                  {/* Tasks Queue */}
                  <section className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-semibold text-foreground">
                          <T>Background Tasks Queue</T>
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          <T>
                            Pending, running, snoozed, and prepared tasks managed by Personal Agent.
                          </T>
                        </p>
                      </div>
                      <ToggleGroup
                        value={[taskScopeFilter]}
                        onValueChange={(values) => {
                          const next = values[0];
                          if (next === "active" || next === "all") {
                            taskScopeFilterRef.current = next;
                            setTaskScopeFilter(next);
                          }
                        }}
                      >
                        <Toggle value="active">
                          <T>Open & snoozed</T>
                        </Toggle>
                        <Toggle value="all">
                          <T>All</T>
                        </Toggle>
                      </ToggleGroup>
                    </div>

                    {loadingTasks && tasks.length === 0 ? (
                      <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-card/40 py-10 text-sm text-muted-foreground">
                        <Spinner className="size-4" />
                        <T>Loading tasks...</T>
                      </div>
                    ) : tasks.length === 0 ? (
                      <div className="rounded-xl border border-border/60 bg-card/40">
                        <Empty size="compact">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <ListTodoIcon className="size-5" />
                            </EmptyMedia>
                            <EmptyTitle>
                              <T>No tasks in queue</T>
                            </EmptyTitle>
                            <EmptyDescription>
                              <T>
                                Heartbeat triage and reflections will queue reminders and background
                                analyses here when relevant work appears.
                              </T>
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {tasks.map((task) => {
                          const busy = busyTaskIds[task.id] === true;
                          const isTerminal = task.status === "done" || task.status === "dismissed";
                          return (
                            <div
                              key={task.id}
                              className="rounded-xl border border-border/60 bg-card/60 p-4"
                            >
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge
                                      variant={taskPriorityBadgeVariant(task.priority)}
                                      size="sm"
                                    >
                                      {messages(TASK_PRIORITY_LABELS[task.priority])}
                                    </Badge>
                                    <Badge variant={taskStatusBadgeVariant(task.status)} size="sm">
                                      {messages(TASK_STATUS_LABELS[task.status])}
                                    </Badge>
                                    <Badge variant="outline" size="sm">
                                      {task.actionKind}
                                    </Badge>
                                    <Badge variant="outline" size="sm">
                                      {task.triggerMode}
                                    </Badge>
                                    {task.scope ? (
                                      <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                                        {task.scope}
                                      </span>
                                    ) : null}
                                  </div>
                                  <h3 className="text-sm font-medium text-foreground">
                                    {task.title}
                                  </h3>
                                  {task.detail ? (
                                    <p className="text-xs leading-relaxed text-muted-foreground">
                                      {task.detail}
                                    </p>
                                  ) : null}
                                </div>

                                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                  {task.analysisThreadId && primaryEnvironmentId ? (
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      onClick={() => openThread(task.analysisThreadId!)}
                                    >
                                      <ExternalLinkIcon className="size-3" />
                                      <T>Open analysis thread</T>
                                    </Button>
                                  ) : null}
                                  {!isTerminal ? (
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      disabled={busy}
                                      onClick={() => void handleTriggerTask(task)}
                                    >
                                      {busy ? (
                                        <Spinner className="size-3" />
                                      ) : (
                                        <PlayIcon className="size-3" />
                                      )}
                                      <T>Trigger analyze</T>
                                    </Button>
                                  ) : null}
                                  {task.status !== "done" ? (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() => void handleUpdateTaskStatus(task, "done")}
                                      aria-label={gt`Mark task done`}
                                    >
                                      <CheckIcon className="size-3.5" />
                                      <T>Done</T>
                                    </Button>
                                  ) : null}
                                  {task.status !== "dismissed" ? (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() => void handleUpdateTaskStatus(task, "dismissed")}
                                      aria-label={gt`Dismiss task`}
                                    >
                                      <XIcon className="size-3.5" />
                                      <T>Dismiss</T>
                                    </Button>
                                  ) : null}
                                </div>
                              </div>

                              {task.preparedBrief ? (
                                <div className="mt-3 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs text-foreground">
                                  <div className="mb-1 text-2xs font-medium text-muted-foreground">
                                    <T>Prepared brief</T>
                                  </div>
                                  <p className="whitespace-pre-wrap leading-relaxed">
                                    {task.preparedBrief}
                                  </p>
                                </div>
                              ) : null}

                              {task.lastError ? (
                                <div className="mt-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                                  {task.lastError}
                                </div>
                              ) : null}

                              <div className="mt-2.5 flex flex-wrap items-center gap-3 text-2xs text-muted-foreground">
                                <span>
                                  <T>
                                    Updated{" "}
                                    <Var>
                                      {formatDayAwareTimestamp(
                                        task.updatedAt,
                                        timestampFormat,
                                        undefined,
                                        undefined,
                                        messages,
                                      )}
                                    </Var>
                                  </T>
                                </span>
                                {task.remindAt ? (
                                  <span>
                                    <T>
                                      Remind at{" "}
                                      <Var>
                                        {formatDateTimeTimestamp(task.remindAt, timestampFormat)}
                                      </Var>
                                    </T>
                                  </span>
                                ) : null}
                                {task.runCount > 0 ? (
                                  <span>
                                    <T>
                                      Runs: <Var>{task.runCount}</Var>
                                    </T>
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Current Cognition */}
                  <section className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-semibold text-foreground">
                          <T>Current Cognition</T>
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          <T>
                            Live profile, guardrails, and scoped lessons shaping Personal Agent
                            behavior.
                          </T>
                        </p>
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          openFeedbackDialog({
                            target: "guardrails",
                            scope: "global",
                            reason: "",
                            heading: gt`Add feedback or rule`,
                          })
                        }
                      >
                        <PlusIcon className="size-3.5" />
                        <T>Add feedback / rule</T>
                      </Button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                      <CognitionCard
                        icon={<UserIcon className="size-4 text-primary" />}
                        title={gt`Profile`}
                        subtitle={gt`Current focus and personal preferences`}
                        content={overview?.memory?.profile ?? ""}
                        emptyText={gt`No profile notes recorded yet.`}
                        onAdd={() =>
                          openFeedbackDialog({
                            target: "profile",
                            scope: "global",
                            reason: "",
                            heading: gt`Add profile note`,
                          })
                        }
                      />
                      <CognitionCard
                        icon={<ShieldAlertIcon className="size-4 text-warning" />}
                        title={gt`Guardrails`}
                        subtitle={gt`Hard boundaries and pause rules`}
                        content={overview?.memory?.guardrails ?? ""}
                        emptyText={gt`No guardrails recorded yet.`}
                        onAdd={() =>
                          openFeedbackDialog({
                            target: "guardrails",
                            scope: "global",
                            reason: "",
                            heading: gt`Add guardrail rule`,
                          })
                        }
                      />
                    </div>

                    <div className="rounded-xl border border-border/60 bg-card/60 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <BookOpenIcon className="size-4 text-muted-foreground" />
                          <h3 className="text-sm font-medium text-foreground">
                            <T>Lessons by scope</T>
                          </h3>
                          <Badge variant="secondary" size="sm">
                            {overview?.memory?.lessons.length ?? 0}
                          </Badge>
                        </div>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            openFeedbackDialog({
                              target: "lesson",
                              scope: "global",
                              reason: "",
                              heading: gt`Add scoped lesson`,
                            })
                          }
                        >
                          <PlusIcon className="size-3.5" />
                          <T>Add lesson</T>
                        </Button>
                      </div>

                      {!overview?.memory || overview.memory.lessons.length === 0 ? (
                        <p className="mt-3 text-xs text-muted-foreground">
                          <T>No scoped lessons recorded yet.</T>
                        </p>
                      ) : (
                        <div className="mt-3 space-y-2">
                          {overview.memory.lessons.map((lesson) => (
                            <Collapsible key={lesson.scope} defaultOpen={lesson.scope === "global"}>
                              <div className="rounded-lg border border-border/60 bg-background/50">
                                <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/40">
                                  <span className="flex items-center gap-1.5">
                                    <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform [[data-panel-open]_&]:rotate-90" />
                                    <span className="font-mono">{lesson.scope}</span>
                                  </span>
                                  <span className="text-2xs font-normal text-muted-foreground">
                                    <T>
                                      <Var>{lesson.content.length}</Var> chars
                                    </T>
                                  </span>
                                </CollapsibleTrigger>
                                <CollapsibleContent>
                                  <pre className="max-h-64 overflow-auto border-t border-border/50 px-3 py-2.5 font-sans text-xs whitespace-pre-wrap leading-relaxed text-muted-foreground">
                                    {lesson.content.trim()}
                                  </pre>
                                </CollapsibleContent>
                              </div>
                            </Collapsible>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}
            </>
          )}
        </WorkspacePageContainer>
      </ScrollArea>

      {/* Feedback / Steer Dialog */}
      <Dialog
        open={feedbackDraft !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeFeedbackDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{feedbackDraft?.heading ?? gt`Steer Personal Agent`}</DialogTitle>
            <DialogDescription>
              <T>
                Write 1–2 sentences of guidance. Personal Agent stores this in its cognition and
                records a memory activity entry immediately.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    <T>Target</T>
                  </label>
                  <Select
                    value={feedbackTarget}
                    onValueChange={(value) => {
                      if (value === "lesson" || value === "guardrails" || value === "profile") {
                        setFeedbackTarget(value);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory target`}>
                      <SelectValue>
                        {(value: Exclude<PersonalNoteTarget, "working"> | null) =>
                          value
                            ? messages(NOTE_TARGET_LABELS[value])
                            : messages(NOTE_TARGET_LABELS.lesson)
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      {(["lesson", "guardrails", "profile"] as const).map((targetOption) => (
                        <SelectItem key={targetOption} hideIndicator value={targetOption}>
                          {messages(NOTE_TARGET_LABELS[targetOption])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    <T>Scope</T>
                  </label>
                  {isFeedbackScopeLockedGlobal ? (
                    <div className="space-y-1">
                      <Input size="sm" value="global" disabled readOnly aria-label={gt`Scope`} />
                      <p className="text-2xs text-muted-foreground">
                        <T>Guardrails and Profile are always global.</T>
                      </p>
                    </div>
                  ) : (
                    <Input
                      size="sm"
                      value={feedbackScope}
                      onChange={(event) => setFeedbackScope(event.target.value)}
                      placeholder={gt`global or project slug`}
                      aria-label={gt`Scope`}
                    />
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  <T>Guidance</T>
                </label>
                <Textarea
                  rows={4}
                  value={feedbackContent}
                  onChange={(event) => setFeedbackContent(event.target.value)}
                  placeholder={gt`e.g. Never auto-close Slack alerts mentioning production incidents; always flag them for me.`}
                  aria-label={gt`Guidance content`}
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  <T>Context / reason (optional)</T>
                </label>
                <Input
                  size="sm"
                  value={feedbackReason}
                  onChange={(event) => setFeedbackReason(event.target.value)}
                  placeholder={gt`Why you are adding this rule`}
                  aria-label={gt`Context reason`}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={submittingFeedback || feedbackContent.trim().length === 0}
              onClick={() => void handleSubmitFeedback()}
            >
              {submittingFeedback ? <Spinner className="size-3.5" /> : null}
              <T>Save guidance</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}

function SilentHeartbeatGroupRow({
  group,
  timestampFormat,
}: {
  readonly group: PersonalActivityNoopGroupEntry;
  readonly timestampFormat: "locale" | "12-hour" | "24-hour";
}) {
  const messages = useMessages();
  const [open, setOpen] = useState(false);

  const newestLabel = formatDayAwareTimestamp(
    group.newestAt,
    timestampFormat,
    undefined,
    undefined,
    messages,
  );
  const oldestLabel = formatDayAwareTimestamp(
    group.oldestAt,
    timestampFormat,
    undefined,
    undefined,
    messages,
  );
  const timeRange = group.count === 1 ? newestLabel : `${oldestLabel} – ${newestLabel}`;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="rounded-lg border border-border/50 bg-muted/25">
        <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs text-muted-foreground hover:bg-muted/40">
          <span className="flex min-w-0 items-center gap-2">
            {open ? (
              <ChevronDownIcon className="size-3.5 shrink-0" />
            ) : (
              <ChevronRightIcon className="size-3.5 shrink-0" />
            )}
            <span className="font-medium text-foreground/80">
              <T>
                <Var>{group.count}</Var> silent heartbeats
              </T>
            </span>
            <span className="truncate">· {timeRange}</span>
          </span>
          <span className="shrink-0 tabular-nums">
            <T>
              <Var>{formatTokenCount(group.totalTokens)}</Var> tokens
            </T>
          </span>
        </CollapsibleTrigger>

        <CollapsibleContent>
          <div className="divide-y divide-border/40 border-t border-border/50 px-3.5 py-1.5">
            {group.items.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground/85">{item.title}</span>
                  {item.reason ? (
                    <span className="ms-2 text-muted-foreground">{item.reason}</span>
                  ) : null}
                </div>
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {formatDayAwareTimestamp(
                    item.createdAt,
                    timestampFormat,
                    undefined,
                    undefined,
                    messages,
                  )}{" "}
                  · {formatDurationMs(item.durationMs)}
                </span>
              </div>
            ))}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function ActivityTimelineCard({
  item,
  timestampFormat,
  canOpenThread,
  onOpenThread,
  onFeedback,
}: {
  readonly item: PersonalActivityRecord;
  readonly timestampFormat: "locale" | "12-hour" | "24-hour";
  readonly canOpenThread: boolean;
  readonly onOpenThread: (threadId: string) => void;
  readonly onFeedback: (item: PersonalActivityRecord) => void;
}) {
  const messages = useMessages();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const refs = parseActivityRefs(item.refsJson);
  const parsedContext = parseActivityContext(item.contextJson);
  const totalTokens = Math.max(0, item.inputTokens) + Math.max(0, item.outputTokens);
  const relativeTime = formatRelativeTimeLabel(item.createdAt, undefined, messages);
  const exactTime = formatDayAwareTimestamp(
    item.createdAt,
    timestampFormat,
    undefined,
    undefined,
    messages,
  );
  const hasDetails =
    parsedContext !== null ||
    refs !== null ||
    (item.model !== null && item.model.trim().length > 0);

  return (
    <article className="rounded-xl border border-border/70 bg-card/70 p-4 shadow-2xs">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={kindBadgeVariant(item.kind)} size="sm">
            {messages(KIND_LABELS[item.kind])}
          </Badge>
          <Badge variant={outcomeBadgeVariant(item.outcome)} size="sm">
            {messages(OUTCOME_LABELS[item.outcome])}
          </Badge>
          {item.scope && item.scope !== "global" ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {item.scope}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          {item.durationMs > 0 ? (
            <span className="inline-flex items-center gap-1">
              <ClockIcon className="size-3" />
              {formatDurationMs(item.durationMs)}
            </span>
          ) : null}
          {totalTokens > 0 ? (
            <span className="rounded bg-muted/70 px-1.5 py-0.5 text-foreground/80">
              <T>
                <Var>{formatTokenCount(totalTokens)}</Var> tokens
              </T>
            </span>
          ) : null}
          <Tooltip>
            <TooltipTrigger render={<span className="cursor-default" />}>
              {exactTime}
              {relativeTime ? ` · ${relativeTime}` : ""}
            </TooltipTrigger>
            <TooltipPopup>{formatDateTimeTimestamp(item.createdAt, timestampFormat)}</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {/* Prominent Title & Summary */}
      <div className="mt-2.5 space-y-1">
        <h3 className="text-sm font-semibold leading-snug text-foreground">{item.title}</h3>
        {item.summary ? (
          <p className="text-sm leading-relaxed text-foreground/85">{item.summary}</p>
        ) : null}
      </div>

      {/* Distinct Reason ("Why") Callout */}
      {item.reason ? (
        <div className="mt-3 rounded-md border-l-2 border-primary/50 bg-muted/35 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <span className="me-1.5 font-semibold text-foreground/80">
            <T>Why:</T>
          </span>
          <span>{item.reason}</span>
        </div>
      ) : null}

      {/* Error Callout */}
      {item.outcome === "error" && item.error ? (
        <div className="mt-2.5 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive">
          <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="whitespace-pre-wrap break-words">{item.error}</span>
        </div>
      ) : null}

      {/* Action Footer */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {refs?.threadId && canOpenThread ? (
            <Button size="xs" variant="outline" onClick={() => onOpenThread(refs.threadId!)}>
              <ExternalLinkIcon className="size-3" />
              <T>Open analysis thread</T>
            </Button>
          ) : null}
          {hasDetails ? (
            <Button size="xs" variant="ghost" onClick={() => setDetailsOpen((prev) => !prev)}>
              {detailsOpen ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <T>Context details</T>
            </Button>
          ) : null}
        </div>

        <Button size="xs" variant="ghost" onClick={() => onFeedback(item)}>
          <MessageSquarePlusIcon className="size-3.5" />
          <T>Feedback</T>
        </Button>
      </div>

      {/* Collapsible Context & Refs Details */}
      {hasDetails && detailsOpen ? (
        <div className="mt-2.5 space-y-2 rounded-lg border border-border/50 bg-background/60 p-3 text-xs">
          {item.model ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <span className="font-medium text-foreground/80">
                <T>Model:</T>
              </span>
              <span className="font-mono">{item.model}</span>
            </div>
          ) : null}
          {refs ? (
            <div className="space-y-1">
              <div className="font-medium text-foreground/80">
                <T>References</T>
              </div>
              <pre className="max-h-40 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs text-muted-foreground">
                {JSON.stringify(refs, null, 2)}
              </pre>
            </div>
          ) : null}
          {parsedContext !== null ? (
            <div className="space-y-1">
              <div className="font-medium text-foreground/80">
                <T>Context</T>
              </div>
              <pre className="max-h-56 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs text-muted-foreground">
                {JSON.stringify(parsedContext, null, 2)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function CognitionCard({
  icon,
  title,
  subtitle,
  content,
  emptyText,
  onAdd,
}: {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly subtitle: string;
  readonly content: string;
  readonly emptyText: string;
  readonly onAdd: () => void;
}) {
  const trimmed = content.trim();
  return (
    <div className="flex flex-col rounded-xl border border-border/60 bg-card/60 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {icon}
          <div>
            <h3 className="text-sm font-medium text-foreground">{title}</h3>
            <p className="text-xs text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        <Button size="xs" variant="ghost" onClick={onAdd}>
          <PlusIcon className="size-3.5" />
          <T>Add</T>
        </Button>
      </div>
      {trimmed.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">{emptyText}</p>
      ) : (
        <pre className="mt-3 max-h-64 overflow-auto rounded-lg border border-border/50 bg-background/50 p-3 font-sans text-xs whitespace-pre-wrap leading-relaxed text-muted-foreground">
          {trimmed}
        </pre>
      )}
    </div>
  );
}
