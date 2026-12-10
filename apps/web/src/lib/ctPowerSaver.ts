import { secondTick, type ClockStore } from "@t3tools/client-runtime/clock";

const BLUR_INACTIVE_DELAY_MS = 1500;
const POWER_SAVER_OVERRIDE_STORAGE_KEY = "ct.powerSaver";

interface BatteryManagerLike extends EventTarget {
  readonly charging: boolean;
}

interface NavigatorWithBattery extends Navigator {
  getBattery?: () => Promise<BatteryManagerLike>;
}

const activeListeners = new Set<() => void>();

let windowBlurred = false;
let documentHidden =
  typeof document !== "undefined" ? document.visibilityState !== "visible" : false;
let onBatteryPower = false;
let blurTimer: ReturnType<typeof setTimeout> | undefined;
let controllerRefs = 0;
let teardownController: (() => void) | null = null;

function readPowerSaverOverride(): "on" | "off" | "auto" {
  try {
    const raw = window.localStorage.getItem(POWER_SAVER_OVERRIDE_STORAGE_KEY);
    if (raw === "on" || raw === "off") return raw;
  } catch {}
  return "auto";
}

function syncRootAttributes() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const inactive = !isWindowActiveForEffects();
  if (inactive) {
    root.dataset.ctWindowInactive = "true";
  } else {
    delete root.dataset.ctWindowInactive;
  }

  const override = readPowerSaverOverride();
  const powerSaver = override === "on" ? true : override === "off" ? false : onBatteryPower;
  if (powerSaver) {
    root.dataset.ctPowerSaver = "true";
  } else {
    delete root.dataset.ctPowerSaver;
  }
}

function notifyActiveListeners() {
  syncRootAttributes();
  for (const listener of activeListeners) listener();
}

function clearBlurTimer() {
  if (blurTimer !== undefined) {
    clearTimeout(blurTimer);
    blurTimer = undefined;
  }
}

function setWindowBlurred(next: boolean) {
  if (windowBlurred === next) return;
  windowBlurred = next;
  notifyActiveListeners();
}

function setDocumentHidden(next: boolean) {
  if (documentHidden === next) return;
  documentHidden = next;
  notifyActiveListeners();
}

export function isWindowActiveForEffects(): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return false;
  }
  return !documentHidden && !windowBlurred;
}

export function subscribeWindowActiveForEffects(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

/**
 * Starts global window-blur, visibility, and battery power-saver tracking on `document.documentElement`.
 * Safe to call multiple times; returns a cleanup callback.
 */
export function startPowerSaverController(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  controllerRefs += 1;
  if (controllerRefs === 1) {
    documentHidden = document.visibilityState !== "visible";
    windowBlurred = false;
    syncRootAttributes();

    const onBlur = () => {
      clearBlurTimer();
      blurTimer = setTimeout(() => {
        blurTimer = undefined;
        if (
          typeof document !== "undefined" &&
          typeof document.hasFocus === "function" &&
          document.hasFocus()
        ) {
          return;
        }
        setWindowBlurred(true);
      }, BLUR_INACTIVE_DELAY_MS);
    };

    const onActiveInteraction = () => {
      clearBlurTimer();
      setWindowBlurred(false);
    };

    const onVisibilityChange = () => {
      const hidden = document.visibilityState !== "visible";
      if (hidden) {
        clearBlurTimer();
      } else if (typeof document.hasFocus === "function" && document.hasFocus()) {
        clearBlurTimer();
        windowBlurred = false;
      }
      setDocumentHidden(hidden);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === POWER_SAVER_OVERRIDE_STORAGE_KEY) {
        syncRootAttributes();
      }
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onActiveInteraction);
    window.addEventListener("pointerdown", onActiveInteraction, { passive: true, capture: true });
    window.addEventListener("keydown", onActiveInteraction, { passive: true, capture: true });
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibilityChange);

    let disposed = false;
    let batteryManager: BatteryManagerLike | null = null;
    const onBatteryChange = () => {
      if (!batteryManager) return;
      const nextOnBattery = !batteryManager.charging;
      if (onBatteryPower !== nextOnBattery) {
        onBatteryPower = nextOnBattery;
        syncRootAttributes();
      }
    };

    const nav = navigator as NavigatorWithBattery;
    if (typeof nav.getBattery === "function") {
      void nav
        .getBattery()
        .then((battery) => {
          if (disposed || !battery) return;
          batteryManager = battery;
          onBatteryChange();
          battery.addEventListener("chargingchange", onBatteryChange);
        })
        .catch(() => undefined);
    }

    teardownController = () => {
      disposed = true;
      clearBlurTimer();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onActiveInteraction);
      window.removeEventListener("pointerdown", onActiveInteraction, true);
      window.removeEventListener("keydown", onActiveInteraction, true);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      batteryManager?.removeEventListener("chargingchange", onBatteryChange);
      batteryManager = null;
      windowBlurred = false;
      documentHidden = false;
      onBatteryPower = false;
      delete document.documentElement.dataset.ctWindowInactive;
      delete document.documentElement.dataset.ctPowerSaver;
    };
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    controllerRefs = Math.max(0, controllerRefs - 1);
    if (controllerRefs === 0 && teardownController) {
      const cleanup = teardownController;
      teardownController = null;
      cleanup();
    }
  };
}

/**
 * Shared 1-second clock that automatically pauses notifications while the window is
 * unfocused or hidden, then flushes the latest timestamp immediately upon refocus.
 */
function makeActiveSecondTick(): ClockStore<number> {
  let cachedValue = secondTick.getSnapshot();
  const listeners = new Set<() => void>();
  let unsubSecond: (() => void) | null = null;
  let unsubActive: (() => void) | null = null;

  const notify = () => {
    const next = secondTick.getSnapshot();
    if (next !== cachedValue) {
      cachedValue = next;
      for (const listener of listeners) listener();
    }
  };

  const syncSubscription = () => {
    const shouldTick = listeners.size > 0 && isWindowActiveForEffects();
    if (shouldTick && unsubSecond === null) {
      unsubSecond = secondTick.subscribe(notify);
      notify();
    } else if (!shouldTick && unsubSecond !== null) {
      unsubSecond();
      unsubSecond = null;
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        cachedValue = secondTick.getSnapshot();
        unsubActive = subscribeWindowActiveForEffects(syncSubscription);
        syncSubscription();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubSecond?.();
          unsubSecond = null;
          unsubActive?.();
          unsubActive = null;
        }
      };
    },
    getSnapshot: () => {
      if (unsubSecond === null && isWindowActiveForEffects()) {
        cachedValue = secondTick.getSnapshot();
      }
      return cachedValue;
    },
  };
}

export const activeSecondTick: ClockStore<number> = makeActiveSecondTick();

export function __resetPowerSaverForTests() {
  controllerRefs = 0;
  if (teardownController) {
    const cleanup = teardownController;
    teardownController = null;
    cleanup();
  }
  clearBlurTimer();
  windowBlurred = false;
  documentHidden = false;
  onBatteryPower = false;
  activeListeners.clear();
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.ctWindowInactive;
    delete document.documentElement.dataset.ctPowerSaver;
  }
}
