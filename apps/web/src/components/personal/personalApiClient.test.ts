import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { __resetDesktopPrimaryAuthForTests } from "../../environments/primary/desktopAuth";
import {
  createPersonalLesson,
  deletePersonalLesson,
  fetchPersonalActivities,
  fetchPersonalLessonRecalls,
  fetchPersonalLessons,
  fetchPersonalTasks,
  patchPersonalTask,
  requestPersonalApiJson,
  updatePersonalHeartbeatConfig,
  updatePersonalLesson,
  updatePersonalModel,
} from "./personalApiClient";

function installTestBrowser(url = "http://127.0.0.1:3773/") {
  vi.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: vi.fn(),
    },
  });
}

function makeOkJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("personalApiClient query string encoding", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.restoreAllMocks();
    installTestBrowser("http://127.0.0.1:3773/");
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("passes fetchPersonalActivities filters as unencoded query parameters without %3F", async () => {
    fetchMock.mockResolvedValueOnce(
      makeOkJsonResponse({ enabled: true, items: [], total: 0, nextBeforeId: null }),
    );

    await fetchPersonalActivities({
      kind: ["heartbeat", "analyze"],
      outcome: ["acted", "error"],
      includeNoop: true,
      scope: "ct-studio",
      limit: 50,
      beforeId: 123,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).not.toContain("%3F");
    expect(requestedUrl).not.toContain("%3f");

    const parsed = new URL(requestedUrl);
    expect(parsed.pathname).toBe("/api/personal/activity");
    expect(parsed.search).toMatch(/^\?/);
    expect(parsed.searchParams.get("kind")).toBe("heartbeat,analyze");
    expect(parsed.searchParams.get("outcome")).toBe("acted,error");
    expect(parsed.searchParams.get("includeNoop")).toBe("true");
    expect(parsed.searchParams.get("scope")).toBe("ct-studio");
    expect(parsed.searchParams.get("limit")).toBe("50");
    expect(parsed.searchParams.get("beforeId")).toBe("123");
  });

  it("passes fetchPersonalTasks filters as unencoded query parameters without %3F", async () => {
    fetchMock.mockResolvedValueOnce(makeOkJsonResponse({ enabled: true, tasks: [] }));

    await fetchPersonalTasks({
      status: ["pending", "running", "ready", "snoozed"],
      scope: "t3code",
      triggerMode: "auto",
      actionKind: "analyze",
      source: "inbox",
      limit: 100,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).not.toContain("%3F");
    expect(requestedUrl).not.toContain("%3f");

    const parsed = new URL(requestedUrl);
    expect(parsed.pathname).toBe("/api/personal/tasks");
    expect(parsed.search).toMatch(/^\?/);
    expect(parsed.searchParams.get("status")).toBe("pending,running,ready,snoozed");
    expect(parsed.searchParams.get("scope")).toBe("t3code");
    expect(parsed.searchParams.get("triggerMode")).toBe("auto");
    expect(parsed.searchParams.get("actionKind")).toBe("analyze");
    expect(parsed.searchParams.get("source")).toBe("inbox");
    expect(parsed.searchParams.get("limit")).toBe("100");
  });

  it("omits query string when no filters are supplied", async () => {
    fetchMock.mockResolvedValueOnce(
      makeOkJsonResponse({ enabled: true, items: [], total: 0, nextBeforeId: null }),
    );
    fetchMock.mockResolvedValueOnce(makeOkJsonResponse({ enabled: true, tasks: [] }));

    await fetchPersonalActivities();
    await fetchPersonalTasks();

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "http://127.0.0.1:3773/api/personal/activity",
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("http://127.0.0.1:3773/api/personal/tasks");
  });

  it("forwards explicit searchParams in requestPersonalApiJson without encoding ?", async () => {
    fetchMock.mockResolvedValueOnce(makeOkJsonResponse({ ok: true }));

    await requestPersonalApiJson<{ ok: boolean }>("/activity", {
      searchParams: { includeNoop: "false", scope: "my repo" },
    });

    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).not.toContain("%3F");
    const parsed = new URL(requestedUrl);
    expect(parsed.pathname).toBe("/api/personal/activity");
    expect(parsed.searchParams.get("includeNoop")).toBe("false");
    expect(parsed.searchParams.get("scope")).toBe("my repo");
  });

  it("calls structured lessons endpoints (list, create, update, delete) with proper methods and paths", async () => {
    const sampleLesson = {
      id: "l-abc-1",
      scope: "t3code",
      title: "SQLite WAL",
      body: "Close handles before cleanup.",
      keywords: ["sqlite"],
      source: "user" as const,
      status: "active" as const,
      hitCount: 0,
      lastHitAt: null,
      sourceThreadIds: [],
      createdAt: "2026-11-26T10:00:00.000Z",
      updatedAt: "2026-11-26T10:00:00.000Z",
    };

    fetchMock
      .mockResolvedValueOnce(makeOkJsonResponse({ enabled: true, lessons: [sampleLesson] }))
      .mockResolvedValueOnce(
        makeOkJsonResponse({
          lesson: sampleLesson,
          created: true,
          deduplicated: false,
          redactedCount: 0,
        }),
      )
      .mockResolvedValueOnce(
        makeOkJsonResponse({
          lesson: { ...sampleLesson, status: "archived" },
          redactedCount: 0,
        }),
      )
      .mockResolvedValueOnce(makeOkJsonResponse({ deleted: true, id: sampleLesson.id }));

    const listed = await fetchPersonalLessons({ scope: "t3code", status: "active" });
    expect(listed.lessons).toHaveLength(1);
    const listUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(listUrl.pathname).toBe("/api/personal/lessons");
    expect(listUrl.searchParams.get("scope")).toBe("t3code");
    expect(listUrl.searchParams.get("status")).toBe("active");

    await createPersonalLesson({
      scope: "t3code",
      title: "SQLite WAL",
      body: "Close handles before cleanup.",
      keywords: ["sqlite"],
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("http://127.0.0.1:3773/api/personal/lessons");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");

    await updatePersonalLesson("l-abc-1", { status: "archived" });
    expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
      "http://127.0.0.1:3773/api/personal/lessons/l-abc-1",
    );
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe("POST");

    await deletePersonalLesson("l-abc-1");
    expect(String(fetchMock.mock.calls[3]?.[0])).toBe(
      "http://127.0.0.1:3773/api/personal/lessons/l-abc-1/delete",
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("POST");
  });

  it("uses POST for cross-origin desktop mutations so CORS preflight succeeds", async () => {
    vi.stubGlobal("window", {
      location: {
        origin: "t3code://app",
        href: "t3code://app/settings/personal",
      },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps: () => [
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          },
        ],
        getLocalEnvironmentBearerToken: async () => "test-desktop-token",
      },
    });

    fetchMock
      .mockResolvedValueOnce(
        makeOkJsonResponse({
          config: {
            autoTriageMode: "auto",
            intervalMs: 300_000,
            dailyAnalyzeLimit: 10,
            analysisTimeoutMs: 480_000,
            feedbackEnabled: true,
          },
        }),
      )
      .mockResolvedValueOnce(makeOkJsonResponse({ modelSelection: null }))
      .mockResolvedValueOnce(makeOkJsonResponse({ task: { id: "t-1", status: "done" } }));

    await updatePersonalHeartbeatConfig({ feedbackEnabled: true });
    await updatePersonalModel(null);
    await patchPersonalTask("t-1", { status: "done" });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "http://127.0.0.1:3773/api/personal/heartbeat/config",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-desktop-token",
      },
      body: JSON.stringify({ feedbackEnabled: true }),
    });

    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("http://127.0.0.1:3773/api/personal/model");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      credentials: "omit",
    });

    expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
      "http://127.0.0.1:3773/api/personal/tasks/t-1",
    );
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: "POST",
      credentials: "omit",
    });
  });

  it("encodes fetchPersonalLessonRecalls query params without %3F", async () => {
    fetchMock.mockResolvedValueOnce(
      makeOkJsonResponse({ enabled: true, summary: null, recalls: [] }),
    );

    await fetchPersonalLessonRecalls({
      days: 14,
      limit: 25,
      scope: "t3code",
      matchedOnly: false,
    });

    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).not.toContain("%3F");
    const parsed = new URL(requestedUrl);
    expect(parsed.pathname).toBe("/api/personal/lessons/recalls");
    expect(parsed.searchParams.get("days")).toBe("14");
    expect(parsed.searchParams.get("limit")).toBe("25");
    expect(parsed.searchParams.get("scope")).toBe("t3code");
    expect(parsed.searchParams.get("matchedOnly")).toBe("false");
  });
});
