"use client";

import { type RefCallback, useLayoutEffect, useMemo, useRef } from "react";

type Owner = { accountId: string; orgId: string; conversationId: string };
type Receipt = (seq: number) => Promise<unknown>;

function onScreen(node: HTMLElement, path: string) {
  if (
    !node.isConnected ||
    window.location.pathname !== path ||
    document.visibilityState !== "visible" ||
    !document.hasFocus() ||
    node.closest('[inert], [hidden], [aria-hidden="true"]') ||
    !node.checkVisibility?.({
      contentVisibilityAuto: true,
      opacityProperty: true,
      visibilityProperty: true,
    })
  )
    return false;

  // An intersecting reply can be taller than its scrollport. Hit-test its last pixel,
  // including clipping ancestors, floating controls and the mobile keyboard.
  const rect = node.getBoundingClientRect();
  const viewport = window.visualViewport;
  const middle = rect.left + rect.width / 2;
  const y = rect.bottom - 1;
  if (rect.height < 1 || rect.width < 1) return false;
  // Without a separate visual viewport the hit test below also rejects
  // points outside the layout viewport.
  if (
    viewport &&
    (y < viewport.offsetTop ||
      rect.bottom > viewport.offsetTop + viewport.height ||
      rect.left < viewport.offsetLeft ||
      rect.right > viewport.offsetLeft + viewport.width)
  )
    return false;
  const inset = Math.min(1, rect.width / 2);
  return [rect.left + inset, middle, rect.right - inset].every((x) => {
    const hit = document.elementFromPoint?.(x, y);
    return !!hit && node.contains(hit);
  });
}

type Candidate = { seq: number; recheck: () => void; stop: () => void };

/** One queue per mounted owner view. Successful POSTs never patch the sidebar here. */
function receipts() {
  let sent = 0;
  let pending: Candidate | undefined;
  let sending = 0;
  async function offer(next: Candidate, send: Receipt) {
    if (next.seq <= sent) {
      next.stop();
      return;
    }
    if (sending) {
      // A return to the same reply during a request is a new visit if that request fails.
      if (next.seq >= sending && next.seq >= (pending?.seq ?? 0)) pending = next;
      return;
    }
    sending = next.seq;
    try {
      await send(next.seq);
      sent = next.seq;
      next.stop();
    } catch {
      // The observer permits another attempt on a new visible visit only.
    }
    sending = 0;
    const queued = pending;
    pending = undefined;
    if (queued && queued.seq <= sent) queued.stop();
    else queued?.recheck();
  }
  return offer;
}

function observe(node: HTMLDivElement, path: string, seq: number, offer: (c: Candidate) => void) {
  let stopped = false;
  let intersecting = false;
  let seen = false;
  let frame: number | undefined;
  const events = new AbortController();
  const signal = events.signal;
  const visible = () => !stopped && intersecting && onScreen(node, path);
  const check = () => {
    frame = undefined;
    const wasSeen = seen;
    seen = visible();
    if (seen && !wasSeen) offer({ seq, recheck, stop });
  };
  const schedule = () => {
    if (!stopped && intersecting && frame === undefined) frame = requestAnimationFrame(check);
  };
  const leave = () => {
    seen = false;
  };
  // A queued reply may have been covered during the previous request. Sample
  // again on the next frame so uncovering it later is a fresh visit.
  function recheck() {
    leave();
    schedule();
  }
  // Closing a portal can uncover the end without changing the intersection or size.
  const mutations = new MutationObserver(schedule);
  const io = new IntersectionObserver((entries) => {
    if (stopped) return;
    for (const entry of entries) {
      if (entry.target !== node) continue;
      intersecting = entry.isIntersecting;
      if (!intersecting) {
        leave();
        mutations.disconnect();
        continue;
      }
      mutations.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["inert", "hidden", "aria-hidden", "open", "class", "style"],
      });
      schedule();
    }
  });
  const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
  function stop() {
    stopped = true;
    events.abort();
    if (frame !== undefined) cancelAnimationFrame(frame);
    io.disconnect();
    sizes?.disconnect();
    mutations.disconnect();
  }
  io.observe(node);
  sizes?.observe(node);
  document.addEventListener("scroll", schedule, { signal, capture: true, passive: true });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState !== "visible") leave();
      else schedule();
    },
    { signal },
  );
  window.addEventListener("online", recheck, { signal });
  window.addEventListener("blur", leave, { signal });
  window.addEventListener("pagehide", leave, { signal });
  for (const name of ["focus", "pageshow", "popstate", "resize", "transitionend", "animationend"]) {
    window.addEventListener(name, schedule, { signal });
  }
  window.visualViewport?.addEventListener("resize", schedule, { signal });
  window.visualViewport?.addEventListener("scroll", schedule, { signal });
  return stop;
}

/**
 * Attach only to the latest committed reply's prose. The kernel accepts that exact
 * sequence. A promoted draft on the same DOM node must earn a fresh observation.
 * Pass no scope outside the owner's main thread. Reject the promise on request
 * failure so a later visit can submit the receipt again.
 */
export function useReplyVisibility(
  scope: Owner | undefined,
  seq: number | undefined,
  receipt: Receipt,
): RefCallback<HTMLDivElement> | undefined {
  const accountId = scope?.accountId;
  const orgId = scope?.orgId;
  const conversationId = scope?.conversationId;
  const current = useRef(receipt);
  useLayoutEffect(() => {
    current.current = receipt;
  }, [receipt]);
  const queue = useMemo(
    () => (accountId && orgId && conversationId ? receipts() : undefined),
    [accountId, orgId, conversationId],
  );
  return useMemo(() => {
    if (!queue || !conversationId || seq === undefined || !Number.isSafeInteger(seq) || seq <= 0)
      return;
    const path = `/chat/${encodeURIComponent(conversationId)}`;
    return (node: HTMLDivElement | null) => {
      if (
        !node ||
        typeof IntersectionObserver === "undefined" ||
        typeof MutationObserver === "undefined" ||
        typeof requestAnimationFrame === "undefined" ||
        typeof node.checkVisibility !== "function" ||
        typeof document.elementFromPoint !== "function"
      )
        return;
      return observe(node, path, seq, (c) => void queue(c, (n) => current.current(n)));
    };
  }, [queue, conversationId, seq]);
}
