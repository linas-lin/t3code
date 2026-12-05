import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fetchPersonalActivities,
  fetchPersonalTasks,
  requestPersonalApiJson,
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
});
