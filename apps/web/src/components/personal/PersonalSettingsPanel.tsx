import {
  AuthSettingsWriteScope,
  textGeneratorForSelection,
  type ModelSelection,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  BrainIcon,
  InfoIcon,
  PlayIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import {
  useEnvironmentProviders,
  usePrimaryEnvironment,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useTextGenerationTargets } from "../../textGenerators";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "../../timestampFormat";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { commitNumberFieldOnEnter } from "../settings/commitNumberFieldOnEnter";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { formatDurationMs } from "./personalActivity.logic";
import {
  fetchPersonalOverview,
  MAX_ANALYSIS_TIMEOUT_MS,
  MAX_DAILY_ANALYZE_LIMIT,
  MAX_HEARTBEAT_INTERVAL_MS,
  MIN_ANALYSIS_TIMEOUT_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  runPersonalHeartbeatNow,
  runPersonalReflectionNow,
  updatePersonalHeartbeatConfig,
  updatePersonalModel,
  type HeartbeatAutoTriageMode,
  type HeartbeatConfig,
  type HeartbeatConfigPatch,
  type PersonalOverviewResponse,
} from "./personalApiClient";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

const AUTO_TRIAGE_MODES: ReadonlyArray<HeartbeatAutoTriageMode> = ["auto", "suggest", "off"];

const AUTO_TRIAGE_MODE_META: Record<
  HeartbeatAutoTriageMode,
  { readonly label: string; readonly description: string }
> = {
  auto: {
    label: msg("Auto"),
    description: msg(
      "Automatically close low-risk inbox items and merge noisy items into digests while heartbeat monitors tasks, reminders, and background analyses.",
    ),
  },
  suggest: {
    label: msg("Suggest"),
    description: msg(
      "Post inbox cleanup suggestions and digest summaries without closing original items while heartbeat monitors tasks, reminders, and background analyses.",
    ),
  },
  off: {
    label: msg("Off"),
    description: msg(
      "Disable automatic inbox cleanup and digest merging while heartbeat still monitors tasks, reminders, and background analyses.",
    ),
  },
};

const INTERVAL_PRESETS_MS: ReadonlyArray<number> = [
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
];

const ANALYSIS_TIMEOUT_PRESETS_MS: ReadonlyArray<number> = [
  2 * 60_000,
  3 * 60_000,
  5 * 60_000,
  8 * 60_000,
  10 * 60_000,
  15 * 60_000,
];

function buildDurationOptions(
  presets: ReadonlyArray<number>,
  currentValue: number | null,
  minMs: number,
  maxMs: number,
): ReadonlyArray<number> {
  if (
    currentValue === null ||
    !Number.isFinite(currentValue) ||
    currentValue < minMs ||
    currentValue > maxMs ||
    presets.includes(currentValue)
  ) {
    return presets;
  }
  return [...presets, currentValue].toSorted((a, b) => a - b);
}

export function PersonalSettingsPanel() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const searchableSetting = useSearchableSetting();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const primarySettingsAvailable = usePrimarySettingsAvailable();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryCanWrite = useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const localEnvironmentDisabled = isLocalEnvironmentDisabled();
  const primaryAvailable =
    primarySettingsAvailable &&
    !localEnvironmentDisabled &&
    primaryEnvironmentId !== null &&
    primaryEnvironment !== null &&
    primaryEnvironment.connection.phase === "connected" &&
    primaryEnvironment.serverConfig !== null;
  const providersByEnvironment = useEnvironmentProviders();
  const serverProviders =
    (primaryAvailable ? providersByEnvironment.get(primaryEnvironmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;

  const [overview, setOverview] = useState<PersonalOverviewResponse | null>(null);
  const [loading, setLoading] = useState(primaryAvailable);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [runningHeartbeat, setRunningHeartbeat] = useState(false);
  const [runningReflection, setRunningReflection] = useState(false);

  const loadOverview = async (showSpinner = false) => {
    if (!primaryAvailable) {
      setOverview(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    if (showSpinner) {
      setLoading(true);
    }
    try {
      const data = await fetchPersonalOverview();
      setOverview(data);
      setLoadError(null);
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : gt`Failed to load Personal Agent settings.`,
      );
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Personal Agent overview from the primary server on mount and whenever availability or the Personal Agent switch changes
  useEffect(() => {
    if (!primaryAvailable) {
      return;
    }
    let cancelled = false;
    const enabledSnapshot = settings.enablePersonalAgent;
    void (async () => {
      try {
        const data = await fetchPersonalOverview();
        if (cancelled) return;
        setOverview({ ...data, enabled: data.enabled || enabledSnapshot });
        setLoadError(null);
      } catch (error) {
        if (cancelled) return;
        setLoadError(
          error instanceof Error ? error.message : gt`Failed to load Personal Agent settings.`,
        );
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gt, primaryAvailable, settings.enablePersonalAgent]);

  const effectiveOverview = primaryAvailable ? overview : null;
  const effectiveLoadError = primaryAvailable ? loadError : null;
  const effectiveLoading = primaryAvailable && loading;
  const isEnabled = primaryAvailable && settings.enablePersonalAgent;
  const heartbeatConfig: HeartbeatConfig | null = effectiveOverview?.config ?? null;
  const currentMode: HeartbeatAutoTriageMode = heartbeatConfig?.autoTriageMode ?? "auto";
  const currentIntervalMs = heartbeatConfig?.intervalMs ?? 5 * 60_000;
  const currentDailyAnalyzeLimit = heartbeatConfig?.dailyAnalyzeLimit ?? 10;
  const currentAnalysisTimeoutMs = heartbeatConfig?.analysisTimeoutMs ?? 8 * 60_000;
  const currentFeedbackEnabled = heartbeatConfig?.feedbackEnabled ?? false;
  const heartbeatEditable = isEnabled && !savingConfig && heartbeatConfig !== null;

  const intervalOptions = buildDurationOptions(
    INTERVAL_PRESETS_MS,
    heartbeatConfig?.intervalMs ?? null,
    MIN_HEARTBEAT_INTERVAL_MS,
    MAX_HEARTBEAT_INTERVAL_MS,
  );
  const timeoutOptions = buildDurationOptions(
    ANALYSIS_TIMEOUT_PRESETS_MS,
    heartbeatConfig?.analysisTimeoutMs ?? null,
    MIN_ANALYSIS_TIMEOUT_MS,
    MAX_ANALYSIS_TIMEOUT_MS,
  );

  const handlePatchHeartbeatConfig = async (patch: HeartbeatConfigPatch) => {
    if (!isEnabled) {
      return;
    }
    setSavingConfig(true);
    try {
      const { config } = await updatePersonalHeartbeatConfig(patch);
      setOverview((prev) => (prev ? { ...prev, config } : prev));
      toastManager.add({
        type: "success",
        title: gt`Heartbeat settings saved`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update heartbeat settings`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setSavingConfig(false);
    }
  };

  // Dedicated reflection/triage model selection (works even when Personal Agent is disabled)
  const savedModelSelection: ModelSelection | null =
    effectiveOverview?.reflectionModelSelection ?? null;
  const textGenerationProviders = serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const reflectionTargets = useTextGenerationTargets({
    environmentId: primaryAvailable ? primaryEnvironmentId : null,
    settings,
    providers: textGenerationProviders,
    projectId: null,
    selections: [savedModelSelection, settings.textGenerationModelSelection],
  });
  const reflectionEntries = reflectionTargets.entries;
  const enabledInstanceIds = new Set(
    reflectionEntries
      .filter((entry) => entry.enabled && entry.isAvailable)
      .map((entry) => entry.instanceId),
  );
  const effectiveProviders = reflectionTargets.providers.filter((provider) =>
    enabledInstanceIds.has(provider.instanceId),
  );
  const defaultModelSelection = resolveAppModelSelectionState(settings, effectiveProviders);
  const usesDedicatedModel = savedModelSelection !== null;
  const activeSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: savedModelSelection ?? settings.textGenerationModelSelection,
    },
    effectiveProviders,
  );
  const canEnableDedicatedModel = reflectionEntries.some(
    (entry) =>
      entry.instanceId === defaultModelSelection.instanceId && entry.enabled && entry.isAvailable,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    effectiveProviders,
    activeSelection.instanceId,
    activeSelection.model,
  );
  const modelDisabledReason = (instanceId: ProviderInstanceId, model: string): string | null => {
    if (!primaryAvailable) {
      return gt`Primary local environment is unavailable.`;
    }
    const generator = textGeneratorForSelection(settings, instanceId);
    if (generator !== undefined) {
      return generator.enabled
        ? null
        : gt`This model is unavailable on the primary local environment.`;
    }
    const entry = reflectionEntries.find((option) => option.instanceId === instanceId);
    const options = modelOptionsByInstance.get(instanceId);
    if (
      !entry?.enabled ||
      !entry.isAvailable ||
      !options?.some((option) => option.slug === model && !option.isUnavailable)
    ) {
      return gt`This model is unavailable on the primary local environment.`;
    }
    return null;
  };
  const activeInstanceEntry = reflectionEntries.find(
    (entry) => entry.instanceId === activeSelection.instanceId,
  );

  const handleSaveModelSelection = async (nextSelection: ModelSelection | null) => {
    if (!primaryAvailable) {
      return;
    }
    setSavingModel(true);
    try {
      const { modelSelection } = await updatePersonalModel(nextSelection);
      setOverview((prev) => (prev ? { ...prev, reflectionModelSelection: modelSelection } : prev));
      toastManager.add({
        type: "success",
        title:
          modelSelection === null
            ? gt`Personal Agent model reset to default`
            : gt`Personal Agent model saved`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update Personal Agent model`,
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setSavingModel(false);
    }
  };

  const handleRunHeartbeat = async () => {
    if (!isEnabled || runningHeartbeat) {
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
      await loadOverview(false);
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
    if (!isEnabled || runningReflection) {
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
      await loadOverview(false);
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

  const formatTimestampDisplay = (isoDate: string | null | undefined) => {
    if (!isoDate) {
      return gt`Never`;
    }
    const relative = formatRelativeTimeLabel(isoDate, undefined, messages);
    const absolute = formatDateTimeTimestamp(isoDate, settings.timestampFormat);
    return relative ? `${relative} (${absolute})` : absolute;
  };

  const stats24h = effectiveOverview?.stats?.last24h;
  const usedToday = (stats24h?.analyzedRuns ?? 0) + (stats24h?.failedAnalyzeRuns ?? 0);

  return (
    <SettingsPageContainer>
      {!primaryAvailable ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-border/70 bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          <InfoIcon className="mt-0.5 size-4 shrink-0" />
          <span>
            <T>
              Personal Agent runs on the primary local environment. Connect to your primary local
              server to configure or trigger Personal Agent.
            </T>
          </span>
        </div>
      ) : null}

      {effectiveLoadError ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          <span>{effectiveLoadError}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={!primaryAvailable}
            onClick={() => void loadOverview(true)}
          >
            <RefreshCwIcon className="size-3.5" />
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      <SettingsSection id="personal-agent-general" title={gt`Personal Agent`}>
        <SettingsRow
          {...searchableSetting("personal-agent")}
          description={gt`Enable cross-thread personal memory injection, personal memory MCP tools, heartbeat triage, and scheduled background reflection. Disabled by default.`}
          control={
            <Switch
              checked={settings.enablePersonalAgent}
              disabled={!primaryAvailable || !primaryCanWrite}
              onCheckedChange={(checked) =>
                updateSettings({ enablePersonalAgent: Boolean(checked) })
              }
              aria-label={gt`Personal Agent`}
            />
          }
        />

        <SettingsRow
          {...searchableSetting("personal-feedback")}
          description={gt`Attach lightweight rating buttons to Personal Agent Inbox cards and occasionally sample recall or reflection cards in the thread sidebar. Off by default.`}
          control={
            <Switch
              checked={currentFeedbackEnabled}
              disabled={!heartbeatEditable}
              onCheckedChange={(checked) =>
                void handlePatchHeartbeatConfig({ feedbackEnabled: Boolean(checked) })
              }
              aria-label={gt`Inbox feedback collection`}
            />
          }
        />

        <SettingsRow
          id="personal-activity-tracking"
          title={gt`Activity tracking`}
          description={gt`Inspect heartbeat decisions, background analyses, reflection history, tasks, and current cognition.`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!isEnabled}
              onClick={() => void navigate({ to: "/personal" })}
            >
              <BrainIcon className="size-3.5" />
              <T>Open Activity Tracking</T>
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          }
        />
      </SettingsSection>

      <SettingsSection
        id="personal-heartbeat"
        title={gt`Heartbeat & background analysis`}
        headerAction={
          !isEnabled ? (
            <Badge variant="outline">
              <T>Disabled</T>
            </Badge>
          ) : null
        }
      >
        {!isEnabled ? (
          <p className="px-4 py-2.5 text-xs text-muted-foreground">
            <T>
              Enable Personal Agent above to edit heartbeat settings. Saved values are shown below.
            </T>
          </p>
        ) : null}

        <SettingsRow
          {...searchableSetting("personal-heartbeat-triage")}
          description={messages(AUTO_TRIAGE_MODE_META[currentMode].description)}
          control={
            <Select
              value={currentMode}
              disabled={!heartbeatEditable}
              onValueChange={(value) => {
                if (value === "auto" || value === "suggest" || value === "off") {
                  void handlePatchHeartbeatConfig({ autoTriageMode: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Auto-triage mode`}>
                <SelectValue>
                  {(value: HeartbeatAutoTriageMode | null) =>
                    value ? messages(AUTO_TRIAGE_MODE_META[value].label) : gt`Auto`
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {AUTO_TRIAGE_MODES.map((mode) => (
                  <SelectItem key={mode} hideIndicator value={mode}>
                    {messages(AUTO_TRIAGE_MODE_META[mode].label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          {...searchableSetting("personal-heartbeat-interval")}
          description={gt`How often Personal Agent checks inbox deltas and due tasks in the background.`}
          control={
            <Select
              value={String(currentIntervalMs)}
              disabled={!heartbeatEditable}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isInteger(parsed) && parsed !== currentIntervalMs) {
                  void handlePatchHeartbeatConfig({ intervalMs: parsed });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-44"
                aria-label={gt`Heartbeat interval`}
              >
                <SelectValue>
                  {(value: string | null) =>
                    value ? formatDurationMs(Number(value)) : formatDurationMs(currentIntervalMs)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {intervalOptions.map((ms) => (
                  <SelectItem key={ms} hideIndicator value={String(ms)}>
                    {formatDurationMs(ms)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          {...searchableSetting("personal-heartbeat-daily-limit")}
          description={gt`Maximum automatic background analyses allowed per 24-hour window (0 disables auto-analysis; server cap is 100).`}
          control={
            <div className="w-24">
              <NumberField
                value={currentDailyAnalyzeLimit}
                min={0}
                max={MAX_DAILY_ANALYZE_LIMIT}
                format={NO_GROUPING}
                size="sm"
                disabled={!heartbeatEditable}
                onValueCommitted={(value) => {
                  if (
                    value === null ||
                    !Number.isInteger(value) ||
                    value === currentDailyAnalyzeLimit
                  ) {
                    return;
                  }
                  void handlePatchHeartbeatConfig({ dailyAnalyzeLimit: value });
                }}
              >
                <NumberFieldGroup>
                  <NumberFieldInput
                    aria-label={gt`Daily analyze limit`}
                    onKeyDown={commitNumberFieldOnEnter}
                  />
                </NumberFieldGroup>
              </NumberField>
            </div>
          }
        />

        <SettingsRow
          {...searchableSetting("personal-heartbeat-timeout")}
          description={gt`Maximum runtime per background task analysis session (30s to 15m).`}
          control={
            <Select
              value={String(currentAnalysisTimeoutMs)}
              disabled={!heartbeatEditable}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isInteger(parsed) && parsed !== currentAnalysisTimeoutMs) {
                  void handlePatchHeartbeatConfig({ analysisTimeoutMs: parsed });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Analysis timeout`}>
                <SelectValue>
                  {(value: string | null) =>
                    value
                      ? formatDurationMs(Number(value))
                      : formatDurationMs(currentAnalysisTimeoutMs)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {timeoutOptions.map((ms) => (
                  <SelectItem key={ms} hideIndicator value={String(ms)}>
                    {formatDurationMs(ms)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="personal-model-section" title={gt`Model selection`}>
        <SettingsRow
          {...searchableSetting("personal-model")}
          description={gt`Dedicated model for reflection, heartbeat triage, and background analysis fallback. Turn off to automatically inherit the default text generation model.`}
          control={
            !primaryAvailable ? (
              <span className="text-sm text-muted-foreground">
                <T>Primary local environment is unavailable.</T>
              </span>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {usesDedicatedModel && canEnableDedicatedModel ? (
                  <ProviderModelPicker
                    environmentId={primaryEnvironmentId}
                    activeInstanceId={activeSelection.instanceId}
                    model={activeSelection.model}
                    lockedProvider={null}
                    instanceEntries={reflectionEntries}
                    modelOptionsByInstance={modelOptionsByInstance}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt`Personal Agent model`}
                    getModelDisabledReason={modelDisabledReason}
                    onInstanceModelChange={(instanceId, model) => {
                      const reason = modelDisabledReason(instanceId, model);
                      if (reason) {
                        toastManager.add({
                          type: "error",
                          title: gt`Personal Agent model not saved`,
                          description: reason,
                        });
                        return;
                      }
                      void handleSaveModelSelection(
                        pickModelSelection(activeSelection, instanceId, model),
                      );
                    }}
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">
                    <T>Auto (inherit default)</T>
                  </span>
                )}
                {usesDedicatedModel && canEnableDedicatedModel && activeInstanceEntry ? (
                  <TraitsPicker
                    provider={activeInstanceEntry.driverKind}
                    models={activeInstanceEntry.models}
                    model={activeSelection.model}
                    modelOptions={activeSelection.options ?? []}
                    allowPromptInjectedEffort={false}
                    includePlanAgent={selectsPlanAgent(activeSelection.options)}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      void handleSaveModelSelection(
                        createModelSelection(
                          activeSelection.instanceId,
                          activeSelection.model,
                          options,
                        ),
                      )
                    }
                  />
                ) : null}
                <Switch
                  checked={usesDedicatedModel}
                  disabled={
                    !primaryAvailable ||
                    savingModel ||
                    (!usesDedicatedModel && !canEnableDedicatedModel)
                  }
                  onCheckedChange={(checked) => {
                    if (!checked) {
                      void handleSaveModelSelection(null);
                      return;
                    }
                    const reason = modelDisabledReason(
                      defaultModelSelection.instanceId,
                      defaultModelSelection.model,
                    );
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: gt`Personal Agent model not saved`,
                        description: reason,
                      });
                      return;
                    }
                    void handleSaveModelSelection(
                      createModelSelection(
                        defaultModelSelection.instanceId,
                        defaultModelSelection.model,
                        defaultModelSelection.options,
                      ),
                    );
                  }}
                  aria-label={gt`Use dedicated Personal Agent model`}
                />
              </div>
            )
          }
        />
      </SettingsSection>

      <SettingsSection
        id="personal-status-section"
        title={gt`Status & manual triggers`}
        headerAction={
          <Button
            size="xs"
            variant="ghost"
            disabled={!primaryAvailable || effectiveLoading}
            onClick={() => void loadOverview(true)}
            aria-label={gt`Refresh status`}
          >
            <RefreshCwIcon className={effectiveLoading ? "size-3.5 animate-spin" : "size-3.5"} />
            <T>Refresh</T>
          </Button>
        }
      >
        <SettingsRow
          id="personal-status-summary"
          title={gt`Background status`}
          description={gt`Recent reflection checkpoints, opt-out threads, and 24-hour background analysis budget.`}
          control={
            effectiveLoading && effectiveOverview === null ? (
              <Spinner className="size-4" />
            ) : (
              <Badge variant={isEnabled ? "success" : "secondary"}>
                {isEnabled ? <T>Active</T> : <T>Off</T>}
              </Badge>
            )
          }
        >
          <div className="mt-2 grid grid-cols-1 gap-2 pb-1 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2">
              <div className="text-muted-foreground">
                <T>Last incremental reflection</T>
              </div>
              <div className="mt-0.5 font-medium text-foreground">
                {formatTimestampDisplay(effectiveOverview?.memory?.lastIncrementalAt)}
              </div>
            </div>
            <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2">
              <div className="text-muted-foreground">
                <T>Last daily compact</T>
              </div>
              <div className="mt-0.5 font-medium text-foreground">
                {formatTimestampDisplay(effectiveOverview?.memory?.lastDailyCompactAt)}
              </div>
            </div>
            <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2">
              <div className="text-muted-foreground">
                <T>Opt-out threads</T>
              </div>
              <div className="mt-0.5 font-medium text-foreground">
                {effectiveOverview?.memory?.optOutThreadCount ?? 0}
              </div>
            </div>
            <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2">
              <div className="text-muted-foreground">
                <T>24h analyze budget</T>
              </div>
              <div className="mt-0.5 font-medium text-foreground">
                <T>
                  <Var>{usedToday}</Var> / <Var>{currentDailyAnalyzeLimit}</Var>
                </T>
              </div>
            </div>
          </div>
        </SettingsRow>

        <SettingsRow
          {...searchableSetting("personal-triggers")}
          description={gt`Trigger an immediate heartbeat check or incremental memory reflection without waiting for the next scheduled interval.`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!isEnabled || runningHeartbeat}
                onClick={() => void handleRunHeartbeat()}
              >
                {runningHeartbeat ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <ActivityIcon className="size-3.5" />
                )}
                <T>Run heartbeat now</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!isEnabled || runningReflection}
                onClick={() => void handleRunReflection()}
              >
                {runningReflection ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <BrainIcon className="size-3.5" />
                )}
                <T>Run reflection now</T>
                <PlayIcon className="size-3 opacity-70" />
              </Button>
            </div>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
