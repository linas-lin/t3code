import { it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type Project,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import {
  buildActiveFocusSignature,
  collectActiveFocus,
  formatLocalTimeLabel,
  isAutomatedUserMessage,
} from "./personalFocus.ts";

interface FakeThreadEntry {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly updatedAt: DateTime.Utc;
  readonly lineage: {
    readonly relationshipToParent?: string;
    readonly sideChat?: boolean;
    readonly workflowStep?: boolean;
  };
  readonly delegatedFrom?: { readonly parentThreadId: ThreadId } | null | undefined;
  readonly workflowRun?: { readonly id: string } | null | undefined;
  readonly messages: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
}

function makeMockDeps(input: {
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>;
  readonly threads: ReadonlyArray<FakeThreadEntry>;
}) {
  const projectMap = new Map(
    input.projects.map((p) => [
      p.id,
      {
        id: p.id,
        title: p.title,
        workspaceRoot: p.workspaceRoot,
      } as unknown as Project,
    ]),
  );
  const threadMap = new Map(input.threads.map((t) => [t.id, t]));

  const threadManagement = {
    listProjectThreads: () =>
      Effect.succeed(
        input.threads.map((t) => ({
          id: t.id,
          projectId: t.projectId,
          title: t.title,
          branch: t.branch,
          updatedAt: t.updatedAt,
          lineage: t.lineage,
          ...(t.delegatedFrom !== undefined ? { delegatedFrom: t.delegatedFrom } : {}),
          ...(t.workflowRun !== undefined ? { workflowRun: t.workflowRun } : {}),
        })),
      ),
    readThread: (threadId: ThreadId) => {
      const entry = threadMap.get(threadId);
      if (!entry) {
        return Effect.fail({ message: "not found" });
      }
      return Effect.succeed({
        id: entry.id,
        projectId: entry.projectId,
        title: entry.title,
        branch: entry.branch,
        updatedAt: entry.updatedAt,
        lineage: entry.lineage,
        ...(entry.delegatedFrom !== undefined ? { delegatedFrom: entry.delegatedFrom } : {}),
        ...(entry.workflowRun !== undefined ? { workflowRun: entry.workflowRun } : {}),
        messages: entry.messages,
      });
    },
    getThreadShell: (threadId: ThreadId) => {
      const entry = threadMap.get(threadId);
      if (!entry) {
        return Effect.fail({ message: "not found" });
      }
      return Effect.succeed({
        id: entry.id,
        projectId: entry.projectId,
        title: entry.title,
        branch: entry.branch,
        updatedAt: entry.updatedAt,
        lineage: entry.lineage,
        ...(entry.delegatedFrom !== undefined ? { delegatedFrom: entry.delegatedFrom } : {}),
        ...(entry.workflowRun !== undefined ? { workflowRun: entry.workflowRun } : {}),
        messages: entry.messages,
      });
    },
    getThreadRecords: (threadId: ThreadId) => {
      const entry = threadMap.get(threadId);
      if (!entry) {
        return Effect.fail({ message: "not found" });
      }
      return Effect.succeed({
        messages: entry.messages,
        runs: [],
      });
    },
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];

  const projectService = {
    getById: (id: ProjectId) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
  } as unknown as ProjectService.ProjectService["Service"];

  return { threadManagement, projectService };
}

describe("personalFocus", () => {
  it("formats local time labels with YYYY-MM-DD HH:mm weekday and UTC offset", () => {
    const label = formatLocalTimeLabel(Date.parse("2026-04-20T08:30:00.000Z"));
    expect(label).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[日一二三四五六] \(UTC[+-]\d+(?::\d{2})?\)$/,
    );
  });

  it("identifies automated user messages across external prefixes and metadata", () => {
    expect(
      isAutomatedUserMessage({
        id: "personal-heartbeat:msg:123" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "user",
      }),
    ).toBe(true);
    expect(
      isAutomatedUserMessage({
        id: "slack-relay:abc" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "user",
      }),
    ).toBe(true);
    expect(
      isAutomatedUserMessage({
        id: "msg-1" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "user",
        scheduledTaskId: "sched-1" as OrchestrationV2ConversationMessage["scheduledTaskId"],
      }),
    ).toBe(true);
    expect(
      isAutomatedUserMessage({
        id: "msg-2" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "user",
        senderThreadId: ThreadId.make("parent-1"),
      }),
    ).toBe(true);
    expect(
      isAutomatedUserMessage({
        id: "msg-3" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "system" as OrchestrationV2ConversationMessage["createdBy"],
      }),
    ).toBe(true);
    expect(
      isAutomatedUserMessage({
        id: "msg-human" as OrchestrationV2ConversationMessage["id"],
        role: "user",
        createdBy: "user",
      }),
    ).toBe(false);
  });

  it.effect(
    "filters 2h window, excludes automated/delegated/opt-out threads, sanitizes snippets, and picks primary target",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-04-20T12:00:00.000Z");
        const projA = ProjectId.make("proj-a");
        const projB = ProjectId.make("proj-b");

        const deps = makeMockDeps({
          projects: [
            { id: projA, title: "CT Studio", workspaceRoot: "/work/ct-studio" },
            { id: projB, title: "T3 Code", workspaceRoot: "/work/t3code" },
          ],
          threads: [
            {
              id: ThreadId.make("t-newest"),
              projectId: projB,
              title: "Implement heartbeat service",
              branch: "linas-lab",
              updatedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
              lineage: {},
              messages: [
                {
                  id: "u-1" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "First question",
                  createdBy: "user",
                },
                {
                  id: "u-2" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Check token ghp_1234567890abcdefghijklmnop1234567890 please",
                  createdBy: "user",
                },
              ],
            },
            {
              id: ThreadId.make("t-second"),
              projectId: projA,
              title: "Fix ct-inbox API",
              branch: "main",
              updatedAt: DateTime.makeUnsafe(nowMs - 45 * 60_000),
              lineage: {},
              messages: [
                {
                  id: "u-3" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Verify excludeSource filter",
                  createdBy: "user",
                },
              ],
            },
            {
              id: ThreadId.make("t-stale"),
              projectId: projA,
              title: "Old thread (>2h)",
              branch: "main",
              updatedAt: DateTime.makeUnsafe(nowMs - 3 * 60 * 60_000),
              lineage: {},
              messages: [
                {
                  id: "u-stale" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Too old",
                  createdBy: "user",
                },
              ],
            },
            {
              id: ThreadId.make("t-heartbeat"),
              projectId: projB,
              title: "Background heartbeat analysis",
              branch: "linas-lab",
              updatedAt: DateTime.makeUnsafe(nowMs - 2 * 60_000),
              lineage: {},
              messages: [
                {
                  id: "personal-heartbeat:msg:99" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Automated analysis prompt",
                },
              ],
            },
            {
              id: ThreadId.make("t-delegated"),
              projectId: projB,
              title: "Delegated child",
              branch: "linas-lab",
              updatedAt: DateTime.makeUnsafe(nowMs - 3 * 60_000),
              lineage: {},
              delegatedFrom: { parentThreadId: ThreadId.make("t-newest") },
              messages: [
                {
                  id: "u-del" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Delegated task",
                },
              ],
            },
            {
              id: ThreadId.make("t-workflow"),
              projectId: projB,
              title: "Workflow run",
              branch: "linas-lab",
              updatedAt: DateTime.makeUnsafe(nowMs - 4 * 60_000),
              lineage: { workflowStep: true },
              workflowRun: { id: "wf-1" },
              messages: [
                {
                  id: "u-wf" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Workflow step",
                },
              ],
            },
            {
              id: ThreadId.make("t-optout"),
              projectId: projB,
              title: "Private opted-out chat",
              branch: "linas-lab",
              updatedAt: DateTime.makeUnsafe(nowMs - 5 * 60_000),
              lineage: {},
              messages: [
                {
                  id: "u-opt" as OrchestrationV2ConversationMessage["id"],
                  role: "user",
                  text: "Do not track",
                },
              ],
            },
          ],
        });

        const snapshot = yield* collectActiveFocus({
          threadManagement: deps.threadManagement,
          projectService: deps.projectService,
          optOutThreadIds: [ThreadId.make("t-optout")],
          nowMs,
        });

        expect(snapshot.threads.map((t) => t.threadId)).toEqual([
          ThreadId.make("t-newest"),
          ThreadId.make("t-second"),
        ]);
        expect(snapshot.primaryTarget).toEqual({
          projectId: projB,
          threadId: ThreadId.make("t-newest"),
          projectSlug: "t3-code",
          branch: "linas-lab",
        });
        expect(snapshot.threads[0]?.latestUserSnippet).not.toContain("ghp_");
        expect(snapshot.threads[0]?.latestUserSnippet).toContain("[REDACTED");
        expect(snapshot.formattedBlock).toContain("[实时活跃焦点]");
        expect(snapshot.formattedBlock).toContain(
          "[t3-code] (linas-lab) Implement heartbeat service",
        );
        expect(snapshot.formattedBlock).toContain("[ct-studio] (main) Fix ct-inbox API");
        expect(snapshot.signature).toBe(buildActiveFocusSignature(snapshot.threads));
        expect(snapshot.signature.length).toBeGreaterThan(0);
      }),
  );

  it.effect(
    "returns empty focus snapshot and null primary target when no recent human threads exist",
    () =>
      Effect.gen(function* () {
        const deps = makeMockDeps({ projects: [], threads: [] });
        const snapshot = yield* collectActiveFocus({
          threadManagement: deps.threadManagement,
          projectService: deps.projectService,
          nowMs: Date.parse("2026-04-20T12:00:00.000Z"),
        });

        expect(snapshot.threads).toEqual([]);
        expect(snapshot.primaryTarget).toBeNull();
        expect(snapshot.signature).toBe("");
        expect(snapshot.formattedBlock).toContain("无活跃人类会话");
      }),
  );
});
