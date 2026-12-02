import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PluginIntercomHub, type TargetPluginLookup } from "./pluginIntercom";

describe("PluginIntercomHub", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers exact and wildcard bus events with structuredClone isolation", () => {
    const hub = new PluginIntercomHub();
    const exactReceived: Array<{ from: string; topic: string; payload: unknown }> = [];
    const wildReceived: Array<{ from: string; topic: string; payload: unknown }> = [];

    const unsubExact = hub.subscribe("ct-inbox", "ct-tasks:ticket.selected", (event) => {
      exactReceived.push({ from: event.from, topic: event.topic, payload: event.payload });
      // Mutate received object to prove sibling listeners and caller are isolated.
      (event.payload as { ticketKey: string }).ticketKey = "MUTATED";
    });
    const unsubWild = hub.subscribe("ct-dashboard", "ct-tasks:*", (event) => {
      wildReceived.push({ from: event.from, topic: event.topic, payload: event.payload });
    });

    const sourcePayload = { ticketKey: "BLUE-123" };
    hub.emit("ct-tasks", "ct-tasks:ticket.selected", sourcePayload);

    expect(sourcePayload.ticketKey).toBe("BLUE-123");
    expect(exactReceived).toHaveLength(1);
    expect(wildReceived).toHaveLength(1);
    expect(wildReceived[0]).toMatchObject({
      from: "ct-tasks",
      topic: "ct-tasks:ticket.selected",
      payload: { ticketKey: "BLUE-123" },
    });

    unsubExact();
    hub.emit("ct-tasks", "ct-tasks:ticket.selected", { ticketKey: "BLUE-124" });
    expect(exactReceived).toHaveLength(1);
    expect(wildReceived).toHaveLength(2);

    unsubWild();
  });

  it("enforces sender topic prefix, valid subscribe patterns, and ignores non-cloneable payloads", () => {
    const hub = new PluginIntercomHub();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const received: unknown[] = [];

    const badSub = hub.subscribe("a", "*", () => received.push("bad"));
    const goodSub = hub.subscribe("a", "plugin-a:*", (ev) => received.push(ev.payload));

    hub.emit("plugin-b", "plugin-a:spoofed", { ok: false });
    hub.emit("plugin-a", "plugin-a:*", { ok: false });
    hub.emit("plugin-a", "plugin-a:bad-payload", { fn: () => {} });
    hub.emit("plugin-a", "plugin-a:good", { ok: true });

    expect(received).toEqual([{ ok: true }]);
    expect(warnSpy).toHaveBeenCalled();

    badSub();
    goodSub();
  });

  it("isolates listener errors and stops cyclic reentrant broadcasts at max depth", () => {
    const hub = new PluginIntercomHub({ maxReentrancyDepth: 4 });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    let siblingCalls = 0;
    hub.subscribe("b", "a:ping", () => {
      throw new Error("boom in listener");
    });
    hub.subscribe("c", "a:ping", () => {
      siblingCalls += 1;
    });
    hub.emit("a", "a:ping", { n: 1 });
    expect(siblingCalls).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    let loopCount = 0;
    hub.subscribe("b", "a:loop", () => {
      loopCount += 1;
      hub.emit("b", "b:loop", { step: loopCount });
    });
    hub.subscribe("a", "b:loop", () => {
      loopCount += 1;
      hub.emit("a", "a:loop", { step: loopCount });
    });

    hub.emit("a", "a:loop", { step: 0 });
    expect(loopCount).toBe(4);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("invokes registered services with payload/result cloning and structured error fallbacks", async () => {
    const hub = new PluginIntercomHub();
    const loadedLookup = (id: string): TargetPluginLookup =>
      id === "provider" ? { state: "loaded" } : { state: "not_installed" };

    hub.registerServices("provider", {
      "echo.upper": (payload, ctx) => {
        const input = payload as { text: string };
        input.text = "MUTATED_IN_HANDLER";
        return { from: ctx.from, upper: "HELLO", aborted: ctx.signal.aborted };
      },
      "fail.throw": () => {
        throw new Error("service exploded");
      },
      "fail.nonCloneable": () => ({ bad: () => {} }),
    });

    const req = { text: "hello" };
    const okRes = await hub.invoke<{ from: string; upper: string; aborted: boolean }>({
      fromPluginId: "caller",
      targetPluginId: "provider",
      serviceName: "echo.upper",
      payload: req,
      resolveTarget: loadedLookup,
    });
    expect(req.text).toBe("hello");
    expect(okRes).toEqual({
      ok: true,
      data: { from: "caller", upper: "HELLO", aborted: false },
    });

    const missingPlugin = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "ghost",
      serviceName: "echo.upper",
      resolveTarget: loadedLookup,
    });
    expect(missingPlugin).toMatchObject({ ok: false, code: "not_installed" });

    const missingService = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "provider",
      serviceName: "unknown.method",
      resolveTarget: loadedLookup,
    });
    expect(missingService).toMatchObject({ ok: false, code: "not_found" });

    const thrown = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "provider",
      serviceName: "fail.throw",
      resolveTarget: loadedLookup,
    });
    expect(thrown).toEqual({ ok: false, code: "error", error: "service exploded" });

    const badReq = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "provider",
      serviceName: "echo.upper",
      payload: { fn: () => {} },
      resolveTarget: loadedLookup,
    });
    expect(badReq).toMatchObject({ ok: false, code: "error" });

    const badRes = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "provider",
      serviceName: "fail.nonCloneable",
      resolveTarget: loadedLookup,
    });
    expect(badRes).toMatchObject({ ok: false, code: "error" });
  });

  it("aborts service invocation on timeout, caller AbortSignal, and target plugin deactivation", async () => {
    const hub = new PluginIntercomHub();
    let seenSignals: AbortSignal[] = [];

    hub.registerServices("slow", {
      hang: (_payload, ctx) => {
        seenSignals.push(ctx.signal);
        return new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve("ignored"), { once: true });
        });
      },
    });

    const lookup = (): TargetPluginLookup => ({ state: "loaded" });

    const timedOut = await hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "slow",
      serviceName: "hang",
      options: { timeoutMs: 25 },
      resolveTarget: lookup,
    });
    expect(timedOut).toMatchObject({ ok: false, code: "timeout" });
    expect(seenSignals[0]?.aborted).toBe(true);

    const callerController = new AbortController();
    const callerAbortedPromise = hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "slow",
      serviceName: "hang",
      options: { timeoutMs: 2000, signal: callerController.signal },
      resolveTarget: lookup,
    });
    setTimeout(() => callerController.abort(), 15);
    const callerAborted = await callerAbortedPromise;
    expect(callerAborted).toMatchObject({ ok: false, code: "aborted" });
    expect(seenSignals[1]?.aborted).toBe(true);

    const deactivatedPromise = hub.invoke({
      fromPluginId: "caller",
      targetPluginId: "slow",
      serviceName: "hang",
      options: { timeoutMs: 2000 },
      resolveTarget: lookup,
    });
    setTimeout(() => hub.unregisterPlugin("slow"), 15);
    const deactivated = await deactivatedPromise;
    expect(deactivated).toMatchObject({ ok: false, code: "aborted" });
    expect(seenSignals[2]?.aborted).toBe(true);
  });

  it("waits for an in-flight target plugin load during cold boot before invoking", async () => {
    const hub = new PluginIntercomHub();
    let targetState: "loading" | "loaded" = "loading";
    let finishLoad!: () => void;
    const loadPromise = new Promise<void>((resolve) => {
      finishLoad = () => {
        hub.registerServices("late-plugin", {
          "status.get": () => ({ ready: true }),
        });
        targetState = "loaded";
        resolve();
      };
    });

    const invokePromise = hub.invoke<{ ready: boolean }>({
      fromPluginId: "early-plugin",
      targetPluginId: "late-plugin",
      serviceName: "status.get",
      options: { timeoutMs: 1000 },
      resolveTarget: () =>
        targetState === "loading"
          ? { state: "loading", waitForLoad: () => loadPromise }
          : { state: "loaded" },
    });

    setTimeout(() => finishLoad(), 20);
    const res = await invokePromise;
    expect(res).toEqual({ ok: true, data: { ready: true } });
  });
});
