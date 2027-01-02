// @vitest-environment jsdom
// A stop under way (AC5 fix round 1): it ends on the run's end in the log, on release, or after
// the bounded fallback's re-read; an end followed at once by a restart ends it too.
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../src/lib/conversations";
import { localStopStatus, STOP_FALLBACK_MS, useStopUnderWay } from "../src/lib/stop";
import { ev, runStarted, userMsg } from "./support/conversation";

const running = [userMsg(1, "go"), runStarted(2)];
const aborted = (seq: number) => ev(seq, "run_aborted", { byAccountId: "a1", reason: "user" });

type Props = { events: ConversationEvent[]; scope?: string };

function mount(fallback: () => Promise<unknown> = () => Promise.resolve()) {
  const initialProps: Props = { events: running };
  return renderHook((p: Props) => useStopUnderWay(p.scope ?? "c1", p.events, fallback), {
    initialProps,
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useStopUnderWay", () => {
  it("lasts from begin until the log gains a run's end", () => {
    const { result, rerender } = mount();
    expect(result.current.requested).toBe(false);
    act(() => result.current.begin());
    expect(result.current.requested).toBe(true);
    // an event that ends nothing keeps it
    rerender({ events: [...running, userMsg(3, "more")] });
    expect(result.current.requested).toBe(true);
    rerender({ events: [...running, aborted(3)] });
    expect(result.current.requested).toBe(false);
  });

  it("an end followed at once by a restart ends it: the new run's Stop is free", () => {
    const { result, rerender } = mount();
    act(() => result.current.begin());
    rerender({ events: [...running, aborted(3), userMsg(4, "again"), runStarted(5)] });
    expect(result.current.requested).toBe(false);
  });

  it("retires a stop after an optimistic interjection even if the end arrived out of order", () => {
    const { result, rerender } = mount();
    rerender({ events: [...running, userMsg(5, "again")] });
    act(() => result.current.begin());
    rerender({ events: [...running, aborted(4), userMsg(5, "again")] });
    expect(result.current.requested).toBe(false);
    rerender({ events: [...running, aborted(4), userMsg(5, "again"), runStarted(6, "r2")] });
    expect(result.current.requested).toBe(false);
  });
  it("clears an unconfirmed stop at the next external message", async () => {
    const { result, rerender } = mount();
    act(() => result.current.begin());
    await act(async () => vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS));
    expect(result.current.unconfirmed).toBe(true);
    rerender({
      events: [...running, ev(3, "external_user_message", { messageId: "m2", text: "next" }, null)],
    });
    expect(result.current.unconfirmed).toBe(false);
  });
  it("bounds a stalled read and ignores its late response after retry", async () => {
    let finish = () => {};
    const { result } = mount(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    act(() => result.current.begin());
    await act(async () => vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS * 2));
    expect(result.current.unconfirmed).toBe(true);
    act(() => result.current.begin());
    await act(async () => finish());
    expect(result.current.requested).toBe(true);
  });

  it("bounds a pending stop restored from detail and never adopts it twice on a new turn", async () => {
    const first = [ev(1, "external_user_message", { messageId: "m1" }, null)];
    const { result, rerender } = renderHook(
      (events) => useStopUnderWay("c1", events, async () => {}, "online"),
      { initialProps: first },
    );
    expect(result.current.requested).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS));
    expect(result.current.unconfirmed).toBe(true);
    expect(result.current.requested).toBe(false);
    rerender([...first, ev(2, "external_user_message", { messageId: "m2" }, null)]);
    expect(result.current.unconfirmed).toBe(false);
    expect(result.current.requested).toBe(false);
  });

  it("uses only the owner's loaded stop detail, never browser connectivity", () => {
    const row = { accountId: "a1", localStop: "offline" as const };
    expect(localStopStatus(row, "a2", true)).toBeUndefined();
    expect(localStopStatus(row, "a1", false)).toBeUndefined();
    expect(localStopStatus(row, "a1", true)).toBe("offline");
    expect(localStopStatus({ ...row, localStop: "online" }, "a1", true)).toBe("online");
    const connectivity = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      expect(localStopStatus({ accountId: "a1" }, "a1", true)).toBeUndefined();
      expect(localStopStatus({ ...row, localStop: "online" }, "a1", true)).toBe("online");
    } finally {
      connectivity.mockRestore();
    }
  });

  const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const secondTurn = [
    ev(1, "external_user_message", { messageId: "m1" }, null),
    ev(2, "external_turn", { turnId: "m1", state: "failed", code: "stopped" }, null),
    ev(3, "external_user_message", { messageId: "m2" }, null),
    ev(4, "external_activity", { activityId: "a2", status: "running" }, null),
  ];
  const oldDetail = localStopStatus(
    { accountId: "a1", localTurn: { state: "stopped" } },
    "a1",
    true,
  );

  it("keeps Stop locked when a new turn starts under stale stopped detail", async () => {
    const fallback = vi.fn(async () => {});
    const { result, rerender } = renderHook(
      (events) => useStopUnderWay("c1", events, fallback, oldDetail),
      { initialProps: secondTurn.slice(0, 2) },
    );
    rerender(secondTurn);
    const submit = vi.fn();
    act(() => result.current.begin(submit));
    expect(result.current.requested).toBe(true);
    act(() => result.current.begin(submit));
    expect(submit).toHaveBeenCalledOnce();
    await tick(STOP_FALLBACK_MS - 1);
    expect(result.current.requested).toBe(true);
    await tick(1);
    expect(fallback).toHaveBeenCalledOnce();
    expect(result.current.unconfirmed).toBe(true);
    rerender([
      ...secondTurn,
      ev(5, "external_turn", { turnId: "m2", state: "failed", code: "stopped" }, null),
    ]);
    expect(result.current.unconfirmed).toBe(false);
  });

  it("ignores replayed stopped detail during a stop until this request has a pending status", async () => {
    const fallback = vi.fn(async () => {});
    const { result, rerender } = renderHook(
      (status: ReturnType<typeof localStopStatus>) =>
        useStopUnderWay("c1", secondTurn, fallback, status),
      { initialProps: undefined as ReturnType<typeof localStopStatus> },
    );
    act(() => result.current.begin());
    await tick(8000);
    rerender(oldDetail);
    rerender(oldDetail);
    expect(result.current.requested).toBe(true);
    await tick(7000);
    expect(fallback).toHaveBeenCalledOnce();
    expect(result.current.unconfirmed).toBe(true);
    rerender("online");
    rerender("stopped");
    expect(result.current.unconfirmed).toBe(false);
  });

  it("does not reuse the previous attempt's online status on retry", async () => {
    const { result, rerender } = renderHook(
      (status: ReturnType<typeof localStopStatus>) =>
        useStopUnderWay("c1", secondTurn, async () => {}, status),
      { initialProps: "online" as ReturnType<typeof localStopStatus> },
    );
    await tick(STOP_FALLBACK_MS);
    expect(result.current.unconfirmed).toBe(true);
    act(() => result.current.begin());
    rerender("stopped");
    expect(result.current.requested).toBe(true);
    rerender("offline");
    await tick(STOP_FALLBACK_MS);
    expect(result.current.requested).toBe(true);
    rerender("stopped");
    expect(result.current.requested).toBe(false);
    expect(result.current.unconfirmed).toBe(false);
  });

  function localStop(fallback = vi.fn(async () => {})) {
    const initialProps: { status?: "online" | "offline"; events: ConversationEvent[] } = {
      events: running,
    };
    const hook = renderHook(
      ({ events, status }) => useStopUnderWay("c1", events, fallback, status),
      { initialProps },
    );
    const submit = vi.fn();
    act(() => hook.result.current.begin(submit));
    const status = (status: "online" | "offline") => hook.rerender({ events: running, status });
    return { ...hook, status, submit, fallback };
  }

  it("waits indefinitely after an offline stop without checking the clock", async () => {
    const { status, result, fallback, submit } = localStop();
    status("offline");
    await tick(10 * STOP_FALLBACK_MS);
    expect(fallback).not.toHaveBeenCalled();
    expect(result.current.requested).toBe(true);
    expect(result.current.unconfirmed).toBe(false);
    act(() => result.current.begin(submit));
    expect(submit).toHaveBeenCalledOnce();
  });

  it("replaces a timed-out online warning with an offline wait", async () => {
    const { status, result, fallback } = localStop();
    status("online");
    await tick(STOP_FALLBACK_MS);
    expect(result.current.unconfirmed).toBe(true);
    status("offline");
    expect(result.current.unconfirmed).toBe(false);
    expect(result.current.requested).toBe(true);
    await tick(2 * STOP_FALLBACK_MS);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("accepts a confirmed end after reconnect without another stop", async () => {
    const { status, result, fallback, rerender, submit } = localStop();
    status("online");
    await tick(STOP_FALLBACK_MS - 1);
    status("offline");
    await tick(2 * STOP_FALLBACK_MS);
    status("online");
    await tick(STOP_FALLBACK_MS - 1);
    expect(result.current.requested).toBe(true);
    rerender({ events: [...running, aborted(3)] });
    await tick(STOP_FALLBACK_MS);
    expect(result.current.requested).toBe(false);
    expect(result.current.unconfirmed).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledOnce();
  });

  it("starts a full online interval on reconnect and clears a warning on late evidence", async () => {
    const { status, result, fallback, rerender } = localStop();
    status("online");
    await tick(14000);
    status("offline");
    await tick(60000);
    status("online");
    await tick(STOP_FALLBACK_MS - 1);
    expect(fallback).not.toHaveBeenCalled();
    expect(result.current.requested).toBe(true);
    await tick(1);
    expect(fallback).toHaveBeenCalledOnce();
    expect(result.current.unconfirmed).toBe(true);
    expect(result.current.requested).toBe(false);
    rerender({ events: [...running, aborted(3)] });
    expect(result.current.unconfirmed).toBe(false);
  });

  it("ignores a pre-disconnect read that completes after reconnect", async () => {
    let settle = () => {};
    const fallback = vi.fn(async () => {});
    fallback.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const { status, result } = localStop(fallback);
    status("online");
    await tick(STOP_FALLBACK_MS);
    expect(fallback).toHaveBeenCalledOnce();
    status("offline");
    status("online");
    await act(async () => settle());
    expect(result.current.requested).toBe(true);
    expect(result.current.unconfirmed).toBe(false);
    await tick(STOP_FALLBACK_MS);
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(result.current.unconfirmed).toBe(true);
  });

  it("never carries over to another conversation", async () => {
    const fallback = vi.fn(() => Promise.resolve());
    const { result, rerender } = mount(fallback);
    act(() => result.current.begin());
    rerender({ events: running, scope: "c2" });
    expect(result.current.requested).toBe(false);
    // and the first conversation's fallback never fires
    await act(async () => await vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS * 2));
    expect(fallback).not.toHaveBeenCalled();
  });

  it("release ends it (the request failed)", () => {
    const { result } = mount();
    act(() => result.current.begin());
    act(() => result.current.release());
    expect(result.current.requested).toBe(false);
  });

  it("after the fallback time it re-reads once, then lets Stop be pressed again", async () => {
    let settle: () => void = () => {};
    const fallback = vi.fn(
      () =>
        new Promise<void>((r) => {
          settle = r;
        }),
    );
    const { result, rerender } = mount(fallback);
    act(() => result.current.begin());
    await act(async () => await vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS - 1));
    expect(fallback).not.toHaveBeenCalled();
    expect(result.current.requested).toBe(true);
    await act(async () => await vi.advanceTimersByTimeAsync(1));
    expect(fallback).toHaveBeenCalledTimes(1);
    // still under way until the re-read settles
    expect(result.current.requested).toBe(true);
    await act(async () => settle());
    expect(result.current.requested).toBe(false);
    expect(result.current.unconfirmed).toBe(true);
    rerender({ events: [...running, aborted(3)] });
    expect(result.current.unconfirmed).toBe(false);
    // no second re-read
    await act(async () => await vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS * 2));
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("a failed re-read still lets Stop be pressed again", async () => {
    const { result } = mount(() => Promise.reject(new Error("offline")));
    act(() => result.current.begin());
    await act(async () => await vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS));
    expect(result.current.requested).toBe(false);
  });

  it("an end before the fallback time cancels the re-read", async () => {
    const fallback = vi.fn(() => Promise.resolve());
    const { result, rerender } = mount(fallback);
    act(() => result.current.begin());
    rerender({ events: [...running, aborted(3)] });
    await act(async () => await vi.advanceTimersByTimeAsync(STOP_FALLBACK_MS * 2));
    expect(fallback).not.toHaveBeenCalled();
  });
});
