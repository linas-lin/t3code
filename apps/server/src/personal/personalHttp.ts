import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ModelSelection,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import {
  MAX_ANALYSIS_TIMEOUT_MS,
  MAX_DAILY_ANALYZE_LIMIT,
  MAX_HEARTBEAT_INTERVAL_MS,
  MIN_ANALYSIS_TIMEOUT_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  PersonalHeartbeatService,
  type HeartbeatAutoTriageMode,
  type HeartbeatConfigPatch,
} from "./PersonalHeartbeatService.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";
import { PersonalReflectionService } from "./PersonalReflectionService.ts";
import type { ReflectionMode } from "./personalReflector.ts";
import {
  parsePersonalFeedbackRequestBody,
  type PersonalActivityKind,
  type PersonalActivityListFilter,
  type PersonalActivityOutcome,
  type PersonalFeedbackDimension,
  type PersonalFeedbackListFilter,
  type PersonalFeedbackRating,
  type PersonalLessonPatchInput,
  type PersonalLessonStatus,
  type PersonalNoteTarget,
  type PersonalTaskActionKind,
  type PersonalTaskListFilter,
  type PersonalTaskPatchInput,
  type PersonalTaskSource,
  type PersonalTaskStatus,
  type PersonalTaskTriggerMode,
  type PersonalTaskUpsertInput,
  type WorkingPriority,
} from "./personalTypes.ts";

const ROUTE_PREFIX = "/api/personal";
const DEFAULT_SNOOZE_MINUTES = 30;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 60 * 24 * 365;

const VALID_TASK_STATUSES = new Set<PersonalTaskStatus>([
  "pending",
  "running",
  "ready",
  "snoozed",
  "done",
  "dismissed",
]);
const VALID_TASK_SOURCES = new Set<PersonalTaskSource>([
  "inbox",
  "reflection",
  "user",
  "migrated_working",
]);
const VALID_TRIGGER_MODES = new Set<PersonalTaskTriggerMode>(["auto", "on_chat"]);
const VALID_ACTION_KINDS = new Set<PersonalTaskActionKind>(["remind", "analyze"]);
const VALID_PRIORITIES = new Set<WorkingPriority>(["high", "medium", "low"]);
const VALID_AUTO_TRIAGE_MODES = new Set<HeartbeatAutoTriageMode>(["auto", "suggest", "off"]);
const VALID_ACTIVITY_KINDS = new Set<PersonalActivityKind>([
  "heartbeat",
  "analyze",
  "reflection",
  "memory",
]);
const VALID_ACTIVITY_OUTCOMES = new Set<PersonalActivityOutcome>([
  "acted",
  "noop",
  "suppressed",
  "error",
]);
const VALID_NOTE_TARGETS = new Set<PersonalNoteTarget>([
  "lesson",
  "guardrails",
  "profile",
  "working",
]);
const VALID_LESSON_STATUSES = new Set<PersonalLessonStatus>(["active", "archived"]);
const VALID_REFLECTION_MODES = new Set<ReflectionMode>(["incremental", "daily_compact"]);
const VALID_FEEDBACK_RATINGS = new Set<PersonalFeedbackRating>(["helpful", "neutral", "unhelpful"]);
const VALID_FEEDBACK_DIMENSIONS = new Set<PersonalFeedbackDimension>([
  "recall",
  "analyze",
  "triage",
  "reflection",
  "reminder",
  "drift_nudge",
  "other",
]);
const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);

function parseOptionalIso(
  value: unknown,
  fieldName: string,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false, error: `Field "${fieldName}" must be an ISO 8601 string or null.` };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  const parsed = DateTime.make(trimmed);
  if (Option.isNone(parsed)) {
    return { ok: false, error: `Field "${fieldName}" must be a valid ISO 8601 string.` };
  }
  return { ok: true, value: DateTime.formatIso(parsed.value) };
}

const requireSessionWithScope = Effect.fn("personalHttp.requireSessionWithScope")(function* (
  requiredScope: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  return session;
});

const jsonNoStore = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const memory = yield* PersonalMemoryService;
    const heartbeatOption = yield* Effect.serviceOption(PersonalHeartbeatService);
    const reflectionOption = yield* Effect.serviceOption(PersonalReflectionService);

    const listRemindersRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/reminders`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, reminders: [] });
        }
        return yield* memory.listDueReminders().pipe(
          Effect.map((reminders) => jsonNoStore({ enabled: true, reminders })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to list due personal reminders.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const mutateReminderRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/reminders/:id`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }

        const params = yield* HttpRouter.params;
        const id = params.id?.trim() ?? "";
        if (id.length === 0) {
          return jsonNoStore({ error: "Missing reminder id.", code: "invalid_request" }, 400);
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body) || typeof body.action !== "string") {
          return jsonNoStore(
            {
              error: 'Request body must include "action": "done", "dismiss", or "snooze".',
              code: "invalid_request",
            },
            400,
          );
        }

        if (body.action === "done" || body.action === "dismiss") {
          const action = body.action;
          return yield* memory.updateWorkingItem(id, action).pipe(
            Effect.map((item) =>
              item === null
                ? jsonNoStore({ error: "Reminder not found.", code: "not_found" }, 404)
                : jsonNoStore({ item }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Failed to update personal reminder.", { id, action, error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
        }

        if (body.action === "snooze") {
          let targetRemindAt: string;
          if (body.remindAt !== undefined) {
            if (typeof body.remindAt !== "string" || body.remindAt.trim().length === 0) {
              return jsonNoStore(
                {
                  error: 'Field "remindAt" must be a valid ISO 8601 string.',
                  code: "invalid_request",
                },
                400,
              );
            }
            const parsed = DateTime.make(body.remindAt.trim());
            if (Option.isNone(parsed)) {
              return jsonNoStore(
                {
                  error: 'Field "remindAt" must be a valid ISO 8601 string.',
                  code: "invalid_request",
                },
                400,
              );
            }
            targetRemindAt = DateTime.formatIso(parsed.value);
          } else {
            const rawMinutes =
              body.snoozeMinutes === undefined ? DEFAULT_SNOOZE_MINUTES : body.snoozeMinutes;
            if (
              typeof rawMinutes !== "number" ||
              !Number.isFinite(rawMinutes) ||
              rawMinutes < MIN_SNOOZE_MINUTES ||
              rawMinutes > MAX_SNOOZE_MINUTES
            ) {
              return jsonNoStore(
                {
                  error: `Field "snoozeMinutes" must be a number between ${MIN_SNOOZE_MINUTES} and ${MAX_SNOOZE_MINUTES}.`,
                  code: "invalid_request",
                },
                400,
              );
            }
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            targetRemindAt = DateTime.formatIso(
              DateTime.makeUnsafe(nowMs + Math.round(rawMinutes) * 60_000),
            );
          }

          return yield* memory.snoozeWorkingItem(id, targetRemindAt).pipe(
            Effect.map((item) =>
              item === null
                ? jsonNoStore({ error: "Reminder not found.", code: "not_found" }, 404)
                : jsonNoStore({ item }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Failed to snooze personal reminder.", {
                id,
                targetRemindAt,
                error,
              }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
        }

        return jsonNoStore(
          {
            error: 'Field "action" must be "done", "dismiss", or "snooze".',
            code: "invalid_request",
          },
          400,
        );
      }),
    );

    const listTasksRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/tasks`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, tasks: [] });
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");
        const statusParam = url.searchParams.get("status")?.trim() ?? "";
        let statuses: Array<PersonalTaskStatus> | undefined;
        if (statusParam.length > 0) {
          statuses = [];
          for (const raw of statusParam.split(",")) {
            const token = raw.trim() as PersonalTaskStatus;
            if (token.length === 0) continue;
            if (!VALID_TASK_STATUSES.has(token)) {
              return jsonNoStore(
                { error: `Invalid status filter: ${token}`, code: "invalid_request" },
                400,
              );
            }
            statuses.push(token);
          }
        }

        const scopeParam = url.searchParams.get("scope")?.trim();
        const triggerModeParam = url.searchParams.get("triggerMode")?.trim();
        if (
          triggerModeParam !== undefined &&
          triggerModeParam.length > 0 &&
          !VALID_TRIGGER_MODES.has(triggerModeParam as PersonalTaskTriggerMode)
        ) {
          return jsonNoStore(
            { error: `Invalid triggerMode filter: ${triggerModeParam}`, code: "invalid_request" },
            400,
          );
        }

        const actionKindParam = url.searchParams.get("actionKind")?.trim();
        if (
          actionKindParam !== undefined &&
          actionKindParam.length > 0 &&
          !VALID_ACTION_KINDS.has(actionKindParam as PersonalTaskActionKind)
        ) {
          return jsonNoStore(
            { error: `Invalid actionKind filter: ${actionKindParam}`, code: "invalid_request" },
            400,
          );
        }

        const sourceParam = url.searchParams.get("source")?.trim();
        if (
          sourceParam !== undefined &&
          sourceParam.length > 0 &&
          !VALID_TASK_SOURCES.has(sourceParam as PersonalTaskSource)
        ) {
          return jsonNoStore(
            { error: `Invalid source filter: ${sourceParam}`, code: "invalid_request" },
            400,
          );
        }

        const limitParam = url.searchParams.get("limit")?.trim();
        let limit: number | undefined;
        if (limitParam !== undefined && limitParam.length > 0) {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
            return jsonNoStore(
              {
                error: 'Query parameter "limit" must be an integer between 1 and 500.',
                code: "invalid_request",
              },
              400,
            );
          }
          limit = parsedLimit;
        }

        const filter: PersonalTaskListFilter = {
          ...(statuses !== undefined && statuses.length > 0 ? { status: statuses } : {}),
          ...(scopeParam !== undefined && scopeParam.length > 0 ? { scope: scopeParam } : {}),
          ...(triggerModeParam !== undefined && triggerModeParam.length > 0
            ? { triggerMode: triggerModeParam as PersonalTaskTriggerMode }
            : {}),
          ...(actionKindParam !== undefined && actionKindParam.length > 0
            ? { actionKind: actionKindParam as PersonalTaskActionKind }
            : {}),
          ...(sourceParam !== undefined && sourceParam.length > 0
            ? { source: sourceParam as PersonalTaskSource }
            : {}),
          ...(limit !== undefined ? { limit } : {}),
        };

        return yield* memory.listTasks(filter).pipe(
          Effect.map((tasks) => jsonNoStore({ enabled: true, tasks })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to list personal tasks.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const upsertTaskRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/tasks`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body) || typeof body.title !== "string" || body.title.trim().length === 0) {
          return jsonNoStore(
            {
              error: 'Request body must include a non-empty string "title".',
              code: "invalid_request",
            },
            400,
          );
        }

        if (
          body.source !== undefined &&
          (typeof body.source !== "string" ||
            !VALID_TASK_SOURCES.has(body.source as PersonalTaskSource))
        ) {
          return jsonNoStore({ error: 'Invalid "source" value.', code: "invalid_request" }, 400);
        }
        if (
          body.triggerMode !== undefined &&
          (typeof body.triggerMode !== "string" ||
            !VALID_TRIGGER_MODES.has(body.triggerMode as PersonalTaskTriggerMode))
        ) {
          return jsonNoStore(
            { error: 'Invalid "triggerMode" value.', code: "invalid_request" },
            400,
          );
        }
        if (
          body.actionKind !== undefined &&
          (typeof body.actionKind !== "string" ||
            !VALID_ACTION_KINDS.has(body.actionKind as PersonalTaskActionKind))
        ) {
          return jsonNoStore(
            { error: 'Invalid "actionKind" value.', code: "invalid_request" },
            400,
          );
        }
        if (
          body.priority !== undefined &&
          (typeof body.priority !== "string" ||
            !VALID_PRIORITIES.has(body.priority as WorkingPriority))
        ) {
          return jsonNoStore({ error: 'Invalid "priority" value.', code: "invalid_request" }, 400);
        }
        if (
          body.status !== undefined &&
          (typeof body.status !== "string" ||
            !VALID_TASK_STATUSES.has(body.status as PersonalTaskStatus))
        ) {
          return jsonNoStore({ error: 'Invalid "status" value.', code: "invalid_request" }, 400);
        }
        if (
          body.cooldownMinutes !== undefined &&
          (typeof body.cooldownMinutes !== "number" ||
            !Number.isInteger(body.cooldownMinutes) ||
            body.cooldownMinutes < 0)
        ) {
          return jsonNoStore(
            {
              error: 'Field "cooldownMinutes" must be a non-negative integer.',
              code: "invalid_request",
            },
            400,
          );
        }
        if (
          body.keywords !== undefined &&
          (!Array.isArray(body.keywords) || !body.keywords.every((k) => typeof k === "string"))
        ) {
          return jsonNoStore(
            { error: 'Field "keywords" must be an array of strings.', code: "invalid_request" },
            400,
          );
        }

        const remindAtRes = parseOptionalIso(body.remindAt, "remindAt");
        if (!remindAtRes.ok) {
          return jsonNoStore({ error: remindAtRes.error, code: "invalid_request" }, 400);
        }
        const expiresAtRes = parseOptionalIso(body.expiresAt, "expiresAt");
        if (!expiresAtRes.ok) {
          return jsonNoStore({ error: expiresAtRes.error, code: "invalid_request" }, 400);
        }
        const nextRunAtRes = parseOptionalIso(body.nextRunAt, "nextRunAt");
        if (!nextRunAtRes.ok) {
          return jsonNoStore({ error: nextRunAtRes.error, code: "invalid_request" }, 400);
        }

        const upsertInput: PersonalTaskUpsertInput = {
          ...(typeof body.id === "string" && body.id.trim().length > 0
            ? { id: body.id.trim() }
            : {}),
          ...(typeof body.source === "string" ? { source: body.source as PersonalTaskSource } : {}),
          ...(body.sourceRef === null || typeof body.sourceRef === "string"
            ? { sourceRef: body.sourceRef }
            : {}),
          title: body.title,
          ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
          ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
          ...(Array.isArray(body.keywords) ? { keywords: body.keywords as Array<string> } : {}),
          ...(typeof body.triggerMode === "string"
            ? { triggerMode: body.triggerMode as PersonalTaskTriggerMode }
            : {}),
          ...(typeof body.actionKind === "string"
            ? { actionKind: body.actionKind as PersonalTaskActionKind }
            : {}),
          ...(typeof body.priority === "string"
            ? { priority: body.priority as WorkingPriority }
            : {}),
          ...(typeof body.status === "string" ? { status: body.status as PersonalTaskStatus } : {}),
          ...(typeof body.reminded === "boolean" ? { reminded: body.reminded } : {}),
          ...(remindAtRes.value !== undefined ? { remindAt: remindAtRes.value } : {}),
          ...(expiresAtRes.value !== undefined ? { expiresAt: expiresAtRes.value } : {}),
          ...(nextRunAtRes.value !== undefined ? { nextRunAt: nextRunAtRes.value } : {}),
          ...(typeof body.cooldownMinutes === "number"
            ? { cooldownMinutes: body.cooldownMinutes }
            : {}),
          ...(body.preparedBrief === null || typeof body.preparedBrief === "string"
            ? { preparedBrief: body.preparedBrief }
            : {}),
          ...(body.detailPath === null || typeof body.detailPath === "string"
            ? { detailPath: body.detailPath }
            : {}),
        };

        return yield* memory.upsertTask(upsertInput).pipe(
          Effect.map((task) => jsonNoStore({ task })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to upsert personal task.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const handlePatchTask = Effect.gen(function* () {
      yield* requireSessionWithScope(AuthOrchestrationOperateScope);
      const enabled = yield* memory.isEnabled();
      if (!enabled) {
        return jsonNoStore(
          { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
          409,
        );
      }

      const params = yield* HttpRouter.params;
      const id = params.id?.trim() ?? "";
      if (id.length === 0) {
        return jsonNoStore({ error: "Missing task id.", code: "invalid_request" }, 400);
      }

      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
      if (!isRecord(body)) {
        return jsonNoStore(
          { error: "Request body must be a JSON object.", code: "invalid_request" },
          400,
        );
      }

      if (
        body.title !== undefined &&
        (typeof body.title !== "string" || body.title.trim().length === 0)
      ) {
        return jsonNoStore(
          { error: 'Field "title" must be a non-empty string.', code: "invalid_request" },
          400,
        );
      }
      if (
        body.source !== undefined &&
        (typeof body.source !== "string" ||
          !VALID_TASK_SOURCES.has(body.source as PersonalTaskSource))
      ) {
        return jsonNoStore({ error: 'Invalid "source" value.', code: "invalid_request" }, 400);
      }
      if (
        body.triggerMode !== undefined &&
        (typeof body.triggerMode !== "string" ||
          !VALID_TRIGGER_MODES.has(body.triggerMode as PersonalTaskTriggerMode))
      ) {
        return jsonNoStore({ error: 'Invalid "triggerMode" value.', code: "invalid_request" }, 400);
      }
      if (
        body.actionKind !== undefined &&
        (typeof body.actionKind !== "string" ||
          !VALID_ACTION_KINDS.has(body.actionKind as PersonalTaskActionKind))
      ) {
        return jsonNoStore({ error: 'Invalid "actionKind" value.', code: "invalid_request" }, 400);
      }
      if (
        body.priority !== undefined &&
        (typeof body.priority !== "string" ||
          !VALID_PRIORITIES.has(body.priority as WorkingPriority))
      ) {
        return jsonNoStore({ error: 'Invalid "priority" value.', code: "invalid_request" }, 400);
      }
      if (
        body.status !== undefined &&
        (typeof body.status !== "string" ||
          !VALID_TASK_STATUSES.has(body.status as PersonalTaskStatus))
      ) {
        return jsonNoStore({ error: 'Invalid "status" value.', code: "invalid_request" }, 400);
      }
      if (
        body.cooldownMinutes !== undefined &&
        (typeof body.cooldownMinutes !== "number" ||
          !Number.isInteger(body.cooldownMinutes) ||
          body.cooldownMinutes < 0)
      ) {
        return jsonNoStore(
          {
            error: 'Field "cooldownMinutes" must be a non-negative integer.',
            code: "invalid_request",
          },
          400,
        );
      }
      if (
        body.keywords !== undefined &&
        (!Array.isArray(body.keywords) || !body.keywords.every((k) => typeof k === "string"))
      ) {
        return jsonNoStore(
          { error: 'Field "keywords" must be an array of strings.', code: "invalid_request" },
          400,
        );
      }

      const remindAtRes = parseOptionalIso(body.remindAt, "remindAt");
      if (!remindAtRes.ok) {
        return jsonNoStore({ error: remindAtRes.error, code: "invalid_request" }, 400);
      }
      const expiresAtRes = parseOptionalIso(body.expiresAt, "expiresAt");
      if (!expiresAtRes.ok) {
        return jsonNoStore({ error: expiresAtRes.error, code: "invalid_request" }, 400);
      }
      const nextRunAtRes = parseOptionalIso(body.nextRunAt, "nextRunAt");
      if (!nextRunAtRes.ok) {
        return jsonNoStore({ error: nextRunAtRes.error, code: "invalid_request" }, 400);
      }

      const patch: PersonalTaskPatchInput = {
        ...(typeof body.source === "string" ? { source: body.source as PersonalTaskSource } : {}),
        ...(body.sourceRef === null || typeof body.sourceRef === "string"
          ? { sourceRef: body.sourceRef }
          : {}),
        ...(typeof body.title === "string" ? { title: body.title.trim() } : {}),
        ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
        ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
        ...(Array.isArray(body.keywords) ? { keywords: body.keywords as Array<string> } : {}),
        ...(typeof body.triggerMode === "string"
          ? { triggerMode: body.triggerMode as PersonalTaskTriggerMode }
          : {}),
        ...(typeof body.actionKind === "string"
          ? { actionKind: body.actionKind as PersonalTaskActionKind }
          : {}),
        ...(typeof body.priority === "string"
          ? { priority: body.priority as WorkingPriority }
          : {}),
        ...(typeof body.status === "string" ? { status: body.status as PersonalTaskStatus } : {}),
        ...(typeof body.reminded === "boolean" ? { reminded: body.reminded } : {}),
        ...(remindAtRes.value !== undefined ? { remindAt: remindAtRes.value } : {}),
        ...(expiresAtRes.value !== undefined ? { expiresAt: expiresAtRes.value } : {}),
        ...(nextRunAtRes.value !== undefined ? { nextRunAt: nextRunAtRes.value } : {}),
        ...(typeof body.cooldownMinutes === "number"
          ? { cooldownMinutes: body.cooldownMinutes }
          : {}),
        ...(body.preparedBrief === null || typeof body.preparedBrief === "string"
          ? { preparedBrief: body.preparedBrief }
          : {}),
        ...(body.detailPath === null || typeof body.detailPath === "string"
          ? { detailPath: body.detailPath }
          : {}),
      };

      return yield* memory.updateTask(id, patch).pipe(
        Effect.map((task) =>
          task === null
            ? jsonNoStore({ error: "Task not found.", code: "not_found" }, 404)
            : jsonNoStore({ task }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Failed to patch personal task.", { id, error }).pipe(
            Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
          ),
        ),
      );
    });

    // Desktop renderer sends cross-origin requests; server CORS only permits GET/POST/OPTIONS.
    // Expose POST alongside PATCH for browser/desktop compatibility.
    const postTaskPatchRoute = HttpRouter.add("POST", `${ROUTE_PREFIX}/tasks/:id`, handlePatchTask);
    const patchTaskRoute = HttpRouter.add("PATCH", `${ROUTE_PREFIX}/tasks/:id`, handlePatchTask);

    const triggerTaskRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/tasks/:id/trigger`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }
        if (Option.isNone(heartbeatOption)) {
          return jsonNoStore(
            { error: "Personal heartbeat service is unavailable.", code: "service_unavailable" },
            503,
          );
        }

        const params = yield* HttpRouter.params;
        const id = params.id?.trim() ?? "";
        if (id.length === 0) {
          return jsonNoStore({ error: "Missing task id.", code: "invalid_request" }, 400);
        }

        const existing = yield* memory
          .getTask(id)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to load task before trigger.", { id, error }).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        if (existing === undefined) {
          return jsonNoStore({ error: "Failed to load task.", code: "internal_error" }, 500);
        }
        if (existing === null) {
          return jsonNoStore({ error: "Task not found.", code: "not_found" }, 404);
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const reason =
          isRecord(body) && typeof body.reason === "string" && body.reason.trim().length > 0
            ? body.reason.trim()
            : undefined;
        const force = isRecord(body) && typeof body.force === "boolean" ? body.force : undefined;

        return yield* heartbeatOption.value
          .triggerTaskAnalysis({
            taskId: id,
            ...(reason !== undefined ? { reason } : {}),
            ...(force !== undefined ? { force } : {}),
          })
          .pipe(
            Effect.map((result) => jsonNoStore({ result })),
            Effect.catch((error) =>
              Effect.logWarning("Failed to trigger personal task analysis.", { id, error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
      }),
    );

    const runHeartbeatRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/heartbeat/run`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }
        if (Option.isNone(heartbeatOption)) {
          return jsonNoStore(
            { error: "Personal heartbeat service is unavailable.", code: "service_unavailable" },
            503,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const force = isRecord(body) && typeof body.force === "boolean" ? body.force : false;

        return yield* heartbeatOption.value.runHeartbeatNow({ force }).pipe(
          Effect.map((result) => jsonNoStore({ result })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to run personal heartbeat.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const getHeartbeatConfigRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/heartbeat/config`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, config: null });
        }
        if (Option.isNone(heartbeatOption)) {
          return jsonNoStore(
            { error: "Personal heartbeat service is unavailable.", code: "service_unavailable" },
            503,
          );
        }
        return yield* heartbeatOption.value.getConfig().pipe(
          Effect.map((config) => jsonNoStore({ enabled: true, config })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to read personal heartbeat config.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const handlePatchConfig = Effect.gen(function* () {
      yield* requireSessionWithScope(AuthOrchestrationOperateScope);
      const enabled = yield* memory.isEnabled();
      if (!enabled) {
        return jsonNoStore(
          { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
          409,
        );
      }

      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
      if (!isRecord(body)) {
        return jsonNoStore(
          { error: "Request body must be a JSON object.", code: "invalid_request" },
          400,
        );
      }

      if (
        body.autoTriageMode !== undefined &&
        (typeof body.autoTriageMode !== "string" ||
          !VALID_AUTO_TRIAGE_MODES.has(body.autoTriageMode as HeartbeatAutoTriageMode))
      ) {
        return jsonNoStore(
          {
            error: 'Field "autoTriageMode" must be "auto", "suggest", or "off".',
            code: "invalid_request",
          },
          400,
        );
      }
      if (
        body.intervalMs !== undefined &&
        (typeof body.intervalMs !== "number" ||
          !Number.isInteger(body.intervalMs) ||
          body.intervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
          body.intervalMs > MAX_HEARTBEAT_INTERVAL_MS)
      ) {
        return jsonNoStore(
          {
            error: `Field "intervalMs" must be an integer between ${MIN_HEARTBEAT_INTERVAL_MS} and ${MAX_HEARTBEAT_INTERVAL_MS}.`,
            code: "invalid_request",
          },
          400,
        );
      }
      if (
        body.dailyAnalyzeLimit !== undefined &&
        (typeof body.dailyAnalyzeLimit !== "number" ||
          !Number.isInteger(body.dailyAnalyzeLimit) ||
          body.dailyAnalyzeLimit < 0 ||
          body.dailyAnalyzeLimit > MAX_DAILY_ANALYZE_LIMIT)
      ) {
        return jsonNoStore(
          {
            error: `Field "dailyAnalyzeLimit" must be an integer between 0 and ${MAX_DAILY_ANALYZE_LIMIT}.`,
            code: "invalid_request",
          },
          400,
        );
      }
      if (
        body.analysisTimeoutMs !== undefined &&
        (typeof body.analysisTimeoutMs !== "number" ||
          !Number.isInteger(body.analysisTimeoutMs) ||
          body.analysisTimeoutMs < MIN_ANALYSIS_TIMEOUT_MS ||
          body.analysisTimeoutMs > MAX_ANALYSIS_TIMEOUT_MS)
      ) {
        return jsonNoStore(
          {
            error: `Field "analysisTimeoutMs" must be an integer between ${MIN_ANALYSIS_TIMEOUT_MS} and ${MAX_ANALYSIS_TIMEOUT_MS}.`,
            code: "invalid_request",
          },
          400,
        );
      }
      if (body.feedbackEnabled !== undefined && typeof body.feedbackEnabled !== "boolean") {
        return jsonNoStore(
          {
            error: 'Field "feedbackEnabled" must be a boolean.',
            code: "invalid_request",
          },
          400,
        );
      }

      const patch: HeartbeatConfigPatch = {
        ...(typeof body.autoTriageMode === "string"
          ? { autoTriageMode: body.autoTriageMode as HeartbeatAutoTriageMode }
          : {}),
        ...(typeof body.intervalMs === "number" ? { intervalMs: body.intervalMs } : {}),
        ...(typeof body.dailyAnalyzeLimit === "number"
          ? { dailyAnalyzeLimit: body.dailyAnalyzeLimit }
          : {}),
        ...(typeof body.analysisTimeoutMs === "number"
          ? { analysisTimeoutMs: body.analysisTimeoutMs }
          : {}),
        ...(typeof body.feedbackEnabled === "boolean"
          ? { feedbackEnabled: body.feedbackEnabled }
          : {}),
      };

      if (Option.isNone(heartbeatOption)) {
        return jsonNoStore(
          { error: "Personal heartbeat service is unavailable.", code: "service_unavailable" },
          503,
        );
      }

      return yield* heartbeatOption.value.updateConfig(patch).pipe(
        Effect.map((config) => jsonNoStore({ config })),
        Effect.catch((error) =>
          Effect.logWarning("Failed to update personal heartbeat config.", { error }).pipe(
            Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
          ),
        ),
      );
    });

    const postHeartbeatConfigRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/heartbeat/config`,
      handlePatchConfig,
    );
    const patchHeartbeatConfigRoute = HttpRouter.add(
      "PATCH",
      `${ROUTE_PREFIX}/heartbeat/config`,
      handlePatchConfig,
    );

    const postConfigRoute = HttpRouter.add("POST", `${ROUTE_PREFIX}/config`, handlePatchConfig);
    const patchConfigRoute = HttpRouter.add("PATCH", `${ROUTE_PREFIX}/config`, handlePatchConfig);

    const heartbeatStatsRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/heartbeat/stats`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, stats: null });
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");
        const recentLimitParam = url.searchParams.get("recentLimit")?.trim();
        let recentLimit: number | undefined;
        if (recentLimitParam !== undefined && recentLimitParam.length > 0) {
          const parsed = Number(recentLimitParam);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
            return jsonNoStore(
              {
                error: 'Query parameter "recentLimit" must be an integer between 1 and 100.',
                code: "invalid_request",
              },
              400,
            );
          }
          recentLimit = parsed;
        }
        return yield* memory.getHeartbeatStats(undefined, recentLimit).pipe(
          Effect.map((stats) => jsonNoStore({ enabled: true, stats })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to read personal heartbeat stats.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const listActivitiesRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/activity`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, items: [], total: 0, nextBeforeId: null });
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");

        const kindParam = url.searchParams.get("kind")?.trim() ?? "";
        let kinds: Array<PersonalActivityKind> | undefined;
        if (kindParam.length > 0) {
          kinds = [];
          for (const raw of kindParam.split(",")) {
            const token = raw.trim() as PersonalActivityKind;
            if (token.length === 0) continue;
            if (!VALID_ACTIVITY_KINDS.has(token)) {
              return jsonNoStore(
                { error: `Invalid kind filter: ${token}`, code: "invalid_request" },
                400,
              );
            }
            kinds.push(token);
          }
        }

        const outcomeParam = url.searchParams.get("outcome")?.trim() ?? "";
        let outcomes: Array<PersonalActivityOutcome> | undefined;
        if (outcomeParam.length > 0) {
          outcomes = [];
          for (const raw of outcomeParam.split(",")) {
            const token = raw.trim() as PersonalActivityOutcome;
            if (token.length === 0) continue;
            if (!VALID_ACTIVITY_OUTCOMES.has(token)) {
              return jsonNoStore(
                { error: `Invalid outcome filter: ${token}`, code: "invalid_request" },
                400,
              );
            }
            outcomes.push(token);
          }
        }

        const includeNoopParam = url.searchParams.get("includeNoop")?.trim();
        let includeNoop: boolean | undefined;
        if (includeNoopParam !== undefined && includeNoopParam.length > 0) {
          if (includeNoopParam === "true") {
            includeNoop = true;
          } else if (includeNoopParam === "false") {
            includeNoop = false;
          } else {
            return jsonNoStore(
              {
                error: 'Query parameter "includeNoop" must be "true" or "false".',
                code: "invalid_request",
              },
              400,
            );
          }
        }

        const scopeParam = url.searchParams.get("scope")?.trim();

        const limitParam = url.searchParams.get("limit")?.trim();
        let limit: number | undefined;
        if (limitParam !== undefined && limitParam.length > 0) {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
            return jsonNoStore(
              {
                error: 'Query parameter "limit" must be an integer between 1 and 200.',
                code: "invalid_request",
              },
              400,
            );
          }
          limit = parsedLimit;
        }

        const beforeIdParam = url.searchParams.get("beforeId")?.trim();
        let beforeId: number | undefined;
        if (beforeIdParam !== undefined && beforeIdParam.length > 0) {
          const parsedBeforeId = Number(beforeIdParam);
          if (!Number.isInteger(parsedBeforeId) || parsedBeforeId < 1) {
            return jsonNoStore(
              {
                error: 'Query parameter "beforeId" must be a positive integer.',
                code: "invalid_request",
              },
              400,
            );
          }
          beforeId = parsedBeforeId;
        }

        const filter: PersonalActivityListFilter = {
          ...(kinds !== undefined && kinds.length > 0 ? { kind: kinds } : {}),
          ...(outcomes !== undefined && outcomes.length > 0 ? { outcome: outcomes } : {}),
          ...(includeNoop !== undefined ? { includeNoop } : {}),
          ...(scopeParam !== undefined && scopeParam.length > 0 ? { scope: scopeParam } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        };

        return yield* memory.listActivities(filter).pipe(
          Effect.map((result) =>
            jsonNoStore({
              enabled: true,
              items: result.items,
              total: result.total,
              nextBeforeId: result.nextBeforeId,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to list personal activities.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const overviewRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/overview`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        const config = Option.isSome(heartbeatOption)
          ? yield* heartbeatOption.value.getConfig().pipe(Effect.orElseSucceed(() => null))
          : null;

        if (!enabled) {
          const reflectionModelSelection = yield* memory.readState().pipe(
            Effect.map((state) => state.reflectionModelSelection ?? null),
            Effect.orElseSucceed(() => null),
          );
          return jsonNoStore({
            enabled: false,
            config,
            reflectionModelSelection,
            stats: null,
            lessonStats: null,
            feedbackStats: null,
            memory: null,
          });
        }

        const stats = yield* memory.getHeartbeatStats().pipe(Effect.orElseSucceed(() => null));
        const lessonStats = yield* memory
          .getLessonRecallStats()
          .pipe(Effect.orElseSucceed(() => null));
        const feedbackStats = yield* memory
          .getFeedbackStats({ days: 14 })
          .pipe(Effect.orElseSucceed(() => null));
        const memoryOverview = yield* memory
          .readMemoryOverview()
          .pipe(Effect.orElseSucceed(() => null));
        const reflectionModelSelection =
          memoryOverview !== null
            ? (memoryOverview.state.reflectionModelSelection ?? null)
            : yield* memory.readState().pipe(
                Effect.map((state) => state.reflectionModelSelection ?? null),
                Effect.orElseSucceed(() => null),
              );

        return jsonNoStore({
          enabled: true,
          config,
          reflectionModelSelection,
          stats,
          lessonStats,
          feedbackStats,
          memory:
            memoryOverview !== null
              ? {
                  guardrails: memoryOverview.guardrails,
                  profile: memoryOverview.profile,
                  lessons: memoryOverview.lessons,
                  lessonItems: memoryOverview.lessonItems,
                  lastIncrementalAt: memoryOverview.state.lastIncrementalAt ?? null,
                  lastDailyCompactAt: memoryOverview.state.lastDailyCompactAt ?? null,
                  optOutThreadCount: memoryOverview.state.optOutThreadIds.length,
                }
              : null,
        });
      }),
    );

    const getModelRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/model`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        const modelSelection = yield* memory.readState().pipe(
          Effect.map((state) => state.reflectionModelSelection ?? null),
          Effect.orElseSucceed(() => null),
        );
        return jsonNoStore({ enabled, modelSelection });
      }),
    );

    const handlePatchModel = Effect.gen(function* () {
      yield* requireSessionWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
      if (!isRecord(body) || !("modelSelection" in body)) {
        return jsonNoStore(
          {
            error: 'Request body must include "modelSelection" (ModelSelection object or null).',
            code: "invalid_request",
          },
          400,
        );
      }

      let nextSelection: ModelSelection | null;
      if (body.modelSelection === null) {
        nextSelection = null;
      } else {
        const decoded = decodeModelSelectionOption(body.modelSelection);
        if (Option.isNone(decoded)) {
          return jsonNoStore(
            {
              error: 'Field "modelSelection" must be a valid ModelSelection object or null.',
              code: "invalid_request",
            },
            400,
          );
        }
        nextSelection = decoded.value;
      }

      return yield* memory
        .updateState((state) => ({
          ...state,
          reflectionModelSelection: nextSelection,
        }))
        .pipe(
          Effect.map((updated) =>
            jsonNoStore({ modelSelection: updated.reflectionModelSelection ?? null }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to update personal model selection.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
    });

    const postModelRoute = HttpRouter.add("POST", `${ROUTE_PREFIX}/model`, handlePatchModel);
    const patchModelRoute = HttpRouter.add("PATCH", `${ROUTE_PREFIX}/model`, handlePatchModel);

    const runReflectionRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/reflect/run`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }
        if (Option.isNone(reflectionOption)) {
          return jsonNoStore(
            { error: "Personal reflection service is unavailable.", code: "service_unavailable" },
            503,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (body !== null && !isRecord(body)) {
          return jsonNoStore(
            { error: "Request body must be a JSON object.", code: "invalid_request" },
            400,
          );
        }

        let mode: ReflectionMode | undefined;
        let lookbackDays: number | undefined;
        if (isRecord(body)) {
          if (body.mode !== undefined) {
            if (
              typeof body.mode !== "string" ||
              !VALID_REFLECTION_MODES.has(body.mode as ReflectionMode)
            ) {
              return jsonNoStore(
                {
                  error: 'Field "mode" must be "incremental" or "daily_compact".',
                  code: "invalid_request",
                },
                400,
              );
            }
            mode = body.mode as ReflectionMode;
          }
          if (body.lookbackDays !== undefined) {
            if (
              typeof body.lookbackDays !== "number" ||
              !Number.isFinite(body.lookbackDays) ||
              body.lookbackDays <= 0 ||
              body.lookbackDays > 365
            ) {
              return jsonNoStore(
                {
                  error: 'Field "lookbackDays" must be a positive number up to 365.',
                  code: "invalid_request",
                },
                400,
              );
            }
            lookbackDays = body.lookbackDays;
          }
        }

        return yield* reflectionOption.value
          .reflectNow({
            ...(mode !== undefined ? { mode } : {}),
            ...(lookbackDays !== undefined ? { lookbackDays } : {}),
          })
          .pipe(
            Effect.map((result) => jsonNoStore({ result })),
            Effect.catch((error) =>
              Effect.logWarning("Failed to run personal reflection.", { error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
      }),
    );

    const addNoteRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/notes`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (
          !isRecord(body) ||
          typeof body.content !== "string" ||
          body.content.trim().length === 0
        ) {
          return jsonNoStore(
            {
              error: 'Request body must include a non-empty string "content".',
              code: "invalid_request",
            },
            400,
          );
        }

        let target: PersonalNoteTarget = "lesson";
        if (body.target !== undefined) {
          if (
            typeof body.target !== "string" ||
            !VALID_NOTE_TARGETS.has(body.target as PersonalNoteTarget)
          ) {
            return jsonNoStore(
              {
                error: 'Field "target" must be "lesson", "guardrails", "profile", or "working".',
                code: "invalid_request",
              },
              400,
            );
          }
          target = body.target as PersonalNoteTarget;
        }

        let scope = "global";
        if (body.scope !== undefined) {
          if (typeof body.scope !== "string") {
            return jsonNoStore(
              { error: 'Field "scope" must be a string.', code: "invalid_request" },
              400,
            );
          }
          if (body.scope.trim().length > 0) {
            scope = body.scope.trim();
          }
        }

        let title: string | undefined;
        if (body.title !== undefined && body.title !== null) {
          if (typeof body.title !== "string") {
            return jsonNoStore(
              { error: 'Field "title" must be a string.', code: "invalid_request" },
              400,
            );
          }
          const trimmedTitle = body.title.trim();
          if (trimmedTitle.length > 0) {
            title = trimmedTitle;
          }
        }

        let keywords: Array<string> | undefined;
        if (body.keywords !== undefined && body.keywords !== null) {
          if (!Array.isArray(body.keywords) || !body.keywords.every((k) => typeof k === "string")) {
            return jsonNoStore(
              { error: 'Field "keywords" must be an array of strings.', code: "invalid_request" },
              400,
            );
          }
          keywords = body.keywords.map((k) => k.trim()).filter((k) => k.length > 0);
        }

        let reason: string | undefined;
        if (body.reason !== undefined && body.reason !== null) {
          if (typeof body.reason !== "string") {
            return jsonNoStore(
              { error: 'Field "reason" must be a string.', code: "invalid_request" },
              400,
            );
          }
          const trimmedReason = body.reason.trim();
          if (trimmedReason.length > 0) {
            reason = trimmedReason;
          }
        }

        return yield* memory
          .addNote({
            target,
            scope,
            content: body.content.trim(),
            ...(title !== undefined ? { title } : {}),
            ...(keywords !== undefined ? { keywords } : {}),
            ...(reason !== undefined ? { reason } : {}),
          })
          .pipe(
            Effect.map((result) => jsonNoStore({ result })),
            Effect.catch((error) =>
              Effect.logWarning("Failed to add personal note.", { error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
      }),
    );

    const listLessonsRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/lessons`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, lessons: [] });
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");
        const scopeParam = url.searchParams.get("scope")?.trim();
        const statusParam = url.searchParams.get("status")?.trim();

        let statusFilter: PersonalLessonStatus | "all" | undefined;
        if (statusParam !== undefined && statusParam.length > 0) {
          if (statusParam === "all") {
            statusFilter = "all";
          } else if (VALID_LESSON_STATUSES.has(statusParam as PersonalLessonStatus)) {
            statusFilter = statusParam as PersonalLessonStatus;
          } else {
            return jsonNoStore(
              {
                error: 'Query parameter "status" must be "active", "archived", or "all".',
                code: "invalid_request",
              },
              400,
            );
          }
        }

        return yield* memory
          .listLessons({
            ...(scopeParam !== undefined && scopeParam.length > 0 ? { scope: scopeParam } : {}),
            ...(statusFilter !== undefined ? { status: statusFilter } : {}),
          })
          .pipe(
            Effect.map((lessons) => jsonNoStore({ enabled: true, lessons })),
            Effect.catch((error) =>
              Effect.logWarning("Failed to list personal lessons.", { error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
      }),
    );

    const listLessonRecallsRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/lessons/recalls`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({ enabled: false, summary: null, recalls: [] });
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");
        const daysParam = url.searchParams.get("days")?.trim();
        const limitParam = url.searchParams.get("limit")?.trim();
        const scopeParam = url.searchParams.get("scope")?.trim();
        const matchedOnlyParam = url.searchParams.get("matchedOnly")?.trim();

        let days = 7;
        if (daysParam !== undefined && daysParam.length > 0) {
          const parsedDays = Number(daysParam);
          if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 30) {
            return jsonNoStore(
              {
                error: 'Query parameter "days" must be an integer between 1 and 30.',
                code: "invalid_request",
              },
              400,
            );
          }
          days = parsedDays;
        }

        let limit = 20;
        if (limitParam !== undefined && limitParam.length > 0) {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
            return jsonNoStore(
              {
                error: 'Query parameter "limit" must be an integer between 1 and 100.',
                code: "invalid_request",
              },
              400,
            );
          }
          limit = parsedLimit;
        }

        let matchedOnly = true;
        if (matchedOnlyParam !== undefined && matchedOnlyParam.length > 0) {
          if (matchedOnlyParam === "true") {
            matchedOnly = true;
          } else if (matchedOnlyParam === "false") {
            matchedOnly = false;
          } else {
            return jsonNoStore(
              {
                error: 'Query parameter "matchedOnly" must be "true" or "false".',
                code: "invalid_request",
              },
              400,
            );
          }
        }

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const sinceIso = DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(now) - days * 24 * 60 * 60 * 1000),
        );

        const scopedFilter =
          scopeParam !== undefined && scopeParam.length > 0 ? scopeParam : undefined;

        return yield* Effect.all(
          [
            memory.getLessonRecallStats(days, nowIso, limit, scopedFilter),
            memory.listLessonRecalls({
              ...(scopedFilter !== undefined ? { scope: scopedFilter } : {}),
              matchedOnly,
              sinceIso,
              limit,
            }),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([summary, recalls]) => jsonNoStore({ enabled: true, summary, recalls })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to list personal lesson recalls.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const createLessonRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/lessons`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore(
            { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
            409,
          );
        }

        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!isRecord(body) || typeof body.body !== "string" || body.body.trim().length === 0) {
          return jsonNoStore(
            {
              error: 'Request body must include a non-empty string "body".',
              code: "invalid_request",
            },
            400,
          );
        }

        let scope = "global";
        if (body.scope !== undefined && body.scope !== null) {
          if (typeof body.scope !== "string") {
            return jsonNoStore(
              { error: 'Field "scope" must be a string.', code: "invalid_request" },
              400,
            );
          }
          if (body.scope.trim().length > 0) {
            scope = body.scope.trim();
          }
        }

        let title: string | undefined;
        if (body.title !== undefined && body.title !== null) {
          if (typeof body.title !== "string") {
            return jsonNoStore(
              { error: 'Field "title" must be a string.', code: "invalid_request" },
              400,
            );
          }
          const trimmed = body.title.trim();
          if (trimmed.length > 0) {
            title = trimmed;
          }
        }

        let keywords: Array<string> | undefined;
        if (body.keywords !== undefined && body.keywords !== null) {
          if (!Array.isArray(body.keywords) || !body.keywords.every((k) => typeof k === "string")) {
            return jsonNoStore(
              { error: 'Field "keywords" must be an array of strings.', code: "invalid_request" },
              400,
            );
          }
          keywords = body.keywords.map((k) => k.trim()).filter((k) => k.length > 0);
        }

        return yield* memory
          .upsertLesson({
            scope,
            ...(title !== undefined ? { title } : {}),
            body: body.body.trim(),
            ...(keywords !== undefined ? { keywords } : {}),
            source: "user",
          })
          .pipe(
            Effect.map((result) =>
              jsonNoStore({
                lesson: result.lesson,
                path: result.path,
                redactedCount: result.redactedCount,
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Failed to create personal lesson.", { error }).pipe(
                Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
              ),
            ),
          );
      }),
    );

    const handlePatchLesson = Effect.gen(function* () {
      yield* requireSessionWithScope(AuthOrchestrationOperateScope);
      const enabled = yield* memory.isEnabled();
      if (!enabled) {
        return jsonNoStore(
          { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
          409,
        );
      }

      const params = yield* HttpRouter.params;
      const id = params.id?.trim() ?? "";
      if (id.length === 0) {
        return jsonNoStore({ error: "Missing lesson id.", code: "invalid_request" }, 400);
      }

      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
      if (!isRecord(body)) {
        return jsonNoStore(
          { error: "Request body must be a JSON object.", code: "invalid_request" },
          400,
        );
      }

      let title: string | undefined;
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.trim().length === 0) {
          return jsonNoStore(
            { error: 'Field "title" must be a non-empty string.', code: "invalid_request" },
            400,
          );
        }
        title = body.title.trim();
      }

      let lessonBody: string | undefined;
      if (body.body !== undefined) {
        if (typeof body.body !== "string" || body.body.trim().length === 0) {
          return jsonNoStore(
            { error: 'Field "body" must be a non-empty string.', code: "invalid_request" },
            400,
          );
        }
        lessonBody = body.body.trim();
      }

      let scope: string | undefined;
      if (body.scope !== undefined) {
        if (typeof body.scope !== "string" || body.scope.trim().length === 0) {
          return jsonNoStore(
            { error: 'Field "scope" must be a non-empty string.', code: "invalid_request" },
            400,
          );
        }
        scope = body.scope.trim();
      }

      let keywords: Array<string> | undefined;
      if (body.keywords !== undefined) {
        if (!Array.isArray(body.keywords) || !body.keywords.every((k) => typeof k === "string")) {
          return jsonNoStore(
            { error: 'Field "keywords" must be an array of strings.', code: "invalid_request" },
            400,
          );
        }
        keywords = body.keywords.map((k) => k.trim()).filter((k) => k.length > 0);
      }

      let status: PersonalLessonStatus | undefined;
      if (body.status !== undefined) {
        if (
          typeof body.status !== "string" ||
          !VALID_LESSON_STATUSES.has(body.status as PersonalLessonStatus)
        ) {
          return jsonNoStore(
            { error: 'Field "status" must be "active" or "archived".', code: "invalid_request" },
            400,
          );
        }
        status = body.status as PersonalLessonStatus;
      }

      if (
        title === undefined &&
        lessonBody === undefined &&
        scope === undefined &&
        keywords === undefined &&
        status === undefined
      ) {
        return jsonNoStore(
          {
            error:
              'Request body must specify at least one of "title", "body", "scope", "keywords", or "status".',
            code: "invalid_request",
          },
          400,
        );
      }

      const patch: PersonalLessonPatchInput = {
        ...(title !== undefined ? { title } : {}),
        ...(lessonBody !== undefined ? { body: lessonBody } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(keywords !== undefined ? { keywords } : {}),
        ...(status !== undefined ? { status } : {}),
      };

      return yield* memory.updateLesson(id, patch).pipe(
        Effect.map((result) =>
          result === null
            ? jsonNoStore({ error: "Lesson not found.", code: "not_found" }, 404)
            : jsonNoStore({
                lesson: result.lesson,
                updatedFiles: result.updatedFiles,
                redactedCount: result.redactedCount,
              }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Failed to update personal lesson.", { id, error }).pipe(
            Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
          ),
        ),
      );
    });

    const postLessonPatchRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/lessons/:id`,
      handlePatchLesson,
    );
    const patchLessonRoute = HttpRouter.add(
      "PATCH",
      `${ROUTE_PREFIX}/lessons/:id`,
      handlePatchLesson,
    );

    const handleDeleteLesson = Effect.gen(function* () {
      yield* requireSessionWithScope(AuthOrchestrationOperateScope);
      const enabled = yield* memory.isEnabled();
      if (!enabled) {
        return jsonNoStore(
          { error: "Personal Agent is disabled.", code: "personal_agent_disabled" },
          409,
        );
      }

      const params = yield* HttpRouter.params;
      const id = params.id?.trim() ?? "";
      if (id.length === 0) {
        return jsonNoStore({ error: "Missing lesson id.", code: "invalid_request" }, 400);
      }

      return yield* memory.deleteLesson(id).pipe(
        Effect.map((result) =>
          !result.deleted
            ? jsonNoStore({ error: "Lesson not found.", code: "not_found" }, 404)
            : jsonNoStore({
                deleted: true,
                id,
                updatedFiles: result.updatedFiles,
              }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Failed to delete personal lesson.", { id, error }).pipe(
            Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
          ),
        ),
      );
    });

    const postDeleteLessonRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/lessons/:id/delete`,
      handleDeleteLesson,
    );
    const deleteLessonRoute = HttpRouter.add(
      "DELETE",
      `${ROUTE_PREFIX}/lessons/:id`,
      handleDeleteLesson,
    );

    const listFeedbackRoute = HttpRouter.add(
      "GET",
      `${ROUTE_PREFIX}/feedback`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationReadScope);
        const enabled = yield* memory.isEnabled();
        if (!enabled) {
          return jsonNoStore({
            enabled: false,
            feedbackEnabled: false,
            summary: null,
            items: [],
          });
        }
        const feedbackEnabled = yield* memory.isFeedbackEnabled();

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");

        const daysParam = url.searchParams.get("days")?.trim();
        let days: number | undefined;
        if (daysParam !== undefined && daysParam.length > 0) {
          const parsedDays = Number(daysParam);
          if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 90) {
            return jsonNoStore(
              {
                error: 'Query parameter "days" must be an integer between 1 and 90.',
                code: "invalid_request",
              },
              400,
            );
          }
          days = parsedDays;
        }

        const dimensionParam = url.searchParams.get("dimension")?.trim();
        let dimension: PersonalFeedbackDimension | undefined;
        if (dimensionParam !== undefined && dimensionParam.length > 0) {
          if (!VALID_FEEDBACK_DIMENSIONS.has(dimensionParam as PersonalFeedbackDimension)) {
            return jsonNoStore(
              {
                error: `Invalid dimension filter: ${dimensionParam}`,
                code: "invalid_request",
              },
              400,
            );
          }
          dimension = dimensionParam as PersonalFeedbackDimension;
        }

        const ratingParam = url.searchParams.get("rating")?.trim();
        let rating: PersonalFeedbackRating | undefined;
        if (ratingParam !== undefined && ratingParam.length > 0) {
          if (!VALID_FEEDBACK_RATINGS.has(ratingParam as PersonalFeedbackRating)) {
            return jsonNoStore(
              {
                error: `Invalid rating filter: ${ratingParam}`,
                code: "invalid_request",
              },
              400,
            );
          }
          rating = ratingParam as PersonalFeedbackRating;
        }

        const limitParam = url.searchParams.get("limit")?.trim();
        let limit: number | undefined;
        if (limitParam !== undefined && limitParam.length > 0) {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
            return jsonNoStore(
              {
                error: 'Query parameter "limit" must be an integer between 1 and 200.',
                code: "invalid_request",
              },
              400,
            );
          }
          limit = parsedLimit;
        }

        const filter: PersonalFeedbackListFilter = {
          ...(days !== undefined ? { days } : {}),
          ...(dimension !== undefined ? { dimension } : {}),
          ...(rating !== undefined ? { rating } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };

        return yield* Effect.all([
          memory.getFeedbackStats(days !== undefined ? { days } : undefined),
          memory.listFeedback(filter),
        ]).pipe(
          Effect.map(([summary, items]) =>
            jsonNoStore({
              enabled: true,
              feedbackEnabled,
              summary,
              items,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to read personal feedback.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    const recordFeedbackRoute = HttpRouter.add(
      "POST",
      `${ROUTE_PREFIX}/feedback`,
      Effect.gen(function* () {
        yield* requireSessionWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const parsed = parsePersonalFeedbackRequestBody(body);
        if (!parsed.ok) {
          return jsonNoStore({ error: parsed.error, code: "invalid_request" }, 400);
        }

        return yield* memory.recordFeedback(parsed.value).pipe(
          Effect.map((result) =>
            jsonNoStore({
              ok: true,
              recorded: result.recorded,
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
              ...(result.feedback !== undefined ? { feedback: result.feedback } : {}),
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to record personal feedback.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

    return Layer.mergeAll(
      listRemindersRoute,
      mutateReminderRoute,
      listTasksRoute,
      upsertTaskRoute,
      postTaskPatchRoute,
      patchTaskRoute,
      triggerTaskRoute,
      runHeartbeatRoute,
      getHeartbeatConfigRoute,
      postHeartbeatConfigRoute,
      patchHeartbeatConfigRoute,
      postConfigRoute,
      patchConfigRoute,
      heartbeatStatsRoute,
      listActivitiesRoute,
      overviewRoute,
      listFeedbackRoute,
      recordFeedbackRoute,
      getModelRoute,
      postModelRoute,
      patchModelRoute,
      runReflectionRoute,
      addNoteRoute,
      listLessonsRoute,
      listLessonRecallsRoute,
      createLessonRoute,
      postLessonPatchRoute,
      patchLessonRoute,
      postDeleteLessonRoute,
      deleteLessonRoute,
    );
  }),
);
