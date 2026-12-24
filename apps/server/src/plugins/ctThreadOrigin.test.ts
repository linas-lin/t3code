import { it } from "@effect/vitest";
import { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CT_BACKGROUND_THREAD_TAG } from "@t3tools/contracts/ctBackgroundThread";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  classifyMessageOrigin,
  classifyThreadOrigin,
  isTurnContextEligibleMessage,
  loadEarliestUserMessagesByThreadIds,
  type CtOriginMessageFields,
  type CtOriginThreadShellFields,
} from "./ctThreadOrigin.ts";

function makeShell(overrides: Partial<CtOriginThreadShellFields> = {}): CtOriginThreadShellFields {
  return {
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread-1"),
      relationshipToParent: null,
    } as OrchestrationV2ThreadShell["lineage"],
    delegatedFrom: undefined,
    workflowRun: undefined,
    tags: [],
    ...overrides,
  };
}

function makeMessage(overrides: Partial<CtOriginMessageFields> = {}): CtOriginMessageFields {
  return {
    id: MessageId.make("384e46fd-90e1-44ee-82e8-45fd277abe13"),
    createdBy: "user",
    ...overrides,
  };
}

describe("ctThreadOrigin", () => {
  it("classifies direct desktop and mobile user threads as user", () => {
    expect(
      classifyThreadOrigin({
        shell: makeShell({ createdBy: "user", creationSource: "web" }),
        firstUserMessage: makeMessage(),
      }),
    ).toBe("user");

    expect(
      classifyThreadOrigin({
        shell: makeShell({ createdBy: "user", creationSource: "mobile" }),
        firstUserMessage: makeMessage(),
      }),
    ).toBe("user");
  });

  it("classifies manual UI forks of user threads as user, while forks of automated threads keep automated origin", () => {
    const forkShell = makeShell({
      createdBy: "user",
      creationSource: "web",
      lineage: {
        parentThreadId: ThreadId.make("parent-1"),
        rootThreadId: ThreadId.make("parent-1"),
        relationshipToParent: "fork",
      } as OrchestrationV2ThreadShell["lineage"],
    });

    expect(
      classifyThreadOrigin({
        shell: forkShell,
        firstUserMessage: makeMessage(),
      }),
    ).toBe("user");

    expect(
      classifyThreadOrigin({
        shell: forkShell,
        firstUserMessage: makeMessage({
          id: MessageId.make("scheduled-task-message:task-1"),
          scheduledTaskId: ScheduledTaskId.make("task-1"),
        }),
      }),
    ).toBe("scheduled");
  });

  it("classifies system-initialized shells (Welcome / V1 / ACP import) as system while empty and user once human speaks", () => {
    const systemShell = makeShell({
      createdBy: "system",
      creationSource: "server",
    });

    expect(classifyThreadOrigin({ shell: systemShell, firstUserMessage: null })).toBe("system");
    expect(classifyThreadOrigin({ shell: systemShell, firstUserMessage: makeMessage() })).toBe(
      "user",
    );
  });

  it("classifies both MCP-created and Web-UI-created scheduled tasks as scheduled", () => {
    const scheduledMsg = makeMessage({
      id: MessageId.make("scheduled-task-message:scheduled-task:warmup-b"),
      createdBy: "agent",
      scheduledTaskId: ScheduledTaskId.make("scheduled-task:warmup-b"),
    });
    expect(
      classifyThreadOrigin({
        shell: makeShell({ createdBy: "agent", creationSource: "mcp" }),
        firstUserMessage: scheduledMsg,
      }),
    ).toBe("scheduled");

    // Web-created scheduled task keeps user/web shell but first message carries scheduledTaskId.
    expect(
      classifyThreadOrigin({
        shell: makeShell({ createdBy: "user", creationSource: "web" }),
        firstUserMessage: makeMessage({
          id: MessageId.make("scheduled-task-message:daily-digest"),
          createdBy: "user",
          scheduledTaskId: ScheduledTaskId.make("daily-digest"),
        }),
      }),
    ).toBe("scheduled");
  });

  it("classifies plugin callback threads (plugin:, plugin-proxy:, plugin-ctx:, slack-relay:, personal-heartbeat:) as plugin", () => {
    for (const prefix of [
      "plugin:ct-ops:msg:1",
      "plugin-proxy:ct-slack-relay:msg:1",
      "plugin-ctx:ct-flow:msg:1",
      "slack-relay:msg:1",
      "personal-heartbeat:msg:1",
    ]) {
      expect(
        classifyThreadOrigin({
          shell: makeShell({ createdBy: "user", creationSource: "web" }),
          firstUserMessage: makeMessage({ id: MessageId.make(prefix) }),
        }),
      ).toBe("plugin");
    }

    // Background-tagged thread without loaded message still fails closed as plugin.
    expect(
      classifyThreadOrigin({
        shell: makeShell({ tags: [CT_BACKGROUND_THREAD_TAG] }),
        firstUserMessage: null,
      }),
    ).toBe("plugin");
  });

  it("distinguishes plugin-ctx: from plugin: for turnContext injection while keeping plugin origin", () => {
    const pluginSkipMsg = makeMessage({ id: MessageId.make("plugin:ct-ops:msg:1") });
    const pluginCtxMsg = makeMessage({ id: MessageId.make("plugin-ctx:ct-ops:msg:1") });

    expect(classifyMessageOrigin(pluginSkipMsg)).toBe("plugin");
    expect(classifyMessageOrigin(pluginCtxMsg)).toBe("plugin");
    expect(isTurnContextEligibleMessage(pluginSkipMsg)).toBe(false);
    expect(isTurnContextEligibleMessage(pluginCtxMsg)).toBe(true);
  });

  it("classifies agent launches, cross-machine handoffs, subagents, and workflow steps properly", () => {
    // t3_thread_launch / cross-machine handoff
    expect(
      classifyThreadOrigin({
        shell: makeShell({ createdBy: "agent", creationSource: "mcp" }),
        firstUserMessage: makeMessage({
          id: MessageId.make("mcp:launch:abc"),
          createdBy: "agent",
        }),
      }),
    ).toBe("agent");

    // Subagent
    expect(
      classifyThreadOrigin({
        shell: makeShell({
          lineage: {
            parentThreadId: ThreadId.make("p-1"),
            rootThreadId: ThreadId.make("p-1"),
            relationshipToParent: "subagent",
          } as OrchestrationV2ThreadShell["lineage"],
        }),
      }),
    ).toBe("agent");

    // Workflow run / step
    expect(
      classifyThreadOrigin({
        shell: makeShell({
          workflowRun: {
            environmentId: "env-1",
            runId: "wf-1",
            workflow: "deploy",
            step: "verify",
          } as unknown as OrchestrationV2ThreadShell["workflowRun"],
        }),
      }),
    ).toBe("workflow");
  });

  it.effect(
    "batch-loads the earliest user message per thread from SQLite even after later human takeover",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES
            ('sys-0', 't-sched', 'system', 0, '2026-12-23T06:00:00.000Z', '2026-12-23T06:00:00.000Z', '{"createdBy":"system"}'),
            ('scheduled-task-message:warmup', 't-sched', 'user', 0, '2026-12-23T06:35:00.000Z', '2026-12-23T06:35:00.000Z', '{"createdBy":"user","scheduledTaskId":"task-warmup"}'),
            ('human-takeover-1', 't-sched', 'user', 0, '2026-12-23T06:40:00.000Z', '2026-12-23T06:40:00.000Z', '{"createdBy":"user"}'),
            ('plugin-proxy:ct-slack-relay:msg:1', 't-slack', 'user', 0, '2026-12-23T02:00:00.000Z', '2026-12-23T02:00:00.000Z', '{"createdBy":"user"}'),
            ('human-uuid-1', 't-user', 'user', 0, '2026-12-23T01:00:00.000Z', '2026-12-23T01:00:00.000Z', '{"createdBy":"user"}')
        `;

        const loaded = yield* loadEarliestUserMessagesByThreadIds(sql, [
          "t-sched",
          "t-slack",
          "t-user",
          "t-empty",
        ]);

        expect(
          classifyThreadOrigin({
            shell: makeShell({ createdBy: "user", creationSource: "web" }),
            firstUserMessage: loaded.get("t-sched"),
          }),
        ).toBe("scheduled");

        expect(
          classifyThreadOrigin({
            shell: makeShell({ createdBy: "user", creationSource: "web" }),
            firstUserMessage: loaded.get("t-slack"),
          }),
        ).toBe("plugin");

        expect(
          classifyThreadOrigin({
            shell: makeShell({ createdBy: "user", creationSource: "web" }),
            firstUserMessage: loaded.get("t-user"),
          }),
        ).toBe("user");

        expect(loaded.has("t-empty")).toBe(false);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
