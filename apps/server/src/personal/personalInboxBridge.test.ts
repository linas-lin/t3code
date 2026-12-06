import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import type * as PluginService from "../plugins/PluginService.ts";
import {
  buildFeedbackActions,
  canAutoCloseInboxItem,
  createPersonalInboxBridge,
  MAX_CLOSE_REASON_CHARS,
  PERSONAL_AGENT_INBOX_SOURCE,
  type InboxItemView,
} from "./personalInboxBridge.ts";

function makeInboxItem(overrides?: Partial<InboxItemView>): InboxItemView {
  return {
    id: 101,
    externalId: "ext-101",
    source: "github-assist",
    kind: "pr",
    title: "FYI: Dependabot bump",
    summary: "Minor patch update",
    url: null,
    actor: null,
    occurredAt: null,
    payload: null,
    lane: "fyi",
    priority: "normal",
    audience: "me",
    status: "open",
    surfaces: ["inbox"],
    tone: "neutral",
    expiresAt: null,
    target: null,
    pinned: false,
    snoozeUntil: null,
    closeReason: null,
    closedBy: null,
    closedReasonDetail: null,
    scope: null,
    createdAt: "2026-04-20T08:00:00.000Z",
    updatedAt: "2026-04-20T09:00:00.000Z",
    agentPolicy: "auto",
    ...overrides,
  };
}

function makeMockPluginService(
  target:
    | {
        readonly pluginId?: string;
        readonly host: string;
        readonly port: number;
        readonly token: string;
        readonly basePath?: string;
      }
    | "unavailable",
) {
  return Option.some({
    resolveCapabilityBackend: () =>
      target === "unavailable"
        ? Effect.succeed(null)
        : Effect.succeed({
            pluginId: target.pluginId ?? "custom-inbox",
            endpoint: { host: target.host, port: target.port, token: target.token },
            basePath: target.basePath ?? "/api/items",
          }),
  } as unknown as PluginService.PluginService["Service"]);
}

describe("personalInboxBridge", () => {
  describe("canAutoCloseInboxItem hard guardrail", () => {
    it("blocks non-auto agentPolicy, personal-agent own items, high priority, pinned, and action+me items", () => {
      expect(
        canAutoCloseInboxItem(
          makeInboxItem({ agentPolicy: "observe", lane: "fyi", priority: "low" }),
        ),
      ).toEqual({
        allowed: false,
        reason: "Blocked: item agentPolicy is 'observe' (only 'auto' items may be auto-closed).",
      });

      expect(
        canAutoCloseInboxItem(
          makeInboxItem({ agentPolicy: "ignore", lane: "fyi", priority: "low" }),
        ),
      ).toEqual({
        allowed: false,
        reason: "Blocked: item agentPolicy is 'ignore' (only 'auto' items may be auto-closed).",
      });

      // Defense-in-depth fallback for legacy personal-agent items without agentPolicy
      expect(
        canAutoCloseInboxItem({
          source: PERSONAL_AGENT_INBOX_SOURCE,
          lane: "fyi",
          priority: "low",
          audience: "me",
          pinned: false,
        }),
      ).toMatchObject({ allowed: false, reason: expect.stringContaining("personal-agent") });

      expect(
        canAutoCloseInboxItem(makeInboxItem({ priority: "high", lane: "fyi", audience: "team" })),
      ).toMatchObject({ allowed: false, reason: expect.stringContaining("high") });

      expect(
        canAutoCloseInboxItem(makeInboxItem({ pinned: true, lane: "fyi", priority: "low" })),
      ).toMatchObject({ allowed: false, reason: expect.stringContaining("pinned") });

      expect(
        canAutoCloseInboxItem(makeInboxItem({ lane: "action", audience: "me", priority: "low" })),
      ).toMatchObject({ allowed: false, reason: expect.stringContaining("action") });
    });

    it("allows eligible auto (or omitted agentPolicy) fyi, low-priority non-personal-action, and non-me audience items", () => {
      expect(
        canAutoCloseInboxItem(
          makeInboxItem({ agentPolicy: "auto", lane: "fyi", priority: "normal", audience: "me" }),
        ),
      ).toEqual({ allowed: true });

      expect(
        canAutoCloseInboxItem({
          source: "github-assist",
          lane: "fyi",
          priority: "normal",
          audience: "me",
          pinned: false,
        }),
      ).toEqual({ allowed: true });

      expect(
        canAutoCloseInboxItem(makeInboxItem({ lane: "action", priority: "low", audience: "team" })),
      ).toEqual({ allowed: true });

      expect(
        canAutoCloseInboxItem(
          makeInboxItem({ lane: "action", priority: "normal", audience: "broadcast" }),
        ),
      ).toEqual({ allowed: true });
    });
  });

  it.effect(
    "degrades gracefully when PluginService is absent or inbox capability is unavailable",
    () =>
      Effect.gen(function* () {
        const bridgeNone = createPersonalInboxBridge({ pluginService: Option.none() });
        expect(yield* bridgeNone.fetchExternalOpenDelta(null)).toEqual({
          available: false,
          items: [],
        });
        expect(yield* bridgeNone.fetchAgentItems()).toEqual({ available: false, items: [] });
        expect(yield* bridgeNone.fetchRecentlyReopenedFeedback(null)).toEqual({
          available: false,
          feedback: [],
        });
        expect(
          yield* bridgeNone.ingestItems([{ externalId: "x", kind: "reminder", title: "Reminder" }]),
        ).toMatchObject({ available: false, ok: false });

        const bridgeFailed = createPersonalInboxBridge({
          pluginService: makeMockPluginService("unavailable"),
        });
        expect(yield* bridgeFailed.fetchExternalOpenDelta("2026-04-20T00:00:00.000Z")).toEqual({
          available: false,
          items: [],
        });
      }),
  );

  it.effect("discovers arbitrary inbox plugin ID and routes requests via custom basePath", () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("/v2/inbox/ingest")) {
          return new Response(
            JSON.stringify({ created: 1, updated: 0, ignored: 0, rejected: [] }),
            { status: 200 },
          );
        }
        if (url.includes("/v2/inbox/101/action")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      };

      const bridge = createPersonalInboxBridge({
        pluginService: makeMockPluginService({
          pluginId: "acme-team-inbox",
          host: "127.0.0.1",
          port: 5111,
          token: "tok-custom",
          basePath: "/v2/inbox/",
        }),
        fetch: mockFetch,
      });

      const listRes = yield* bridge.fetchExternalOpenDelta(null);
      expect(listRes).toEqual({ available: true, items: [] });
      expect(requestedUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:5111\/v2\/inbox\?/);

      const ingestRes = yield* bridge.ingestItems([
        { externalId: "ext-9", kind: "reminder", title: "Custom basePath" },
      ]);
      expect(ingestRes).toEqual({
        available: true,
        ok: true,
        inserted: 1,
        updated: 0,
        unchanged: 0,
      });
      expect(requestedUrls[1]).toBe("http://127.0.0.1:5111/v2/inbox/ingest");

      const closeRes = yield* bridge.closeItemAsAgent(
        makeInboxItem({ id: 101, lane: "fyi", audience: "me" }),
        "done",
        "Auto-closed",
      );
      expect(closeRes).toEqual({ available: true, closed: true, blocked: false });
      expect(requestedUrls[2]).toBe("http://127.0.0.1:5111/v2/inbox/101/action");
    }),
  );

  it.effect(
    "enforces hard guardrail before HTTP in closeItemAsAgent and trims reason to 300 chars",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          url: string;
          method?: string;
          headers?: NonNullable<Parameters<typeof globalThis.fetch>[1]>["headers"];
          body?: string;
        }> = [];
        const mockFetch: typeof globalThis.fetch = async (input, init) => {
          calls.push({
            url: String(input),
            ...(init?.method ? { method: init.method } : {}),
            ...(init?.headers ? { headers: init.headers } : {}),
            ...(typeof init?.body === "string" ? { body: init.body } : {}),
          });
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };

        const bridge = createPersonalInboxBridge({
          pluginService: makeMockPluginService({ host: "127.0.0.1", port: 4999, token: "tok-xyz" }),
          fetch: mockFetch,
        });

        const blockedRes = yield* bridge.closeItemAsAgent(
          makeInboxItem({ id: 55, lane: "action", audience: "me", priority: "normal" }),
          "done",
          "LLM wrongly tried to close this",
        );
        expect(blockedRes.closed).toBe(false);
        expect(blockedRes.blocked).toBe(true);
        expect(calls).toHaveLength(0);

        const longReason = "a".repeat(500);
        const allowedRes = yield* bridge.closeItemAsAgent(
          makeInboxItem({ id: 56, lane: "fyi", audience: "me", priority: "low" }),
          "mute",
          longReason,
        );
        expect(allowedRes).toEqual({ available: true, closed: true, blocked: false });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe("http://127.0.0.1:4999/api/items/56/action");
        const headers = calls[0]?.headers as Record<string, string>;
        expect(headers.authorization).toBe("Bearer tok-xyz");
        expect(headers["x-ct-plugin-token"]).toBe("tok-xyz");
        const parsedBody = JSON.parse(calls[0]!.body!) as {
          action: string;
          actor: string;
          reason: string;
        };
        expect(parsedBody.action).toBe("mute");
        expect(parsedBody.actor).toBe("personal-agent");
        expect(parsedBody.reason.length).toBe(MAX_CLOSE_REASON_CHARS);
      }),
  );

  it.effect(
    "fetches external open delta, agent items, and parses reopenedFromActor negative feedback",
    () =>
      Effect.gen(function* () {
        const requestedUrls: Array<string> = [];
        const mockFetch: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.includes("/api/items/201/events")) {
            return new Response(
              JSON.stringify({
                events: [
                  {
                    id: 1,
                    itemId: 201,
                    type: "user_reopen",
                    detail: JSON.stringify({ reopenedFromActor: "personal-agent" }),
                    at: "2026-04-20T09:50:00.000Z", // older than cursor
                  },
                  {
                    id: 2,
                    itemId: 201,
                    type: "user_reopen",
                    detail: JSON.stringify({ reopenedFromActor: "user" }),
                    at: "2026-04-20T10:05:00.000Z", // not agent-closed
                  },
                  {
                    id: 3,
                    itemId: 201,
                    type: "user_reopen",
                    detail: JSON.stringify({ reopenedFromActor: "personal-agent" }),
                    at: "2026-04-20T10:10:00.000Z", // matches!
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (url.includes("source=personal-agent")) {
            return new Response(
              JSON.stringify({
                items: [
                  makeInboxItem({
                    id: 301,
                    externalId: "personal-task:t-1",
                    source: "personal-agent",
                    status: "closed",
                    closeReason: "done",
                  }),
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              items: [
                makeInboxItem({
                  id: 201,
                  source: "slack-assist",
                  title: "Incident alert in #ops",
                  updatedAt: "2026-04-20T10:10:00.000Z",
                }),
                makeInboxItem({
                  id: 202,
                  source: "ba-pulse",
                  title: "Observe-only daily report",
                  agentPolicy: "observe",
                  updatedAt: "2026-04-20T10:11:00.000Z",
                }),
                // Defensive client-side filter should drop both ignore items and legacy personal-agent items
                makeInboxItem({
                  id: 203,
                  source: "some-plugin",
                  title: "Ignored by policy",
                  agentPolicy: "ignore",
                  updatedAt: "2026-04-20T10:12:00.000Z",
                }),
                {
                  ...makeInboxItem({
                    id: 204,
                    source: PERSONAL_AGENT_INBOX_SOURCE,
                    title: "Legacy self-authored item without agentPolicy",
                    updatedAt: "2026-04-20T10:13:00.000Z",
                  }),
                  agentPolicy: undefined,
                },
              ],
            }),
            { status: 200 },
          );
        };

        const bridge = createPersonalInboxBridge({
          pluginService: makeMockPluginService({ host: "127.0.0.1", port: 4999, token: "t" }),
          fetch: mockFetch,
        });

        const delta = yield* bridge.fetchExternalOpenDelta("2026-04-20T10:00:00.000Z");
        expect(delta.available).toBe(true);
        expect(delta.items.map((item) => ({ id: item.id, agentPolicy: item.agentPolicy }))).toEqual(
          [
            { id: 201, agentPolicy: "auto" },
            { id: 202, agentPolicy: "observe" },
          ],
        );
        expect(requestedUrls[0]).toContain("excludeAgentPolicy=ignore");
        expect(requestedUrls[0]).not.toContain("excludeSource=");
        expect(requestedUrls[0]).toContain("status=open");
        expect(requestedUrls[0]).toContain("updatedAfter=2026-04-20T10%3A00%3A00.000Z");

        const agentItems = yield* bridge.fetchAgentItems();
        expect(agentItems.available).toBe(true);
        expect(agentItems.items[0]?.externalId).toBe("personal-task:t-1");

        const reopen = yield* bridge.fetchRecentlyReopenedFeedback("2026-04-20T10:00:00.000Z", [
          ...delta.items,
          makeInboxItem({ id: 299, source: "some-plugin", agentPolicy: "ignore" }),
        ]);
        expect(reopen.available).toBe(true);
        expect(reopen.feedback).toHaveLength(1);
        expect(reopen.feedback[0]).toMatchObject({
          eventId: 3,
          reopenedAt: "2026-04-20T10:10:00.000Z",
        });
        expect(reopen.feedback[0]?.item.id).toBe(201);
        expect(requestedUrls.some((url) => url.includes("/api/items/299/events"))).toBe(false);

        // Without preloadedOpenItems, resolveCapabilityBackend is called only once (not twice).
        let resolveCount = 0;
        const countedBridge = createPersonalInboxBridge({
          pluginService: Option.some({
            resolveCapabilityBackend: () => {
              resolveCount += 1;
              return Effect.succeed({
                pluginId: "ct-inbox",
                endpoint: { host: "127.0.0.1", port: 4999, token: "t" },
                basePath: "/api/items",
              });
            },
          }),
          fetch: mockFetch,
        });
        const unpreloaded = yield* countedBridge.fetchRecentlyReopenedFeedback(
          "2026-04-20T10:00:00.000Z",
        );
        expect(unpreloaded.available).toBe(true);
        expect(unpreloaded.feedback).toHaveLength(1);
        expect(resolveCount).toBe(1);
      }),
  );

  it.effect(
    "ingests items with enforced personal-agent source, default ignore agentPolicy, explicit agentPolicy override, valid surfaces, target, actions, and attachments",
    () =>
      Effect.gen(function* () {
        let sentBody: unknown = null;
        const mockFetch: typeof globalThis.fetch = async (_input, init) => {
          sentBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ inserted: 2, updated: 0, unchanged: 0 }), {
            status: 200,
          });
        };

        const bridge = createPersonalInboxBridge({
          pluginService: makeMockPluginService({ host: "127.0.0.1", port: 4999, token: "t" }),
          fetch: mockFetch,
        });

        const res = yield* bridge.ingestItems([
          {
            externalId: "personal-task:abc",
            kind: "brief",
            title: "Analysis ready",
            summary: "Summary text",
            markdown: "## Full Report\nDetails",
            lane: "fyi",
            priority: "normal",
            tone: "info",
            surfaces: ["inbox", "threadPanel"],
            target: { projectId: "p-1", threadId: "th-1" },
            actions: [
              {
                id: "open-analysis",
                label: "查看分析会话",
                kind: "focus_thread",
                threadId: "th-2",
              },
            ],
            attachments: [
              { name: "analysis.md", mime: "text/markdown", path: "/tmp/brief.md", kind: "file" },
            ],
          },
          {
            externalId: "personal-task:explicit-observe",
            kind: "brief",
            title: "Explicit observe item",
            agentPolicy: "observe",
          },
        ]);

        expect(res).toEqual({ available: true, ok: true, inserted: 2, updated: 0, unchanged: 0 });
        const payload = sentBody as { items: ReadonlyArray<Record<string, unknown>> };
        expect(payload.items).toHaveLength(2);
        expect(payload.items[0]).toMatchObject({
          externalId: "personal-task:abc",
          source: "personal-agent",
          agentPolicy: "ignore",
          kind: "brief",
          title: "Analysis ready",
          summary: "Summary text",
          payload: "## Full Report\nDetails",
          surfaces: ["inbox", "threadPanel"],
          target: { projectId: "p-1", threadId: "th-1" },
          actions: [
            { id: "open-analysis", label: "查看分析会话", kind: "focus_thread", threadId: "th-2" },
          ],
          attachments: [
            { name: "analysis.md", mime: "text/markdown", path: "/tmp/brief.md", kind: "file" },
          ],
        });
        expect(payload.items[1]).toMatchObject({
          externalId: "personal-task:explicit-observe",
          source: "personal-agent",
          agentPolicy: "observe",
        });
      }),
  );

  it.effect(
    "maps ct-inbox IngestResult created/reopened/ignored counts and marks all-rejected HTTP 200 as ok: false",
    () =>
      Effect.gen(function* () {
        let callIndex = 0;
        const mockFetch: typeof globalThis.fetch = async () => {
          callIndex += 1;
          if (callIndex === 1) {
            return new Response(
              JSON.stringify({
                created: 1,
                updated: 1,
                reopened: 1,
                ignored: 2,
                resolved: 0,
                rejected: [],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              created: 0,
              updated: 0,
              reopened: 0,
              ignored: 0,
              resolved: 0,
              rejected: [{ index: 0, error: "attachment path denied" }],
            }),
            { status: 200 },
          );
        };

        const bridge = createPersonalInboxBridge({
          pluginService: makeMockPluginService({ host: "127.0.0.1", port: 4999, token: "t" }),
          fetch: mockFetch,
        });

        const okRes = yield* bridge.ingestItems([
          { externalId: "ext-1", kind: "reminder", title: "Valid item" },
        ]);
        expect(okRes).toEqual({
          available: true,
          ok: true,
          inserted: 1,
          updated: 2,
          unchanged: 2,
        });

        const rejectedRes = yield* bridge.ingestItems([
          { externalId: "ext-2", kind: "brief", title: "Bad attachment" },
        ]);
        expect(rejectedRes).toEqual({
          available: true,
          ok: false,
          inserted: 0,
          updated: 0,
          unchanged: 0,
          rejectedCount: 1,
          error: "attachment path denied",
        });
      }),
  );

  it.effect(
    "preserves threadPanel-only surfaces without forcing inbox and allows up to 5 actions including feedback actions",
    () =>
      Effect.gen(function* () {
        let sentBody: unknown = null;
        const mockFetch: typeof globalThis.fetch = async (_input, init) => {
          sentBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(
            JSON.stringify({ created: 2, updated: 0, ignored: 0, rejected: [] }),
            {
              status: 200,
            },
          );
        };

        const bridge = createPersonalInboxBridge({
          pluginService: makeMockPluginService({ host: "127.0.0.1", port: 4999, token: "t" }),
          fetch: mockFetch,
        });

        const feedbackActions = buildFeedbackActions({
          dimension: "analyze",
          targetType: "task",
          targetId: "t-1",
          threadId: "th-1",
          scope: "t3code",
          summary: "Check token ghp_1234567890abcdefABCDEF1234567890abcd",
          closeOnClick: true,
        });
        expect(feedbackActions).toHaveLength(3);
        expect(feedbackActions.map((a) => a.label)).toEqual(["有帮助", "一般", "不准"]);

        const res = yield* bridge.ingestItems([
          {
            externalId: "personal-feedback:recall:th-1:1",
            kind: "feedback_sample",
            title: "本轮记忆召回是否有帮助？",
            surfaces: ["threadPanel"],
            lane: "fyi",
            priority: "low",
            tone: "neutral",
            agentPolicy: "ignore",
            expiresAt: "2026-04-20T12:45:00.000Z",
            actions: [
              { id: "open-1", label: "查看分析会话", kind: "focus_thread", threadId: "th-1" },
              ...feedbackActions,
              { id: "extra-5", label: "第五个按钮", kind: "url", url: "https://example.com" },
              { id: "extra-6", label: "应被截断", kind: "url", url: "https://example.com/6" },
            ],
          },
          {
            externalId: "personal-feedback:invalid-surface",
            kind: "reminder",
            title: "Fallback surface",
            surfaces: ["not-valid" as never],
          },
        ]);

        expect(res.ok).toBe(true);
        const payload = sentBody as { items: ReadonlyArray<Record<string, unknown>> };
        expect(payload.items[0]?.surfaces).toEqual(["threadPanel"]);
        const sentActions = payload.items[0]?.actions as ReadonlyArray<{
          readonly id: string;
          readonly kind: string;
          readonly payload?: { readonly summary?: string; readonly rating?: string };
        }>;
        expect(sentActions).toHaveLength(5);
        expect(sentActions.map((a) => a.id)).toEqual([
          "open-1",
          "feedback-helpful",
          "feedback-neutral",
          "feedback-unhelpful",
          "extra-5",
        ]);
        expect(sentActions[1]?.kind).toBe("feedback");
        expect(sentActions[1]?.payload?.summary).not.toContain(
          "ghp_1234567890abcdefABCDEF1234567890abcd",
        );
        // Invalid surfaces still fall back to ["inbox"]
        expect(payload.items[1]?.surfaces).toEqual(["inbox"]);
      }),
  );
});
