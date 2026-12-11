import { msg } from "gt-react";

import { m } from "~/i18n/messages";

import type {
  PluginBusEvent,
  PluginBusHandler,
  PluginInvokeOptions,
  PluginInvokeResult,
  PluginServiceHandler,
} from "./pluginTypes";

const PLUGIN_BUS_MAX_REENTRANCY_DEPTH = 8;
const PLUGIN_INVOKE_DEFAULT_TIMEOUT_MS = 5_000;
const PLUGIN_INVOKE_MAX_TIMEOUT_MS = 30_000;

export type TargetPluginLookup =
  | { readonly state: "not_installed" }
  | { readonly state: "loading"; readonly waitForLoad: () => Promise<void> }
  | { readonly state: "error"; readonly error: string }
  | { readonly state: "loaded" };

export interface PluginIntercomInvokeParams {
  readonly fromPluginId: string;
  readonly targetPluginId: string;
  readonly serviceName: string;
  readonly payload?: unknown;
  readonly options?: PluginInvokeOptions | undefined;
  readonly resolveTarget: (pluginId: string) => TargetPluginLookup;
}

interface BusSubscription {
  readonly ownerPluginId: string;
  readonly pattern: string;
  readonly wildcardPrefix: string | null;
  readonly handler: PluginBusHandler;
  active: boolean;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- browser-side Promise/AbortError sentinel outside Effect.
class PluginDeactivatedAbortError extends Error {
  constructor(pluginId: string) {
    super(`Target plugin "${pluginId}" was deactivated during service invocation.`);
    this.name = "PluginDeactivatedAbortError";
  }
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- browser-side Promise/AbortError sentinel outside Effect.
class PluginInvokeTimeoutError extends Error {
  constructor(pluginId: string, serviceName: string, timeoutMs: number) {
    super(`Plugin service "${pluginId}.${serviceName}" timed out after ${timeoutMs}ms.`);
    this.name = "PluginInvokeTimeoutError";
  }
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- browser-side Promise/AbortError sentinel outside Effect.
class PluginInvokeAbortedError extends Error {
  constructor(pluginId: string, serviceName: string) {
    super(`Plugin service "${pluginId}.${serviceName}" invocation was aborted.`);
    this.name = "PluginInvokeAbortedError";
  }
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return String(error);
}

function cloneIntercomValue<T>(
  value: T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string } {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "bigint"
  ) {
    return { ok: true, value };
  }
  try {
    return { ok: true, value: structuredClone(value) };
  } catch (error) {
    return {
      ok: false,
      error: m(
        msg("Inter-plugin payload/result must be structured-cloneable JSON data: {detail}"),
        {
          detail: errorToMessage(error),
        },
      ),
    };
  }
}

function normalizeTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return PLUGIN_INVOKE_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(PLUGIN_INVOKE_MAX_TIMEOUT_MS, Math.max(1, Math.floor(raw)));
}

function parseEmitTopic(
  fromPluginId: string,
  topic: string,
): { readonly normalizedTopic: string; readonly prefix: string } | null {
  if (typeof topic !== "string") return null;
  const trimmed = topic.trim();
  const expectedPrefix = `${fromPluginId}:`;
  if (!trimmed.startsWith(expectedPrefix)) return null;
  const suffix = trimmed.slice(expectedPrefix.length);
  if (!suffix || suffix === "*" || /\s/.test(suffix)) return null;
  return { normalizedTopic: trimmed, prefix: fromPluginId };
}

function parseSubscribePattern(
  pattern: string,
):
  | { readonly kind: "exact"; readonly topic: string }
  | { readonly kind: "wildcard"; readonly prefix: string }
  | null {
  if (typeof pattern !== "string") return null;
  const trimmed = pattern.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return null;
  const prefix = trimmed.slice(0, colonIdx);
  const suffix = trimmed.slice(colonIdx + 1);
  if (!prefix || prefix.includes("*") || /\s/.test(prefix)) return null;
  if (!suffix || /\s/.test(suffix)) return null;
  if (suffix === "*") {
    return { kind: "wildcard", prefix };
  }
  if (suffix.includes("*")) return null;
  return { kind: "exact", topic: trimmed };
}

export class PluginIntercomHub {
  private readonly maxReentrancyDepth: number;
  private dispatchDepth = 0;

  private readonly exactListeners = new Map<string, Set<BusSubscription>>();
  private readonly wildcardListeners = new Map<string, Set<BusSubscription>>();
  private readonly listenersByOwner = new Map<string, Set<BusSubscription>>();

  private readonly servicesByPlugin = new Map<string, ReadonlyMap<string, PluginServiceHandler>>();
  private readonly inFlightByTarget = new Map<string, Set<AbortController>>();

  constructor(options?: { readonly maxReentrancyDepth?: number }) {
    this.maxReentrancyDepth = options?.maxReentrancyDepth ?? PLUGIN_BUS_MAX_REENTRANCY_DEPTH;
  }

  emit(fromPluginId: string, topic: string, payload?: unknown): void {
    const parsed = parseEmitTopic(fromPluginId, topic);
    if (!parsed) {
      console.warn(
        `[ct-plugin] Ignored bus.emit from "${fromPluginId}": topic "${String(topic)}" must start with "${fromPluginId}:" followed by a non-wildcard event name.`,
      );
      return;
    }

    if (this.dispatchDepth >= this.maxReentrancyDepth) {
      console.warn(
        `[ct-plugin] Stopped bus.emit("${parsed.normalizedTopic}") from "${fromPluginId}": exceeded max reentrancy depth (${this.maxReentrancyDepth}).`,
      );
      return;
    }

    const clonedPayload = cloneIntercomValue(payload);
    if (!clonedPayload.ok) {
      console.warn(
        `[ct-plugin] Ignored bus.emit("${parsed.normalizedTopic}") from "${fromPluginId}": ${clonedPayload.error}`,
      );
      return;
    }

    const matched: BusSubscription[] = [];
    const exact = this.exactListeners.get(parsed.normalizedTopic);
    if (exact) {
      for (const sub of exact) {
        if (sub.active) matched.push(sub);
      }
    }
    const wildcard = this.wildcardListeners.get(parsed.prefix);
    if (wildcard) {
      for (const sub of wildcard) {
        if (sub.active) matched.push(sub);
      }
    }
    if (matched.length === 0) return;

    const at = new Date().toISOString();
    const needsPerListenerClone =
      matched.length > 1 &&
      clonedPayload.value !== undefined &&
      clonedPayload.value !== null &&
      typeof clonedPayload.value === "object";
    this.dispatchDepth += 1;
    try {
      for (const sub of matched) {
        if (!sub.active) continue;
        // Give each subscriber an isolated copy when multiple listeners exist so one cannot mutate another's payload.
        let listenerPayload = clonedPayload.value;
        if (needsPerListenerClone) {
          const copy = cloneIntercomValue(clonedPayload.value);
          if (copy.ok) {
            listenerPayload = copy.value;
          }
        }
        const event: PluginBusEvent = {
          from: fromPluginId,
          topic: parsed.normalizedTopic,
          payload: listenerPayload,
          at,
        };
        try {
          sub.handler(event);
        } catch (error) {
          console.error(
            `[ct-plugin] Bus handler in "${sub.ownerPluginId}" failed for topic "${parsed.normalizedTopic}":`,
            error,
          );
        }
      }
    } finally {
      this.dispatchDepth -= 1;
    }
  }

  subscribe<T = unknown>(
    ownerPluginId: string,
    topicPattern: string,
    handler: PluginBusHandler<T>,
  ): () => void {
    if (typeof handler !== "function") {
      return () => {};
    }
    const parsed = parseSubscribePattern(topicPattern);
    if (!parsed) {
      console.warn(
        `[ct-plugin] Ignored bus.on in "${ownerPluginId}": pattern "${String(topicPattern)}" must be "<pluginId>:<event>" or "<pluginId>:*".`,
      );
      return () => {};
    }

    const sub: BusSubscription = {
      ownerPluginId,
      pattern: parsed.kind === "exact" ? parsed.topic : `${parsed.prefix}:*`,
      wildcardPrefix: parsed.kind === "wildcard" ? parsed.prefix : null,
      handler: handler as PluginBusHandler,
      active: true,
    };

    const bucketMap = parsed.kind === "exact" ? this.exactListeners : this.wildcardListeners;
    const bucketKey = parsed.kind === "exact" ? parsed.topic : parsed.prefix;
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = new Set();
      bucketMap.set(bucketKey, bucket);
    }
    bucket.add(sub);

    let owned = this.listenersByOwner.get(ownerPluginId);
    if (!owned) {
      owned = new Set();
      this.listenersByOwner.set(ownerPluginId, owned);
    }
    owned.add(sub);

    return () => {
      this.removeSubscription(sub);
    };
  }

  private removeSubscription(sub: BusSubscription): void {
    if (!sub.active) return;
    sub.active = false;

    const bucketMap = sub.wildcardPrefix !== null ? this.wildcardListeners : this.exactListeners;
    const bucketKey = sub.wildcardPrefix !== null ? sub.wildcardPrefix : sub.pattern;
    const bucket = bucketMap.get(bucketKey);
    if (bucket) {
      bucket.delete(sub);
      if (bucket.size === 0) {
        bucketMap.delete(bucketKey);
      }
    }

    const owned = this.listenersByOwner.get(sub.ownerPluginId);
    if (owned) {
      owned.delete(sub);
      if (owned.size === 0) {
        this.listenersByOwner.delete(sub.ownerPluginId);
      }
    }
  }

  registerServices(
    pluginId: string,
    services?: Readonly<Record<string, PluginServiceHandler>> | undefined,
  ): void {
    if (!services || typeof services !== "object") {
      this.servicesByPlugin.delete(pluginId);
      return;
    }

    const map = new Map<string, PluginServiceHandler>();
    for (const [rawName, fn] of Object.entries(services)) {
      const name = rawName.trim();
      if (!name || typeof fn !== "function") continue;
      map.set(name, fn);
    }

    if (map.size === 0) {
      this.servicesByPlugin.delete(pluginId);
    } else {
      this.servicesByPlugin.set(pluginId, map);
    }
  }

  getServiceNames(pluginId: string): ReadonlyArray<string> {
    const map = this.servicesByPlugin.get(pluginId);
    if (!map || map.size === 0) return [];
    return Array.from(map.keys()).toSorted((a, b) => a.localeCompare(b));
  }

  unregisterPlugin(pluginId: string): void {
    this.servicesByPlugin.delete(pluginId);

    const inFlight = this.inFlightByTarget.get(pluginId);
    if (inFlight) {
      this.inFlightByTarget.delete(pluginId);
      const reason = new PluginDeactivatedAbortError(pluginId);
      for (const controller of Array.from(inFlight)) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      }
    }

    const owned = this.listenersByOwner.get(pluginId);
    if (owned) {
      for (const sub of Array.from(owned)) {
        this.removeSubscription(sub);
      }
    }
  }

  async invoke<T = unknown>(params: PluginIntercomInvokeParams): Promise<PluginInvokeResult<T>> {
    const targetPluginId =
      typeof params.targetPluginId === "string" ? params.targetPluginId.trim() : "";
    const serviceName = typeof params.serviceName === "string" ? params.serviceName.trim() : "";
    if (!targetPluginId) {
      return {
        ok: false,
        code: "not_installed",
        error: m(msg("Target plugin id is required.")),
      };
    }
    if (!serviceName) {
      return {
        ok: false,
        code: "not_found",
        error: m(msg('Service name is required when invoking plugin "{pluginId}".'), {
          pluginId: targetPluginId,
        }),
      };
    }

    const timeoutMs = normalizeTimeoutMs(params.options?.timeoutMs);
    const callerSignal = params.options?.signal;

    if (callerSignal?.aborted) {
      return {
        ok: false,
        code: "aborted",
        error: m(msg('Plugin service "{pluginId}.{serviceName}" invocation was aborted.'), {
          pluginId: targetPluginId,
          serviceName,
        }),
      };
    }

    const clonedPayload = cloneIntercomValue(params.payload);
    if (!clonedPayload.ok) {
      return {
        ok: false,
        code: "error",
        error: clonedPayload.error,
      };
    }

    const controller = new AbortController();
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let rejectOnAbort: ((reason: Error) => void) | null = null;

    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    // Prevent unhandled rejection when abort fires after settlement.
    abortPromise.catch(() => {});

    const triggerAbort = (reason: Error) => {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
      rejectOnAbort?.(reason);
    };

    const onCallerAbort = () => {
      triggerAbort(new PluginInvokeAbortedError(targetPluginId, serviceName));
    };

    const onControllerAbort = () => {
      const reason = controller.signal.reason;
      if (reason instanceof Error) {
        rejectOnAbort?.(reason);
      } else {
        rejectOnAbort?.(new PluginInvokeAbortedError(targetPluginId, serviceName));
      }
    };

    controller.signal.addEventListener("abort", onControllerAbort, { once: true });
    if (callerSignal) {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    timerId = setTimeout(() => {
      triggerAbort(new PluginInvokeTimeoutError(targetPluginId, serviceName, timeoutMs));
    }, timeoutMs);

    const trackInFlight = () => {
      let set = this.inFlightByTarget.get(targetPluginId);
      if (!set) {
        set = new Set();
        this.inFlightByTarget.set(targetPluginId, set);
      }
      set.add(controller);
    };

    const untrackInFlight = () => {
      const set = this.inFlightByTarget.get(targetPluginId);
      if (!set) return;
      set.delete(controller);
      if (set.size === 0) {
        this.inFlightByTarget.delete(targetPluginId);
      }
    };

    try {
      // Yield one microtask so concurrent plugin activations in the same sync batch register inFlightLoads first.
      await Promise.resolve();
      if (controller.signal.aborted) {
        throw controller.signal.reason ?? new PluginInvokeAbortedError(targetPluginId, serviceName);
      }

      let lookup = params.resolveTarget(targetPluginId);
      if (lookup.state === "loading") {
        const waitForLoad = lookup.waitForLoad;
        const loadPromise = Promise.resolve().then(() => waitForLoad());
        loadPromise.catch(() => {});
        await Promise.race([loadPromise, abortPromise]);
        lookup = params.resolveTarget(targetPluginId);
      }

      if (lookup.state === "not_installed") {
        return {
          ok: false,
          code: "not_installed",
          error: m(msg('Plugin "{pluginId}" is not installed or enabled.'), {
            pluginId: targetPluginId,
          }),
        };
      }
      if (lookup.state === "error") {
        return {
          ok: false,
          code: "not_found",
          error: m(msg('Plugin "{pluginId}" failed to load: {detail}'), {
            pluginId: targetPluginId,
            detail: lookup.error,
          }),
        };
      }
      if (lookup.state !== "loaded") {
        return {
          ok: false,
          code: "not_found",
          error: m(msg('Plugin "{pluginId}" is not ready to handle "{serviceName}".'), {
            pluginId: targetPluginId,
            serviceName,
          }),
        };
      }

      const handler = this.servicesByPlugin.get(targetPluginId)?.get(serviceName);
      if (!handler) {
        return {
          ok: false,
          code: "not_found",
          error: m(msg('Plugin "{pluginId}" does not expose service "{serviceName}".'), {
            pluginId: targetPluginId,
            serviceName,
          }),
        };
      }

      trackInFlight();
      const callPromise = Promise.resolve().then(() =>
        handler(clonedPayload.value, {
          from: params.fromPluginId,
          signal: controller.signal,
        }),
      );
      // Prevent unhandled rejections if timeout/abort wins the race before callPromise settles.
      callPromise.catch(() => {});

      const rawResult = await Promise.race([callPromise, abortPromise]);
      const clonedResult = cloneIntercomValue(rawResult);
      if (!clonedResult.ok) {
        return {
          ok: false,
          code: "error",
          error: clonedResult.error,
        };
      }

      return {
        ok: true,
        data: clonedResult.value as T,
      };
    } catch (error) {
      if (error instanceof PluginInvokeTimeoutError) {
        return { ok: false, code: "timeout", error: error.message };
      }
      if (
        error instanceof PluginDeactivatedAbortError ||
        error instanceof PluginInvokeAbortedError
      ) {
        return { ok: false, code: "aborted", error: error.message };
      }
      return { ok: false, code: "error", error: errorToMessage(error) };
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      untrackInFlight();
      controller.signal.removeEventListener("abort", onControllerAbort);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  resetForTests(): void {
    for (const pluginId of Array.from(this.inFlightByTarget.keys())) {
      this.unregisterPlugin(pluginId);
    }
    for (const ownerId of Array.from(this.listenersByOwner.keys())) {
      this.unregisterPlugin(ownerId);
    }
    this.exactListeners.clear();
    this.wildcardListeners.clear();
    this.listenersByOwner.clear();
    this.servicesByPlugin.clear();
    this.inFlightByTarget.clear();
    this.dispatchDepth = 0;
  }
}

export const pluginIntercom = new PluginIntercomHub();
