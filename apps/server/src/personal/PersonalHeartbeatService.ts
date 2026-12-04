import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type Project,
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
  createPersonalInboxBridge,
  type InboxCloseAction,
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
const DEFAULT_ANALYSIS_TIMEOUT_MS = 3 * 60 * 1000;
export const MIN_HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_DAILY_ANALYZE_LIMIT = 100;
const MAX_PREPARED_BRIEF_CHARS = 480;

const KV_CONFIG_AUTO_TRIAGE_MODE = "heartbeat_auto_triage_mode";
const KV_CONFIG_INTERVAL_MS = "heartbeat_interval_ms";
const KV_CONFIG_DAILY_ANALYZE_LIMIT = "heartbeat_daily_analyze_limit";
const KV_INBOX_CURSOR = "heartbeat_inbox_cursor";
const KV_LAST_FOCUS_SIGNATURE = "heartbeat_last_focus_signature";
const KV_LAST_DRIFT_CHECK_AT = "heartbeat_last_drift_check_at";
const KV_LAST_DRIFT_NUDGE_AT = "heartbeat_last_drift_nudge_at";
const KV_REOPEN_SEEN_PREFIX = "heartbeat_reopen_seen:";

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
}

export interface HeartbeatConfigPatch {
  readonly autoTriageMode?: HeartbeatAutoTriageMode | undefined;
  readonly intervalMs?: number | undefined;
  readonly dailyAnalyzeLimit?: number | undefined;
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
}

export interface TriageSnoozeTaskAction {
  readonly taskId: string;
  readonly nextRunAt: string;
}

export interface ParsedHeartbeatTriageOutput {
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
  return out.length > 0 ? out : undefined;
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

function parseHeartbeatTriageOutput(rawText: string): ParsedHeartbeatTriageOutput | null {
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
      return `- id=${item.id} | source=${item.source} | lane=${item.lane} | priority=${item.priority} | audience=${item.audience} | pinned=${item.pinned} | title=${trimCap(item.title, 120)}${bodyPart ? ` | snippet=${bodyPart}` : ""}`;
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
        `- taskId=${task.id} | status=${task.status} | priority=${task.priority} | actionKind=${task.actionKind} | scope=${task.scope} | title=${trimCap(task.title, 120)}${task.detail ? ` | detail=${trimCap(task.detail, MAX_TASK_DETAIL_PROMPT_CHARS)}` : ""}`,
    );
    sections.push(`[到期内部任务（共 ${input.dueTasks.length} 条）]\n${lines.join("\n")}`);
  } else {
    sections.push("[到期内部任务]\n(无)");
  }

  if (input.reopenFeedback.length > 0) {
    const lines = input.reopenFeedback.map(
      (fb) =>
        `- id=${fb.item.id} | source=${fb.item.source} | lane=${fb.item.lane} | priority=${fb.item.priority} | audience=${fb.item.audience} | title=${trimCap(fb.item.title, 120)} (reopenedAt=${fb.reopenedAt})`,
    );
    sections.push(
      `[近期用户恢复（误关负反馈）]\n以下条目曾被 personal-agent 自动关闭，但被用户手动恢复；请引以为戒，勿再自动关闭同类通知：\n${lines.join("\n")}`,
    );
  }

  sections.push(`[心跳分诊与纠偏协议]
当前 autoTriageMode=${input.autoTriageMode}，driftCheckDue=${input.driftCheckDue ? "true" : "false"}。
你正在执行 Personal Agent 的后台 5 分钟轻量心跳分诊（Capability A）。

## 严格输出协议（必须遵守）
1. **只能输出一个合法的 JSON 对象**：\`{"transcription": "<内部JSON字符串>"}\`（外层必须且仅有 \`transcription\` 这一个字符串字段）。不要输出 Markdown 代码块（如 \`\`\`json）、不要输出任何 JSON 以外的解释文字或闲聊 P.S.。
2. 若本次无需任何动作，直接输出 \`{"transcription": "{}"}\` 或 \`{"transcription": ""}\`。
3. 当需要执行动作时，\`transcription\` 字段的值必须是一个合法的 JSON 字符串（注意双引号转义 \`\\"\`），其解析后的结构如下（所有数组字段均可选，空数组可省略）：
{
  "autoClose": [{ "inboxItemId": 123, "action": "done"|"mute", "reason": "简短原因" }],
  "digests": [{ "title": "合并摘要标题", "summary": "一两句概括", "markdown": "要点列表", "closeInboxItemIds": [1, 2], "surfaces": ["inbox"], "tone": "info", "priority": "low"|"normal" }],
  "upsertTasks": [{ "id"?: "已有taskId", "sourceRef"?: "唯一来源键", "title": "...", "detail": "...", "scope": "global或项目slug", "keywords": ["..."], "triggerMode": "auto"|"on_chat", "actionKind": "remind"|"analyze", "priority": "high"|"medium"|"low", "remindAt"?: "ISO", "nextRunAt"?: "ISO", "cooldownMinutes"?: 60 }],
  "pushInbox": [{ "taskId"?: "...", "externalId"?: "...", "kind": "reminder"|"brief"|"drift_nudge", "title": "...", "summary": "...", "markdown"?: "...", "lane": "action"|"fyi", "priority": "high"|"normal"|"low", "tone": "neutral"|"info"|"warning"|"danger", "surfaces": ["inbox","threadPanel"]|["inbox","threadBanner"]|["inbox"], "targetPrimaryThread"?: true }],
  "queueAnalyze": [{ "taskId"?: "...", "sourceRef"?: "...", "title": "...", "detail": "...", "scope": "...", "keywords": ["..."], "inboxItemId"?: 123, "priority"?: "high"|"medium"|"low" }],
  "completeTaskIds": ["..."],
  "snoozeTasks": [{ "taskId": "...", "nextRunAt": "ISO" }]
}

安全与分诊规则：
1. 绝对不要 autoClose 满足任一条件的条目：priority="high"、pinned=true、lane="action" 且 audience="me"、或 source="personal-agent"（服务端也会硬拦截）。
2. 仅对噪音/纯 FYI/低优先级/非本人直接待办的条目考虑 autoClose 或 digests 合并降噪；当 autoTriageMode="off" 时不要输出 autoClose 和 digests。
3. 需要读代码/查只读 MCP 才能搞清楚的重要事项，通过 queueAnalyze 派发后台只读分析（Capability B），控制克制、避免滥发。
4. 友好偏航/时机提醒（pushInbox 中 kind="drift_nudge"）：
   - 仅当当前实时活跃会话明显偏离 Profile 的「## 当前重心」、与 Profile/Guardrails 明确延后或禁做事项冲突、或明显处于不合适的时间窗口时才触发。
   - 语气必须友好克制，1-2 句给出具体依据与温柔建议，绝不说教、不频繁打扰。
   - 默认 surfaces 为 ["inbox", "threadPanel"]（温和侧栏提示）；仅在真正临近硬截止时间的场景才使用 ["inbox", "threadBanner"]。
5. 请严格返回外层 JSON 对象 \`{"transcription": "..."}\`。`);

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
请输出结构清晰的 Markdown 报告，并在开头包含：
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

  const currentNowMs = Effect.fn("PersonalHeartbeatService.currentNowMs")(function* () {
    return options.now !== undefined ? options.now() : yield* Clock.currentTimeMillis;
  });
  const defaultIntervalMs = options.defaultIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const driftCheckMinIntervalMs =
    options.driftCheckMinIntervalMs ?? DEFAULT_DRIFT_CHECK_MIN_INTERVAL_MS;
  const driftNudgeCooldownMs = options.driftNudgeCooldownMs ?? DEFAULT_DRIFT_NUDGE_COOLDOWN_MS;
  const analysisTimeoutMs = options.analysisTimeoutMs ?? DEFAULT_ANALYSIS_TIMEOUT_MS;

  const tickLock = yield* Semaphore.make(1);
  const analyzeLock = yield* Semaphore.make(1);

  const getConfig = Effect.fn("PersonalHeartbeatService.getConfig")(function* (): Effect.fn.Return<
    HeartbeatConfig,
    PersonalHeartbeatError
  > {
    const [rawMode, rawInterval, rawDailyLimit] = yield* Effect.all([
      memory.getKv(KV_CONFIG_AUTO_TRIAGE_MODE),
      memory.getKv(KV_CONFIG_INTERVAL_MS),
      memory.getKv(KV_CONFIG_DAILY_ANALYZE_LIMIT),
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
    const usedToday = stats.last24h.analyzedRuns + (input.additionalAnalyzedCountInTick ?? 0);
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

    const failAnalysis = Effect.fn("PersonalHeartbeatService.failAnalysis")(function* (
      errMsg: string,
      launchedThreadId: ThreadId | null,
    ) {
      const finishedMs = yield* currentNowMs();
      const finishedIso = formatIsoFromMs(finishedMs);
      const nextRunAt = formatIsoFromMs(
        finishedMs + Math.max(1, task.cooldownMinutes || 60) * 60_000,
      );
      yield* memory
        .updateTask(task.id, {
          status: "pending",
          ...(launchedThreadId !== null ? { analysisThreadId: launchedThreadId } : {}),
          lastRunAt: finishedIso,
          lastError: errMsg,
          nextRunAt,
        })
        .pipe(Effect.ignore);
      yield* memory
        .recordHeartbeatRun({
          ranAt: finishedIso,
          outcome: "error",
          model: modelUsed,
          inputTokens,
          outputTokens: 0,
          tokensEstimated: true,
          durationMs: Math.max(0, finishedMs - startedMs),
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

    const waitRes = yield* threadManagement
      .waitForThread({
        projectId: project.id,
        threadId: launchedThreadId,
        timeoutMs: analysisTimeoutMs,
      })
      .pipe(Effect.result);

    if (waitRes._tag === "Failure") {
      return yield* failAnalysis(
        `Failed while waiting for analysis thread: ${waitRes.failure.message}`,
        launchedThreadId,
      );
    }
    if (waitRes.success.timedOut) {
      return yield* failAnalysis(
        `Background analysis timed out after ${analysisTimeoutMs}ms.`,
        launchedThreadId,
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
      actions: [
        {
          id: "open-analysis",
          label: "查看分析会话",
          kind: "focus_thread" as const,
          threadId: launchedThreadId,
        },
      ],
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
      // Fallback without local file attachment if ct-inbox rejects the path policy (full markdown is already in payload).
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

    if (input.recordStandaloneRun) {
      yield* memory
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
          durationMs: Math.max(0, finishedMs - startedMs),
        })
        .pipe(Effect.ignore);
    }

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
    const inboxDelta = deltaRes.items;

    const newReopenFeedback: Array<ReopenedAgentFeedback> = [];
    if (deltaRes.available) {
      const reopenRes = yield* inboxBridge.fetchRecentlyReopenedFeedback(inboxCursor, inboxDelta);
      for (const fb of reopenRes.feedback) {
        const seenKey = `${KV_REOPEN_SEEN_PREFIX}${fb.item.id}:${fb.eventId}`;
        const alreadySeen = yield* memory.getKv(seenKey).pipe(Effect.orElseSucceed(() => null));
        if (alreadySeen !== null) {
          continue;
        }
        const safeTitle = trimCap(fb.item.title, 100);
        yield* memory
          .addNote({
            target: "lesson",
            scope: GLOBAL_MEMORY_SCOPE,
            content: `Inbox 分诊校准：用户恢复了由 personal-agent 自动关闭的 [${fb.item.source}]「${safeTitle}」（lane=${fb.item.lane}, priority=${fb.item.priority}, audience=${fb.item.audience}），后续不要自动关闭同类通知。`,
          })
          .pipe(Effect.ignore);
        yield* memory.setKv(seenKey, nowIso).pipe(Effect.ignore);
        newReopenFeedback.push(fb);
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
      yield* memory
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

    // Step 4: Capability A — Lightweight Triage
    const modelSelectionRes = yield* resolveTriageModelSelection(snapshot.state).pipe(
      Effect.result,
    );
    if (modelSelectionRes._tag === "Failure") {
      const errMsg = modelSelectionRes.failure.message;
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      yield* memory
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
      snapshot.lessons,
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
      driftCheckDue,
    });
    const inputTokens = estimateTokens(triagePrompt);

    const modelCallRes = yield* invokeTriageModel(triagePrompt, modelSelection).pipe(Effect.result);
    if (modelCallRes._tag === "Failure") {
      const errMsg = modelCallRes.failure.message;
      const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
      yield* memory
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
      yield* memory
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
    const closedItemIds = new Set<number>();

    // 4a. Execute autoClose (strictly honoring autoTriageMode and code guardrails)
    if (config.autoTriageMode === "auto") {
      for (const action of parsedTriage.autoClose) {
        if (closedItemIds.has(action.inboxItemId)) continue;
        const item = inboxItemById.get(action.inboxItemId);
        if (!item) continue;
        const res = yield* inboxBridge.closeItemAsAgent(item, action.action, action.reason);
        if (res.blocked) {
          blockedAutoCloseCount += 1;
        } else if (res.closed) {
          autoClosedCount += 1;
          closedItemIds.add(item.id);
        }
      }
    } else if (config.autoTriageMode === "suggest" && parsedTriage.autoClose.length > 0) {
      const lines: Array<string> = [];
      for (const action of parsedTriage.autoClose) {
        const item = inboxItemById.get(action.inboxItemId);
        if (!item) continue;
        lines.push(
          `- [#${item.id}] (${item.source}) ${trimCap(item.title, 100)} (建议 ${action.action}：${action.reason || "低优先级噪音"})`,
        );
      }
      if (lines.length > 0) {
        const ingestSuggest = yield* inboxBridge.ingestItems([
          {
            externalId: `personal-suggest-close:${startedMs}`,
            kind: "digest",
            title: `建议清理 ${lines.length} 条低优 Inbox 通知`,
            summary: `当前处于 suggest 模式，未自动关闭。请按需手动清理：\n${lines.slice(0, 3).join("\n")}`,
            markdown: `### 建议清理列表\n${lines.join("\n")}`,
            lane: "fyi",
            priority: "low",
            tone: "neutral",
            surfaces: ["inbox"],
          },
        ]);
        if (ingestSuggest.available && ingestSuggest.ok) {
          pushedInboxCount += 1;
        }
      }
    }

    // 4b. Execute digests (digest_and_close in auto mode; digest-only in suggest mode; skip in off mode)
    if (config.autoTriageMode !== "off") {
      for (const [idx, digest] of parsedTriage.digests.entries()) {
        const ingestDigest = yield* inboxBridge.ingestItems([
          {
            externalId: `personal-digest:${startedMs}:${idx}`,
            kind: "digest",
            title: digest.title,
            ...(digest.summary ? { summary: digest.summary } : {}),
            ...(digest.markdown ? { markdown: digest.markdown } : {}),
            lane: "fyi",
            priority: digest.priority ?? "low",
            tone: digest.tone ?? "info",
            surfaces: digest.surfaces ?? ["inbox"],
          },
        ]);
        if (ingestDigest.available && ingestDigest.ok) {
          digestCount += 1;
          pushedInboxCount += 1;
          if (config.autoTriageMode === "auto") {
            for (const itemId of digest.closeInboxItemIds) {
              if (closedItemIds.has(itemId)) continue;
              const item = inboxItemById.get(itemId);
              if (!item) continue;
              const closeRes = yield* inboxBridge.closeItemAsAgent(
                item,
                "done",
                `Merged into digest: ${digest.title}`,
              );
              if (closeRes.blocked) {
                blockedAutoCloseCount += 1;
              } else if (closeRes.closed) {
                autoClosedCount += 1;
                closedItemIds.add(item.id);
              }
            }
          }
        }
      }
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
      }
    }

    // 4d. Execute completeTaskIds
    for (const taskId of parsedTriage.completeTaskIds) {
      const updated = yield* memory
        .updateTask(taskId, { status: "done", reminded: true })
        .pipe(Effect.orElseSucceed(() => null));
      if (updated !== null) {
        completedTasksCount += 1;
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
        const activeScope = activeFocus.primaryTarget?.projectSlug ?? null;
        if (isScopePaused(activeScope)) {
          driftNudgesSuppressed += 1;
          continue;
        }
        const inCooldown =
          driftNudgeSentThisTick ||
          (Number.isFinite(lastDriftNudgeMs) &&
            startedMs - lastDriftNudgeMs < driftNudgeCooldownMs);
        if (inCooldown) {
          driftNudgesSuppressed += 1;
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
        },
      ]);

      if (ingestRes.available && ingestRes.ok) {
        pushedInboxCount += 1;
        if (push.taskId) {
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
      }
      // If ct-inbox is unavailable, deliberately leave deliveredInboxExternalId unset so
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
      if (targetTask === null && queued.sourceRef) {
        targetTask = yield* memory
          .getTaskBySourceRef(queued.sourceRef)
          .pipe(Effect.orElseSucceed(() => null));
      }
      if (targetTask === null) {
        const upserted = yield* memory
          .upsertTask({
            source: queued.inboxItemId !== undefined ? "inbox" : "reflection",
            ...(queued.sourceRef
              ? { sourceRef: queued.sourceRef }
              : queued.inboxItemId !== undefined
                ? { sourceRef: `inbox:${queued.inboxItemId}` }
                : {}),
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

      const analysisOut = yield* analyzeLock
        .withPermit(
          executeTaskAnalysisInternal({
            taskId: targetTask.id,
            reason: "Queued by heartbeat triage",
            activeFocus,
            recordStandaloneRun: false,
            additionalAnalyzedCountInTick: analyzedTasksCount,
          }),
        )
        .pipe(Effect.result);

      if (analysisOut._tag === "Success") {
        if (analysisOut.success.analyzed) {
          analyzedTasksCount += 1;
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
        }
      }
    }

    const durationMs = Math.max(0, (yield* currentNowMs()) - startedMs);
    const outcome: HeartbeatOutcome = analyzedTasksCount > 0 ? "analyzed" : "triage";
    yield* memory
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
