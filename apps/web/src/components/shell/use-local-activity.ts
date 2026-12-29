"use client";

import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  activityOf,
  type ObservationClock,
  type ObservationRow,
  type ReviewGroup,
  type ReviewSubject,
  reviewing,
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

/** The process clock already owns the first page's renewal and all overflow
 * generations. Add the review subjects to the same timer and refresh. */
export function useLocalStartReviews(
  clock: ObservationClock,
  groups: readonly ReviewGroup[],
  refresh: () => Promise<unknown>,
  shown = true,
  pathname?: string,
) {
  const subjects = groups
    .flatMap((group) => [group, ...group.conversations])
    .filter((item) => item.localStartReview);
  const hasReview = subjects.length > 0;
  useLayoutEffect(() => {
    clock.watchReviews(subjects);
  });
  const previous = useRef({ pathname, shown });
  const checked = useRef<ObservationClock | undefined>(undefined);
  useLayoutEffect(() => {
    const returning = previous.current.pathname !== pathname || (!previous.current.shown && shown);
    previous.current = { pathname, shown };
    if (!shown || !hasReview) return;
    const recheck = () => {
      if (document.visibilityState !== "visible") return;
      clock.invalidate();
      void refresh();
    };
    if (returning || (!clock.started && checked.current !== clock)) recheck();
    checked.current = clock;
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  });
  const visible = useSyncExternalStore(clock.subscribe, clock.snapshot, () => undefined);
  return useCallback((subject: ReviewSubject) => reviewing(visible, subject), [visible]);
}
