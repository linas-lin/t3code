import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowRightIcon, CheckIcon, XIcon } from "lucide-react";
import { memo, useEffect } from "react";

import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usePersonalReminderStore } from "./personalReminderStore";

const REMINDER_POLL_INTERVAL_MS = 20_000;
const DEFAULT_SNOOZE_MINUTES = 30;

export interface PersonalReminderBannerProps {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly enabledOverride?: boolean;
}

export const PersonalReminderBanner = memo(function PersonalReminderBanner({
  activeThreadRef,
  composerRef,
  composerDraftTarget,
  enabledOverride,
}: PersonalReminderBannerProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const settingsEnabled = usePrimarySettings((settings) => settings.enablePersonalAgent);
  const enabled = enabledOverride ?? settingsEnabled;
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const reminders = usePersonalReminderStore((state) => state.reminders);
  const pendingIds = usePersonalReminderStore((state) => state.pendingIds);
  const selectedId = usePersonalReminderStore((state) => state.selectedId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the local reminder poll timer and window focus/visibility listeners while Personal Agent is enabled
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const refresh = () => {
      void usePersonalReminderStore.getState().refreshReminders();
    };
    refresh();

    const intervalId = window.setInterval(refresh, REMINDER_POLL_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refresh();
      }
    };

    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled]);

  const currentReminder =
    !enabled || reminders.length === 0
      ? null
      : ((selectedId !== null ? reminders.find((item) => item.id === selectedId) : undefined) ??
        reminders[0] ??
        null);

  const sourceThreadId = currentReminder?.sourceThreadIds[0] ?? null;
  const candidateSourceRef =
    primaryEnvironmentId !== null && sourceThreadId !== null && sourceThreadId.trim().length > 0
      ? scopeThreadRef(primaryEnvironmentId, sourceThreadId as ThreadId)
      : null;
  const sourceThreadShell = useQuietThreadShell(candidateSourceRef);

  if (currentReminder === null) {
    return null;
  }

  const singleLineSummary = currentReminder.summary.replace(/\s+/g, " ").trim();
  const remainingCount = reminders.length - 1;
  const isBusy = pendingIds[currentReminder.id] === true;
  const isAlreadyOnSourceThread =
    candidateSourceRef !== null &&
    activeThreadRef !== null &&
    activeThreadRef.environmentId === candidateSourceRef.environmentId &&
    activeThreadRef.threadId === candidateSourceRef.threadId;
  const canNavigateToSource =
    candidateSourceRef !== null && sourceThreadShell !== null && !isAlreadyOnSourceThread;

  const handleOpen = () => {
    if (canNavigateToSource && candidateSourceRef !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(candidateSourceRef),
      });
      return;
    }

    const storeDraftPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const liveComposerValue = composerRef.current?.readSnapshot().value ?? "";
    const hasExistingDraft =
      storeDraftPrompt.trim().length > 0 || liveComposerValue.trim().length > 0;

    if (!hasExistingDraft && singleLineSummary.length > 0) {
      composerRef.current?.insertTextAtEnd(singleLineSummary);
    }
    composerRef.current?.focusAtEnd();
  };

  const handleSnooze = () => {
    void usePersonalReminderStore.getState().actOnReminder(currentReminder.id, {
      action: "snooze",
      snoozeMinutes: DEFAULT_SNOOZE_MINUTES,
    });
  };

  const handleDone = () => {
    void usePersonalReminderStore.getState().actOnReminder(currentReminder.id, { action: "done" });
  };

  const handleDismiss = () => {
    void usePersonalReminderStore
      .getState()
      .actOnReminder(currentReminder.id, { action: "dismiss" });
  };

  const handleNext = () => {
    usePersonalReminderStore.getState().selectNextReminder();
  };

  const nextLabel =
    remainingCount > 0 ? gt("Next reminder ({remaining} more)", { remaining: remainingCount }) : "";
  const snoozeLabel = gt("Snooze 30 minutes");
  const doneLabel = gt("Mark reminder done");
  const dismissLabel = gt("Dismiss reminder");

  return (
    <div data-slot="personal-reminder-banner" className="mb-2">
      <section
        role="region"
        aria-label={gt("Personal reminder")}
        className="flex items-center gap-2 rounded-lg border border-warning/25 bg-warning-surface px-2.5 py-1.5 text-xs text-foreground shadow-xs"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span className="shrink-0 font-medium text-warning-foreground">{gt("Reminder")}</span>
          {remainingCount > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={handleNext}
                    aria-label={nextLabel}
                    className="shrink-0 cursor-pointer rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-warning-foreground transition-colors hover:bg-warning/25"
                  />
                }
              >
                +{remainingCount}
              </TooltipTrigger>
              <TooltipPopup side="top">{nextLabel}</TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={<span className="min-w-0 flex-1 truncate text-foreground/90" />}
            >
              {singleLineSummary}
            </TooltipTrigger>
            <TooltipPopup side="top">{currentReminder.summary}</TooltipPopup>
          </Tooltip>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={isBusy}
            onClick={handleOpen}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-md px-2 py-0.5 text-2xs font-medium text-warning-foreground transition-colors hover:bg-warning/15 disabled:pointer-events-none disabled:opacity-50"
          >
            <span>{gt("Handle")}</span>
            <ArrowRightIcon className="size-3" aria-hidden="true" />
          </button>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleSnooze}
                  aria-label={snoozeLabel}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                />
              }
            >
              +30m
            </TooltipTrigger>
            <TooltipPopup side="top">{snoozeLabel}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleDone}
                  aria-label={doneLabel}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-success/15 hover:text-success-foreground disabled:pointer-events-none disabled:opacity-50"
                />
              }
            >
              <CheckIcon className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup side="top">{doneLabel}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleDismiss}
                  aria-label={dismissLabel}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                />
              }
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup side="top">{dismissLabel}</TooltipPopup>
          </Tooltip>
        </div>
      </section>
    </div>
  );
});
