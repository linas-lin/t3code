import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export interface MessageCursorAnchor {
  readonly created_at: string;
  readonly message_id: string;
}

export interface MessageCursorLookupResult {
  readonly cursorFound: boolean;
  readonly anchor: MessageCursorAnchor | null;
}

export interface MessageCursorMeta {
  cursorFound?: boolean;
}

/** Look up the `(created_at, message_id)` anchor row for `afterMessageId`; missing anchors fall back to full thread messages with `cursorFound: false`. */
export function lookupMessageCursorAnchor(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  afterMessageId: string | undefined,
  cursorMeta?: MessageCursorMeta,
) {
  if (afterMessageId === undefined) {
    return Effect.succeed<MessageCursorLookupResult | undefined>(undefined);
  }
  return sql<MessageCursorAnchor>`
    SELECT created_at, message_id
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND message_id = ${afterMessageId}
    LIMIT 1
  `.pipe(
    Effect.map((rows): MessageCursorLookupResult => {
      const anchor = rows[0] ?? null;
      const cursorFound = anchor !== null;
      if (cursorMeta !== undefined) {
        cursorMeta.cursorFound = cursorFound;
      }
      return { cursorFound, anchor };
    }),
  );
}

export function buildAfterMessageWhereFragment(
  sql: SqlClient.SqlClient,
  anchor: MessageCursorAnchor | null | undefined,
): Statement.Fragment {
  if (!anchor) {
    return sql``;
  }
  return sql`AND (created_at > ${anchor.created_at} OR (created_at = ${anchor.created_at} AND message_id > ${anchor.message_id}))`;
}

export function buildMessageOrderAndLimitFragment(
  sql: SqlClient.SqlClient,
  options: {
    readonly recentMessageLimit?: number | undefined;
    readonly messageLimit?: number | undefined;
  },
): Statement.Fragment {
  if (options.recentMessageLimit !== undefined) {
    return sql`ORDER BY created_at DESC, message_id DESC LIMIT ${options.recentMessageLimit}`;
  }
  if (
    typeof options.messageLimit === "number" &&
    Number.isInteger(options.messageLimit) &&
    options.messageLimit > 0
  ) {
    return sql`ORDER BY created_at ASC, message_id ASC LIMIT ${options.messageLimit}`;
  }
  return sql`ORDER BY created_at ASC, message_id ASC`;
}
