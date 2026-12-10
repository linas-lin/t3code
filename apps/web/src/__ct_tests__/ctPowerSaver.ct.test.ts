import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetPowerSaverForTests,
  activeSecondTick,
  isWindowActiveForEffects,
  startPowerSaverController,
} from "../lib/ctPowerSaver";
import { observeVisibleAnimation } from "../lib/visibleAnimation";

type Listener = (event?: unknown) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

class FakeBattery extends FakeEventTarget {
  charging: boolean;
  constructor(charging: boolean) {
    super();
    this.charging = charging;
  }
  setCharging(next: boolean) {
    this.charging = next;
    this.dispatch("chargingchange");
  }
}

describe("ctPowerSaver (CT)", () => {
  let fakeWindow: FakeEventTarget & {
    localStorage: { getItem: (k: string) => string | null };
    matchMedia: () => {
      matches: boolean;
      addEventListener: () => void;
      removeEventListener: () => void;
    };
  };
  let fakeDocument: FakeEventTarget & {
    visibilityState: DocumentVisibilityState;
    documentElement: { dataset: Record<string, string | undefined> };
    hasFocus: () => boolean;
  };
  let fakeBattery: FakeBattery;
  let focused = true;

  const BASE_EPOCH_MS = Date.parse("2026-12-10T14:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_EPOCH_MS);
    focused = true;
    fakeBattery = new FakeBattery(true);

    const winTarget = new FakeEventTarget();
    fakeWindow = Object.assign(winTarget, {
      localStorage: { getItem: () => null },
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });

    const docTarget = new FakeEventTarget();
    fakeDocument = Object.assign(docTarget, {
      visibilityState: "visible" as DocumentVisibilityState,
      documentElement: { dataset: {} as Record<string, string | undefined> },
      hasFocus: () => focused,
    });

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("navigator", {
      getBattery: async () => fakeBattery,
    });
    __resetPowerSaverForTests();
  });

  afterEach(() => {
    __resetPowerSaverForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("marks window inactive after blur debounce and restores immediately on focus", () => {
    const stop = startPowerSaverController();
    expect(isWindowActiveForEffects()).toBe(true);
    expect(fakeDocument.documentElement.dataset.ctWindowInactive).toBeUndefined();

    focused = false;
    fakeWindow.dispatch("blur");
    vi.advanceTimersByTime(1000);
    expect(isWindowActiveForEffects()).toBe(true);

    vi.advanceTimersByTime(600);
    expect(isWindowActiveForEffects()).toBe(false);
    expect(fakeDocument.documentElement.dataset.ctWindowInactive).toBe("true");

    focused = true;
    fakeWindow.dispatch("focus");
    expect(isWindowActiveForEffects()).toBe(true);
    expect(fakeDocument.documentElement.dataset.ctWindowInactive).toBeUndefined();

    stop();
  });

  it("tracks battery power state on documentElement dataset", async () => {
    const stop = startPowerSaverController();
    await Promise.resolve();
    expect(fakeDocument.documentElement.dataset.ctPowerSaver).toBeUndefined();

    fakeBattery.setCharging(false);
    expect(fakeDocument.documentElement.dataset.ctPowerSaver).toBe("true");

    fakeBattery.setCharging(true);
    expect(fakeDocument.documentElement.dataset.ctPowerSaver).toBeUndefined();

    stop();
  });

  it("pauses activeSecondTick notifications while unfocused and flushes on focus", () => {
    const stop = startPowerSaverController();
    const seen: number[] = [];
    const unsub = activeSecondTick.subscribe(() => {
      seen.push(activeSecondTick.getSnapshot());
    });

    vi.advanceTimersByTime(2000);
    expect(seen.length).toBe(2);

    focused = false;
    fakeWindow.dispatch("blur");
    vi.advanceTimersByTime(1600);
    const countWhenInactive = seen.length;

    vi.advanceTimersByTime(5000);
    expect(seen.length).toBe(countWhenInactive);

    focused = true;
    fakeWindow.dispatch("focus");
    expect(seen.length).toBe(countWhenInactive + 1);
    expect(activeSecondTick.getSnapshot()).toBe(BASE_EPOCH_MS + 8000);

    unsub();
    stop();
  });

  it("pauses observeVisibleAnimation when the window blurs and resumes on focus", () => {
    let observerInstance: FakeIntersectionObserver | null = null;
    class FakeIntersectionObserver {
      readonly cb: (
        entries: Array<{ target: Element; isIntersecting: boolean }>,
        source: unknown,
      ) => void;
      constructor(
        cb: (entries: Array<{ target: Element; isIntersecting: boolean }>, source: unknown) => void,
      ) {
        this.cb = cb;
        observerInstance = this;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

    const stop = startPowerSaverController();
    const styles = new Map<string, string>();
    const fakeEl = {
      style: {
        setProperty: (k: string, v: string) => {
          styles.set(k, v);
        },
      },
    } as unknown as HTMLElement;

    const cleanup = observeVisibleAnimation(fakeEl);
    observerInstance!.cb([{ target: fakeEl, isIntersecting: true }], observerInstance);
    expect(styles.get("--visible-animation-state")).toBe("running");
    expect(styles.get("--visible-animation-will-change")).toBe("transform");

    focused = false;
    fakeWindow.dispatch("blur");
    vi.advanceTimersByTime(1600);
    expect(styles.get("--visible-animation-state")).toBe("paused");
    expect(styles.get("--visible-animation-will-change")).toBe("auto");

    focused = true;
    fakeWindow.dispatch("focus");
    expect(styles.get("--visible-animation-state")).toBe("running");
    expect(styles.get("--visible-animation-will-change")).toBe("transform");

    cleanup?.();
    stop();
  });
});
