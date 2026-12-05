import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";
import { PersonalReflectionService } from "./PersonalReflectionService.ts";
import {
  HeartbeatStatsSummary,
  MemorySearchMatch,
  PersonalFeedbackDimension,
  PersonalFeedbackRating,
  PersonalFeedbackRecord,
  PersonalFeedbackStatsSummary,
  PersonalLesson,
  PersonalNoteTarget,
  PersonalTask,
  PersonalTaskActionKind,
  PersonalTaskSource,
  PersonalTaskStatus,
  PersonalTaskTriggerMode,
  WorkingItem,
  WorkingPriority,
  WorkingUpdateAction,
} from "./personalTypes.ts";

export const PersonalTaskTriggerResult = Schema.Struct({
  taskId: Schema.String,
  triggered: Schema.Boolean,
  status: PersonalTaskStatus,
  analysisThreadId: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type PersonalTaskTriggerResult = typeof PersonalTaskTriggerResult.Type;

export interface PersonalTaskTriggerHookShape {
  readonly triggerTask: (input: {
    readonly taskId: string;
    readonly reason?: string | undefined;
    readonly callerThreadId?: string | undefined;
  }) => Effect.Effect<PersonalTaskTriggerResult, { readonly message: string }>;
}

/**
 * Optional hook provided by PersonalHeartbeatService (Step 2) so `personal_task_trigger`
 * can launch read-only background analysis on demand without coupling MCP registration.
 */
export class PersonalTaskTriggerHook extends Context.Service<
  PersonalTaskTriggerHook,
  PersonalTaskTriggerHookShape
>()("t3/personal/personalMcp/PersonalTaskTriggerHook") {}

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const ReflectionModeSchema = Schema.Literals(["incremental", "daily_compact"]);

const PersonalMemorySearchTool = Tool.make("personal_memory_search", {
  ...shared,
  description: "Search personal memory (guardrails, profile, working, lessons).",
  parameters: Schema.Struct({
    query: Schema.String,
    scope: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional project slug or 'global'." }),
    ),
    limit: Schema.optionalKey(
      Schema.Number.annotate({ description: "Max matches (1-100, default 10)." }),
    ),
  }),
  success: Schema.Struct({
    count: Schema.Number,
    matches: Schema.Array(MemorySearchMatch),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const PersonalLessonUpdateActionSchema = Schema.Literals([
  "update",
  "archive",
  "restore",
  "delete",
]);

const PersonalMemoryNoteTool = Tool.make("personal_memory_note", {
  ...shared,
  description:
    "Save a note to personal memory (auto-redacts secrets). Use target='guardrails' strictly for safety/permission hard rules or '- Pause: <all|scope> until YYYY-MM-DD'; use target='profile' for workflow habits, trade-off principles, focus changes, and preference overrides.",
  parameters: Schema.Struct({
    target: PersonalNoteTarget.annotate({
      description:
        "Memory target: 'guardrails' (safety/permission hard redlines & Pause directives only), 'profile' (workflow habits, preferences, trade-offs, focus, and preference overrides), 'lesson' (reusable pitfalls/constraints), or 'working' (follow-ups & timed reminders).",
    }),
    content: Schema.String,
    scope: Schema.optionalKey(
      Schema.String.annotate({ description: "Project slug or 'global' (lesson/working)." }),
    ),
    title: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional concise title when target is 'lesson'." }),
    ),
    keywords: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description: "Optional recall keywords when target is 'lesson'.",
      }),
    ),
    priority: Schema.optionalKey(
      WorkingPriority.annotate({
        description:
          "Working item priority. 'high' surfaces persistently in the UI reminder banner until acted on; reserve 'high' strictly for urgent/must-deliver reminders or explicit user requests, and use 'medium' for routine follow-ups.",
      }),
    ),
    expiresAt: Schema.optionalKey(
      Schema.String.annotate({ description: "ISO expiry for working items." }),
    ),
    remindAt: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Optional ISO 8601 reminder timestamp for working items; stays silent until due, then surfaces persistently in the UI reminder banner until acted on.",
      }),
    ),
  }),
  success: Schema.Struct({
    target: PersonalNoteTarget,
    path: Schema.String,
    scope: Schema.String,
    redactedCount: Schema.Number,
    workingId: Schema.NullOr(Schema.String),
    lessonId: Schema.NullOr(Schema.String),
  }),
}).annotate(Tool.Destructive, false);

const PersonalLessonUpdateTool = Tool.make("personal_lesson_update", {
  ...shared,
  description: "Update, archive, restore, or delete a structured personal lesson by ID.",
  parameters: Schema.Struct({
    id: Schema.String.annotate({ description: "Lesson ID (e.g. 'l-...')." }),
    action: Schema.optionalKey(
      PersonalLessonUpdateActionSchema.annotate({
        description: "Operation to perform (default: 'update').",
      }),
    ),
    title: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    scope: Schema.optionalKey(Schema.String),
    keywords: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    found: Schema.Boolean,
    action: PersonalLessonUpdateActionSchema,
    deleted: Schema.Boolean,
    lesson: Schema.NullOr(PersonalLesson),
  }),
}).annotate(Tool.Destructive, true);

const PersonalWorkingUpdateTool = Tool.make("personal_working_update", {
  ...shared,
  description: "Update a working memory item status.",
  parameters: Schema.Struct({
    id: Schema.String,
    action: WorkingUpdateAction,
  }),
  success: Schema.Struct({
    found: Schema.Boolean,
    item: Schema.NullOr(WorkingItem),
  }),
}).annotate(Tool.Destructive, false);

const PersonalThreadPrivacyTool = Tool.make("personal_thread_privacy", {
  ...shared,
  description: "Toggle incognito opt-out for a thread.",
  parameters: Schema.Struct({
    optOut: Schema.Boolean,
    threadId: Schema.optionalKey(
      Schema.String.annotate({ description: "Defaults to current thread." }),
    ),
  }),
  success: Schema.Struct({
    threadId: Schema.String,
    optOut: Schema.Boolean,
  }),
}).annotate(Tool.Destructive, false);

const PersonalReflectNowTool = Tool.make("personal_reflect_now", {
  ...shared,
  description: "Run personal memory reflection or compaction.",
  parameters: Schema.Struct({
    mode: Schema.optionalKey(ReflectionModeSchema),
    lookbackDays: Schema.optionalKey(
      Schema.Number.annotate({ description: "1-90 days (incremental)." }),
    ),
  }),
  success: Schema.Struct({
    mode: ReflectionModeSchema,
    skipped: Schema.Boolean,
    reason: Schema.NullOr(Schema.String),
    scannedThreads: Schema.Number,
    reflectedThreads: Schema.Number,
    updatedFiles: Schema.Array(Schema.String),
    redactedCount: Schema.Number,
    modelUsed: Schema.NullOr(Schema.String),
  }),
}).annotate(Tool.Destructive, false);

const PersonalTasksListTool = Tool.make("personal_tasks_list", {
  ...shared,
  description: "List personal tasks (reminders, pre-analyzed briefs, and on-chat analysis tasks).",
  parameters: Schema.Struct({
    statuses: Schema.optionalKey(
      Schema.Array(PersonalTaskStatus).annotate({
        description: "Optional filter by task statuses.",
      }),
    ),
    scope: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional project slug or 'global'." }),
    ),
    triggerMode: Schema.optionalKey(PersonalTaskTriggerMode),
    actionKind: Schema.optionalKey(PersonalTaskActionKind),
    source: Schema.optionalKey(PersonalTaskSource),
    limit: Schema.optionalKey(
      Schema.Number.annotate({ description: "Max tasks to return (1-200)." }),
    ),
  }),
  success: Schema.Struct({
    count: Schema.Number,
    tasks: Schema.Array(PersonalTask),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const PersonalTaskUpsertTool = Tool.make("personal_task_upsert", {
  ...shared,
  description: "Create or update a personal task (auto-redacts secrets).",
  parameters: Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(PersonalTaskSource),
    sourceRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
    title: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    scope: Schema.optionalKey(Schema.String),
    keywords: Schema.optionalKey(Schema.Array(Schema.String)),
    triggerMode: Schema.optionalKey(PersonalTaskTriggerMode),
    actionKind: Schema.optionalKey(PersonalTaskActionKind),
    priority: Schema.optionalKey(WorkingPriority),
    status: Schema.optionalKey(PersonalTaskStatus),
    remindAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
    expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
    nextRunAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
    cooldownMinutes: Schema.optionalKey(Schema.Number),
    preparedBrief: Schema.optionalKey(Schema.NullOr(Schema.String)),
    detailPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  success: Schema.Struct({
    task: PersonalTask,
  }),
}).annotate(Tool.Destructive, false);

const PersonalHeartbeatStatsTool = Tool.make("personal_heartbeat_stats", {
  ...shared,
  description: "Read 24h/7d personal heartbeat run aggregates and recent runs.",
  parameters: Schema.Struct({
    recentLimit: Schema.optionalKey(
      Schema.Number.annotate({ description: "Max recent runs to include (1-100, default 20)." }),
    ),
  }),
  success: HeartbeatStatsSummary,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const PersonalTaskTriggerTool = Tool.make("personal_task_trigger", {
  ...shared,
  description: "Trigger background read-only analysis for an existing personal task.",
  parameters: Schema.Struct({
    taskId: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  }),
  success: PersonalTaskTriggerResult,
}).annotate(Tool.Destructive, false);

const PersonalFeedbackSummaryTool = Tool.make("personal_feedback_summary", {
  ...shared,
  description:
    "Read recorded Personal Agent Inbox feedback aggregates and recent items for quality review.",
  parameters: Schema.Struct({
    days: Schema.optionalKey(
      Schema.Number.annotate({ description: "Lookback window in days (1-90, default 14)." }),
    ),
    dimension: Schema.optionalKey(
      PersonalFeedbackDimension.annotate({
        description: "Optional feedback dimension filter.",
      }),
    ),
    rating: Schema.optionalKey(
      PersonalFeedbackRating.annotate({
        description: "Optional rating filter ('helpful', 'neutral', or 'unhelpful').",
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Number.annotate({ description: "Max feedback items to return (1-200, default 50)." }),
    ),
  }),
  success: Schema.Struct({
    feedbackEnabled: Schema.Boolean,
    days: Schema.Number,
    summary: PersonalFeedbackStatsSummary,
    items: Schema.Array(PersonalFeedbackRecord),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const PersonalToolkit = Toolkit.make(
  PersonalMemorySearchTool,
  PersonalMemoryNoteTool,
  PersonalLessonUpdateTool,
  PersonalWorkingUpdateTool,
  PersonalThreadPrivacyTool,
  PersonalReflectNowTool,
  PersonalTasksListTool,
  PersonalTaskUpsertTool,
  PersonalHeartbeatStatsTool,
  PersonalTaskTriggerTool,
  PersonalFeedbackSummaryTool,
);

const personalAgentDisabledFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Personal Agent is disabled. Enable enablePersonalAgent in server settings.",
  });

const requirePersonalMemory = Effect.flatMap(
  Effect.serviceOption(PersonalMemoryService),
  Option.match({
    onNone: () =>
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Personal memory service is unavailable in this environment.",
        }),
      ),
    onSome: (service) =>
      Effect.flatMap(service.isEnabled(), (enabled) =>
        enabled ? Effect.succeed(service) : Effect.fail(personalAgentDisabledFailure()),
      ),
  }),
);

const requirePersonalReflection = Effect.flatMap(requirePersonalMemory, () =>
  Effect.flatMap(
    Effect.serviceOption(PersonalReflectionService),
    Option.match({
      onNone: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Personal reflection service is unavailable in this environment.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

const toServiceFailure = (err: { readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: err.message,
  });

const parseOptionalIsoField = (
  fieldName: string,
  value: string | null | undefined,
): Effect.Effect<string | null | undefined, OrchestratorMcpFailure> => {
  if (value === undefined) {
    return Effect.undefined;
  }
  if (value === null) {
    return Effect.succeed(null);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Effect.succeed(null);
  }
  const parsed = DateTime.make(trimmed);
  if (Option.isNone(parsed)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `${fieldName} must be a valid ISO 8601 timestamp.`,
      }),
    );
  }
  return Effect.succeed(DateTime.formatIso(parsed.value));
};

export const layerPersonalHandlers = McpToolAccess.toLayer(PersonalToolkit, {
  personal_memory_search: McpToolAccess.reads(({ query, scope, limit }) =>
    Effect.gen(function* () {
      if (
        limit !== undefined &&
        (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > 100)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "limit must be an integer between 1 and 100.",
        });
      }
      const memory = yield* requirePersonalMemory;
      const matches = yield* memory
        .searchMemory({
          query,
          ...(scope === undefined ? {} : { scope }),
          ...(limit === undefined ? {} : { limit }),
        })
        .pipe(Effect.mapError(toServiceFailure));
      return {
        count: matches.length,
        matches: [...matches],
      };
    }),
  ),
  personal_memory_note: McpToolAccess.writes(
    ({ target, content, scope, title, keywords, priority, expiresAt, remindAt }) =>
      Effect.gen(function* () {
        if (content.trim().length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "content must not be empty.",
          });
        }
        let normalizedRemindAt: string | null | undefined;
        if (remindAt !== undefined) {
          const trimmedRemindAt = remindAt.trim();
          if (trimmedRemindAt.length === 0) {
            normalizedRemindAt = null;
          } else {
            const parsedRemindAt = DateTime.make(trimmedRemindAt);
            if (Option.isNone(parsedRemindAt)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "remindAt must be a valid ISO 8601 timestamp.",
              });
            }
            normalizedRemindAt = DateTime.formatIso(parsedRemindAt.value);
          }
        }
        const memory = yield* requirePersonalMemory;
        const invocation = yield* McpInvocationContext.McpInvocationContext;
        const sourceThreadId = invocation.thread?.threadId;
        if (sourceThreadId !== undefined) {
          const isOptOut = yield* memory
            .isThreadOptOut(sourceThreadId)
            .pipe(Effect.mapError(toServiceFailure));
          if (isOptOut) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Current thread is marked private (opt-out); personal memory notes are disabled for this thread.",
            });
          }
        }
        const normalizedExpiresAt =
          expiresAt === undefined
            ? undefined
            : expiresAt.trim().length === 0
              ? null
              : expiresAt.trim();
        const result = yield* memory
          .addNote({
            target,
            content,
            ...(target === "lesson" ? { source: "agent" as const } : {}),
            ...(scope === undefined ? {} : { scope }),
            ...(title === undefined ? {} : { title }),
            ...(keywords === undefined ? {} : { keywords }),
            ...(priority === undefined ? {} : { priority }),
            ...(normalizedExpiresAt === undefined ? {} : { expiresAt: normalizedExpiresAt }),
            ...(normalizedRemindAt === undefined ? {} : { remindAt: normalizedRemindAt }),
            ...(sourceThreadId === undefined ? {} : { sourceThreadId }),
          })
          .pipe(Effect.mapError(toServiceFailure));
        return {
          target: result.target,
          path: result.path,
          scope: result.scope,
          redactedCount: result.redactedCount,
          workingId: result.workingItem?.id ?? null,
          lessonId: result.lessonId ?? null,
        };
      }),
  ),
  personal_lesson_update: McpToolAccess.writes(({ id, action, title, body, scope, keywords }) =>
    Effect.gen(function* () {
      const trimmedId = id.trim();
      if (trimmedId.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "id must not be empty.",
        });
      }
      const resolvedAction = action ?? "update";
      const memory = yield* requirePersonalMemory;
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const sourceThreadId = invocation.thread?.threadId;
      if (sourceThreadId !== undefined) {
        const isOptOut = yield* memory
          .isThreadOptOut(sourceThreadId)
          .pipe(Effect.mapError(toServiceFailure));
        if (isOptOut) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Current thread is marked private (opt-out); personal lesson updates are disabled for this thread.",
          });
        }
      }

      if (resolvedAction === "delete") {
        const deleteRes = yield* memory
          .deleteLesson(trimmedId)
          .pipe(Effect.mapError(toServiceFailure));
        return {
          found: deleteRes.deleted,
          action: "delete" as const,
          deleted: deleteRes.deleted,
          lesson: null,
        };
      }

      if (resolvedAction === "archive") {
        const res = yield* memory
          .updateLesson(
            trimmedId,
            {
              status: "archived",
              ...(sourceThreadId !== undefined ? { sourceThreadIds: [sourceThreadId] } : {}),
            },
            `archive lesson (${trimmedId})`,
          )
          .pipe(Effect.mapError(toServiceFailure));
        const lesson = res?.lesson ?? null;
        return {
          found: lesson !== null,
          action: "archive" as const,
          deleted: false,
          lesson,
        };
      }

      if (resolvedAction === "restore") {
        const res = yield* memory
          .updateLesson(
            trimmedId,
            {
              status: "active",
              ...(sourceThreadId !== undefined ? { sourceThreadIds: [sourceThreadId] } : {}),
            },
            `restore lesson (${trimmedId})`,
          )
          .pipe(Effect.mapError(toServiceFailure));
        const lesson = res?.lesson ?? null;
        return {
          found: lesson !== null,
          action: "restore" as const,
          deleted: false,
          lesson,
        };
      }

      if (title !== undefined && title.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "title must not be empty.",
        });
      }
      if (body !== undefined && body.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "body must not be empty.",
        });
      }
      if (scope !== undefined && scope.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "scope must not be empty.",
        });
      }
      if (
        title === undefined &&
        body === undefined &&
        scope === undefined &&
        keywords === undefined
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "update action requires at least one of title, body, scope, or keywords.",
        });
      }

      const res = yield* memory
        .updateLesson(trimmedId, {
          ...(title !== undefined ? { title: title.trim() } : {}),
          ...(body !== undefined ? { body: body.trim() } : {}),
          ...(scope !== undefined ? { scope: scope.trim() } : {}),
          ...(keywords !== undefined ? { keywords } : {}),
          ...(sourceThreadId !== undefined ? { sourceThreadIds: [sourceThreadId] } : {}),
        })
        .pipe(Effect.mapError(toServiceFailure));
      return {
        found: res !== null,
        action: "update" as const,
        deleted: false,
        lesson: res?.lesson ?? null,
      };
    }),
  ),
  personal_working_update: McpToolAccess.writes(({ id, action }) =>
    Effect.gen(function* () {
      const trimmedId = id.trim();
      if (trimmedId.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "id must not be empty.",
        });
      }
      const memory = yield* requirePersonalMemory;
      const item = yield* memory
        .updateWorkingItem(trimmedId, action)
        .pipe(Effect.mapError(toServiceFailure));
      return {
        found: item !== null,
        item,
      };
    }),
  ),
  personal_thread_privacy: McpToolAccess.writes(({ optOut, threadId }) =>
    Effect.gen(function* () {
      const trimmedThreadId = threadId?.trim();
      if (threadId !== undefined && trimmedThreadId === "") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "threadId must not be empty.",
        });
      }
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const callerThreadId = invocation.thread?.threadId;
      if (
        callerThreadId !== undefined &&
        trimmedThreadId !== undefined &&
        trimmedThreadId !== callerThreadId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Cannot change privacy state for a different thread from this session.",
        });
      }
      const resolvedThreadId = trimmedThreadId ?? callerThreadId;
      if (resolvedThreadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "threadId is required when not called from a T3 thread.",
        });
      }
      const memory = yield* requirePersonalMemory;
      yield* memory
        .setThreadOptOut(resolvedThreadId, optOut)
        .pipe(Effect.mapError(toServiceFailure));
      return {
        threadId: resolvedThreadId,
        optOut,
      };
    }),
  ),
  personal_reflect_now: McpToolAccess.writes(({ mode, lookbackDays }) =>
    Effect.gen(function* () {
      if (
        lookbackDays !== undefined &&
        (!Number.isFinite(lookbackDays) ||
          !Number.isInteger(lookbackDays) ||
          lookbackDays < 1 ||
          lookbackDays > 90)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "lookbackDays must be an integer between 1 and 90.",
        });
      }
      const reflection = yield* requirePersonalReflection;
      const result = yield* reflection
        .reflectNow({
          ...(mode === undefined ? {} : { mode }),
          ...(lookbackDays === undefined ? {} : { lookbackDays }),
        })
        .pipe(Effect.mapError(toServiceFailure));
      return {
        mode: result.mode,
        skipped: result.skipped,
        reason: result.reason ?? null,
        scannedThreads: result.scannedThreads,
        reflectedThreads: result.reflectedThreads,
        updatedFiles: [...result.updatedFiles],
        redactedCount: result.redactedCount,
        modelUsed: result.modelUsed ?? null,
      };
    }),
  ),
  personal_tasks_list: McpToolAccess.reads(
    ({ statuses, scope, triggerMode, actionKind, source, limit }) =>
      Effect.gen(function* () {
        if (
          limit !== undefined &&
          (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > 200)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "limit must be an integer between 1 and 200.",
          });
        }
        const memory = yield* requirePersonalMemory;
        const tasks = yield* memory
          .listTasks({
            ...(statuses === undefined ? {} : { status: statuses }),
            ...(scope === undefined ? {} : { scope }),
            ...(triggerMode === undefined ? {} : { triggerMode }),
            ...(actionKind === undefined ? {} : { actionKind }),
            ...(source === undefined ? {} : { source }),
            ...(limit === undefined ? {} : { limit }),
          })
          .pipe(Effect.mapError(toServiceFailure));
        return {
          count: tasks.length,
          tasks: [...tasks],
        };
      }),
  ),
  personal_task_upsert: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      if (input.title.trim().length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "title must not be empty.",
        });
      }
      if (
        input.cooldownMinutes !== undefined &&
        (!Number.isFinite(input.cooldownMinutes) ||
          !Number.isInteger(input.cooldownMinutes) ||
          input.cooldownMinutes < 0)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "cooldownMinutes must be a non-negative integer.",
        });
      }
      const remindAt = yield* parseOptionalIsoField("remindAt", input.remindAt);
      const expiresAt = yield* parseOptionalIsoField("expiresAt", input.expiresAt);
      const nextRunAt = yield* parseOptionalIsoField("nextRunAt", input.nextRunAt);

      const memory = yield* requirePersonalMemory;
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const sourceThreadId = invocation.thread?.threadId;
      if (sourceThreadId !== undefined) {
        const isOptOut = yield* memory
          .isThreadOptOut(sourceThreadId)
          .pipe(Effect.mapError(toServiceFailure));
        if (isOptOut) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Current thread is marked private (opt-out); personal task updates are disabled for this thread.",
          });
        }
      }

      const task = yield* memory
        .upsertTask({
          ...(input.id === undefined ? {} : { id: input.id }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.sourceRef === undefined ? {} : { sourceRef: input.sourceRef }),
          title: input.title,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          ...(input.keywords === undefined ? {} : { keywords: input.keywords }),
          ...(input.triggerMode === undefined ? {} : { triggerMode: input.triggerMode }),
          ...(input.actionKind === undefined ? {} : { actionKind: input.actionKind }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(remindAt === undefined ? {} : { remindAt }),
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(nextRunAt === undefined ? {} : { nextRunAt }),
          ...(input.cooldownMinutes === undefined
            ? {}
            : { cooldownMinutes: input.cooldownMinutes }),
          ...(input.preparedBrief === undefined ? {} : { preparedBrief: input.preparedBrief }),
          ...(input.detailPath === undefined ? {} : { detailPath: input.detailPath }),
          ...(sourceThreadId === undefined ? {} : { sourceThreadIds: [sourceThreadId] }),
        })
        .pipe(Effect.mapError(toServiceFailure));
      return { task };
    }),
  ),
  personal_heartbeat_stats: McpToolAccess.reads(({ recentLimit }) =>
    Effect.gen(function* () {
      if (
        recentLimit !== undefined &&
        (!Number.isFinite(recentLimit) ||
          !Number.isInteger(recentLimit) ||
          recentLimit < 1 ||
          recentLimit > 100)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "recentLimit must be an integer between 1 and 100.",
        });
      }
      const memory = yield* requirePersonalMemory;
      return yield* memory
        .getHeartbeatStats(undefined, recentLimit)
        .pipe(Effect.mapError(toServiceFailure));
    }),
  ),
  personal_task_trigger: McpToolAccess.writes(({ taskId, reason }) =>
    Effect.gen(function* () {
      const trimmedId = taskId.trim();
      if (trimmedId.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "taskId must not be empty.",
        });
      }
      const memory = yield* requirePersonalMemory;
      const task = yield* memory.getTask(trimmedId).pipe(Effect.mapError(toServiceFailure));
      if (task === null) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Personal task not found: ${trimmedId}`,
        });
      }
      const hookOption = yield* Effect.serviceOption(PersonalTaskTriggerHook);
      if (Option.isNone(hookOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "Personal task background execution (PersonalHeartbeatService) is not available in this environment.",
        });
      }
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      return yield* hookOption.value
        .triggerTask({
          taskId: trimmedId,
          ...(reason === undefined ? {} : { reason }),
          ...(invocation.thread?.threadId === undefined
            ? {}
            : { callerThreadId: invocation.thread.threadId }),
        })
        .pipe(Effect.mapError(toServiceFailure));
    }),
  ),
  personal_feedback_summary: McpToolAccess.reads(({ days, dimension, rating, limit }) =>
    Effect.gen(function* () {
      if (
        days !== undefined &&
        (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 90)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "days must be an integer between 1 and 90.",
        });
      }
      if (
        limit !== undefined &&
        (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > 200)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "limit must be an integer between 1 and 200.",
        });
      }
      const resolvedDays = days ?? 14;
      const memory = yield* requirePersonalMemory;
      const feedbackEnabled = yield* memory.isFeedbackEnabled();
      const [summary, items] = yield* Effect.all([
        memory.getFeedbackStats({ days: resolvedDays }),
        memory.listFeedback({
          days: resolvedDays,
          ...(dimension === undefined ? {} : { dimension }),
          ...(rating === undefined ? {} : { rating }),
          ...(limit === undefined ? {} : { limit }),
        }),
      ]).pipe(Effect.mapError(toServiceFailure));
      return {
        feedbackEnabled,
        days: resolvedDays,
        summary,
        items: [...items],
      };
    }),
  ),
});
