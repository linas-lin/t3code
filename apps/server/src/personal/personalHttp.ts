import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import {
  MAX_DAILY_ANALYZE_LIMIT,
  MAX_HEARTBEAT_INTERVAL_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  PersonalHeartbeatService,
  type HeartbeatAutoTriageMode,
  type HeartbeatConfigPatch,
} from "./PersonalHeartbeatService.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";
import type {
  PersonalTaskActionKind,
  PersonalTaskListFilter,
  PersonalTaskPatchInput,
  PersonalTaskSource,
  PersonalTaskStatus,
  PersonalTaskTriggerMode,
  PersonalTaskUpsertInput,
  WorkingPriority,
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

    const patchTaskRoute = HttpRouter.add(
      "PATCH",
      `${ROUTE_PREFIX}/tasks/:id`,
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
      }),
    );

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

    const patchHeartbeatConfigRoute = HttpRouter.add(
      "PATCH",
      `${ROUTE_PREFIX}/heartbeat/config`,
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

        const patch: HeartbeatConfigPatch = {
          ...(typeof body.autoTriageMode === "string"
            ? { autoTriageMode: body.autoTriageMode as HeartbeatAutoTriageMode }
            : {}),
          ...(typeof body.intervalMs === "number" ? { intervalMs: body.intervalMs } : {}),
          ...(typeof body.dailyAnalyzeLimit === "number"
            ? { dailyAnalyzeLimit: body.dailyAnalyzeLimit }
            : {}),
        };

        return yield* heartbeatOption.value.updateConfig(patch).pipe(
          Effect.map((config) => jsonNoStore({ config })),
          Effect.catch((error) =>
            Effect.logWarning("Failed to update personal heartbeat config.", { error }).pipe(
              Effect.as(jsonNoStore({ error: error.message, code: "internal_error" }, 500)),
            ),
          ),
        );
      }),
    );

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

    return Layer.mergeAll(
      listRemindersRoute,
      mutateReminderRoute,
      listTasksRoute,
      upsertTaskRoute,
      patchTaskRoute,
      triggerTaskRoute,
      runHeartbeatRoute,
      getHeartbeatConfigRoute,
      patchHeartbeatConfigRoute,
      heartbeatStatsRoute,
    );
  }),
);
