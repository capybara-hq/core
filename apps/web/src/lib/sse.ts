/**
 * Checks a stream after a visibility change, a back-forward cache restore or a network change.
 * A suspended page may lose an EventSource without the browser reporting the drop.
 */
export function onForeground(listener: (event: Event) => void): () => void {
  const onVisibility = (event: Event) => {
    if (document.visibilityState === "visible") listener(event);
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", listener);
  window.addEventListener("online", listener);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", listener);
    window.removeEventListener("online", listener);
  };
}

/** Superseded streams return only with the page, regardless of network recovery. */
export function isVisibleReturn(event: Event): boolean {
  return event.type !== "online" && document.visibilityState === "visible";
}

export function isSupersededFrame(event: Event): boolean {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return false;
  try {
    const data = JSON.parse(event.data) as { reason?: unknown } | null;
    return data?.reason === "superseded";
  } catch {
    return false;
  }
}
