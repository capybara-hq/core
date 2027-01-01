"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** A foreground read belongs to one visit and one request. Even a fast second
 * background/foreground cycle must not be unlocked by the earlier response. */
export function useApprovalResume(id: string | undefined, read: () => Promise<unknown>) {
  const current = useRef(read);
  const visit = useRef(0);
  const [status, setStatus] = useState<"ready" | "checking" | "failed">("ready");
  useLayoutEffect(() => {
    current.current = read;
  });
  const check = useCallback(() => {
    const token = ++visit.current;
    setStatus("checking");
    if (document.visibilityState === "hidden") return;
    void current.current().then(
      () => {
        if (visit.current === token) setStatus("ready");
      },
      () => {
        if (visit.current === token) setStatus("failed");
      },
    );
  }, []);
  useLayoutEffect(() => {
    setStatus("ready");
    if (!id) return;
    if (document.visibilityState === "hidden") check();
    const show = (e: PageTransitionEvent) => {
      if (e.persisted) check();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", show);
    return () => {
      ++visit.current;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", show);
    };
  }, [id, check]);
  return { blocked: status !== "ready", checking: status === "checking", check };
}
