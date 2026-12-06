import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as PluginService from "../plugins/PluginService.ts";
import { sanitizePersonalText } from "./personalSanitizer.ts";
import type { PersonalFeedbackDimension, PersonalFeedbackRating } from "./personalTypes.ts";

const UnknownJsonSchema = Schema.fromJsonString(Schema.Unknown);
const encodeUnknownJson = Schema.encodeSync(UnknownJsonSchema);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(UnknownJsonSchema);

export const PERSONAL_AGENT_INBOX_SOURCE = "personal-agent";
const MAX_REOPEN_CHECK_ITEMS = 15;
export const MAX_CLOSE_REASON_CHARS = 300;
const DEFAULT_INBOX_BRIDGE_TIMEOUT_MS = 10_000;

export type InboxSurface = "inbox" | "threadBanner" | "threadPanel";
export type InboxTone = "neutral" | "info" | "warning" | "danger";
export type InboxLane = "action" | "fyi";
export type InboxPriority = "high" | "normal" | "low";
export type InboxAudience = "me" | "team" | "broadcast";
export type InboxStatus = "open" | "snoozed" | "closed";
export type InboxCloseAction = "done" | "mute";
export type InboxAgentPolicy = "auto" | "observe" | "ignore";

const VALID_SURFACES = new Set<InboxSurface>(["inbox", "threadBanner", "threadPanel"]);

export interface InboxItemTarget {
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly branch?: string | undefined;
  readonly onlyDraft?: boolean | undefined;
}

export type InboxItemAction =
  | {
      readonly id: string;
      readonly label: string;
      readonly kind: "focus_thread";
      readonly threadId: string;
      readonly environmentId?: string | undefined;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly kind: "url";
      readonly url: string;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly kind: "navigate_plugin";
      readonly pluginId: string;
      readonly subpath?: string | undefined;
      readonly search?: Readonly<Record<string, string>> | undefined;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly kind: "feedback";
      readonly tone?: "positive" | "neutral" | "negative" | undefined;
      readonly closeOnClick?: boolean | undefined;
      readonly payload: {
        readonly dimension: string;
        readonly rating: PersonalFeedbackRating;
        readonly targetType?: string | undefined;
        readonly targetId?: string | undefined;
        readonly threadId?: string | undefined;
        readonly scope?: string | undefined;
        readonly summary?: string | undefined;
        readonly meta?: Readonly<Record<string, unknown>> | undefined;
      };
    };

export interface BuildFeedbackActionsInput {
  readonly dimension: PersonalFeedbackDimension;
  readonly targetType?: string | undefined;
  readonly targetId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly scope?: string | undefined;
  readonly summary?: string | undefined;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  readonly closeOnClick?: boolean | undefined;
}

const FEEDBACK_LABELS_BY_DIMENSION: Record<
  PersonalFeedbackDimension,
  readonly [helpful: string, neutral: string, unhelpful: string]
> = {
  recall: ["有帮助", "一般", "不相关"],
  analyze: ["有帮助", "一般", "不准"],
  triage: ["有帮助", "一般", "误判"],
  reflection: ["准确", "一般", "有误"],
  reminder: ["有用", "一般", "打扰"],
  drift_nudge: ["有用", "一般", "打扰"],
  other: ["有帮助", "一般", "无用"],
};

export function buildFeedbackActions(
  input: BuildFeedbackActionsInput,
): ReadonlyArray<InboxItemAction> {
  const [helpfulLabel, neutralLabel, unhelpfulLabel] =
    FEEDBACK_LABELS_BY_DIMENSION[input.dimension];
  const rawSummary = input.summary?.trim();
  let safeSummary: string | undefined;
  if (rawSummary && rawSummary.length > 0) {
    const cleaned = sanitizePersonalText(rawSummary).text.replace(/\s+/g, " ").trim();
    if (cleaned.length > 0) {
      safeSummary = cleaned.length <= 200 ? cleaned : `${cleaned.slice(0, 199).trimEnd()}…`;
    }
  }
  const sharedPayload = {
    dimension: input.dimension,
    ...(input.targetType ? { targetType: input.targetType } : {}),
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(safeSummary ? { summary: safeSummary } : {}),
    ...(input.meta ? { meta: input.meta } : {}),
  };
  const closeOnClickField =
    input.closeOnClick !== undefined ? { closeOnClick: input.closeOnClick } : {};

  return [
    {
      id: "feedback-helpful",
      label: helpfulLabel,
      kind: "feedback",
      tone: "positive",
      ...closeOnClickField,
      payload: {
        ...sharedPayload,
        rating: "helpful",
      },
    },
    {
      id: "feedback-neutral",
      label: neutralLabel,
      kind: "feedback",
      tone: "neutral",
      ...closeOnClickField,
      payload: {
        ...sharedPayload,
        rating: "neutral",
      },
    },
    {
      id: "feedback-unhelpful",
      label: unhelpfulLabel,
      kind: "feedback",
      tone: "negative",
      ...closeOnClickField,
      payload: {
        ...sharedPayload,
        rating: "unhelpful",
      },
    },
  ];
}

export interface InboxItemAttachment {
  readonly name?: string | undefined;
  readonly path: string;
  readonly mime?: string | undefined;
  readonly kind?: "image" | "video" | "audio" | "html" | "csv" | "pdf" | "file" | undefined;
}

export interface InboxItemView {
  readonly id: number;
  readonly source: string;
  readonly externalId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string | null;
  readonly url: string | null;
  readonly actor: string | null;
  readonly occurredAt: string | null;
  readonly lane: InboxLane;
  readonly priority: InboxPriority;
  readonly payload: string | null;
  readonly scope: string | null;
  readonly surfaces: ReadonlyArray<InboxSurface>;
  readonly tone: InboxTone;
  readonly expiresAt: string | null;
  readonly target: InboxItemTarget | null;
  readonly pinned: boolean;
  readonly status: InboxStatus;
  readonly closeReason: string | null;
  readonly closedBy: string | null;
  readonly closedReasonDetail: string | null;
  readonly snoozeUntil: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly audience: InboxAudience;
  readonly agentPolicy: InboxAgentPolicy;
}

export interface InboxItemEventView {
  readonly id: number;
  readonly itemId: number;
  readonly type: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly detail: string | null;
  readonly at: string;
}

export interface ReopenedAgentFeedback {
  readonly item: InboxItemView;
  readonly eventId: number;
  readonly reopenedAt: string;
}

export interface PersonalInboxIngestItem {
  readonly externalId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly markdown?: string | undefined;
  readonly lane?: InboxLane | undefined;
  readonly priority?: InboxPriority | undefined;
  readonly tone?: InboxTone | undefined;
  readonly scope?: string | undefined;
  readonly surfaces?: ReadonlyArray<InboxSurface> | undefined;
  readonly target?: InboxItemTarget | undefined;
  readonly actions?: ReadonlyArray<InboxItemAction> | undefined;
  readonly attachments?: ReadonlyArray<InboxItemAttachment> | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly audience?: InboxAudience | undefined;
  readonly agentPolicy?: InboxAgentPolicy | undefined;
}

export type AutoCloseGuardrailResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export interface InboxItemsFetchResult {
  readonly available: boolean;
  readonly items: ReadonlyArray<InboxItemView>;
  readonly error?: string | undefined;
}

export interface InboxReopenFeedbackResult {
  readonly available: boolean;
  readonly feedback: ReadonlyArray<ReopenedAgentFeedback>;
  readonly error?: string | undefined;
}

export interface InboxIngestResult {
  readonly available: boolean;
  readonly ok: boolean;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly rejectedCount?: number | undefined;
  readonly error?: string | undefined;
}

export interface InboxCloseItemResult {
  readonly available: boolean;
  readonly closed: boolean;
  readonly blocked: boolean;
  readonly blockedReason?: string | undefined;
  readonly error?: string | undefined;
}

export interface PersonalInboxBridge {
  readonly fetchExternalOpenDelta: (
    updatedAfter?: string | null,
  ) => Effect.Effect<InboxItemsFetchResult>;
  readonly fetchAgentItems: () => Effect.Effect<InboxItemsFetchResult>;
  readonly fetchRecentlyReopenedFeedback: (
    updatedAfter?: string | null,
    preloadedOpenItems?: ReadonlyArray<InboxItemView>,
  ) => Effect.Effect<InboxReopenFeedbackResult>;
  readonly ingestItems: (
    items: ReadonlyArray<PersonalInboxIngestItem>,
  ) => Effect.Effect<InboxIngestResult>;
  readonly closeItemAsAgent: (
    item: InboxItemView,
    action: InboxCloseAction,
    reason: string,
  ) => Effect.Effect<InboxCloseItemResult>;
}

export interface CreatePersonalInboxBridgeDeps {
  readonly pluginService: Option.Option<
    Pick<PluginService.PluginServiceShape, "resolveCapabilityBackend">
  >;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeInboxSurfaces(raw: unknown): ReadonlyArray<InboxSurface> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return ["inbox"];
  }
  const seen = new Set<InboxSurface>();
  const out: Array<InboxSurface> = [];
  for (const entry of raw) {
    if (typeof entry === "string" && VALID_SURFACES.has(entry as InboxSurface)) {
      const surface = entry as InboxSurface;
      if (!seen.has(surface)) {
        seen.add(surface);
        out.push(surface);
      }
    }
  }
  return out.length > 0 ? out : ["inbox"];
}

function parseInboxItemView(raw: unknown): InboxItemView | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.id !== "number" ||
    !Number.isFinite(raw.id) ||
    typeof raw.source !== "string" ||
    typeof raw.externalId !== "string" ||
    typeof raw.title !== "string"
  ) {
    return null;
  }
  const lane: InboxLane = raw.lane === "action" ? "action" : "fyi";
  const priority: InboxPriority =
    raw.priority === "high" || raw.priority === "low" ? raw.priority : "normal";
  const audience: InboxAudience =
    raw.audience === "team" || raw.audience === "broadcast" ? raw.audience : "me";
  const agentPolicy: InboxAgentPolicy =
    raw.agentPolicy === "observe" || raw.agentPolicy === "ignore" ? raw.agentPolicy : "auto";
  const tone: InboxTone =
    raw.tone === "info" || raw.tone === "warning" || raw.tone === "danger" ? raw.tone : "neutral";
  const status: InboxStatus =
    raw.status === "snoozed" || raw.status === "closed" ? raw.status : "open";
  const target: InboxItemTarget | null = isRecord(raw.target)
    ? {
        ...(typeof raw.target.threadId === "string" ? { threadId: raw.target.threadId } : {}),
        ...(typeof raw.target.projectId === "string" ? { projectId: raw.target.projectId } : {}),
        ...(typeof raw.target.branch === "string" ? { branch: raw.target.branch } : {}),
        ...(typeof raw.target.onlyDraft === "boolean" ? { onlyDraft: raw.target.onlyDraft } : {}),
      }
    : null;

  return {
    id: raw.id,
    source: raw.source,
    externalId: raw.externalId,
    kind: typeof raw.kind === "string" ? raw.kind : "message",
    title: raw.title,
    summary: asNullableString(raw.summary),
    url: asNullableString(raw.url),
    actor: asNullableString(raw.actor),
    occurredAt: asNullableString(raw.occurredAt),
    lane,
    priority,
    payload: asNullableString(raw.payload),
    scope: asNullableString(raw.scope),
    surfaces: normalizeInboxSurfaces(raw.surfaces),
    tone,
    expiresAt: asNullableString(raw.expiresAt),
    target,
    pinned: raw.pinned === true,
    status,
    closeReason: asNullableString(raw.closeReason),
    closedBy: asNullableString(raw.closedBy),
    closedReasonDetail: asNullableString(raw.closedReasonDetail),
    snoozeUntil: asNullableString(raw.snoozeUntil),
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    audience,
    agentPolicy,
  };
}

function parseInboxItemEventView(raw: unknown): InboxItemEventView | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.id !== "number" ||
    !Number.isFinite(raw.id) ||
    typeof raw.itemId !== "number" ||
    !Number.isFinite(raw.itemId) ||
    typeof raw.type !== "string" ||
    typeof raw.at !== "string"
  ) {
    return null;
  }
  return {
    id: raw.id,
    itemId: raw.itemId,
    type: raw.type,
    fromStatus: asNullableString(raw.fromStatus),
    toStatus: asNullableString(raw.toStatus),
    detail: asNullableString(raw.detail),
    at: raw.at,
  };
}

function parseReopenedFromActor(detail: string | null): string | null {
  if (!detail) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(detail);
    if (isRecord(parsed) && typeof parsed.reopenedFromActor === "string") {
      return parsed.reopenedFromActor;
    }
  } catch {
    return null;
  }
  return null;
}

function isTimestampAfter(candidateIso: string, cursorIso: string | null | undefined): boolean {
  if (!cursorIso || cursorIso.trim().length === 0) {
    return true;
  }
  const candidateMs = Date.parse(candidateIso);
  const cursorMs = Date.parse(cursorIso);
  if (Number.isFinite(candidateMs) && Number.isFinite(cursorMs)) {
    return candidateMs > cursorMs;
  }
  return candidateIso > cursorIso;
}

/**
 * Hard code-level auto-close guardrail. Never relies on LLM compliance alone.
 */
export function canAutoCloseInboxItem(
  item: Pick<InboxItemView, "source" | "priority" | "pinned" | "lane" | "audience"> & {
    readonly agentPolicy?: InboxAgentPolicy | undefined;
  },
): AutoCloseGuardrailResult {
  const agentPolicy = item.agentPolicy ?? "auto";
  if (agentPolicy !== "auto") {
    return {
      allowed: false,
      reason: `Blocked: item agentPolicy is '${agentPolicy}' (only 'auto' items may be auto-closed).`,
    };
  }
  if (item.source === PERSONAL_AGENT_INBOX_SOURCE) {
    return {
      allowed: false,
      reason: "Blocked: cannot auto-close items created by personal-agent.",
    };
  }
  if (item.priority === "high") {
    return {
      allowed: false,
      reason: "Blocked: cannot auto-close high-priority items.",
    };
  }
  if (item.pinned === true) {
    return {
      allowed: false,
      reason: "Blocked: cannot auto-close pinned items.",
    };
  }
  if (item.lane === "action" && item.audience === "me") {
    return {
      allowed: false,
      reason: "Blocked: cannot auto-close personal action items (lane=action, audience=me).",
    };
  }
  if (item.lane === "fyi" || item.priority === "low" || item.audience !== "me") {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: "Blocked: item does not qualify for agent auto-close.",
  };
}

function formatCloseReason(reason: string): string {
  const trimmed = reason.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) {
    return "Auto-triaged by personal-agent";
  }
  return trimmed.length > MAX_CLOSE_REASON_CHARS
    ? trimmed.slice(0, MAX_CLOSE_REASON_CHARS)
    : trimmed;
}

function normalizeInboxBasePath(rawBasePath: string): string {
  const trimmed = rawBasePath.trim();
  if (trimmed.length === 0 || trimmed === "/") {
    return "";
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, "");
}

export function createPersonalInboxBridge(
  deps: CreatePersonalInboxBridgeDeps,
): PersonalInboxBridge {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_INBOX_BRIDGE_TIMEOUT_MS;

  const resolveEndpoint = Effect.fn("personalInboxBridge.resolveEndpoint")(function* () {
    if (Option.isNone(deps.pluginService)) {
      return null;
    }
    const resolved = yield* deps.pluginService.value
      .resolveCapabilityBackend("inbox")
      .pipe(
        Effect.catchCause(() =>
          Effect.logDebug(
            "inbox plugin backend unavailable for personal agent; degrading gracefully.",
          ).pipe(Effect.as(null)),
        ),
      );
    if (resolved === null) {
      return null;
    }
    return {
      pluginId: resolved.pluginId,
      endpoint: resolved.endpoint,
      basePath: normalizeInboxBasePath(resolved.basePath),
    };
  });

  const requestJson = (
    endpoint: { readonly host: string; readonly port: number; readonly token: string },
    method: "GET" | "POST",
    pathAndQuery: string,
    body?: unknown,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const headers: Record<string, string> = {
          accept: "application/json",
        };
        if (endpoint.token.length > 0) {
          headers.authorization = `Bearer ${endpoint.token}`;
          headers["x-ct-plugin-token"] = endpoint.token;
        }
        if (body !== undefined) {
          headers["content-type"] = "application/json";
        }
        const encodedBody = body !== undefined ? encodeUnknownJson(body) : undefined;
        const response = await fetchImpl(
          `http://${endpoint.host}:${endpoint.port}${pathAndQuery}`,
          {
            method,
            headers,
            ...(encodedBody !== undefined ? { body: encodedBody } : {}),
            signal,
          },
        );
        const text = await response.text();
        const parsed = text.length > 0 ? Option.getOrNull(decodeUnknownJsonOption(text)) : null;
        return {
          ok: response.ok,
          status: response.status,
          body: parsed,
          rawText: text,
        };
      },
      catch: (cause) =>
        cause instanceof Error ? cause.message : `inbox plugin request failed: ${String(cause)}`,
    }).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(`inbox plugin request timed out after ${timeoutMs}ms`),
          onSome: Effect.succeed,
        }),
      ),
    );

  const fetchItemsQueryWithTarget = Effect.fn("PersonalInboxBridge.fetchItemsQueryWithTarget")(
    function* (
      target: {
        readonly pluginId: string;
        readonly endpoint: { readonly host: string; readonly port: number; readonly token: string };
        readonly basePath: string;
      },
      queryString: string,
    ): Effect.fn.Return<InboxItemsFetchResult> {
      const itemsPath = target.basePath || "/";
      const res = yield* requestJson(target.endpoint, "GET", `${itemsPath}?${queryString}`).pipe(
        Effect.result,
      );
      if (res._tag === "Failure") {
        return { available: false, items: [], error: res.failure };
      }
      if (!res.success.ok) {
        return {
          available: true,
          items: [],
          error: `inbox plugin GET ${itemsPath} returned HTTP ${res.success.status}`,
        };
      }
      const rawItems =
        isRecord(res.success.body) && Array.isArray(res.success.body.items)
          ? res.success.body.items
          : [];
      const items: Array<InboxItemView> = [];
      for (const entry of rawItems) {
        const parsed = parseInboxItemView(entry);
        if (parsed !== null) {
          items.push(parsed);
        }
      }
      return { available: true, items };
    },
  );

  const fetchItemsQuery = Effect.fn("PersonalInboxBridge.fetchItemsQuery")(function* (
    queryString: string,
  ): Effect.fn.Return<InboxItemsFetchResult> {
    const target = yield* resolveEndpoint();
    if (target === null) {
      return { available: false, items: [] };
    }
    return yield* fetchItemsQueryWithTarget(target, queryString);
  });

  const buildExternalOpenDeltaQuery = (updatedAfter?: string | null): string => {
    const params = new URLSearchParams({
      excludeAgentPolicy: "ignore",
      status: "open",
    });
    if (updatedAfter && updatedAfter.trim().length > 0) {
      params.set("updatedAfter", updatedAfter.trim());
    }
    return params.toString();
  };

  const filterExternalOpenDelta = (result: InboxItemsFetchResult): InboxItemsFetchResult => ({
    ...result,
    items: result.items.filter(
      (item) => item.agentPolicy !== "ignore" && item.source !== PERSONAL_AGENT_INBOX_SOURCE,
    ),
  });

  const fetchExternalOpenDelta = (
    updatedAfter?: string | null,
  ): Effect.Effect<InboxItemsFetchResult> =>
    fetchItemsQuery(buildExternalOpenDeltaQuery(updatedAfter)).pipe(
      Effect.map(filterExternalOpenDelta),
    );

  const fetchAgentItems = (): Effect.Effect<InboxItemsFetchResult> => {
    const params = new URLSearchParams({
      source: PERSONAL_AGENT_INBOX_SOURCE,
    });
    return fetchItemsQuery(params.toString());
  };

  const fetchRecentlyReopenedFeedback = Effect.fn(
    "PersonalInboxBridge.fetchRecentlyReopenedFeedback",
  )(function* (
    updatedAfter?: string | null,
    preloadedOpenItems?: ReadonlyArray<InboxItemView>,
  ): Effect.fn.Return<InboxReopenFeedbackResult> {
    const target = yield* resolveEndpoint();
    if (target === null) {
      return { available: false, feedback: [] };
    }

    let candidateItems: ReadonlyArray<InboxItemView>;
    if (preloadedOpenItems !== undefined) {
      candidateItems = preloadedOpenItems;
    } else {
      const fetched = filterExternalOpenDelta(
        yield* fetchItemsQueryWithTarget(target, buildExternalOpenDeltaQuery(updatedAfter)),
      );
      if (!fetched.available) {
        return { available: false, feedback: [], error: fetched.error };
      }
      candidateItems = fetched.items;
    }

    const bounded = candidateItems
      .filter(
        (item) =>
          item.agentPolicy !== "ignore" &&
          item.source !== PERSONAL_AGENT_INBOX_SOURCE &&
          item.status === "open",
      )
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, MAX_REOPEN_CHECK_ITEMS);

    const feedback: Array<ReopenedAgentFeedback> = [];
    for (const item of bounded) {
      const res = yield* requestJson(
        target.endpoint,
        "GET",
        `${target.basePath}/${item.id}/events`,
      ).pipe(Effect.result);
      if (res._tag === "Failure" || !res.success.ok) {
        continue;
      }
      const rawEvents =
        isRecord(res.success.body) && Array.isArray(res.success.body.events)
          ? res.success.body.events
          : [];
      for (const rawEvent of rawEvents) {
        const event = parseInboxItemEventView(rawEvent);
        if (event === null) continue;
        if (event.type !== "user_reopen") continue;
        if (parseReopenedFromActor(event.detail) !== PERSONAL_AGENT_INBOX_SOURCE) continue;
        if (!isTimestampAfter(event.at, updatedAfter)) continue;
        feedback.push({
          item,
          eventId: event.id,
          reopenedAt: event.at,
        });
      }
    }

    return { available: true, feedback };
  });

  const ingestItems = Effect.fn("PersonalInboxBridge.ingestItems")(function* (
    items: ReadonlyArray<PersonalInboxIngestItem>,
  ): Effect.fn.Return<InboxIngestResult> {
    if (items.length === 0) {
      return { available: true, ok: true, inserted: 0, updated: 0, unchanged: 0 };
    }
    const target = yield* resolveEndpoint();
    if (target === null) {
      return { available: false, ok: false, inserted: 0, updated: 0, unchanged: 0 };
    }

    const normalized = items.map((item) => {
      const surfaces = normalizeInboxSurfaces(item.surfaces);
      const markdown = item.markdown?.trim();
      const summary = item.summary?.trim();
      const attachments = item.attachments?.map((att) => ({
        path: att.path,
        ...(att.name ? { name: att.name } : {}),
        ...(att.mime ? { mime: att.mime } : {}),
        ...(att.kind ? { kind: att.kind } : {}),
      }));
      return {
        source: PERSONAL_AGENT_INBOX_SOURCE,
        externalId: item.externalId,
        kind: item.kind,
        title: item.title,
        agentPolicy: item.agentPolicy ?? "ignore",
        ...(summary && summary.length > 0 ? { summary } : {}),
        ...(markdown && markdown.length > 0 ? { payload: markdown } : {}),
        lane: item.lane ?? "fyi",
        priority: item.priority ?? "normal",
        tone: item.tone ?? "info",
        ...(item.scope ? { scope: item.scope } : {}),
        surfaces,
        ...(item.target ? { target: item.target } : {}),
        ...(item.actions && item.actions.length > 0 ? { actions: item.actions.slice(0, 5) } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
        ...(item.audience ? { audience: item.audience } : {}),
      };
    });

    const ingestPath = `${target.basePath}/ingest`;
    const res = yield* requestJson(target.endpoint, "POST", ingestPath, {
      source: PERSONAL_AGENT_INBOX_SOURCE,
      items: normalized,
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return {
        available: false,
        ok: false,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        error: res.failure,
      };
    }
    if (!res.success.ok) {
      return {
        available: true,
        ok: false,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        error: `inbox plugin POST ${ingestPath} returned HTTP ${res.success.status}`,
      };
    }
    const body = isRecord(res.success.body) ? res.success.body : {};
    const inserted =
      typeof body.created === "number"
        ? body.created
        : typeof body.inserted === "number"
          ? body.inserted
          : 0;
    const updated =
      (typeof body.updated === "number" ? body.updated : 0) +
      (typeof body.reopened === "number" ? body.reopened : 0);
    const unchanged =
      typeof body.ignored === "number"
        ? body.ignored
        : typeof body.unchanged === "number"
          ? body.unchanged
          : 0;
    const rejected = Array.isArray(body.rejected) ? body.rejected : [];
    const allRejected = rejected.length >= normalized.length;
    const firstRejectError =
      rejected.length > 0 && isRecord(rejected[0]) && typeof rejected[0].error === "string"
        ? rejected[0].error
        : undefined;
    return {
      available: true,
      ok: !allRejected,
      inserted,
      updated,
      unchanged,
      ...(rejected.length > 0 ? { rejectedCount: rejected.length } : {}),
      ...(allRejected
        ? { error: firstRejectError ?? "inbox plugin rejected all ingested items." }
        : {}),
    };
  });

  const closeItemAsAgent = Effect.fn("PersonalInboxBridge.closeItemAsAgent")(function* (
    item: InboxItemView,
    action: InboxCloseAction,
    reason: string,
  ): Effect.fn.Return<InboxCloseItemResult> {
    const guardrail = canAutoCloseInboxItem(item);
    if (!guardrail.allowed) {
      return {
        available: true,
        closed: false,
        blocked: true,
        blockedReason: guardrail.reason,
      };
    }

    const target = yield* resolveEndpoint();
    if (target === null) {
      return {
        available: false,
        closed: false,
        blocked: false,
        error: "inbox plugin backend is unavailable.",
      };
    }

    const actionPath = `${target.basePath}/${item.id}/action`;
    const res = yield* requestJson(target.endpoint, "POST", actionPath, {
      action,
      actor: PERSONAL_AGENT_INBOX_SOURCE,
      reason: formatCloseReason(reason),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return {
        available: false,
        closed: false,
        blocked: false,
        error: res.failure,
      };
    }
    if (!res.success.ok) {
      return {
        available: true,
        closed: false,
        blocked: false,
        error: `inbox plugin POST ${actionPath} returned HTTP ${res.success.status}`,
      };
    }
    return {
      available: true,
      closed: true,
      blocked: false,
    };
  });

  return {
    fetchExternalOpenDelta,
    fetchAgentItems,
    fetchRecentlyReopenedFeedback,
    ingestItems,
    closeItemAsAgent,
  };
}
