import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type Project,
  type RunId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";
import { buildLessonsIndex, parseProactivePauseRules } from "./personalContext.ts";
import { collectActiveFocus, type ActiveFocusSnapshot } from "./personalFocus.ts";
import {
  buildFeedbackActions,
  canAutoCloseInboxItem,
  createPersonalInboxBridge,
  type InboxCloseAction,
  type InboxItemAction,
  type InboxItemView,
  type InboxLane,
  type InboxPriority,
  type InboxSurface,
  type InboxTone,
  type PersonalInboxBridge,
  type ReopenedAgentFeedback,
} from "./personalInboxBridge.ts";
import { PersonalTaskTriggerHook, type PersonalTaskTriggerResult } from "./personalMcp.ts";
import { GLOBAL_MEMORY_SCOPE, normalizeMemoryScope, toProjectSlug } from "./personalPaths.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import type {
  HeartbeatOutcome,
  PersonalActivityOutcome,
  PersonalActivityRefs,
  PersonalState,
  PersonalTask,
  PersonalTaskActionKind,
  PersonalTaskTriggerMode,
  WorkingPriority,
} from "./personalTypes.ts";

const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_DAILY_ANALYZE_LIMIT = 10;
const DEFAULT_DRIFT_CHECK_MIN_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_DRIFT_NUDGE_COOLDOWN_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_ANALYSIS_TIMEOUT_MS = 480_000;
export const MIN_ANALYSIS_TIMEOUT_MS = 30_000;
export const MAX_ANALYSIS_TIMEOUT_MS = 900_000;
export const MIN_HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_DAILY_ANALYZE_LIMIT = 100;
const MAX_AUTO_ANALYZE_FAILURES = 2;
const MAX_PREPARED_BRIEF_CHARS = 480;

const KV_CONFIG_AUTO_TRIAGE_MODE = "heartbeat_auto_triage_mode";
const KV_CONFIG_INTERVAL_MS = "heartbeat_interval_ms";
const KV_CONFIG_DAILY_ANALYZE_LIMIT = "heartbeat_daily_analyze_limit";
const KV_CONFIG_ANALYSIS_TIMEOUT_MS = "heartbeat_analysis_timeout_ms";
const KV_INBOX_CURSOR = "heartbeat_inbox_cursor";
const KV_LAST_FOCUS_SIGNATURE = "heartbeat_last_focus_signature";
const KV_LAST_DRIFT_CHECK_AT = "heartbeat_last_drift_check_at";
const KV_LAST_DRIFT_NUDGE_AT = "heartbeat_last_drift_nudge_at";
const KV_REOPEN_SEEN_PREFIX = "heartbeat_reopen_seen:";
const KV_INBOX_TRIAGE_CALIBRATIONS = "inbox_triage_calibrations";
const MAX_INBOX_TRIAGE_CALIBRATIONS = 20;

export interface InboxTriageCalibrationEntry {
  readonly key: string;
  readonly inboxItemId: number;
  readonly source: string;
  readonly lane: string;
  readonly priority: string;
  readonly audience: string;
  readonly title: string;
  readonly note: string;
  readonly reopenedAt: string;
  readonly recordedAt: string;
}

function parseInboxTriageCalibrations(raw: string | null): Array<InboxTriageCalibrationEntry> {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const entries: Array<InboxTriageCalibrationEntry> = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (
        typeof record.key !== "string" ||
        typeof record.inboxItemId !== "number" ||
        typeof record.note !== "string"
      ) {
        continue;
      }
      entries.push({
        key: record.key,
        inboxItemId: record.inboxItemId,
        source: typeof record.source === "string" ? record.source : "",
        lane: typeof record.lane === "string" ? record.lane : "",
        priority: typeof record.priority === "string" ? record.priority : "",
        audience: typeof record.audience === "string" ? record.audience : "",
        title: typeof record.title === "string" ? record.title : "",
        note: record.note,
        reopenedAt: typeof record.reopenedAt === "string" ? record.reopenedAt : "",
        recordedAt: typeof record.recordedAt === "string" ? record.recordedAt : "",
      });
    }
    return entries.slice(0, MAX_INBOX_TRIAGE_CALIBRATIONS);
  } catch {
    return [];
  }
}

function upsertInboxTriageCalibration(
  existing: ReadonlyArray<InboxTriageCalibrationEntry>,
  entry: InboxTriageCalibrationEntry,
): Array<InboxTriageCalibrationEntry> {
  const filtered = existing.filter(
    (item) => item.key !== entry.key && item.inboxItemId !== entry.inboxItemId,
  );
  return [entry, ...filtered].slice(0, MAX_INBOX_TRIAGE_CALIBRATIONS);
}

function serializeInboxTriageCalibrations(
  entries: ReadonlyArray<InboxTriageCalibrationEntry>,
): string {
  return JSON.stringify(entries.slice(0, MAX_INBOX_TRIAGE_CALIBRATIONS));
}

const MAX_GUARDRAILS_PROMPT_CHARS = 2_400;
const MAX_PROFILE_PROMPT_CHARS = 3_200;
const MAX_INBOX_ITEM_SNIPPET_CHARS = 300;
const MAX_TASK_DETAIL_PROMPT_CHARS = 300;
const MAX_TRIAGE_INBOX_ITEMS = 30;
const MAX_DUE_TASKS_PER_TICK = 20;

export const HeartbeatAutoTriageMode = Schema.Literals(["auto", "suggest", "off"]);
export type HeartbeatAutoTriageMode = typeof HeartbeatAutoTriageMode.Type;

export interface HeartbeatConfig {
  readonly autoTriageMode: HeartbeatAutoTriageMode;
  readonly intervalMs: number;
  readonly dailyAnalyzeLimit: number;
  readonly analysisTimeoutMs: number;
  readonly feedbackEnabled: boolean;
}

export interface HeartbeatConfigPatch {
  readonly autoTriageMode?: HeartbeatAutoTriageMode | undefined;
  readonly intervalMs?: number | undefined;
  readonly dailyAnalyzeLimit?: number | undefined;
  readonly analysisTimeoutMs?: number | undefined;
  readonly feedbackEnabled?: boolean | undefined;
}

export interface HeartbeatTickResult {
  readonly skipped: boolean;
  readonly skipReason?: string | undefined;
  readonly outcome: HeartbeatOutcome | "skipped";
  readonly inboxAvailable: boolean;
  readonly inboxDeltaCount: number;
  readonly dueTasksCount: number;
  readonly reopenFeedbackCount: number;
  readonly syncedAgentTasks: number;
  readonly driftCheckDue: boolean;
  readonly autoClosedCount: number;
  readonly blockedAutoCloseCount: number;
  readonly digestCount: number;
  readonly upsertedTasksCount: number;
  readonly completedTasksCount: number;
  readonly snoozedTasksCount: number;
  readonly pushedInboxCount: number;
  readonly driftNudgesPushed: number;
  readonly driftNudgesSuppressed: number;
  readonly analyzedTasksCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly error?: string | null | undefined;
}

export class PersonalHeartbeatError extends Schema.TaggedError<
  PersonalHeartbeatError,
  { readonly brand: unique symbol }
>()("PersonalHeartbeatError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `PersonalHeartbeatService.${this.operation}: ${this.detail}`;
  }
}

export interface PersonalHeartbeatServiceShape {
  readonly runHeartbeatNow: (input?: {
    readonly force?: boolean | undefined;
  }) => Effect.Effect<HeartbeatTickResult, PersonalHeartbeatError>;
  readonly triggerTaskAnalysis: (input: {
    readonly taskId: string;
    readonly reason?: string | undefined;
    readonly callerThreadId?: string | undefined;
    readonly force?: boolean | undefined;
  }) => Effect.Effect<PersonalTaskTriggerResult, PersonalHeartbeatError>;
  readonly getConfig: () => Effect.Effect<HeartbeatConfig, PersonalHeartbeatError>;
  readonly updateConfig: (
    patch: HeartbeatConfigPatch,
  ) => Effect.Effect<HeartbeatConfig, PersonalHeartbeatError>;
}

export class PersonalHeartbeatService extends Context.Service<
  PersonalHeartbeatService,
  PersonalHeartbeatServiceShape
>()("t3/personal/PersonalHeartbeatService") {}

export interface PersonalHeartbeatServiceOptions {
  readonly enableScheduler?: boolean | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly defaultIntervalMs?: number | undefined;
  readonly driftCheckMinIntervalMs?: number | undefined;
  readonly driftNudgeCooldownMs?: number | undefined;
  readonly analysisTimeoutMs?: number | undefined;
  readonly inboxBridge?: PersonalInboxBridge | undefined;
  readonly inboxFetch?: typeof globalThis.fetch | undefined;
  readonly now?: (() => number) | undefined;
}

export interface TriageAutoCloseAction {
  readonly inboxItemId: number;
  readonly action: InboxCloseAction;
  readonly reason: string;
}

export interface TriageDigestAction {
  readonly title: string;
  readonly summary?: string | undefined;
  readonly markdown?: string | undefined;
  readonly closeInboxItemIds: ReadonlyArray<number>;
  readonly surfaces?: ReadonlyArray<InboxSurface> | undefined;
  readonly tone?: InboxTone | undefined;
  readonly priority?: "low" | "normal" | undefined;
  readonly reason?: string | undefined;
}

export interface TriageUpsertTaskAction {
  readonly id?: string | undefined;
  readonly sourceRef?: string | undefined;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly scope?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly triggerMode?: PersonalTaskTriggerMode | undefined;
  readonly actionKind?: PersonalTaskActionKind | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly remindAt?: string | null | undefined;
  readonly nextRunAt?: string | null | undefined;
  readonly cooldownMinutes?: number | undefined;
  readonly reason?: string | undefined;
}

export interface TriagePushInboxAction {
  readonly taskId?: string | undefined;
  readonly externalId?: string | undefined;
  readonly kind: "reminder" | "brief" | "drift_nudge";
  readonly title: string;
  readonly summary?: string | undefined;
  readonly markdown?: string | undefined;
  readonly lane?: InboxLane | undefined;
  readonly priority?: InboxPriority | undefined;
  readonly tone?: InboxTone | undefined;
  readonly surfaces?: ReadonlyArray<InboxSurface> | undefined;
  readonly targetPrimaryThread?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface TriageQueueAnalyzeAction {
  readonly taskId?: string | undefined;
  readonly sourceRef?: string | undefined;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly scope?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly inboxItemId?: number | undefined;
  readonly priority?: WorkingPriority | undefined;
  readonly reason?: string | undefined;
}

export interface TriageSnoozeTaskAction {
  readonly taskId: string;
  readonly nextRunAt: string;
}

export interface ParsedHeartbeatTriageOutput {
  readonly summary?: string | undefined;
  readonly reason?: string | undefined;
  readonly autoClose: ReadonlyArray<TriageAutoCloseAction>;
  readonly digests: ReadonlyArray<TriageDigestAction>;
  readonly upsertTasks: ReadonlyArray<TriageUpsertTaskAction>;
  readonly pushInbox: ReadonlyArray<TriagePushInboxAction>;
  readonly queueAnalyze: ReadonlyArray<TriageQueueAnalyzeAction>;
  readonly completeTaskIds: ReadonlyArray<string>;
  readonly snoozeTasks: ReadonlyArray<TriageSnoozeTaskAction>;
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

function estimateTokens(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 1.5 + otherCount / 4);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimCap(text: string, maxChars: number): string {
  const cleaned = sanitizePersonalText(text).text.trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractJsonObjectText(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return null;
  }
  return candidate.slice(firstBrace, lastBrace + 1);
}

function parseSurfaces(raw: unknown): ReadonlyArray<InboxSurface> | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set<InboxSurface>(["inbox", "threadBanner", "threadPanel"]);
  const out: Array<InboxSurface> = [];
  for (const item of raw) {
    if (typeof item === "string" && allowed.has(item as InboxSurface)) {
      if (!out.includes(item as InboxSurface)) {
        out.push(item as InboxSurface);
      }
    }
  }
  if (out.length === 0) {
    return undefined;
  }
  if (!out.includes("inbox")) {
    out.unshift("inbox");
  }
  return out;
}

function parseIsoOrNull(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = DateTime.make(trimmed);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

export function parseHeartbeatTriageOutput(rawText: string): ParsedHeartbeatTriageOutput | null {
  if (rawText.trim().length === 0) {
    return {
      autoClose: [],
      digests: [],
      upsertTasks: [],
      pushInbox: [],
      queueAnalyze: [],
      completeTaskIds: [],
      snoozeTasks: [],
    };
  }
  const jsonText = extractJsonObjectText(rawText);
  if (jsonText === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const topSummary =
    typeof parsed.summary === "string" && parsed.summary.trim().length > 0
      ? parsed.summary.trim()
      : undefined;
  const topReason =
    typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : undefined;

  const autoClose: Array<TriageAutoCloseAction> = [];
  if (Array.isArray(parsed.autoClose)) {
    for (const entry of parsed.autoClose) {
      if (!isRecord(entry)) continue;
      if (typeof entry.inboxItemId !== "number" || !Number.isInteger(entry.inboxItemId)) continue;
      const action: InboxCloseAction = entry.action === "mute" ? "mute" : "done";
      const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
      autoClose.push({ inboxItemId: entry.inboxItemId, action, reason });
    }
  }

  const digests: Array<TriageDigestAction> = [];
  if (Array.isArray(parsed.digests)) {
    for (const entry of parsed.digests) {
      if (!isRecord(entry)) continue;
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (title.length === 0) continue;
      const closeInboxItemIds = Array.isArray(entry.closeInboxItemIds)
        ? entry.closeInboxItemIds.filter(
            (id): id is number => typeof id === "number" && Number.isInteger(id),
          )
        : [];
      const tone: InboxTone | undefined =
        entry.tone === "neutral" ||
        entry.tone === "info" ||
        entry.tone === "warning" ||
        entry.tone === "danger"
          ? entry.tone
          : undefined;
      const priority: "low" | "normal" | undefined =
        entry.priority === "low" || entry.priority === "normal" ? entry.priority : undefined;
      const surfaces = parseSurfaces(entry.surfaces);
      const reason =
        typeof entry.reason === "string" && entry.reason.trim().length > 0
          ? entry.reason.trim()
          : undefined;
      digests.push({
        title,
        ...(typeof entry.summary === "string" && entry.summary.trim().length > 0
          ? { summary: entry.summary.trim() }
          : {}),
        ...(typeof entry.markdown === "string" && entry.markdown.trim().length > 0
          ? { markdown: entry.markdown.trim() }
          : {}),
        closeInboxItemIds,
        ...(surfaces ? { surfaces } : {}),
        ...(tone ? { tone } : {}),
        ...(priority ? { priority } : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }

  const upsertTasks: Array<TriageUpsertTaskAction> = [];
  if (Array.isArray(parsed.upsertTasks)) {
    for (const entry of parsed.upsertTasks) {
      if (!isRecord(entry)) continue;
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (title.length === 0) continue;
      const keywords = Array.isArray(entry.keywords)
        ? entry.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        : undefined;
      const triggerMode: PersonalTaskTriggerMode | undefined =
        entry.triggerMode === "auto" || entry.triggerMode === "on_chat"
          ? entry.triggerMode
          : undefined;
      const actionKind: PersonalTaskActionKind | undefined =
        entry.actionKind === "remind" || entry.actionKind === "analyze"
          ? entry.actionKind
          : undefined;
      const priority: WorkingPriority | undefined =
        entry.priority === "high" || entry.priority === "medium" || entry.priority === "low"
          ? entry.priority
          : undefined;
      const remindAt = parseIsoOrNull(entry.remindAt);
      const nextRunAt = parseIsoOrNull(entry.nextRunAt);
      const cooldownMinutes =
        typeof entry.cooldownMinutes === "number" &&
        Number.isInteger(entry.cooldownMinutes) &&
        entry.cooldownMinutes >= 0
          ? entry.cooldownMinutes
          : undefined;
      const reason =
        typeof entry.reason === "string" && entry.reason.trim().length > 0
          ? entry.reason.trim()
          : undefined;
      upsertTasks.push({
        ...(typeof entry.id === "string" && entry.id.trim().length > 0
          ? { id: entry.id.trim() }
          : {}),
        ...(typeof entry.sourceRef === "string" && entry.sourceRef.trim().length > 0
          ? { sourceRef: entry.sourceRef.trim() }
          : {}),
        title,
        ...(typeof entry.detail === "string" ? { detail: entry.detail.trim() } : {}),
        ...(typeof entry.scope === "string" && entry.scope.trim().length > 0
          ? { scope: entry.scope.trim() }
          : {}),
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
        ...(triggerMode ? { triggerMode } : {}),
        ...(actionKind ? { actionKind } : {}),
        ...(priority ? { priority } : {}),
        ...(remindAt !== undefined ? { remindAt } : {}),
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }

  const pushInbox: Array<TriagePushInboxAction> = [];
  if (Array.isArray(parsed.pushInbox)) {
    for (const entry of parsed.pushInbox) {
      if (!isRecord(entry)) continue;
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (title.length === 0) continue;
      const kind: "reminder" | "brief" | "drift_nudge" =
        entry.kind === "drift_nudge" || entry.kind === "brief" ? entry.kind : "reminder";
      const lane: InboxLane | undefined =
        entry.lane === "action" || entry.lane === "fyi" ? entry.lane : undefined;
      const priority: InboxPriority | undefined =
        entry.priority === "high" || entry.priority === "normal" || entry.priority === "low"
          ? entry.priority
          : undefined;
      const tone: InboxTone | undefined =
        entry.tone === "neutral" ||
        entry.tone === "info" ||
        entry.tone === "warning" ||
        entry.tone === "danger"
          ? entry.tone
          : undefined;
      const surfaces = parseSurfaces(entry.surfaces);
      const reason =
        typeof entry.reason === "string" && entry.reason.trim().length > 0
          ? entry.reason.trim()
          : undefined;
      pushInbox.push({
        ...(typeof entry.taskId === "string" && entry.taskId.trim().length > 0
          ? { taskId: entry.taskId.trim() }
          : {}),
        ...(typeof entry.externalId === "string" && entry.externalId.trim().length > 0
          ? { externalId: entry.externalId.trim() }
          : {}),
        kind,
        title,
        ...(typeof entry.summary === "string" && entry.summary.trim().length > 0
          ? { summary: entry.summary.trim() }
          : {}),
        ...(typeof entry.markdown === "string" && entry.markdown.trim().length > 0
          ? { markdown: entry.markdown.trim() }
          : {}),
        ...(lane ? { lane } : {}),
        ...(priority ? { priority } : {}),
        ...(tone ? { tone } : {}),
        ...(surfaces ? { surfaces } : {}),
        ...(typeof entry.targetPrimaryThread === "boolean"
          ? { targetPrimaryThread: entry.targetPrimaryThread }
          : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }

  const queueAnalyze: Array<TriageQueueAnalyzeAction> = [];
  if (Array.isArray(parsed.queueAnalyze)) {
    for (const entry of parsed.queueAnalyze) {
      if (!isRecord(entry)) continue;
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (title.length === 0) continue;
      const keywords = Array.isArray(entry.keywords)
        ? entry.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        : undefined;
      const priority: WorkingPriority | undefined =
        entry.priority === "high" || entry.priority === "medium" || entry.priority === "low"
          ? entry.priority
          : undefined;
      const reason =
        typeof entry.reason === "string" && entry.reason.trim().length > 0
          ? entry.reason.trim()
          : undefined;
      queueAnalyze.push({
        ...(typeof entry.taskId === "string" && entry.taskId.trim().length > 0
          ? { taskId: entry.taskId.trim() }
          : {}),
        ...(typeof entry.sourceRef === "string" && entry.sourceRef.trim().length > 0
          ? { sourceRef: entry.sourceRef.trim() }
          : {}),
        title,
        ...(typeof entry.detail === "string" ? { detail: entry.detail.trim() } : {}),
        ...(typeof entry.scope === "string" && entry.scope.trim().length > 0
          ? { scope: entry.scope.trim() }
          : {}),
        ...(keywords && keywords.length > 0 ? { keywords } : {}),
        ...(typeof entry.inboxItemId === "number" && Number.isInteger(entry.inboxItemId)
          ? { inboxItemId: entry.inboxItemId }
          : {}),
        ...(priority ? { priority } : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }

  const completeTaskIds: Array<string> = [];
  if (Array.isArray(parsed.completeTaskIds)) {
    for (const entry of parsed.completeTaskIds) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        completeTaskIds.push(entry.trim());
      }
    }
  }

  const snoozeTasks: Array<TriageSnoozeTaskAction> = [];
  if (Array.isArray(parsed.snoozeTasks)) {
    for (const entry of parsed.snoozeTasks) {
      if (!isRecord(entry)) continue;
      const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
      const nextRunAt = parseIsoOrNull(entry.nextRunAt);
      if (taskId.length > 0 && typeof nextRunAt === "string") {
        snoozeTasks.push({ taskId, nextRunAt });
      }
    }
  }

  return {
    ...(topSummary ? { summary: topSummary } : {}),
    ...(topReason ? { reason: topReason } : {}),
    autoClose,
    digests,
    upsertTasks,
    pushInbox,
    queueAnalyze,
    completeTaskIds,
    snoozeTasks,
  };
}

function buildHeartbeatTriagePrompt(input: {
  readonly autoTriageMode: HeartbeatAutoTriageMode;
  readonly guardrails: string;
  readonly profile: string;
  readonly activeFocus: ActiveFocusSnapshot;
  readonly lessonsIndex: string;
  readonly inboxDelta: ReadonlyArray<InboxItemView>;
  readonly dueTasks: ReadonlyArray<PersonalTask>;
  readonly reopenFeedback: ReadonlyArray<ReopenedAgentFeedback>;
  readonly triageCalibrations: ReadonlyArray<InboxTriageCalibrationEntry>;
  readonly driftCheckDue: boolean;
}): string {
  const sections: Array<string> = [];

  sections.push(
    `[红线 Guardrails]\n${trimCap(input.guardrails, MAX_GUARDRAILS_PROMPT_CHARS) || "(空)"}`,
  );
  sections.push(
    `[偏好与当前重心 Profile]\n${trimCap(input.profile, MAX_PROFILE_PROMPT_CHARS) || "(空)"}`,
  );
  sections.push(input.activeFocus.formattedBlock);

  if (input.lessonsIndex.trim().length > 0) {
    sections.push(`[经验索引 Lessons]\n${input.lessonsIndex.trim()}`);
  }

  if (input.inboxDelta.length > 0) {
    const lines = input.inboxDelta.slice(0, MAX_TRIAGE_INBOX_ITEMS).map((item) => {
      const summary = item.summary ? trimCap(item.summary, MAX_INBOX_ITEM_SNIPPET_CHARS) : "";
      const snippet =
        !summary && item.payload ? trimCap(item.payload, MAX_INBOX_ITEM_SNIPPET_CHARS) : "";
      const bodyPart = summary || snippet;
      return `- id=${item.id} | source=${item.source} | agentPolicy=${item.agentPolicy} | lane=${item.lane} | priority=${item.priority} | audience=${item.audience} | pinned=${item.pinned} | title=${trimCap(item.title, 120)}${bodyPart ? ` | snippet=${bodyPart}` : ""}`;
    });
    sections.push(
      `[待处理外部 Inbox 增量（共 ${input.inboxDelta.length} 条）]\n${lines.join("\n")}`,
    );
  } else {
    sections.push("[待处理外部 Inbox 增量]\n(无)");
  }

  if (input.dueTasks.length > 0) {
    const lines = input.dueTasks.map(
      (task) =>
        `- taskId=${task.id} | status=${task.status} | priority=${task.priority} | actionKind=${task.actionKind} | scope=${task.scope} | title=${trimCap(task.title, 120)}${task.runCount > 0 ? ` | runCount=${task.runCount}` : ""}${task.lastRunAt ? ` | lastRunAt=${task.lastRunAt}` : ""}${task.lastError ? ` | lastError=${trimCap(task.lastError, 120)}` : ""}${task.analysisThreadId ? ` | analysisThreadId=${task.analysisThreadId}` : ""}${task.detail ? ` | detail=${trimCap(task.detail, MAX_TASK_DETAIL_PROMPT_CHARS)}` : ""}`,
    );
    sections.push(`[到期内部任务（共 ${input.dueTasks.length} 条）]\n${lines.join("\n")}`);
  } else {
    sections.push("[到期内部任务]\n(无)");
  }

  const reopenFeedbackInboxIds = new Set(input.reopenFeedback.map((fb) => fb.item.id));
  if (input.reopenFeedback.length > 0) {
    const lines = input.reopenFeedback.map(
      (fb) =>
        `- id=${fb.item.id} | source=${fb.item.source} | lane=${fb.item.lane} | priority=${fb.item.priority} | audience=${fb.item.audience} | title=${trimCap(fb.item.title, 120)} (reopenedAt=${fb.reopenedAt})`,
    );
    sections.push(
      `[近期用户恢复（误关负反馈）]\n以下条目曾被 personal-agent 自动关闭，但被用户手动恢复；请引以为戒，勿再自动关闭同类通知：\n${lines.join("\n")}`,
    );
  }

  const dedupedTriageCalibrations = input.triageCalibrations.filter(
    (entry) => !reopenFeedbackInboxIds.has(entry.inboxItemId),
  );
  if (dedupedTriageCalibrations.length > 0) {
    const lines = dedupedTriageCalibrations.map((entry) => `- ${entry.note}`);
    sections.push(
      `[历史误关校准（用户曾重新打开以下被自动关闭的条目，后续同类请保守处理）]\n${lines.join("\n")}`,
    );
  }

  sections.push(`[后台心跳检查与提醒协议]
当前 autoTriageMode=${input.autoTriageMode}，driftCheckDue=${input.driftCheckDue ? "true" : "false"}。
你正在执行 Personal Agent 的后台 5 分钟轻量心跳检查（Capability A）。

## 严格输出协议（必须遵守）
1. **只能输出一个合法的 JSON 对象**：\`{"transcription": "<内部JSON字符串>"}\`（外层必须且仅有 \`transcription\` 这一个字符串字段）。不要输出 Markdown 代码块（如 \`\`\`json）、不要输出任何 JSON 以外的解释文字或闲聊 P.S.。
2. 若本次无需任何动作，可直接输出 \`{"transcription": "{}"}\` 或 \`{"transcription": ""}\`，也可在内部 JSON 中仅填写简短的 \`summary\` 和 \`reason\` 说明为何无需处理。
3. 当需要执行动作或说明判断依据时，\`transcription\` 字段的值必须是一个合法的 JSON 字符串（注意双引号转义 \`\\"\`），其解析后的结构如下（所有字段均可选，空数组可省略）：
{
  "summary": "1-2 句中文概括本次决策与执行了什么（可选，建议填写）",
  "reason": "1 句中文说明为什么做出该判断（可选，建议填写）",
  "autoClose": [{ "inboxItemId": 123, "action": "done"|"mute", "reason": "简短原因" }],
  "digests": [{ "title": "合并摘要标题", "summary": "一两句概括", "markdown": "要点列表", "closeInboxItemIds": [1, 2], "surfaces": ["inbox"], "tone": "info", "priority": "low"|"normal", "reason"?: "合并原因" }],
  "upsertTasks": [{ "id"?: "已有taskId", "sourceRef"?: "唯一来源键", "title": "...", "detail": "...", "scope": "global或项目slug", "keywords": ["..."], "triggerMode": "auto"|"on_chat", "actionKind": "remind"|"analyze", "priority": "high"|"medium"|"low", "remindAt"?: "ISO", "nextRunAt"?: "ISO", "cooldownMinutes"?: 60, "reason"?: "建项/更新原因" }],
  "pushInbox": [{ "taskId"?: "...", "externalId"?: "...", "kind": "reminder"|"brief"|"drift_nudge", "title": "...", "summary": "...", "markdown"?: "...", "lane": "action"|"fyi", "priority": "high"|"normal"|"low", "tone": "neutral"|"info"|"warning"|"danger", "surfaces": ["inbox","threadPanel"]|["inbox","threadBanner"]|["inbox"], "targetPrimaryThread"?: true, "reason"?: "推送提醒原因" }],
  "queueAnalyze": [{ "taskId"?: "...", "sourceRef"?: "...", "title": "...", "detail": "...", "scope": "...", "keywords": ["..."], "inboxItemId"?: 123, "priority"?: "high"|"medium"|"low", "reason"?: "派发后台分析原因" }],
  "completeTaskIds": ["..."],
  "snoozeTasks": [{ "taskId"?: "...", "nextRunAt": "ISO" }]
}

安全与处理规则：
1. 按 agentPolicy 区分条目处理权限：
   - agentPolicy="observe"：仅作为只读上下文参考（可据此辅助判断、通过 upsertTasks 更新追踪项或在确有必要时 queueAnalyze），绝对不要放入 autoClose，也不要合并/吸收到 digests（服务端会直接拦截）。
   - agentPolicy="auto"：可自动关闭或合并同类通知，但仍绝对不要 autoClose 或在 digests 中关闭满足任一保护条件的条目：priority="high"、pinned=true、或 lane="action" 且 audience="me"（服务端也会直接拦截）。
2. 仅对 agentPolicy="auto" 且属于噪音/纯 FYI/低优先级/非本人直接待办的条目考虑 autoClose 或 digests 合并；当 autoTriageMode="off" 时不要输出 autoClose 和 digests。
3. 需要读代码/查只读 MCP 才能搞清楚的重要事项，通过 queueAnalyze 派发后台只读分析（Capability B），控制克制、避免滥发；对已存在 lastError / analysisThreadId 或近期刚运行过的任务，除非出现实质性新信息，不要反复通过 queueAnalyze 重排，优先延后（snoozeTasks）或改为提醒（pushInbox）。
4. 友好跑偏/时机提醒（pushInbox 中 kind="drift_nudge"）：
   - 仅当当前实时活跃会话明显偏离 Profile 的「## 当前重心」、与 Profile/Guardrails 明确延后或禁做事项冲突、或明显处于不合适的时间窗口时才触发。
   - 语气必须友好克制，1-2 句给出具体依据与温柔建议，绝不说教、不频繁打扰。
   - 默认 surfaces 为 ["inbox", "threadPanel"]（温和侧栏提示）；仅在真正临近硬截止时间的场景才使用 ["inbox", "threadBanner"]。
5. 所有写给用户的 title、summary、markdown 和 reason 都用大白话直接说清：不用“收口”“分诊”“降噪”“闭环”“兜底”这类黑话，不自造压缩词，也不生硬直译英文术语。
6. 请严格返回外层 JSON 对象 \`{"transcription": "..."}\`。`);

  return sections.join("\n\n");
}

function buildBackgroundAnalysisPrompt(input: {
  readonly task: PersonalTask;
  readonly reason?: string | undefined;
  readonly activeFocus: ActiveFocusSnapshot;
}): string {
  const keywordsLine = input.task.keywords.length > 0 ? input.task.keywords.join(", ") : "(无)";
  return `你正在作为 Personal Agent 的后台只读调研分析工作线程（Capability B）运行。

【严格只读约束（必须遵守）】
- 严禁修改、创建或删除任何文件（不要调用写文件/编辑工具）。
- 严禁执行任何有副作用的 shell 命令（禁止写磁盘、git commit/push/checkout/reset、发 PR、修改外部系统）。
- 严禁调用任何写入型 MCP 工具；仅可使用只读代码检索/文件读取/git 只读命令（git status/log/diff/show）以及只读 MCP 查询工具（如 Jira/Confluence/Datadog/GitHub 只读查询）。

【分析任务】
- Task ID: ${input.task.id}
- 标题: ${input.task.title}
- Scope: ${input.task.scope}
- 优先级: ${input.task.priority}
- 关键词: ${keywordsLine}
${input.reason ? `- 触发原因: ${input.reason}\n` : ""}- 详情:
${input.task.detail || "(无补充详情)"}

${input.activeFocus.formattedBlock}

【输出格式要求】
请用大白话直接说清结论和依据（不用黑话、套话、自造压缩词和生硬直译词，技术词与业务词留英文），输出结构清晰的 Markdown 报告，并在开头包含：
## 结论摘要
用 2-4 条简短要点概括核心结论与建议（总长尽量控制在 400 字以内，便于 Inbox 卡片和对话注入直接展示）。

后续再按需要列出：
## 关键证据
## 风险与待确认事项
## 建议下一步`;
}

function extractBriefFromAnalysisReport(
  report: string,
  maxChars = MAX_PREPARED_BRIEF_CHARS,
): string {
  const sanitized = sanitizePersonalText(report).text.replace(/\r\n/g, "\n").trim();
  if (sanitized.length === 0) {
    return "";
  }
  const summaryHeading = /^##\s*(?:结论摘要|摘要|Summary|TL;DR)\s*$/im.exec(sanitized);
  let candidate = sanitized;
  if (summaryHeading && summaryHeading.index !== undefined) {
    const afterHeading = sanitized
      .slice(summaryHeading.index + summaryHeading[0].length)
      .trimStart();
    const nextHeading = /^##\s+/m.exec(afterHeading);
    const section = nextHeading
      ? afterHeading.slice(0, nextHeading.index).trim()
      : afterHeading.trim();
    if (section.length > 0) {
      candidate = section;
    }
  }
  const normalized = candidate.replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function findLatestAssistantText(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message &&
      message.role === "assistant" &&
      typeof message.text === "string" &&
      message.text.trim().length > 0
    ) {
      return message.text.trim();
    }
  }
  return null;
}

function maxTimestampIso(items: ReadonlyArray<InboxItemView>): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const item of items) {
    const candidate = item.updatedAt.trim();
    if (candidate.length === 0) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms)) {
      if (ms > bestMs) {
        bestMs = ms;
        bestIso = candidate;
      }
    } else if (bestIso === null || candidate > bestIso) {
      bestIso = candidate;
    }
  }
  return bestIso;
}

function formatModelUsed(selection: ModelSelection): string {
  return `${selection.instanceId}:${selection.model}`;
}

function projectMatchesScope(project: Project, targetSlug: string, path: Path.Path): boolean {
  const titleSlug = toProjectSlug(project.title);
  if (titleSlug === targetSlug) {
    return true;
  }
  const rootBase = path.basename(project.workspaceRoot);
  if (rootBase.length > 0 && toProjectSlug(rootBase) === targetSlug) {
    return true;
  }
  return toProjectSlug(project.id) === targetSlug;
}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function formatIsoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

const isPersonalHeartbeatError = Schema.is(PersonalHeartbeatError);

function heartbeatError(
  operation: string,
  detail: string,
): (cause: unknown) => PersonalHeartbeatError {
  return (cause) =>
    isPersonalHeartbeatError(cause)
      ? cause
      : new PersonalHeartbeatError({ operation, detail, cause });
}

function parseAutoTriageMode(raw: string | null): HeartbeatAutoTriageMode {
  if (raw === "suggest" || raw === "off" || raw === "auto") {
    return raw;
  }
  return "auto";
}

function parsePositiveIntInRange(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

interface HeartbeatHighlight {
  readonly action: string;
  readonly label: string;
  readonly reason?: string | undefined;
}

function compactActiveFocusThreads(activeFocus: ActiveFocusSnapshot) {
  return activeFocus.threads.slice(0, 5).map((thread) => ({
    title: trimCap(thread.title, 80),
    scope: thread.projectSlug,
  }));
}

function buildTriggerReasonText(input: {
  readonly inboxDeltaCount: number;
  readonly dueTasksCount: number;
  readonly reopenFeedbackCount: number;
  readonly driftCheckDue: boolean;
  readonly force: boolean;
}): string {
  const parts: Array<string> = [];
  if (input.inboxDeltaCount > 0) parts.push(`${input.inboxDeltaCount} 条外部 Inbox 新通知`);
  if (input.dueTasksCount > 0) parts.push(`${input.dueTasksCount} 条到期内部任务`);
  if (input.reopenFeedbackCount > 0) parts.push(`${input.reopenFeedbackCount} 条用户恢复负反馈`);
  if (input.driftCheckDue) parts.push("活跃重心变化触发跑偏检查");
  if (parts.length === 0) {
    return input.force ? "由手动触发心跳检查" : "定时心跳检查";
  }
  return `触发依据：${parts.join("、")}`;
}

function buildSynthesizedHeartbeatText(input: {
  readonly outcome: PersonalActivityOutcome;
  readonly inboxDeltaCount: number;
  readonly dueTasksCount: number;
  readonly reopenFeedbackCount: number;
  readonly syncedAgentTasks: number;
  readonly driftCheckDue: boolean;
  readonly force: boolean;
  readonly autoClosedCount: number;
  readonly blockedAutoCloseCount: number;
  readonly digestCount: number;
  readonly upsertedTasksCount: number;
  readonly completedTasksCount: number;
  readonly snoozedTasksCount: number;
  readonly pushedInboxCount: number;
  readonly driftNudgesPushed: number;
  readonly driftNudgesSuppressed: number;
  readonly analyzedTasksCount: number;
  readonly offModeSkippedCount: number;
  readonly analyzeSuppressedCount: number;
  readonly highlights: ReadonlyArray<HeartbeatHighlight>;
}): { readonly title: string; readonly summary: string; readonly reason: string } {
  const triggerReason = buildTriggerReasonText(input);
  const doneParts: Array<string> = [];
  if (input.autoClosedCount > 0) doneParts.push(`自动关闭 ${input.autoClosedCount} 条通知`);
  if (input.digestCount > 0) doneParts.push(`合并 ${input.digestCount} 条摘要`);
  if (input.pushedInboxCount > 0) doneParts.push(`推送 ${input.pushedInboxCount} 条 Inbox 提醒`);
  if (input.upsertedTasksCount > 0) doneParts.push(`更新 ${input.upsertedTasksCount} 条任务`);
  if (input.completedTasksCount > 0) doneParts.push(`完成 ${input.completedTasksCount} 条任务`);
  if (input.snoozedTasksCount > 0) doneParts.push(`延后 ${input.snoozedTasksCount} 条任务`);
  if (input.analyzedTasksCount > 0) doneParts.push(`完成 ${input.analyzedTasksCount} 项后台分析`);
  if (input.syncedAgentTasks > 0) doneParts.push(`同步 ${input.syncedAgentTasks} 条任务状态`);
  if (input.reopenFeedbackCount > 0) {
    doneParts.push(`记录 ${input.reopenFeedbackCount} 条误关校准`);
  }

  const suppressedParts: Array<string> = [];
  if (input.blockedAutoCloseCount > 0) {
    suppressedParts.push(`${input.blockedAutoCloseCount} 条自动关闭被保护规则拦截`);
  }
  if (input.driftNudgesSuppressed > 0) {
    suppressedParts.push(`${input.driftNudgesSuppressed} 条跑偏提醒因冷却或暂停规则未发送`);
  }
  if (input.offModeSkippedCount > 0) {
    suppressedParts.push(`${input.offModeSkippedCount} 条自动处理动作因当前处于 off 模式未执行`);
  }
  if (input.analyzeSuppressedCount > 0) {
    suppressedParts.push(`${input.analyzeSuppressedCount} 项后台分析因预算或冷却未执行`);
  }

  if (input.outcome === "acted") {
    const headline = doneParts.slice(0, 2).join("，");
    const summaryParts = [`本次心跳已完成：${doneParts.join("、")}。`];
    if (suppressedParts.length > 0) {
      summaryParts.push(`另有${suppressedParts.join("，")}。`);
    }
    const highlightReasons = input.highlights
      .map((highlight) => highlight.reason)
      .filter((reason): reason is string => typeof reason === "string" && reason.length > 0)
      .slice(0, 2);
    return {
      title: `心跳检查：${headline || "已执行自动处理"}`,
      summary: summaryParts.join(""),
      reason:
        highlightReasons.length > 0
          ? `${triggerReason}；${highlightReasons.join("；")}`
          : triggerReason,
    };
  }

  if (input.outcome === "suppressed") {
    return {
      title: "心跳检查：动作被保护规则拦截",
      summary: `本次心跳生成了待执行动作，但均未对外生效：${suppressedParts.join("，")}。`,
      reason: `${triggerReason}；保护规则、冷却窗口或当前模式阻止了执行`,
    };
  }

  return {
    title: "心跳检查：评估后无需动作",
    summary: "已结合当前记忆与活跃重心评估本轮输入，暂无需关闭通知、推送提醒或派发后台分析。",
    reason: `${triggerReason}；无满足动作阈值的事项`,
  };
}

const make = Effect.fn("PersonalHeartbeatService.make")(function* (
  options: PersonalHeartbeatServiceOptions = {},
) {
  const memory = yield* PersonalMemoryService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pluginService = yield* Effect.serviceOption(PluginService.PluginService);

  const inboxBridge: PersonalInboxBridge =
    options.inboxBridge ??
    createPersonalInboxBridge({
      pluginService,
      ...(options.inboxFetch ? { fetch: options.inboxFetch } : {}),
    });

  yield* memory.registerInboxBridge(inboxBridge);
  yield* Effect.addFinalizer(() => memory.unregisterInboxBridge(inboxBridge));

  const currentNowMs = Effect.fn("PersonalHeartbeatService.currentNowMs")(function* () {
    return options.now !== undefined ? options.now() : yield* Clock.currentTimeMillis;
  });
  const defaultIntervalMs = options.defaultIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const driftCheckMinIntervalMs =
    options.driftCheckMinIntervalMs ?? DEFAULT_DRIFT_CHECK_MIN_INTERVAL_MS;
  const driftNudgeCooldownMs = options.driftNudgeCooldownMs ?? DEFAULT_DRIFT_NUDGE_COOLDOWN_MS;
  const defaultAnalysisTimeoutMs = options.analysisTimeoutMs ?? DEFAULT_ANALYSIS_TIMEOUT_MS;

  const tickLock = yield* Semaphore.make(1);
  const analyzeLock = yield* Semaphore.make(1);

  const getConfig = Effect.fn("PersonalHeartbeatService.getConfig")(function* (): Effect.fn.Return<
    HeartbeatConfig,
    PersonalHeartbeatError
  > {
    const [rawMode, rawInterval, rawDailyLimit, rawAnalysisTimeout, feedbackEnabled] =
      yield* Effect.all([
        memory.getKv(KV_CONFIG_AUTO_TRIAGE_MODE),
        memory.getKv(KV_CONFIG_INTERVAL_MS),
        memory.getKv(KV_CONFIG_DAILY_ANALYZE_LIMIT),
        memory.getKv(KV_CONFIG_ANALYSIS_TIMEOUT_MS),
        memory.isFeedbackEnabled(),
      ]).pipe(Effect.mapError(heartbeatError("getConfig", "Failed to read heartbeat config.")));

    return {
      autoTriageMode: parseAutoTriageMode(rawMode),
      intervalMs: parsePositiveIntInRange(
        rawInterval,
        defaultIntervalMs,
        MIN_HEARTBEAT_INTERVAL_MS,
        MAX_HEARTBEAT_INTERVAL_MS,
      ),
      dailyAnalyzeLimit: parsePositiveIntInRange(
        rawDailyLimit,
        DEFAULT_DAILY_ANALYZE_LIMIT,
        0,
        MAX_DAILY_ANALYZE_LIMIT,
      ),
      analysisTimeoutMs: parsePositiveIntInRange(
        rawAnalysisTimeout,
        defaultAnalysisTimeoutMs,
        MIN_ANALYSIS_TIMEOUT_MS,
        MAX_ANALYSIS_TIMEOUT_MS,
      ),
      feedbackEnabled,
    };
  });

  const updateConfig = Effect.fn("PersonalHeartbeatService.updateConfig")(function* (
    patch: HeartbeatConfigPatch,
  ): Effect.fn.Return<HeartbeatConfig, PersonalHeartbeatError> {
    if (patch.autoTriageMode !== undefined) {
      if (
        patch.autoTriageMode !== "auto" &&
        patch.autoTriageMode !== "suggest" &&
        patch.autoTriageMode !== "off"
      ) {
        return yield* new PersonalHeartbeatError({
          operation: "updateConfig",
          detail: `Invalid autoTriageMode: ${String(patch.autoTriageMode)}`,
        });
      }
      yield* memory
        .setKv(KV_CONFIG_AUTO_TRIAGE_MODE, patch.autoTriageMode)
        .pipe(Effect.mapError(heartbeatError("updateConfig", "Failed to save autoTriageMode.")));
    }
    if (patch.intervalMs !== undefined) {
      if (
        !Number.isInteger(patch.intervalMs) ||
        patch.intervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
        patch.intervalMs > MAX_HEARTBEAT_INTERVAL_MS
      ) {
        return yield* new PersonalHeartbeatError({
          operation: "updateConfig",
          detail: `intervalMs must be an integer between ${MIN_HEARTBEAT_INTERVAL_MS} and ${MAX_HEARTBEAT_INTERVAL_MS}.`,
        });
      }
      yield* memory
        .setKv(KV_CONFIG_INTERVAL_MS, String(patch.intervalMs))
        .pipe(Effect.mapError(heartbeatError("updateConfig", "Failed to save intervalMs.")));
    }
    if (patch.dailyAnalyzeLimit !== undefined) {
      if (
        !Number.isInteger(patch.dailyAnalyzeLimit) ||
        patch.dailyAnalyzeLimit < 0 ||
        patch.dailyAnalyzeLimit > MAX_DAILY_ANALYZE_LIMIT
      ) {
        return yield* new PersonalHeartbeatError({
          operation: "updateConfig",
          detail: `dailyAnalyzeLimit must be an integer between 0 and ${MAX_DAILY_ANALYZE_LIMIT}.`,
        });
      }
      yield* memory
        .setKv(KV_CONFIG_DAILY_ANALYZE_LIMIT, String(patch.dailyAnalyzeLimit))
        .pipe(Effect.mapError(heartbeatError("updateConfig", "Failed to save dailyAnalyzeLimit.")));
    }
    if (patch.analysisTimeoutMs !== undefined) {
      if (
        !Number.isInteger(patch.analysisTimeoutMs) ||
        patch.analysisTimeoutMs < MIN_ANALYSIS_TIMEOUT_MS ||
        patch.analysisTimeoutMs > MAX_ANALYSIS_TIMEOUT_MS
      ) {
        return yield* new PersonalHeartbeatError({
          operation: "updateConfig",
          detail: `analysisTimeoutMs must be an integer between ${MIN_ANALYSIS_TIMEOUT_MS} and ${MAX_ANALYSIS_TIMEOUT_MS}.`,
        });
      }
      yield* memory
        .setKv(KV_CONFIG_ANALYSIS_TIMEOUT_MS, String(patch.analysisTimeoutMs))
        .pipe(Effect.mapError(heartbeatError("updateConfig", "Failed to save analysisTimeoutMs.")));
    }
    if (patch.feedbackEnabled !== undefined) {
      if (typeof patch.feedbackEnabled !== "boolean") {
        return yield* new PersonalHeartbeatError({
          operation: "updateConfig",
          detail: "feedbackEnabled must be a boolean.",
        });
      }
      yield* memory
        .setFeedbackEnabled(patch.feedbackEnabled)
        .pipe(Effect.mapError(heartbeatError("updateConfig", "Failed to save feedbackEnabled.")));
    }
    return yield* getConfig();
  });

  const resolveTriageModelSelection = Effect.fn(
    "PersonalHeartbeatService.resolveTriageModelSelection",
  )(function* (state: PersonalState) {
    if (state.reflectionModelSelection != null) {
      return state.reflectionModelSelection;
    }
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        heartbeatError(
          "resolveTriageModelSelection",
          "Could not read ServerSettings for heartbeat triage.",
        ),
      ),
    );
    return settings.textGenerationModelSelection ?? settings.defaultModelSelection;
  });

  const resolveAnalysisModelSelection = Effect.fn(
    "PersonalHeartbeatService.resolveAnalysisModelSelection",
  )(function* (state: PersonalState) {
    if (state.reflectionModelSelection != null) {
      return state.reflectionModelSelection;
    }
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        heartbeatError(
          "resolveAnalysisModelSelection",
          "Could not read ServerSettings for background analysis.",
        ),
      ),
    );
    return settings.defaultModelSelection ?? settings.textGenerationModelSelection;
  });

  const invokeTriageModel = Effect.fn("PersonalHeartbeatService.invokeTriageModel")(function* (
    prompt: string,
    modelSelection: ModelSelection,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-heartbeat-" });
        return yield* textGeneration.generateTranscriptionPostProcessing({
          cwd,
          prompt,
          modelSelection,
        });
      }),
    ).pipe(
      Effect.mapError(
        heartbeatError(
          "triage",
          `TextGeneration failed while running triage with ${formatModelUsed(modelSelection)}.`,
        ),
      ),
    );
  });

  const resolveTargetProject = Effect.fn("PersonalHeartbeatService.resolveTargetProject")(
    function* (taskScope: string, activeFocus: ActiveFocusSnapshot) {
      const snapshot = yield* projectService.snapshot.pipe(
        Effect.orElseSucceed(() => ({ projects: [] as ReadonlyArray<Project> })),
      );
      const activeProjects = snapshot.projects.filter((project) => project.deletedAt === null);
      const normalizedScope = normalizeMemoryScope(taskScope);

      if (normalizedScope !== GLOBAL_MEMORY_SCOPE) {
        const scopeSlug = toProjectSlug(normalizedScope);
        const matched = activeProjects.find((project) =>
          projectMatchesScope(project, scopeSlug, path),
        );
        if (matched !== undefined) {
          return matched;
        }
      }

      if (activeFocus.primaryTarget !== null) {
        const fromSnapshot = activeProjects.find(
          (project) => project.id === activeFocus.primaryTarget?.projectId,
        );
        if (fromSnapshot !== undefined) {
          return fromSnapshot;
        }
        const byId = yield* projectService
          .getById(activeFocus.primaryTarget.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(byId) && byId.value.deletedAt === null) {
          return byId.value;
        }
      }

      return activeProjects[0] ?? null;
    },
  );

  const executeTaskAnalysisInternal = Effect.fn(
    "PersonalHeartbeatService.executeTaskAnalysisInternal",
  )(function* (input: {
    readonly taskId: string;
    readonly reason?: string | undefined;
    readonly callerThreadId?: string | undefined;
    readonly force?: boolean | undefined;
    readonly activeFocus?: ActiveFocusSnapshot | undefined;
    readonly recordStandaloneRun: boolean;
    readonly additionalAnalyzedCountInTick?: number | undefined;
  }): Effect.fn.Return<
    {
      readonly result: PersonalTaskTriggerResult;
      readonly analyzed: boolean;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly pushedInbox: boolean;
      readonly modelUsed: string | null;
    },
    PersonalHeartbeatError
  > {
    const startedMs = yield* currentNowMs();
    const nowIso = formatIsoFromMs(startedMs);

    const task = yield* memory
      .getTask(input.taskId)
      .pipe(Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to load task.")));
    if (task === null) {
      return {
        result: {
          taskId: input.taskId,
          triggered: false,
          status: "pending",
          analysisThreadId: null,
          message: `Task "${input.taskId}" not found.`,
        },
        analyzed: false,
        inputTokens: 0,
        outputTokens: 0,
        pushedInbox: false,
        modelUsed: null,
      };
    }

    if (task.status === "running") {
      return {
        result: {
          taskId: task.id,
          triggered: false,
          status: task.status,
          analysisThreadId: task.analysisThreadId,
          message: "Task analysis is already running.",
        },
        analyzed: false,
        inputTokens: 0,
        outputTokens: 0,
        pushedInbox: false,
        modelUsed: null,
      };
    }

    if (!input.force) {
      if (task.status === "ready" || task.status === "done" || task.status === "dismissed") {
        return {
          result: {
            taskId: task.id,
            triggered: false,
            status: task.status,
            analysisThreadId: task.analysisThreadId,
            message: `Task is already ${task.status}; skipping automatic re-analysis.`,
          },
          analyzed: false,
          inputTokens: 0,
          outputTokens: 0,
          pushedInbox: false,
          modelUsed: null,
        };
      }
      if (task.triggerMode === "on_chat" && task.lastError !== null && task.runCount > 0) {
        return {
          result: {
            taskId: task.id,
            triggered: false,
            status: task.status,
            analysisThreadId: task.analysisThreadId,
            message:
              "Automatic analysis is paused after previous failure; trigger manually to retry.",
          },
          analyzed: false,
          inputTokens: 0,
          outputTokens: 0,
          pushedInbox: false,
          modelUsed: null,
        };
      }
    }

    if (!input.force && task.lastRunAt !== null && task.cooldownMinutes > 0) {
      const lastRunMs = Date.parse(task.lastRunAt);
      const cooldownMs = task.cooldownMinutes * 60_000;
      if (Number.isFinite(lastRunMs) && startedMs - lastRunMs < cooldownMs) {
        return {
          result: {
            taskId: task.id,
            triggered: false,
            status: task.status,
            analysisThreadId: task.analysisThreadId,
            message: `Task is within ${task.cooldownMinutes}m cooldown window.`,
          },
          analyzed: false,
          inputTokens: 0,
          outputTokens: 0,
          pushedInbox: false,
          modelUsed: null,
        };
      }
    }

    const config = yield* getConfig();
    const stats = yield* memory
      .getHeartbeatStats(nowIso, 1)
      .pipe(
        Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to read heartbeat stats.")),
      );
    const usedToday =
      stats.last24h.analyzedRuns +
      stats.last24h.failedAnalyzeRuns +
      (input.additionalAnalyzedCountInTick ?? 0);
    if (usedToday >= config.dailyAnalyzeLimit) {
      return {
        result: {
          taskId: task.id,
          triggered: false,
          status: task.status,
          analysisThreadId: task.analysisThreadId,
          message: `Daily analysis budget reached (${usedToday}/${config.dailyAnalyzeLimit}).`,
        },
        analyzed: false,
        inputTokens: 0,
        outputTokens: 0,
        pushedInbox: false,
        modelUsed: null,
      };
    }

    const state = yield* memory
      .readState()
      .pipe(
        Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to read personal state.")),
      );
    const activeFocus =
      input.activeFocus ??
      (yield* collectActiveFocus({
        threadManagement,
        projectService,
        optOutThreadIds: state.optOutThreadIds,
        nowMs: startedMs,
      }));

    const project = yield* resolveTargetProject(task.scope, activeFocus);
    if (project === null) {
      const errMsg = "No active project available to run background read-only analysis.";
      yield* memory.updateTask(task.id, { lastError: errMsg }).pipe(Effect.ignore);
      return {
        result: {
          taskId: task.id,
          triggered: false,
          status: task.status,
          analysisThreadId: task.analysisThreadId,
          message: errMsg,
        },
        analyzed: false,
        inputTokens: 0,
        outputTokens: 0,
        pushedInbox: false,
        modelUsed: null,
      };
    }

    const modelSelection = yield* resolveAnalysisModelSelection(state);
    const modelUsed = formatModelUsed(modelSelection);
    const analysisPrompt = buildBackgroundAnalysisPrompt({
      task,
      reason: input.reason,
      activeFocus,
    });
    const inputTokens = estimateTokens(analysisPrompt);

    yield* memory
      .updateTask(task.id, { status: "running", lastError: null })
      .pipe(Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to mark task running.")));

    const threadId = ThreadId.make(yield* randomUuidV4);
    const launchUuid = yield* randomUuidV4;
    const msgUuid = yield* randomUuidV4;
    const commandId = CommandId.make(`personal-heartbeat:launch:${launchUuid}`);
    const messageId = MessageId.make(`personal-heartbeat:msg:${msgUuid}`);

    type TimeoutCleanupOutcome =
      | "interrupt_requested"
      | "already_terminal"
      | "no_active_run"
      | "force_stopped"
      | "failed";

    const formatTimeoutSummary = (cleanupOutcome: TimeoutCleanupOutcome | undefined): string => {
      const title = trimCap(task.title, 60);
      switch (cleanupOutcome) {
        case "interrupt_requested":
          return `后台分析任务「${title}」超过 ${config.analysisTimeoutMs}ms 未完成，已发送中断请求并保留分析线程供排查。`;
        case "already_terminal":
          return `后台分析任务「${title}」超过 ${config.analysisTimeoutMs}ms 未完成，等待结束时该运行已终止，已保留分析线程供排查。`;
        case "no_active_run":
          return `后台分析任务「${title}」超过 ${config.analysisTimeoutMs}ms 未完成，等待结束时未发现活跃运行，已保留分析线程供排查。`;
        case "force_stopped":
          return `后台分析任务「${title}」超过 ${config.analysisTimeoutMs}ms 未完成，中断请求失败，已尝试强制停止并保留分析线程供排查。`;
        case "failed":
        default:
          return `后台分析任务「${title}」超过 ${config.analysisTimeoutMs}ms 未完成，中断失败，请手动查看分析线程。`;
      }
    };

    const failAnalysis = Effect.fn("PersonalHeartbeatService.failAnalysis")(function* (
      errMsg: string,
      launchedThreadId: ThreadId | null,
      isTimeout = false,
      cleanupOutcome?: TimeoutCleanupOutcome,
    ) {
      const finishedMs = yield* currentNowMs();
      const finishedIso = formatIsoFromMs(finishedMs);
      const durationMs = Math.max(0, finishedMs - startedMs);
      const nextRunCount = task.runCount + 1;
      const shouldPauseAutoRetry =
        task.triggerMode === "auto" && (isTimeout || nextRunCount >= MAX_AUTO_ANALYZE_FAILURES);
      const nextRunAt = shouldPauseAutoRetry
        ? null
        : task.triggerMode === "auto"
          ? formatIsoFromMs(finishedMs + Math.max(1, task.cooldownMinutes || 60) * 60_000)
          : null;
      yield* memory
        .updateTask(task.id, {
          status: "pending",
          runCount: nextRunCount,
          ...(launchedThreadId !== null ? { analysisThreadId: launchedThreadId } : {}),
          ...(shouldPauseAutoRetry ? { triggerMode: "on_chat" as const } : {}),
          lastRunAt: finishedIso,
          lastError: errMsg,
          nextRunAt,
        })
        .pipe(Effect.ignore);
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: finishedIso,
          outcome: "error",
          triageActionsJson: encodeUnknownJson({
            analyzeAttempt: true,
            failedAnalyzeTaskId: task.id,
            timedOut: isTimeout,
          }),
          model: modelUsed,
          inputTokens,
          outputTokens: 0,
          tokensEstimated: true,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const refs: PersonalActivityRefs = {
        taskId: task.id,
        ...(launchedThreadId !== null ? { threadId: launchedThreadId } : {}),
        ...(runRecord !== null ? { heartbeatRunId: runRecord.id } : {}),
      };
      const baseSummary = isTimeout
        ? formatTimeoutSummary(cleanupOutcome)
        : `后台分析任务「${trimCap(task.title, 60)}」执行失败：${trimCap(errMsg, 160)}`;
      const pauseNote = "已暂停自动重试，可在追踪页手动重跑或调大超时时间。";
      const summary = shouldPauseAutoRetry
        ? /[。.!?！？]$/.test(baseSummary)
          ? `${baseSummary}${pauseNote}`
          : `${baseSummary}。${pauseNote}`
        : baseSummary;
      yield* memory
        .recordActivity({
          kind: "analyze",
          outcome: "error",
          title: `${isTimeout ? "后台分析超时" : "后台分析失败"}：${trimCap(task.title, 80)}`,
          summary,
          reason: input.reason?.trim() || "触发后台只读调研分析",
          scope: task.scope,
          contextJson: encodeUnknownJson({
            taskId: task.id,
            taskTitle: trimCap(task.title, 100),
            projectId: project.id,
            timedOut: isTimeout,
            analysisTimeoutMs: config.analysisTimeoutMs,
            attemptCount: nextRunCount,
            autoRetryPaused: shouldPauseAutoRetry,
            ...(cleanupOutcome !== undefined ? { cleanupOutcome } : {}),
          }),
          refsJson: encodeUnknownJson(refs),
          model: modelUsed,
          inputTokens,
          outputTokens: 0,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        result: {
          taskId: task.id,
          triggered: launchedThreadId !== null,
          status: "pending" as const,
          analysisThreadId: launchedThreadId,
          message: errMsg,
        },
        analyzed: false,
        inputTokens,
        outputTokens: 0,
        pushedInbox: false,
        modelUsed,
      };
    });

    const interruptOrphanAnalysisThread = Effect.fn(
      "PersonalHeartbeatService.interruptOrphanAnalysisThread",
    )(function* (
      targetThreadId: ThreadId,
      targetRunId: RunId | null,
      reason: string,
    ): Effect.fn.Return<TimeoutCleanupOutcome> {
      return yield* Effect.gen(function* (): Effect.fn.Return<TimeoutCleanupOutcome> {
        const interruptUuid = yield* randomUuidV4;
        if (typeof threadManagement.interruptThread === "function") {
          const interruptRes = yield* threadManagement
            .interruptThread({
              projectId: project.id,
              commandId: CommandId.make(`personal-heartbeat:interrupt:${interruptUuid}`),
              threadId: targetThreadId,
              ...(targetRunId !== null ? { runId: targetRunId } : {}),
              reason,
            })
            .pipe(Effect.result);
          if (interruptRes._tag === "Success") {
            const resultType = interruptRes.success?.type;
            if (resultType === "already_terminal") {
              return "already_terminal";
            }
            if (resultType === "no_active_run") {
              return "no_active_run";
            }
            return "interrupt_requested";
          }
          yield* Effect.logWarning(
            "Failed to interrupt orphan personal analysis thread; attempting forceStopThread.",
            {
              threadId: targetThreadId,
              ...(targetRunId !== null ? { runId: targetRunId } : {}),
              cause: interruptRes.failure,
            },
          );
        }
        if (typeof threadManagement.forceStopThread === "function") {
          const forceStopRes = yield* threadManagement
            .forceStopThread({ threadId: targetThreadId })
            .pipe(Effect.result);
          if (forceStopRes._tag === "Success") {
            return "force_stopped";
          }
          yield* Effect.logWarning("Failed to force-stop orphan personal analysis thread.", {
            threadId: targetThreadId,
            cause: forceStopRes.failure,
          });
          return "failed";
        }
        return "failed";
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "Unexpected error while interrupting orphan personal analysis thread.",
            {
              threadId: targetThreadId,
              cause: Cause.pretty(cause),
            },
          ).pipe(Effect.as<TimeoutCleanupOutcome>("failed")),
        ),
      );
    });

    const launchRes = yield* threadLaunch
      .launch({
        commandId,
        threadId,
        projectId: project.id,
        title: `[个人分析] ${trimCap(task.title, 60)}`,
        titleRenamed: true,
        modelSelection,
        runtimeMode: "auto",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId,
          text: analysisPrompt,
          attachments: [],
        },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.result);

    if (launchRes._tag === "Failure") {
      return yield* failAnalysis(
        `Failed to launch background analysis thread: ${launchRes.failure.message}`,
        null,
      );
    }

    const launchedThreadId = launchRes.success.threadId;
    const launchedRuns = launchRes.success.projection?.runs;
    const launchedRunId: RunId | null = launchedRuns?.[0]?.id ?? launchedRuns?.at(-1)?.id ?? null;

    const waitRes = yield* threadManagement
      .waitForThread({
        projectId: project.id,
        threadId: launchedThreadId,
        timeoutMs: config.analysisTimeoutMs,
      })
      .pipe(Effect.result);

    if (waitRes._tag === "Failure") {
      const cleanupOutcome = yield* interruptOrphanAnalysisThread(
        launchedThreadId,
        launchedRunId,
        `Personal Agent background analysis wait failed: ${waitRes.failure.message}`,
      );
      return yield* failAnalysis(
        `Failed while waiting for analysis thread: ${waitRes.failure.message}`,
        launchedThreadId,
        false,
        cleanupOutcome,
      );
    }
    if (waitRes.success.timedOut) {
      const cleanupOutcome = yield* interruptOrphanAnalysisThread(
        launchedThreadId,
        launchedRunId,
        `Personal Agent background analysis timed out after ${config.analysisTimeoutMs}ms`,
      );
      return yield* failAnalysis(
        `Background analysis timed out after ${config.analysisTimeoutMs}ms.`,
        launchedThreadId,
        true,
        cleanupOutcome,
      );
    }
    const terminalRun = waitRes.success.resultRun ?? waitRes.success.run;
    if (terminalRun !== null && terminalRun.status !== "completed") {
      return yield* failAnalysis(
        `Background analysis ended with run status "${terminalRun.status}".`,
        launchedThreadId,
      );
    }

    const recordsRes = yield* threadManagement
      .getThreadRecords(launchedThreadId, ["messages", "runs"])
      .pipe(Effect.result);
    if (recordsRes._tag === "Failure") {
      return yield* failAnalysis(
        `Failed to read analysis thread messages: ${recordsRes.failure.message}`,
        launchedThreadId,
      );
    }

    const assistantText = findLatestAssistantText(recordsRes.success.messages);
    if (assistantText === null) {
      return yield* failAnalysis(
        "Background analysis completed without an assistant response.",
        launchedThreadId,
      );
    }

    const outputTokens = estimateTokens(assistantText);
    const preparedBrief = extractBriefFromAnalysisReport(assistantText, MAX_PREPARED_BRIEF_CHARS);
    const detailPath = yield* memory
      .writeTaskBriefFile(task.id, assistantText)
      .pipe(
        Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to write task brief file.")),
      );

    const finishedMs = yield* currentNowMs();
    const finishedIso = formatIsoFromMs(finishedMs);
    const externalId = `personal-task:${task.id}`;
    const surfaces: ReadonlyArray<InboxSurface> =
      task.priority === "high" ? ["inbox", "threadBanner"] : ["inbox", "threadPanel"];
    const target = activeFocus.primaryTarget
      ? {
          projectId: activeFocus.primaryTarget.projectId,
          threadId: activeFocus.primaryTarget.threadId,
        }
      : undefined;

    const feedbackEnabled = (yield* memory.isEnabled()) && (yield* memory.isFeedbackEnabled());
    const briefActions: Array<InboxItemAction> = [
      {
        id: "open-analysis",
        label: "查看分析会话",
        kind: "focus_thread" as const,
        threadId: launchedThreadId,
      },
      ...(feedbackEnabled
        ? buildFeedbackActions({
            dimension: "analyze",
            targetType: "task",
            targetId: task.id,
            threadId: launchedThreadId,
            scope: task.scope,
            summary: task.title,
          })
        : []),
    ];

    const baseBriefItem = {
      externalId,
      kind: "brief" as const,
      title: `[分析完成] ${task.title}`,
      summary: preparedBrief,
      markdown: assistantText,
      lane: (task.priority === "high" ? "action" : "fyi") as InboxLane,
      priority: (task.priority === "high"
        ? "high"
        : task.priority === "low"
          ? "low"
          : "normal") as InboxPriority,
      tone: "info" as const,
      scope: task.scope,
      surfaces,
      ...(target ? { target } : {}),
      actions: briefActions,
    };

    let ingestRes = yield* inboxBridge.ingestItems([
      {
        ...baseBriefItem,
        attachments: [
          {
            name: "analysis.md",
            mime: "text/markdown",
            path: detailPath,
            kind: "file",
          },
        ],
      },
    ]);
    if (ingestRes.available && !ingestRes.ok) {
      // Fallback without local file attachment if the inbox plugin rejects the path policy (full markdown is already in payload).
      ingestRes = yield* inboxBridge.ingestItems([baseBriefItem]);
    }
    const pushedInbox = ingestRes.available && ingestRes.ok;

    yield* memory
      .updateTask(task.id, {
        status: "ready",
        preparedBrief,
        detailPath,
        analysisThreadId: launchedThreadId,
        runCount: task.runCount + 1,
        lastRunAt: finishedIso,
        lastError: null,
        ...(pushedInbox ? { deliveredInboxExternalId: externalId, reminded: true } : {}),
      })
      .pipe(
        Effect.mapError(heartbeatError("triggerTaskAnalysis", "Failed to persist task result.")),
      );

    // Quietly settle the background analysis thread so it doesn't clutter the active sidebar.
    const settleUuid = yield* randomUuidV4;
    yield* threadManagement
      .settleThread({
        threadId: launchedThreadId,
        commandId: CommandId.make(`personal-heartbeat:settle:${settleUuid}`),
        byOwnAgent: false,
      })
      .pipe(Effect.ignore);

    const durationMs = Math.max(0, finishedMs - startedMs);
    let standaloneRunId: number | undefined;
    if (input.recordStandaloneRun) {
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: finishedIso,
          outcome: "analyzed",
          tasksDue: 1,
          triageActionsJson: encodeUnknownJson({
            analyzedTaskId: task.id,
            pushedInboxCount: pushedInbox ? 1 : 0,
          }),
          model: modelUsed,
          inputTokens,
          outputTokens,
          tokensEstimated: true,
          durationMs,
        })
        .pipe(Effect.orElseSucceed(() => null));
      standaloneRunId = runRecord?.id;
    }

    const successRefs: PersonalActivityRefs = {
      taskId: task.id,
      threadId: launchedThreadId,
      detailPath,
      ...(standaloneRunId !== undefined ? { heartbeatRunId: standaloneRunId } : {}),
    };
    yield* memory
      .recordActivity({
        kind: "analyze",
        outcome: "acted",
        title: `后台分析完成：${trimCap(task.title, 80)}`,
        summary: preparedBrief || "后台只读分析已完成并生成报告。",
        reason: input.reason?.trim() || "触发后台只读调研分析",
        scope: task.scope,
        contextJson: encodeUnknownJson({
          taskId: task.id,
          taskTitle: trimCap(task.title, 100),
          projectId: project.id,
          pushedInbox,
          callerThreadId: input.callerThreadId ?? null,
        }),
        refsJson: encodeUnknownJson(successRefs),
        model: modelUsed,
        inputTokens,
        outputTokens,
        durationMs,
      })
      .pipe(Effect.ignore);

    return {
      result: {
        taskId: task.id,
        triggered: true,
        status: "ready",
        analysisThreadId: launchedThreadId,
        message: "Background read-only analysis completed.",
      },
      analyzed: true,
      inputTokens,
      outputTokens,
      pushedInbox,
      modelUsed,
    };
  });

  const triggerTaskAnalysis = Effect.fn("PersonalHeartbeatService.triggerTaskAnalysis")(
    function* (input: {
      readonly taskId: string;
      readonly reason?: string | undefined;
      readonly callerThreadId?: string | undefined;
      readonly force?: boolean | undefined;
    }): Effect.fn.Return<PersonalTaskTriggerResult, PersonalHeartbeatError> {
      const enabled = yield* memory.isEnabled();
      if (!enabled) {
        return {
          taskId: input.taskId,
          triggered: false,
          status: "pending",
          analysisThreadId: null,
          message: "Personal Agent is disabled.",
        };
      }
      return yield* analyzeLock.withPermit(
        executeTaskAnalysisInternal({
          taskId: input.taskId,
          reason: input.reason,
          callerThreadId: input.callerThreadId,
          force: input.force,
          recordStandaloneRun: true,
        }).pipe(Effect.map((out) => out.result)),
      );
    },
  );

  const runHeartbeatTick = Effect.fn("PersonalHeartbeatService.runHeartbeatTick")(function* (
    force: boolean,
  ): Effect.fn.Return<HeartbeatTickResult, PersonalHeartbeatError> {
    const startedMs = yield* currentNowMs();
    const nowIso = formatIsoFromMs(startedMs);

    const enabled = yield* memory.isEnabled();
    if (!enabled) {
      const endedMs = yield* currentNowMs();
      return {
        skipped: true,
        skipReason: "personal_agent_disabled",
        outcome: "skipped",
        inboxAvailable: false,
        inboxDeltaCount: 0,
        dueTasksCount: 0,
        reopenFeedbackCount: 0,
        syncedAgentTasks: 0,
        driftCheckDue: false,
        autoClosedCount: 0,
        blockedAutoCloseCount: 0,
        digestCount: 0,
        upsertedTasksCount: 0,
        completedTasksCount: 0,
        snoozedTasksCount: 0,
        pushedInboxCount: 0,
        driftNudgesPushed: 0,
        driftNudgesSuppressed: 0,
        analyzedTasksCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Math.max(0, endedMs - startedMs),
      };
    }

    const config = yield* getConfig();
    const snapshot = yield* memory
      .readSnapshotForReflection()
      .pipe(Effect.mapError(heartbeatError("readSnapshot", "Failed to read personal snapshot.")));
    const pauseRules = parseProactivePauseRules(snapshot.guardrails, nowIso);

    // Step 2: 0-token Inbox Sync & Reopen Negative Feedback Pass
    let syncedAgentTasks = 0;
    const agentItemsRes = yield* inboxBridge.fetchAgentItems();
    if (agentItemsRes.available) {
      for (const item of agentItemsRes.items) {
        if (item.status !== "closed" && item.status !== "snoozed") {
          continue;
        }
        const matchedTask = yield* memory
          .getTaskByDeliveredInboxExternalId(item.externalId)
          .pipe(Effect.orElseSucceed(() => null));
        if (matchedTask === null) {
          continue;
        }
        if (item.status === "closed") {
          const targetStatus = item.closeReason === "muted" ? "dismissed" : "done";
          if (matchedTask.status !== targetStatus) {
            yield* memory
              .updateTask(matchedTask.id, { status: targetStatus, reminded: true })
              .pipe(Effect.ignore);
            syncedAgentTasks += 1;
          }
        } else if (
          item.status === "snoozed" &&
          matchedTask.status !== "done" &&
          matchedTask.status !== "dismissed"
        ) {
          const snoozeTarget = item.snoozeUntil ?? matchedTask.nextRunAt;
          if (matchedTask.status !== "snoozed" || matchedTask.nextRunAt !== snoozeTarget) {
            yield* memory
              .updateTask(matchedTask.id, {
                status: "snoozed",
                ...(snoozeTarget !== null
                  ? { nextRunAt: snoozeTarget, remindAt: snoozeTarget }
                  : {}),
              })
              .pipe(Effect.ignore);
            syncedAgentTasks += 1;
          }
        }
      }
    }

    const inboxCursor = yield* memory.getKv(KV_INBOX_CURSOR).pipe(Effect.orElseSucceed(() => null));
    const deltaRes = yield* inboxBridge.fetchExternalOpenDelta(inboxCursor);
    const inboxAvailable = deltaRes.available || agentItemsRes.available;
    const inboxDelta = deltaRes.items.filter((item) => item.agentPolicy !== "ignore");

    const newReopenFeedback: Array<ReopenedAgentFeedback> = [];
    let triageCalibrations = parseInboxTriageCalibrations(
      yield* memory.getKv(KV_INBOX_TRIAGE_CALIBRATIONS).pipe(Effect.orElseSucceed(() => null)),
    );
    if (deltaRes.available) {
      const reopenRes = yield* inboxBridge.fetchRecentlyReopenedFeedback(inboxCursor, inboxDelta);
      let calibrationsChanged = false;
      for (const fb of reopenRes.feedback) {
        const seenKey = `${KV_REOPEN_SEEN_PREFIX}${fb.item.id}:${fb.eventId}`;
        const alreadySeen = yield* memory.getKv(seenKey).pipe(Effect.orElseSucceed(() => null));
        if (alreadySeen !== null) {
          continue;
        }
        const safeTitle = trimCap(sanitizePersonalText(fb.item.title).text, 100);
        const calibrationNote = `Inbox 误关校准：用户恢复了由 personal-agent 自动关闭的 [${fb.item.source}]「${safeTitle}」（lane=${fb.item.lane}, priority=${fb.item.priority}, audience=${fb.item.audience}），后续不要自动关闭同类通知。`;
        triageCalibrations = upsertInboxTriageCalibration(triageCalibrations, {
          key: `inbox:${fb.item.id}`,
          inboxItemId: fb.item.id,
          source: fb.item.source,
          lane: fb.item.lane,
          priority: fb.item.priority,
          audience: fb.item.audience,
          title: safeTitle,
          note: calibrationNote,
          reopenedAt: fb.reopenedAt,
          recordedAt: nowIso,
        });
        calibrationsChanged = true;
        yield* memory.setKv(seenKey, nowIso).pipe(Effect.ignore);
        newReopenFeedback.push(fb);
      }
      if (calibrationsChanged) {
        yield* memory
          .setKv(KV_INBOX_TRIAGE_CALIBRATIONS, serializeInboxTriageCalibrations(triageCalibrations))
          .pipe(Effect.ignore);
      }
    }

    // Step 3: 0-token Noop Fast-Path Gate
    const dueTasks = yield* memory
      .listDueAutoTasks(nowIso, MAX_DUE_TASKS_PER_TICK)
      .pipe(Effect.mapError(heartbeatError("listDueAutoTasks", "Failed to list due auto tasks.")));

    const activeFocus = yield* collectActiveFocus({
      threadManagement,
      projectService,
      optOutThreadIds: snapshot.state.optOutThreadIds,
      nowMs: startedMs,
    });

    const lastFocusSignature = yield* memory
      .getKv(KV_LAST_FOCUS_SIGNATURE)
      .pipe(Effect.orElseSucceed(() => null));
    const lastDriftCheckAt = yield* memory
      .getKv(KV_LAST_DRIFT_CHECK_AT)
      .pipe(Effect.orElseSucceed(() => null));

    const focusChanged =
      activeFocus.threads.length > 0 &&
      activeFocus.signature.length > 0 &&
      activeFocus.signature !== (lastFocusSignature ?? "");
    const lastDriftCheckMs = lastDriftCheckAt ? Date.parse(lastDriftCheckAt) : NaN;
    const driftIntervalElapsed =
      !Number.isFinite(lastDriftCheckMs) || startedMs - lastDriftCheckMs >= driftCheckMinIntervalMs;
    const driftCheckDue = !pauseRules.pauseAll && focusChanged && driftIntervalElapsed;

    if (
      !force &&
      inboxDelta.length === 0 &&
      dueTasks.length === 0 &&
      newReopenFeedback.length === 0 &&
      !driftCheckDue
    ) {
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: nowIso,
          outcome: "noop",
          inboxDelta: 0,
          tasksDue: 0,
          inputTokens: 0,
          outputTokens: 0,
          tokensEstimated: false,
          durationMs,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const noopRefs: PersonalActivityRefs =
        runRecord !== null ? { heartbeatRunId: runRecord.id } : {};
      yield* memory
        .recordActivity({
          kind: "heartbeat",
          outcome: "noop",
          title:
            syncedAgentTasks > 0
              ? `心跳检查：同步 ${syncedAgentTasks} 条任务状态（跳过模型）`
              : "心跳检查：无新变化（跳过模型）",
          summary:
            syncedAgentTasks > 0
              ? `已同步 ${syncedAgentTasks} 条 Inbox 任务状态；当前无新的外部 Inbox 通知、到期任务或跑偏检查需求，0 token 快速跳过。`
              : "当前无新的外部 Inbox 通知、到期任务或跑偏检查需求，0 token 快速跳过。",
          reason: "未检测到新的外部 Inbox 通知、到期内部任务或活跃重心变化",
          scope: activeFocus.primaryTarget?.projectSlug ?? GLOBAL_MEMORY_SCOPE,
          contextJson: encodeUnknownJson({
            inboxAvailable,
            inboxDeltaCount: 0,
            dueTasksCount: 0,
            reopenFeedbackCount: 0,
            syncedAgentTasks,
            driftCheckDue: false,
            autoTriageMode: config.autoTriageMode,
            activeFocusThreads: compactActiveFocusThreads(activeFocus),
          }),
          refsJson: Object.keys(noopRefs).length > 0 ? encodeUnknownJson(noopRefs) : null,
          model: null,
          inputTokens: 0,
          outputTokens: 0,
          durationMs,
        })
        .pipe(Effect.ignore);

      return {
        skipped: false,
        outcome: "noop",
        inboxAvailable,
        inboxDeltaCount: 0,
        dueTasksCount: 0,
        reopenFeedbackCount: 0,
        syncedAgentTasks,
        driftCheckDue: false,
        autoClosedCount: 0,
        blockedAutoCloseCount: 0,
        digestCount: 0,
        upsertedTasksCount: 0,
        completedTasksCount: 0,
        snoozedTasksCount: 0,
        pushedInboxCount: 0,
        driftNudgesPushed: 0,
        driftNudgesSuppressed: 0,
        analyzedTasksCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs,
      };
    }

    const activeScope = activeFocus.primaryTarget?.projectSlug ?? GLOBAL_MEMORY_SCOPE;
    const focusThreadsContext = compactActiveFocusThreads(activeFocus);
    const deltaInboxIds = inboxDelta.slice(0, 20).map((item) => item.id);
    const triggerReasonText = buildTriggerReasonText({
      inboxDeltaCount: inboxDelta.length,
      dueTasksCount: dueTasks.length,
      reopenFeedbackCount: newReopenFeedback.length,
      driftCheckDue,
      force,
    });

    // Step 4: Capability A — Lightweight Triage
    const modelSelectionRes = yield* resolveTriageModelSelection(snapshot.state).pipe(
      Effect.result,
    );
    if (modelSelectionRes._tag === "Failure") {
      const errMsg = modelSelectionRes.failure.message;
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: nowIso,
          outcome: "error",
          inboxDelta: inboxDelta.length,
          tasksDue: dueTasks.length,
          inputTokens: 0,
          outputTokens: 0,
          tokensEstimated: false,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const errRefs: PersonalActivityRefs = {
        ...(deltaInboxIds.length > 0 ? { inboxItemIds: deltaInboxIds } : {}),
        ...(runRecord !== null ? { heartbeatRunId: runRecord.id } : {}),
      };
      yield* memory
        .recordActivity({
          kind: "heartbeat",
          outcome: "error",
          title: "心跳检查失败：模型配置不可用",
          summary: `无法解析心跳模型配置，本轮检查中止：${trimCap(errMsg, 160)}`,
          reason: triggerReasonText,
          scope: activeScope,
          contextJson: encodeUnknownJson({
            inboxDeltaCount: inboxDelta.length,
            dueTasksCount: dueTasks.length,
            reopenFeedbackCount: newReopenFeedback.length,
            syncedAgentTasks,
            driftCheckDue,
            autoTriageMode: config.autoTriageMode,
            activeFocusThreads: focusThreadsContext,
          }),
          refsJson: Object.keys(errRefs).length > 0 ? encodeUnknownJson(errRefs) : null,
          model: null,
          inputTokens: 0,
          outputTokens: 0,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        skipped: false,
        outcome: "error",
        inboxAvailable,
        inboxDeltaCount: inboxDelta.length,
        dueTasksCount: dueTasks.length,
        reopenFeedbackCount: newReopenFeedback.length,
        syncedAgentTasks,
        driftCheckDue,
        autoClosedCount: 0,
        blockedAutoCloseCount: 0,
        digestCount: 0,
        upsertedTasksCount: 0,
        completedTasksCount: 0,
        snoozedTasksCount: 0,
        pushedInboxCount: 0,
        driftNudgesPushed: 0,
        driftNudgesSuppressed: 0,
        analyzedTasksCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs,
        error: errMsg,
      };
    }

    const modelSelection = modelSelectionRes.success;
    const modelUsed = formatModelUsed(modelSelection);
    const lessonsIndex = buildLessonsIndex(
      snapshot.lessonItems ?? snapshot.lessons,
      activeFocus.primaryTarget?.projectSlug ?? null,
      12,
    );
    const triagePrompt = buildHeartbeatTriagePrompt({
      autoTriageMode: config.autoTriageMode,
      guardrails: snapshot.guardrails,
      profile: snapshot.profile,
      activeFocus,
      lessonsIndex,
      inboxDelta,
      dueTasks,
      reopenFeedback: newReopenFeedback,
      triageCalibrations,
      driftCheckDue,
    });
    const inputTokens = estimateTokens(triagePrompt);

    const modelCallRes = yield* invokeTriageModel(triagePrompt, modelSelection).pipe(Effect.result);
    if (modelCallRes._tag === "Failure") {
      const errMsg = modelCallRes.failure.message;
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: nowIso,
          outcome: "error",
          inboxDelta: inboxDelta.length,
          tasksDue: dueTasks.length,
          model: modelUsed,
          inputTokens,
          outputTokens: 0,
          tokensEstimated: true,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const errRefs: PersonalActivityRefs = {
        ...(deltaInboxIds.length > 0 ? { inboxItemIds: deltaInboxIds } : {}),
        ...(runRecord !== null ? { heartbeatRunId: runRecord.id } : {}),
      };
      yield* memory
        .recordActivity({
          kind: "heartbeat",
          outcome: "error",
          title: "心跳检查失败：模型调用异常",
          summary: `调用模型 ${modelUsed} 执行轻量检查失败，游标未推进：${trimCap(errMsg, 160)}`,
          reason: triggerReasonText,
          scope: activeScope,
          contextJson: encodeUnknownJson({
            inboxDeltaCount: inboxDelta.length,
            dueTasksCount: dueTasks.length,
            reopenFeedbackCount: newReopenFeedback.length,
            syncedAgentTasks,
            driftCheckDue,
            autoTriageMode: config.autoTriageMode,
            activeFocusThreads: focusThreadsContext,
          }),
          refsJson: Object.keys(errRefs).length > 0 ? encodeUnknownJson(errRefs) : null,
          model: modelUsed,
          inputTokens,
          outputTokens: 0,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        skipped: false,
        outcome: "error",
        inboxAvailable,
        inboxDeltaCount: inboxDelta.length,
        dueTasksCount: dueTasks.length,
        reopenFeedbackCount: newReopenFeedback.length,
        syncedAgentTasks,
        driftCheckDue,
        autoClosedCount: 0,
        blockedAutoCloseCount: 0,
        digestCount: 0,
        upsertedTasksCount: 0,
        completedTasksCount: 0,
        snoozedTasksCount: 0,
        pushedInboxCount: 0,
        driftNudgesPushed: 0,
        driftNudgesSuppressed: 0,
        analyzedTasksCount: 0,
        inputTokens,
        outputTokens: 0,
        durationMs,
        error: errMsg,
      };
    }

    const rawTriageText = modelCallRes.success.transcription;
    const outputTokens = estimateTokens(rawTriageText);
    const parsedTriage = parseHeartbeatTriageOutput(rawTriageText);
    if (parsedTriage === null) {
      const errMsg = "Malformed JSON output from heartbeat triage model.";
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      const runRecord = yield* memory
        .recordHeartbeatRun({
          ranAt: nowIso,
          outcome: "error",
          inboxDelta: inboxDelta.length,
          tasksDue: dueTasks.length,
          model: modelUsed,
          inputTokens,
          outputTokens,
          tokensEstimated: true,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const errRefs: PersonalActivityRefs = {
        ...(deltaInboxIds.length > 0 ? { inboxItemIds: deltaInboxIds } : {}),
        ...(runRecord !== null ? { heartbeatRunId: runRecord.id } : {}),
      };
      yield* memory
        .recordActivity({
          kind: "heartbeat",
          outcome: "error",
          title: "心跳检查失败：模型输出格式异常",
          summary: `模型 ${modelUsed} 返回的 JSON 无法解析，本轮未执行动作且未推进游标。`,
          reason: triggerReasonText,
          scope: activeScope,
          contextJson: encodeUnknownJson({
            inboxDeltaCount: inboxDelta.length,
            dueTasksCount: dueTasks.length,
            reopenFeedbackCount: newReopenFeedback.length,
            syncedAgentTasks,
            driftCheckDue,
            autoTriageMode: config.autoTriageMode,
            activeFocusThreads: focusThreadsContext,
          }),
          refsJson: Object.keys(errRefs).length > 0 ? encodeUnknownJson(errRefs) : null,
          model: modelUsed,
          inputTokens,
          outputTokens,
          durationMs,
          error: errMsg,
        })
        .pipe(Effect.ignore);
      return {
        skipped: false,
        outcome: "error",
        inboxAvailable,
        inboxDeltaCount: inboxDelta.length,
        dueTasksCount: dueTasks.length,
        reopenFeedbackCount: newReopenFeedback.length,
        syncedAgentTasks,
        driftCheckDue,
        autoClosedCount: 0,
        blockedAutoCloseCount: 0,
        digestCount: 0,
        upsertedTasksCount: 0,
        completedTasksCount: 0,
        snoozedTasksCount: 0,
        pushedInboxCount: 0,
        driftNudgesPushed: 0,
        driftNudgesSuppressed: 0,
        analyzedTasksCount: 0,
        inputTokens,
        outputTokens,
        durationMs,
        error: errMsg,
      };
    }

    const inboxItemById = new Map<number, InboxItemView>();
    for (const item of inboxDelta) {
      inboxItemById.set(item.id, item);
    }

    let autoClosedCount = 0;
    let blockedAutoCloseCount = 0;
    let digestCount = 0;
    let upsertedTasksCount = 0;
    let completedTasksCount = 0;
    let snoozedTasksCount = 0;
    let pushedInboxCount = 0;
    let driftNudgesPushed = 0;
    let driftNudgesSuppressed = 0;
    let analyzedTasksCount = 0;
    let offModeSkippedCount = 0;
    let analyzeSuppressedCount = 0;
    const closedItemIds = new Set<number>();
    const highlights: Array<HeartbeatHighlight> = [];
    const referencedInboxIds = new Set<number>();
    let firstReferencedTaskId: string | undefined;

    const pushHighlight = (highlight: HeartbeatHighlight) => {
      if (highlights.length < 12) {
        highlights.push(highlight);
      }
    };

    // 4a. Execute autoClose (strictly honoring autoTriageMode and code guardrails)
    if (config.autoTriageMode === "auto") {
      for (const action of parsedTriage.autoClose) {
        if (closedItemIds.has(action.inboxItemId)) continue;
        const item = inboxItemById.get(action.inboxItemId);
        if (!item) continue;
        referencedInboxIds.add(item.id);
        const res = yield* inboxBridge.closeItemAsAgent(item, action.action, action.reason);
        if (res.blocked) {
          blockedAutoCloseCount += 1;
          pushHighlight({
            action: "auto_close_blocked",
            label: `#${item.id} ${trimCap(item.title, 60)}`,
            reason: res.blockedReason ?? (action.reason || "受红线规则保护"),
          });
        } else if (res.closed) {
          autoClosedCount += 1;
          closedItemIds.add(item.id);
          pushHighlight({
            action: `auto_${action.action}`,
            label: `#${item.id} ${trimCap(item.title, 60)}`,
            ...(action.reason ? { reason: trimCap(action.reason, 120) } : {}),
          });
        }
      }
    } else if (config.autoTriageMode === "suggest" && parsedTriage.autoClose.length > 0) {
      const lines: Array<string> = [];
      for (const action of parsedTriage.autoClose) {
        const item = inboxItemById.get(action.inboxItemId);
        if (!item) continue;
        referencedInboxIds.add(item.id);
        const guardrail = canAutoCloseInboxItem(item);
        if (!guardrail.allowed) {
          blockedAutoCloseCount += 1;
          pushHighlight({
            action: "auto_close_blocked",
            label: `#${item.id} ${trimCap(item.title, 60)}`,
            reason: guardrail.reason,
          });
          continue;
        }
        lines.push(
          `- [#${item.id}] (${item.source}) ${trimCap(item.title, 100)} (建议 ${action.action}：${action.reason || "低优先级噪音"})`,
        );
      }
      if (lines.length > 0) {
        const suggestExternalId = `personal-suggest-close:${startedMs}`;
        const suggestTitle = `建议清理 ${lines.length} 条低优 Inbox 通知`;
        const ingestSuggest = yield* inboxBridge.ingestItems([
          {
            externalId: suggestExternalId,
            kind: "digest",
            title: suggestTitle,
            summary: `当前处于 suggest 模式，未自动关闭。请按需手动清理：\n${lines.slice(0, 3).join("\n")}`,
            markdown: `### 建议清理列表\n${lines.join("\n")}`,
            lane: "fyi",
            priority: "low",
            tone: "neutral",
            surfaces: ["inbox"],
            ...(config.feedbackEnabled
              ? {
                  actions: buildFeedbackActions({
                    dimension: "triage",
                    targetType: "suggest_close",
                    targetId: suggestExternalId,
                    summary: suggestTitle,
                  }),
                }
              : {}),
          },
        ]);
        if (ingestSuggest.available && ingestSuggest.ok) {
          pushedInboxCount += 1;
          pushHighlight({
            action: "suggest_close",
            label: `建议清理 ${lines.length} 条低优通知`,
            reason: "suggest 模式下改为推送建议",
          });
        }
      }
    } else if (config.autoTriageMode === "off" && parsedTriage.autoClose.length > 0) {
      offModeSkippedCount += parsedTriage.autoClose.length;
      pushHighlight({
        action: "auto_close_skipped_off",
        label: `${parsedTriage.autoClose.length} 条自动关闭建议`,
        reason: "autoTriageMode=off 已禁用自动清理",
      });
    }

    // 4b. Execute digests (digest_and_close in auto mode; digest-only in suggest mode; skip in off mode)
    if (config.autoTriageMode !== "off") {
      for (const [idx, digest] of parsedTriage.digests.entries()) {
        const uniqueItemIds = [...new Set(digest.closeInboxItemIds)];
        const eligibleDigestItems: Array<InboxItemView> = [];
        const blockedDigestItems: Array<{
          readonly item: InboxItemView;
          readonly reason: string;
        }> = [];
        for (const itemId of uniqueItemIds) {
          if (closedItemIds.has(itemId)) continue;
          const item = inboxItemById.get(itemId);
          if (!item) continue;
          referencedInboxIds.add(item.id);
          const guardrail = canAutoCloseInboxItem(item);
          if (!guardrail.allowed) {
            blockedDigestItems.push({ item, reason: guardrail.reason });
          } else {
            eligibleDigestItems.push(item);
          }
        }
        if (blockedDigestItems.length > 0 && eligibleDigestItems.length === 0) {
          for (const blocked of blockedDigestItems) {
            blockedAutoCloseCount += 1;
            pushHighlight({
              action: "auto_close_blocked",
              label: `#${blocked.item.id} ${trimCap(blocked.item.title, 60)}`,
              reason: blocked.reason,
            });
          }
          continue;
        }

        const digestExternalId = `personal-digest:${startedMs}:${idx}`;
        const ingestDigest = yield* inboxBridge.ingestItems([
          {
            externalId: digestExternalId,
            kind: "digest",
            title: digest.title,
            ...(digest.summary ? { summary: digest.summary } : {}),
            ...(digest.markdown ? { markdown: digest.markdown } : {}),
            lane: "fyi",
            priority: digest.priority ?? "low",
            tone: digest.tone ?? "info",
            surfaces: digest.surfaces ?? ["inbox"],
            ...(config.feedbackEnabled
              ? {
                  actions: buildFeedbackActions({
                    dimension: "triage",
                    targetType: "digest",
                    targetId: digestExternalId,
                    summary: digest.title,
                  }),
                }
              : {}),
          },
        ]);
        if (ingestDigest.available && ingestDigest.ok) {
          digestCount += 1;
          pushedInboxCount += 1;
          pushHighlight({
            action: "digest",
            label: trimCap(digest.title, 60),
            ...(digest.reason ? { reason: trimCap(digest.reason, 120) } : {}),
          });
          if (config.autoTriageMode === "auto") {
            for (const item of eligibleDigestItems) {
              if (closedItemIds.has(item.id)) continue;
              const closeRes = yield* inboxBridge.closeItemAsAgent(
                item,
                "done",
                `Merged into digest: ${digest.title}`,
              );
              if (closeRes.blocked) {
                blockedAutoCloseCount += 1;
                pushHighlight({
                  action: "auto_close_blocked",
                  label: `#${item.id} ${trimCap(item.title, 60)}`,
                  reason: closeRes.blockedReason ?? "受红线规则保护",
                });
              } else if (closeRes.closed) {
                autoClosedCount += 1;
                closedItemIds.add(item.id);
              }
            }
          }
          for (const blocked of blockedDigestItems) {
            blockedAutoCloseCount += 1;
            pushHighlight({
              action: "auto_close_blocked",
              label: `#${blocked.item.id} ${trimCap(blocked.item.title, 60)}`,
              reason: blocked.reason,
            });
          }
        }
      }
    } else if (parsedTriage.digests.length > 0) {
      offModeSkippedCount += parsedTriage.digests.length;
      pushHighlight({
        action: "digest_skipped_off",
        label: `${parsedTriage.digests.length} 条合并摘要`,
        reason: "autoTriageMode=off 已禁用自动摘要",
      });
    }

    // 4c. Execute upsertTasks
    for (const taskInput of parsedTriage.upsertTasks) {
      const upserted = yield* memory
        .upsertTask({
          ...(taskInput.id ? { id: taskInput.id } : {}),
          source: "inbox",
          ...(taskInput.sourceRef ? { sourceRef: taskInput.sourceRef } : {}),
          title: taskInput.title,
          ...(taskInput.detail !== undefined ? { detail: taskInput.detail } : {}),
          ...(taskInput.scope ? { scope: taskInput.scope } : {}),
          ...(taskInput.keywords ? { keywords: taskInput.keywords } : {}),
          ...(taskInput.triggerMode ? { triggerMode: taskInput.triggerMode } : {}),
          ...(taskInput.actionKind ? { actionKind: taskInput.actionKind } : {}),
          ...(taskInput.priority ? { priority: taskInput.priority } : {}),
          ...(taskInput.remindAt !== undefined ? { remindAt: taskInput.remindAt } : {}),
          ...(taskInput.nextRunAt !== undefined ? { nextRunAt: taskInput.nextRunAt } : {}),
          ...(taskInput.cooldownMinutes !== undefined
            ? { cooldownMinutes: taskInput.cooldownMinutes }
            : {}),
        })
        .pipe(Effect.result);
      if (upserted._tag === "Success") {
        upsertedTasksCount += 1;
        firstReferencedTaskId ??= upserted.success.id;
        pushHighlight({
          action: "upsert_task",
          label: trimCap(upserted.success.title, 60),
          ...(taskInput.reason ? { reason: trimCap(taskInput.reason, 120) } : {}),
        });
      }
    }

    // 4d. Execute completeTaskIds
    for (const taskId of parsedTriage.completeTaskIds) {
      const updated = yield* memory
        .updateTask(taskId, { status: "done", reminded: true })
        .pipe(Effect.orElseSucceed(() => null));
      if (updated !== null) {
        completedTasksCount += 1;
        firstReferencedTaskId ??= updated.id;
        pushHighlight({
          action: "complete_task",
          label: trimCap(updated.title, 60),
        });
      }
    }

    // 4e. Execute snoozeTasks
    for (const snooze of parsedTriage.snoozeTasks) {
      const updated = yield* memory
        .updateTask(snooze.taskId, {
          status: "snoozed",
          nextRunAt: snooze.nextRunAt,
          remindAt: snooze.nextRunAt,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (updated !== null) {
        snoozedTasksCount += 1;
        firstReferencedTaskId ??= updated.id;
        pushHighlight({
          action: "snooze_task",
          label: trimCap(updated.title, 60),
          reason: `延后至 ${snooze.nextRunAt}`,
        });
      }
    }

    // 4f. Execute pushInbox (with drift_nudge 4h cooldown, Pause directive enforcement, and banner dedupe)
    const lastDriftNudgeAt = yield* memory
      .getKv(KV_LAST_DRIFT_NUDGE_AT)
      .pipe(Effect.orElseSucceed(() => null));
    const lastDriftNudgeMs = lastDriftNudgeAt ? Date.parse(lastDriftNudgeAt) : NaN;
    let driftNudgeSentThisTick = false;

    const isScopePaused = (scope?: string | null): boolean => {
      if (pauseRules.pauseAll) return true;
      if (scope && pauseRules.pausedScopes.has(normalizeMemoryScope(scope))) return true;
      return false;
    };

    for (const [idx, push] of parsedTriage.pushInbox.entries()) {
      if (push.kind === "drift_nudge") {
        const currentFocusScope = activeFocus.primaryTarget?.projectSlug ?? null;
        if (isScopePaused(currentFocusScope)) {
          driftNudgesSuppressed += 1;
          pushHighlight({
            action: "drift_nudge_suppressed",
            label: trimCap(push.title, 60),
            reason: "命中 Guardrails 暂停提醒规则",
          });
          continue;
        }
        const inCooldown =
          driftNudgeSentThisTick ||
          (Number.isFinite(lastDriftNudgeMs) &&
            startedMs - lastDriftNudgeMs < driftNudgeCooldownMs);
        if (inCooldown) {
          driftNudgesSuppressed += 1;
          pushHighlight({
            action: "drift_nudge_suppressed",
            label: trimCap(push.title, 60),
            reason: "处于 4 小时跑偏提醒冷却窗口内",
          });
          continue;
        }
      }

      const externalId = push.taskId
        ? `personal-task:${push.taskId}`
        : (push.externalId ?? `personal-${push.kind}:${startedMs}:${idx}`);
      const surfaces: ReadonlyArray<InboxSurface> =
        push.surfaces ?? (push.kind === "drift_nudge" ? ["inbox", "threadPanel"] : ["inbox"]);
      const needsThreadTarget =
        push.targetPrimaryThread === true ||
        (push.targetPrimaryThread !== false &&
          (surfaces.includes("threadPanel") || surfaces.includes("threadBanner")));
      const target =
        needsThreadTarget && activeFocus.primaryTarget !== null
          ? {
              projectId: activeFocus.primaryTarget.projectId,
              threadId: activeFocus.primaryTarget.threadId,
            }
          : undefined;

      const pushFeedbackDimension =
        push.kind === "drift_nudge"
          ? "drift_nudge"
          : push.kind === "brief"
            ? "analyze"
            : "reminder";
      const ingestRes = yield* inboxBridge.ingestItems([
        {
          externalId,
          kind: push.kind,
          title: push.title,
          ...(push.summary ? { summary: push.summary } : {}),
          ...(push.markdown ? { markdown: push.markdown } : {}),
          lane: push.lane ?? (push.kind === "drift_nudge" ? "fyi" : "action"),
          priority: push.priority ?? (push.kind === "drift_nudge" ? "normal" : "normal"),
          tone: push.tone ?? (push.kind === "drift_nudge" ? "warning" : "info"),
          surfaces,
          ...(target ? { target } : {}),
          ...(config.feedbackEnabled
            ? {
                actions: buildFeedbackActions({
                  dimension: pushFeedbackDimension,
                  targetType: push.taskId ? "task" : push.kind,
                  targetId: push.taskId ?? externalId,
                  ...(target?.threadId ? { threadId: target.threadId } : {}),
                  ...(activeFocus.primaryTarget?.projectSlug
                    ? { scope: activeFocus.primaryTarget.projectSlug }
                    : {}),
                  summary: push.title,
                }),
              }
            : {}),
        },
      ]);

      if (ingestRes.available && ingestRes.ok) {
        pushedInboxCount += 1;
        if (push.taskId) {
          firstReferencedTaskId ??= push.taskId;
          yield* memory
            .updateTask(push.taskId, {
              deliveredInboxExternalId: externalId,
              reminded: true,
            })
            .pipe(Effect.ignore);
        }
        if (push.kind === "drift_nudge") {
          driftNudgeSentThisTick = true;
          driftNudgesPushed += 1;
          yield* memory.setKv(KV_LAST_DRIFT_NUDGE_AT, nowIso).pipe(Effect.ignore);
        }
        pushHighlight({
          action: `push_${push.kind}`,
          label: trimCap(push.title, 60),
          ...(push.reason ? { reason: trimCap(push.reason, 120) } : {}),
        });
      }
      // If the inbox plugin is unavailable, deliberately leave deliveredInboxExternalId unset so
      // PersonalReminderBanner serves as a fallback for due reminders.
    }

    // 4g. Advance cursors ONLY after triage succeeded
    const nextInboxCursor = maxTimestampIso(inboxDelta);
    if (nextInboxCursor !== null) {
      yield* memory.setKv(KV_INBOX_CURSOR, nextInboxCursor).pipe(Effect.ignore);
    }
    if (activeFocus.signature.length > 0) {
      yield* memory.setKv(KV_LAST_FOCUS_SIGNATURE, activeFocus.signature).pipe(Effect.ignore);
    }
    if (driftCheckDue) {
      yield* memory.setKv(KV_LAST_DRIFT_CHECK_AT, nowIso).pipe(Effect.ignore);
    }

    // Step 5: Capability B — Queue background read-only analysis tasks
    let totalInputTokens = inputTokens;
    let totalOutputTokens = outputTokens;
    let tickRecordInputTokens = inputTokens;
    let tickRecordOutputTokens = outputTokens;
    for (const queued of parsedTriage.queueAnalyze) {
      let targetTask: PersonalTask | null = null;
      if (queued.taskId) {
        targetTask = yield* memory.getTask(queued.taskId).pipe(Effect.orElseSucceed(() => null));
      }
      const effectiveSourceRef =
        queued.sourceRef ??
        (queued.inboxItemId !== undefined ? `inbox:${queued.inboxItemId}` : undefined);
      if (targetTask === null && effectiveSourceRef) {
        targetTask = yield* memory
          .getTaskBySourceRef(effectiveSourceRef)
          .pipe(Effect.orElseSucceed(() => null));
      }
      if (targetTask === null) {
        const upserted = yield* memory
          .upsertTask({
            source: queued.inboxItemId !== undefined ? "inbox" : "reflection",
            ...(effectiveSourceRef ? { sourceRef: effectiveSourceRef } : {}),
            title: queued.title,
            ...(queued.detail !== undefined ? { detail: queued.detail } : {}),
            ...(queued.scope ? { scope: queued.scope } : {}),
            ...(queued.keywords ? { keywords: queued.keywords } : {}),
            triggerMode: "auto",
            actionKind: "analyze",
            ...(queued.priority ? { priority: queued.priority } : {}),
            ...(queued.inboxItemId !== undefined ? { inboxItemId: queued.inboxItemId } : {}),
          })
          .pipe(Effect.result);
        if (upserted._tag === "Success") {
          targetTask = upserted.success;
        }
      }
      if (targetTask === null) {
        continue;
      }
      if (queued.inboxItemId !== undefined) {
        referencedInboxIds.add(queued.inboxItemId);
      }
      firstReferencedTaskId ??= targetTask.id;

      const analysisOut = yield* analyzeLock
        .withPermit(
          executeTaskAnalysisInternal({
            taskId: targetTask.id,
            reason: queued.reason ?? "Queued by heartbeat triage",
            activeFocus,
            recordStandaloneRun: false,
            // Run #1 in this tick is not written to heartbeat_runs until the tick's final row,
            // whereas runs #2..N are persisted immediately below and already included in stats.last24h.analyzedRuns.
            additionalAnalyzedCountInTick: analyzedTasksCount >= 1 ? 1 : 0,
          }),
        )
        .pipe(Effect.result);

      if (analysisOut._tag === "Success") {
        if (analysisOut.success.analyzed) {
          analyzedTasksCount += 1;
          pushHighlight({
            action: "queue_analyze",
            label: trimCap(targetTask.title, 60),
            ...(queued.reason ? { reason: trimCap(queued.reason, 120) } : {}),
          });
          if (analysisOut.success.pushedInbox) {
            pushedInboxCount += 1;
          }
          totalInputTokens += analysisOut.success.inputTokens;
          totalOutputTokens += analysisOut.success.outputTokens;
          if (analyzedTasksCount === 1) {
            tickRecordInputTokens += analysisOut.success.inputTokens;
            tickRecordOutputTokens += analysisOut.success.outputTokens;
          } else {
            // Record additional analyzed rows beyond the first so daily budget stats count every run without double-counting tokens.
            yield* memory
              .recordHeartbeatRun({
                ranAt: formatIsoFromMs(yield* currentNowMs()),
                outcome: "analyzed",
                model: analysisOut.success.modelUsed,
                inputTokens: analysisOut.success.inputTokens,
                outputTokens: analysisOut.success.outputTokens,
                tokensEstimated: true,
                durationMs: 0,
              })
              .pipe(Effect.ignore);
          }
        } else if (!analysisOut.success.result.triggered) {
          analyzeSuppressedCount += 1;
          pushHighlight({
            action: "queue_analyze_suppressed",
            label: trimCap(targetTask.title, 60),
            reason: trimCap(analysisOut.success.result.message, 120),
          });
        }
      }
    }

    const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
    const outcome: HeartbeatOutcome = analyzedTasksCount > 0 ? "analyzed" : "triage";
    const runRecord = yield* memory
      .recordHeartbeatRun({
        ranAt: nowIso,
        outcome,
        inboxDelta: inboxDelta.length,
        tasksDue: dueTasks.length,
        triageActionsJson: encodeUnknownJson({
          autoClosedCount,
          blockedAutoCloseCount,
          digestCount,
          upsertedTasksCount,
          completedTasksCount,
          snoozedTasksCount,
          pushedInboxCount,
          driftNudgesPushed,
          driftNudgesSuppressed,
          analyzedTasksCount,
        }),
        model: modelUsed,
        inputTokens: tickRecordInputTokens,
        outputTokens: tickRecordOutputTokens,
        tokensEstimated: true,
        durationMs,
      })
      .pipe(Effect.orElseSucceed(() => null));

    const actedCount =
      autoClosedCount +
      digestCount +
      upsertedTasksCount +
      completedTasksCount +
      snoozedTasksCount +
      pushedInboxCount +
      analyzedTasksCount +
      syncedAgentTasks +
      newReopenFeedback.length;
    const suppressedCount =
      blockedAutoCloseCount + driftNudgesSuppressed + offModeSkippedCount + analyzeSuppressedCount;
    const activityOutcome: PersonalActivityOutcome =
      actedCount > 0 ? "acted" : suppressedCount > 0 ? "suppressed" : "noop";

    const synthesized = buildSynthesizedHeartbeatText({
      outcome: activityOutcome,
      inboxDeltaCount: inboxDelta.length,
      dueTasksCount: dueTasks.length,
      reopenFeedbackCount: newReopenFeedback.length,
      syncedAgentTasks,
      driftCheckDue,
      force,
      autoClosedCount,
      blockedAutoCloseCount,
      digestCount,
      upsertedTasksCount,
      completedTasksCount,
      snoozedTasksCount,
      pushedInboxCount,
      driftNudgesPushed,
      driftNudgesSuppressed,
      analyzedTasksCount,
      offModeSkippedCount,
      analyzeSuppressedCount,
      highlights,
    });
    const finalInboxIds =
      referencedInboxIds.size > 0 ? [...referencedInboxIds].slice(0, 20) : deltaInboxIds;
    const activityRefs: PersonalActivityRefs = {
      ...(firstReferencedTaskId ? { taskId: firstReferencedTaskId } : {}),
      ...(finalInboxIds.length > 0 ? { inboxItemIds: finalInboxIds } : {}),
      ...(runRecord !== null ? { heartbeatRunId: runRecord.id } : {}),
    };
    yield* memory
      .recordActivity({
        kind: "heartbeat",
        outcome: activityOutcome,
        title: synthesized.title,
        summary: parsedTriage.summary ?? synthesized.summary,
        reason: parsedTriage.reason ?? synthesized.reason,
        scope: activeScope,
        contextJson: encodeUnknownJson({
          inboxDeltaCount: inboxDelta.length,
          dueTasksCount: dueTasks.length,
          reopenFeedbackCount: newReopenFeedback.length,
          syncedAgentTasks,
          driftCheckDue,
          autoTriageMode: config.autoTriageMode,
          activeFocusThreads: focusThreadsContext,
          actions: {
            autoClosedCount,
            blockedAutoCloseCount,
            digestCount,
            upsertedTasksCount,
            completedTasksCount,
            snoozedTasksCount,
            pushedInboxCount,
            driftNudgesPushed,
            driftNudgesSuppressed,
            analyzedTasksCount,
            offModeSkippedCount,
            analyzeSuppressedCount,
          },
          highlights,
        }),
        refsJson: Object.keys(activityRefs).length > 0 ? encodeUnknownJson(activityRefs) : null,
        model: modelUsed,
        inputTokens,
        outputTokens,
        durationMs,
      })
      .pipe(Effect.ignore);

    return {
      skipped: false,
      outcome,
      inboxAvailable,
      inboxDeltaCount: inboxDelta.length,
      dueTasksCount: dueTasks.length,
      reopenFeedbackCount: newReopenFeedback.length,
      syncedAgentTasks,
      driftCheckDue,
      autoClosedCount,
      blockedAutoCloseCount,
      digestCount,
      upsertedTasksCount,
      completedTasksCount,
      snoozedTasksCount,
      pushedInboxCount,
      driftNudgesPushed,
      driftNudgesSuppressed,
      analyzedTasksCount,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      durationMs,
    };
  });

  const runHeartbeatNow = Effect.fn("PersonalHeartbeatService.runHeartbeatNow")(function* (input?: {
    readonly force?: boolean | undefined;
  }): Effect.fn.Return<HeartbeatTickResult, PersonalHeartbeatError> {
    return yield* tickLock.withPermit(runHeartbeatTick(input?.force === true));
  });

  if (options.enableScheduler !== false) {
    const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    const schedulerLoop = Effect.gen(function* () {
      if (initialDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(initialDelayMs));
      }
      while (true) {
        const exit = yield* Effect.exit(runHeartbeatNow({ force: false }));
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
          yield* Effect.logWarning("Scheduled personal heartbeat tick failed.", {
            cause: Cause.pretty(exit.cause),
          });
        }
        const cfg = yield* getConfig().pipe(
          Effect.orElseSucceed((): HeartbeatConfig => ({
            autoTriageMode: "auto",
            intervalMs: defaultIntervalMs,
            dailyAnalyzeLimit: DEFAULT_DAILY_ANALYZE_LIMIT,
            analysisTimeoutMs: defaultAnalysisTimeoutMs,
            feedbackEnabled: false,
          })),
        );
        yield* Effect.sleep(Duration.millis(cfg.intervalMs));
      }
    });
    yield* Effect.forkScoped(schedulerLoop);
  }

  return {
    runHeartbeatNow,
    triggerTaskAnalysis,
    getConfig,
    updateConfig,
  } satisfies PersonalHeartbeatServiceShape;
});

export const makeLayer = (options?: PersonalHeartbeatServiceOptions) =>
  Layer.effect(PersonalHeartbeatService, make(options));

export const layer = makeLayer();

export const layerTaskTriggerHook = Layer.effect(
  PersonalTaskTriggerHook,
  Effect.gen(function* () {
    const heartbeat = yield* PersonalHeartbeatService;
    return {
      triggerTask: Effect.fn("PersonalTaskTriggerHook.triggerTask")(function* (input) {
        return yield* heartbeat.triggerTaskAnalysis({
          taskId: input.taskId,
          reason: input.reason,
          callerThreadId: input.callerThreadId,
          force: true,
        });
      }),
    };
  }),
);
