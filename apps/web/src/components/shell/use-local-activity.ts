"use client";

import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";
import {
  activityOf,
  type ObservationClock,
  type ObservationRow,
} from "../../lib/observation-clock";

/**
 * Supply only eligible rows in the current view (including loaded overflow) and
 * refetch the first groups query with cancelRefetch:false. The clock is memoized
 * by the caller per owner/view. Its layout pass rechecks elapsed time before paint.
 */
export function useLocalActivity(
  clock: ObservationClock,
  rows: readonly ObservationRow[],
  refresh: () => Promise<unknown>,
  shown = true,
) {
  useLayoutEffect(() => clock.connect(), [clock]);
  useLayoutEffect(() => {
    clock.watch(rows, refresh, shown);
  });
  const visible = useSyncExternalStore(clock.subscribe, clock.snapshot, () => undefined);
  return useCallback((row: ObservationRow) => visible && activityOf(visible, row), [visible]);
}
