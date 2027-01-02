import { useCallback, useEffect, useId, useRef } from "react";
import { SIZE_CLASS_QUERIES } from "../shell/size-class";
import { readTouch } from "../shell/touch";

// Back closes an open overlay first (mobile app plan Decision 25, layout spec §15): on a compact
// touch window an open drawer or bottom sheet holds one history entry. The system back (Android's
// back, the iOS edge swipe) pops it and the popstate closes the overlay; any other close (scrim,
// drag, Escape, a sheet's own button) pops the entry itself. The module keeps its own stack of the
// entries it pushed and decides from that: a router may rewrite `history.state` (Next's
// HistoryUpdater does on every router-state change), so nothing is read back from it.

/** The key stamped into the state of the entry an overlay pushes (informational only). */
export const OVERLAY_HISTORY_MARKER = "cbOverlay";

/** The overlays holding an entry, bottom first, with what closes each. */
const entries: { href: string; close(): void; closeBlocked(): boolean; restore(): void }[] = [];
/** Entries released by a close and not yet popped: one traversal pops them together. */
let releasing: { href: string }[] = [];
/** Only one traversal may be in flight. WebKit can coalesce overlapping back calls. */
let settleTimer: ReturnType<typeof setTimeout> | null = null;
/** What runs once the traversal of {@link popOverlaysThen} has landed. */
let afterPop: (() => void) | null = null;
/** Bound each traversal separately so the next pop gets its full wait. */
export const POP_SETTLE_LIMIT_MS = 500;
let listening = false;

// Back to the same page must not scroll to the place where the overlay was opened.
// Scroll restoration belongs to the destination entry, so change it before pushState.
let manualPage: string | undefined;
function restorePagePolicy() {
  if (manualPage === undefined || entries.length || releasing.length || settleTimer !== null)
    return;
  // WebKit restores the scroll after dispatching popstate.
  requestAnimationFrame(() => {
    if (entries.length || releasing.length || settleTimer !== null) return;
    if (manualPage === hrefNow()) window.history.scrollRestoration = "auto";
    manualPage = undefined;
  });
}
/**
 * Pushes waiting for this module's own traversal to land. A browser runs `history.back()` later, as
 * a traversal of its own: a push made meanwhile (a confirmation opened from an action sheet's pick
 * as the sheet's entry is popped) would be the entry that traversal pops.
 */
let waiting: (() => void)[] = [];

const hrefNow = () => `${window.location.pathname}${window.location.search}`;

/** Only a compact touch window keeps overlay entries (never a fine pointer, medium or expanded). */
function active(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return readTouch() && window.matchMedia(SIZE_CLASS_QUERIES.compact).matches;
}

/** One popstate listener for the module, so a traversal of ours is counted even with no overlay. */
function onPopState() {
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
    flushReleased();
    return;
  }
  // A blocked close, such as a confirm with a pending write, still owns one entry.
  const top = entries.pop();
  if (top?.closeBlocked()) top.restore();
  else top?.close();
  restorePagePolicy();
}

/** Finish a pick and deferred pushes once all pops land or the bound runs out. */
function settle() {
  const run = afterPop;
  afterPop = null;
  run?.();
  const list = waiting;
  waiting = [];
  for (const push of list) push();
  restorePagePolicy();
}

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener("popstate", onPopState);
}

/** Pops all releases queued since the last traversal together, once that traversal lands. */
function flushReleased() {
  if (settleTimer !== null) return;
  const items = releasing;
  releasing = [];
  // The page moved on meanwhile (a navigation committed): our entry is behind it, popping now
  // would travel the wrong way.
  const here = hrefNow();
  const count = items.filter((i) => i.href === here).length;
  if (count === 0) {
    settle();
    return;
  }
  settleTimer = setTimeout(() => {
    // Without a popstate we cannot safely continue the queue or claim the next real Back.
    settleTimer = null;
    releasing = [];
    settle();
  }, POP_SETTLE_LIMIT_MS);
  if (count === 1) window.history.back();
  else window.history.go(-count);
}

/**
 * Pops the entries of every open overlay in one traversal and runs `then` once it has landed
 * (mobile touch plan Task 28): a drawer pick navigates from the page's own entry, so one back
 * returns to the page before it and no stale overlay entry is left. The overlays stop holding
 * their entries at once (their closes pop nothing more). Returns false, running nothing, when no
 * overlay holds an entry (a fine pointer, a wider window): the caller navigates its usual way.
 */
export function popOverlaysThen(then: () => void): boolean {
  if (entries.length === 0) return false;
  releasing.push(...entries);
  entries.length = 0;
  afterPop = then;
  flushReleased();
  return true;
}

/**
 * Ties an overlay's `open` state to the history while the window is a compact touch one: opening
 * pushes one entry, a back that leaves it calls `close`, a close of any other kind pops it once.
 * Two overlays open at once hold two entries and back closes the top one. Unmounting while open
 * pops the entry. A blocked close restores the entry that Back just consumed.
 *
 * Returns `leaveEntry`: call it just before a close that starts a navigation (a drawer pick). The
 * router's push is still pending then, so a traversal queued now would run after it and land on the
 * wrong entry; the entry is left behind instead (one extra back step to the same page).
 */
export function useOverlayHistory(
  open: boolean,
  close: () => void,
  closeBlocked?: () => boolean,
): { leaveEntry(): void } {
  const id = useId();
  const latest = useRef({ close, closeBlocked });
  latest.current = { close, closeBlocked };
  const leave = useRef(false);
  useEffect(() => {
    if (!open || !active()) return;
    leave.current = false;
    listen();
    const entry = {
      href: "",
      close: () => latest.current.close(),
      closeBlocked: () => latest.current.closeBlocked?.() ?? false,
      restore: () => push(),
    };
    const push = () => {
      const auto = window.history.scrollRestoration === "auto";
      if (auto) window.history.scrollRestoration = "manual";
      try {
        window.history.pushState(
          { ...(window.history.state as object | null), [OVERLAY_HISTORY_MARKER]: id },
          "",
        );
        if (auto) manualPage = hrefNow();
      } finally {
        // A navigation from the new entry should still inherit the router's policy.
        if (auto) window.history.scrollRestoration = "auto";
      }
      entry.href = hrefNow();
      entries.push(entry);
    };
    // A pop of ours still in flight (an overlay closed just before this one opened) lands first.
    if (settleTimer !== null || releasing.length > 0) waiting.push(push);
    else push();
    return () => {
      if (!entry.href) {
        // closed before its entry was pushed: nothing to pop
        waiting = waiting.filter((p) => p !== push);
        return;
      }
      const at = entries.indexOf(entry);
      if (at < 0) return; // a back already took it
      entries.splice(at, 1);
      if (leave.current) {
        restorePagePolicy();
        return;
      }
      releasing.push(entry);
      // Batched, so a sheet and the drawer closed together pop two entries in one step.
      if (releasing.length === 1) queueMicrotask(flushReleased);
    };
  }, [open, id]);
  const leaveEntry = useCallback(() => {
    leave.current = true;
  }, []);
  return { leaveEntry };
}
