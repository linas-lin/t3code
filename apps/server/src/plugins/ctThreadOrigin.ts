import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Creation-time thread origin exposed by the host thread feed so downstream
 * observers (such as `ct-personal` companion assistant) can make deterministic
 * eligibility decisions without guessing from message text or mutating later
 * when a human replies inside an automated thread.
 */
export type CtThreadOrigin = "user" | "scheduled" | "plugin" | "agent" | "workflow" | "system";

/**
 * Message ID prefixes that skip personal turn context injection.
 * Note: `plugin-ctx:` is intentionally omitted so backend plugins that pass
 * `skipPersonalContext: false` still receive turn context while remaining
 * classified as `origin: "plugin"` for shadow-session & archive ownership rules.
 */
export const CT_TURN_CONTEXT_SKIP_MESSAGE_ID_PREFIXES = [
  "plugin-proxy:",
  "plugin:",
  "personal-heartbeat:",
  "slack-relay:",
] as const;

export const CT_PLUGIN_ORIGIN_MESSAGE_ID_PREFIXES = [
  ...CT_TURN_CONTEXT_SKIP_MESSAGE_ID_PREFIXES,
  "plugin-ctx:",
] as const;

const AGENT_MESSAGE_ID_PREFIXES = ["mcp:", "message:mcp:", "message:delegated-task:"] as const;

export type CtOriginMessageFields = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "notification"
  | "delegatedCompletion"
  | "idleCompaction"
  | "workflowScript"
> & {
  readonly createdBy?: OrchestrationV2ConversationMessage["createdBy"] | undefined;
};

export type CtOriginThreadShellFields = Pick<
  OrchestrationV2ThreadShell,
  "createdBy" | "creationSource" | "lineage" | "delegatedFrom" | "workflowRun" | "tags"
>;

export function isTurnContextSkippedMessageId(messageId: string): boolean {
  return CT_TURN_CONTEXT_SKIP_MESSAGE_ID_PREFIXES.some((prefix) => messageId.startsWith(prefix));
}

export function isPluginOriginMessageId(messageId: string): boolean {
  return CT_PLUGIN_ORIGIN_MESSAGE_ID_PREFIXES.some((prefix) => messageId.startsWith(prefix));
}

/**
 * Single source of truth deciding whether a user-role message is a direct
 * human prompt eligible for personal turn context injection.
 */
export function isTurnContextEligibleMessage(message: CtOriginMessageFields): boolean {
  if (message.createdBy !== "user") return false;
  if (message.scheduledTaskId !== undefined) return false;
  if (message.senderThreadId !== undefined) return false;
  if (message.linkedSender !== undefined) return false;
  if (message.notification !== undefined) return false;
  if (message.delegatedCompletion !== undefined) return false;
  if (message.idleCompaction !== undefined) return false;
  if (message.workflowScript === true) return false;
  if (isTurnContextSkippedMessageId(message.id)) return false;
  return true;
}

/**
 * Classifies the creation origin of a single user-role message.
 */
export function classifyMessageOrigin(message: CtOriginMessageFields): CtThreadOrigin {
  if (message.scheduledTaskId !== undefined || message.id.startsWith("scheduled-task-message:")) {
    return "scheduled";
  }
  if (isPluginOriginMessageId(message.id)) {
    return "plugin";
  }
  if (message.workflowScript === true) {
    return "workflow";
  }
  if (
    message.createdBy === "agent" ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    AGENT_MESSAGE_ID_PREFIXES.some((prefix) => message.id.startsWith(prefix))
  ) {
    return "agent";
  }
  if (
    message.createdBy === "system" ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.idleCompaction !== undefined
  ) {
    return "system";
  }
  if (message.createdBy === "user" || message.createdBy === undefined) {
    return "user";
  }
  return "system";
}

/**
 * Classifies a thread's creation-time origin from shell metadata and its earliest
 * user-role message. Non-user earliest messages override `"user"` shells; empty
 * `"system"` shells stay `"system"` until a genuine human prompt arrives.
 */
export function classifyThreadOrigin(input: {
  readonly shell: CtOriginThreadShellFields;
  readonly firstUserMessage?: CtOriginMessageFields | null | undefined;
}): CtThreadOrigin {
  const { shell, firstUserMessage } = input;

  if (shell.workflowRun != null || shell.lineage?.workflowStep === true) {
    return "workflow";
  }
  if (shell.delegatedFrom != null || shell.lineage?.relationshipToParent === "subagent") {
    return "agent";
  }

  const messageOrigin = firstUserMessage != null ? classifyMessageOrigin(firstUserMessage) : null;
  if (messageOrigin !== null && messageOrigin !== "user") {
    return messageOrigin;
  }

  if (shell.createdBy === "agent") {
    return "agent";
  }

  if (shell.createdBy === "system") {
    return messageOrigin === "user" ? "user" : "system";
  }

  if (shell.createdBy === "user") {
    if (Array.isArray(shell.tags) && shell.tags.includes(CT_BACKGROUND_THREAD_TAG)) {
      return "plugin";
    }
    return "user";
  }

  return "system";
}

interface EarliestUserMessageRow {
  readonly thread_id: string;
  readonly message_id: string;
  readonly payload_json: string | null;
}

function parseEarliestUserMessageRow(row: EarliestUserMessageRow): CtOriginMessageFields {
  let payload: Record<string, unknown> = {};
  if (typeof row.payload_json === "string" && row.payload_json.length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed payload JSON degrades gracefully to message_id-based classification.
    }
  }
  const createdBy =
    payload.createdBy === "user" || payload.createdBy === "agent" || payload.createdBy === "system"
      ? payload.createdBy
      : undefined;
  return {
    id: row.message_id as OrchestrationV2ConversationMessage["id"],
    ...(createdBy !== undefined ? { createdBy } : {}),
    ...(payload.scheduledTaskId !== undefined
      ? { scheduledTaskId: payload.scheduledTaskId as CtOriginMessageFields["scheduledTaskId"] }
      : {}),
    ...(payload.senderThreadId !== undefined
      ? { senderThreadId: payload.senderThreadId as CtOriginMessageFields["senderThreadId"] }
      : {}),
    ...(payload.linkedSender !== undefined
      ? { linkedSender: payload.linkedSender as CtOriginMessageFields["linkedSender"] }
      : {}),
    ...(payload.notification !== undefined
      ? { notification: payload.notification as CtOriginMessageFields["notification"] }
      : {}),
    ...(payload.delegatedCompletion !== undefined
      ? {
          delegatedCompletion:
            payload.delegatedCompletion as CtOriginMessageFields["delegatedCompletion"],
        }
      : {}),
    ...(payload.idleCompaction !== undefined
      ? { idleCompaction: payload.idleCompaction as CtOriginMessageFields["idleCompaction"] }
      : {}),
    ...(payload.workflowScript === true ? { workflowScript: true } : {}),
  };
}

/**
 * Batch-loads the earliest `role = 'user'` message per thread from the projection
 * messages table using the `(thread_id, created_at, message_id)` index.
 */
export function loadEarliestUserMessagesByThreadIds(
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, CtOriginMessageFields>> {
  const uniqueIds = Array.from(new Set(threadIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return Effect.succeed(new Map<string, CtOriginMessageFields>());
  }
  const encodedIds = JSON.stringify(uniqueIds);
  return sql<EarliestUserMessageRow>`
    SELECT thread_id, message_id, payload_json
    FROM (
      SELECT
        thread_id,
        message_id,
        payload_json,
        ROW_NUMBER() OVER (
          PARTITION BY thread_id
          ORDER BY created_at ASC, message_id ASC
        ) AS rn
      FROM orchestration_v2_projection_messages
      WHERE role = 'user'
        AND thread_id IN (SELECT value FROM json_each(${encodedIds}))
    )
    WHERE rn = 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows): ReadonlyMap<string, CtOriginMessageFields> => {
      const map = new Map<string, CtOriginMessageFields>();
      for (const row of rows) {
        map.set(row.thread_id, parseEarliestUserMessageRow(row));
      }
      return map;
    }),
    Effect.catchCause(() => Effect.succeed(new Map<string, CtOriginMessageFields>())),
  );
}
