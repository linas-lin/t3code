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
import { PersonalMemoryService } from "./PersonalMemoryService.ts";

const ROUTE_PREFIX = "/api/personal";
const DEFAULT_SNOOZE_MINUTES = 30;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 60 * 24 * 365;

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

    return Layer.mergeAll(listRemindersRoute, mutateReminderRoute);
  }),
);
