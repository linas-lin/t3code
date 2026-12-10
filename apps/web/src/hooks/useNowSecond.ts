import { useSyncExternalStore } from "react";
import { activeSecondTick } from "~/lib/ctPowerSaver";

export function useNowSecond(): number {
  return useSyncExternalStore(
    activeSecondTick.subscribe,
    activeSecondTick.getSnapshot,
    activeSecondTick.getSnapshot,
  );
}
