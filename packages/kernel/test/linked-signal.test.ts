import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { linkSignals } from "../src/linked-signal.js";

const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

describe("linkSignals", () => {
  it("aborts at once with the reason of the first source that aborts", () => {
    const lifetime = new AbortController();
    const grant = new AbortController();
    const link = linkSignals([lifetime.signal, grant.signal]);
    const seen: unknown[] = [];
    link.signal.addEventListener("abort", () => seen.push(link.signal.reason));
    const revoked = new Error("revoked");
    grant.abort(revoked);
    // Synchronously, inside the source's abort, as with AbortSignal.any.
    expect(seen).toEqual([revoked]);
    lifetime.abort(new Error("later"));
    expect(link.signal.reason).toBe(revoked);
    // Aborted: it stopped following the other source.
    expect(listeners(lifetime.signal)).toBe(0);
  });

  it("starts aborted when a source already aborted", () => {
    const done = new AbortController();
    const reason = new Error("gone");
    done.abort(reason);
    const link = linkSignals([new AbortController().signal, done.signal]);
    expect(link.signal.aborted).toBe(true);
    expect(link.signal.reason).toBe(reason);
  });

  it("follows a source added later and ignores undefined", () => {
    const stop = new AbortController();
    const link = linkSignals([undefined]);
    link.follow(undefined);
    link.follow(stop.signal);
    stop.abort();
    expect(link.signal.aborted).toBe(true);
  });

  it("leaves no listener on a long-lived source once disposed, and no later abort reaches it", () => {
    const lifetime = new AbortController();
    for (let i = 0; i < 1_000; i++) {
      const link = linkSignals([lifetime.signal, new AbortController().signal]);
      link.dispose();
      link.dispose();
    }
    expect(listeners(lifetime.signal)).toBe(0);
    const link = linkSignals([lifetime.signal]);
    link.dispose();
    link.follow(lifetime.signal);
    lifetime.abort();
    expect(link.signal.aborted).toBe(false);
  });

  it("aborts on demand with an AbortError and stops following", () => {
    const lifetime = new AbortController();
    const link = linkSignals([lifetime.signal]);
    link.abort();
    expect(link.signal.reason).toMatchObject({ name: "AbortError" });
    expect(listeners(lifetime.signal)).toBe(0);
  });

  it("times out like AbortSignal.timeout unless disposed first", () => {
    vi.useFakeTimers();
    try {
      const timed = linkSignals();
      timed.deadline(50);
      const kept = linkSignals();
      kept.deadline(50);
      kept.dispose();
      vi.advanceTimersByTime(50);
      expect(timed.signal.reason).toMatchObject({ name: "TimeoutError" });
      expect(kept.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
