"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

const READ_TIMEOUT_MS = 15_000;

/** After a foreground transition the cached list can be stale for every row.
 * Revalidate on selection too, even if no approval was selected on resume. */
export function useApprovalResume(
  id: string | undefined,
  read: () => Promise<unknown>,
  cancel?: () => void,
) {
  const current = useRef({ read, cancel });
  const resumed = useRef(false);
  const [status, setStatus] = useState<"ready" | "checking" | "failed">("ready");
  const inFlight = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = { read, cancel };
  });
  const clear = useCallback(() => {
    clearTimeout(inFlight.current);
    inFlight.current = undefined;
  }, []);
  const check = useCallback(() => {
    clear();
    resumed.current = true;
    if (!id) return;
    setStatus("checking");
    if (document.visibilityState === "hidden") return;
    const { read, cancel } = current.current;
    const finish = (next: "ready" | "failed") => {
      if (inFlight.current !== timer) return;
      clear();
      setStatus(next);
    };
    const timer = setTimeout(() => {
      finish("failed");
      cancel?.();
    }, READ_TIMEOUT_MS);
    inFlight.current = timer;
    void read().then(
      () => finish("ready"),
      () => finish("failed"),
    );
  }, [id, clear]);
  useLayoutEffect(() => {
    if (resumed.current || document.visibilityState === "hidden") check();
    const show = (e: PageTransitionEvent) => {
      if (e.persisted) check();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", show);
    return () => {
      clear();
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", show);
    };
  }, [check, clear]);
  useLayoutEffect(() => {
    if (!id || status === "ready") return;
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [id, check, status]);
  return { blocked: !!id && status !== "ready", checking: !!id && status === "checking", check };
}
