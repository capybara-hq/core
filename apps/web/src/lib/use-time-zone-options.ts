"use client";

import { useMemo, useSyncExternalStore } from "react";
import { timeZoneOptions } from "./account-preferences";

const noSubscribe = () => () => {};

/**
 * Node and the browser can disagree on IANA names. Keep UTC and the saved value through
 * hydration, then use the browser's full list without replacing an unlisted saved alias.
 */
export function useTimeZoneOptions(current: string | null) {
  const hydrated = useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
  return useMemo(
    () => timeZoneOptions(current, hydrated ? undefined : ["UTC"]),
    [current, hydrated],
  );
}
