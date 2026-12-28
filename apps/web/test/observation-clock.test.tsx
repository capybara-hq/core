import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLocalActivity } from "../src/components/shell/use-local-activity";
import { keepObservationPage, ObservationClock } from "../src/lib/observation-clock";
import { defineQuery } from "../src/lib/query/define";

const row = (remainingMs = 1000, id = "a", state = "running") => ({
  id,
  localProcess: { state, remainingMs },
});
type Row = ReturnType<typeof row>;
const groups = (...conversations: Row[]) => ({ groups: [{ conversations }] });
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mount(clock: ObservationClock, initialProps: Row[], refresh = vi.fn(async () => {})) {
  return {
    ...renderHook((rows) => useLocalActivity(clock, rows, refresh), {
      initialProps,
      wrapper: StrictMode,
    }),
    refresh,
  };
}

it("charges the full request and shares one expiry timer across groups and overflow", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row(1200, "b", "idle");
  const c = row(900, "c");
  await clock.read(async () => {
    vi.advanceTimersByTime(300);
    return groups(a);
  });
  await clock.read(async () => groups(b), undefined, "more");
  await clock.read(async () => ({ conversations: [c] }), undefined, "more");
  const { result, refresh } = mount(clock, [a, b, c]);
  expect(result.current(a)).toEqual({ state: "running" });
  expect(result.current(b)).toEqual({ state: "idle" });
  expect(vi.getTimerCount()).toBe(1);
  await tick(699);
  expect(result.current(a)).toBeDefined();
  await tick(1);
  expect(result.current(a)).toBeUndefined();
  expect(result.current(c)).toBeDefined();
  expect(refresh).toHaveBeenCalledTimes(1);
  await tick(500);
  expect(result.current(c)).toBeUndefined();
  expect(result.current(b)).toBeUndefined();
  await tick(4499);
  expect(refresh).toHaveBeenCalledTimes(1);
  await tick(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not overlap slow reads or resurrect an expired mark after failure", async () => {
  const clock = new ObservationClock();
  const rows = [row(), row(2000, "b"), row(3000, "c")];
  await clock.read(async () => groups(...rows));
  let fail!: () => void;
  const refresh = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  const { result } = mount(clock, rows, refresh);
  await tick(9000);
  expect(rows.map(result.current)).toEqual([undefined, undefined, undefined]);
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => fail());
  expect(refresh).toHaveBeenCalledTimes(2);
  await act(async () => fail());
  await tick(10000);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("ignores untrusted, malformed, exhausted and cloned observations without a read loop", async () => {
  const clock = new ObservationClock();
  const bad = [
    row(25001),
    row(-1),
    row(1.2),
    row(NaN),
    row(0),
    row(200, "b", "other"),
    row(100, "c"),
  ];
  await clock.read(async () => {
    vi.advanceTimersByTime(100);
    return groups(...bad);
  });
  const rows = [...bad, row(25000, "ssr")];
  const { result, refresh } = mount(clock, rows);
  for (const item of rows) expect(result.current(item)).toBeUndefined();
  await tick(30000);
  expect(refresh).not.toHaveBeenCalled();
});

it("preserves deadlines across optimistic writes and refuses reused evidence, including after invalidation", async () => {
  const clock = new ObservationClock();
  const a = row();
  await clock.read(async () => groups(a));
  const { result, rerender } = mount(clock, [a]);
  await tick(800);
  const copy = { ...a };
  rerender([copy]);
  expect(result.current(copy)).toBeDefined();
  expect(result.current({ ...a, id: "another" })).toBeUndefined();
  expect(result.current(structuredClone(a))).toBeUndefined();
  await tick(200);
  expect(result.current(copy)).toBeUndefined();
  act(() => clock.invalidate());
  await act(async () => {
    await clock.read(async () => groups(a));
  });
  rerender([a]);
  expect(result.current(a)).toBeUndefined();
});

it("retains identical fresh network objects and hides a negative answer before the next paint", async () => {
  const clock = new ObservationClock();
  const qc = new QueryClient();
  const options = defineQuery({
    key: ["groups"],
    freshness: "live",
    keep: keepObservationPage,
    fn: ({ signal }) => clock.read(async () => groups(row()), signal),
  });
  const read = async () => {
    const result = await qc.fetchQuery({ ...options, staleTime: 0 });
    const item = result.groups[0]?.conversations[0];
    if (!item) throw new Error("Missing sample");
    return item;
  };
  const a = await read();
  const { result, rerender, refresh } = mount(clock, [a]);
  await tick(800);
  let b!: Row;
  await act(async () => {
    b = await read();
  });
  expect(b).not.toBe(a);
  rerender([b]);
  await tick(300);
  expect(result.current(b)).toBeDefined();
  await act(async () => {
    await clock.read(async () => groups());
  });
  expect(result.current(b)).toBeUndefined();
  await tick(5000);
  expect(refresh).not.toHaveBeenCalled();
  qc.clear();
});

it("drops an invalidated query response and cancelled or superseded replies", async () => {
  const clock = new ObservationClock();
  const qc = new QueryClient();
  const a = row();
  const { result, rerender } = mount(clock, [a]);
  const unsubscribe = qc.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "invalidate") clock.invalidate();
  });
  await qc.fetchQuery(
    defineQuery({
      key: ["groups"],
      freshness: "live",
      keep: keepObservationPage,
      fn: ({ signal }) =>
        clock.read(async () => {
          await qc.invalidateQueries({ queryKey: ["groups"], refetchType: "none" });
          return groups(a);
        }, signal),
    }),
  );
  rerender([a]);
  expect(result.current(a)).toBeUndefined();
  unsubscribe();
  qc.clear();
  const controller = new AbortController();
  const b = row();
  await clock.read(async () => {
    controller.abort();
    return groups(b);
  }, controller.signal);
  const c = row();
  await clock.read(async () => {
    await clock.read(async () => groups());
    return groups(c);
  });
  rerender([b, c]);
  expect(result.current(b)).toBeUndefined();
  expect(result.current(c)).toBeUndefined();
});

it.each(["visibilitychange", "offline", "pagehide", "pageshow", "freeze", "resume"])(
  "drops existing and pending evidence on %s",
  async (type) => {
    const clock = new ObservationClock();
    const a = row();
    await clock.read(async () => groups(a));
    const { result, rerender, refresh } = mount(clock, [a]);
    const b = row();
    const pending = clock.read(async () => groups(b));
    const target = ["visibilitychange", "freeze", "resume"].includes(type) ? document : window;
    act(() => {
      target.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
    });
    expect(result.current(a)).toBeUndefined();
    await pending;
    rerender([b]);
    expect(result.current(b)).toBeUndefined();
    await tick(15000);
    expect(refresh).not.toHaveBeenCalled();
  },
);

it.each([-1, 101])(
  "refuses clock discontinuity of %d ms even across a render with unchanged rows",
  async (delta) => {
    const clock = new ObservationClock();
    const a = row();
    const rows = [a];
    await clock.read(async () => groups(a));
    const { result, rerender, refresh } = mount(clock, rows);
    vi.setSystemTime(Date.now() + delta);
    rerender(rows);
    expect(result.current(a)).toBeUndefined();
    await tick(3000);
    expect(refresh).not.toHaveBeenCalled();
  },
);

it("retires renewal reads during a receipt and ends menu retention on invalidation", async () => {
  const clock = new ObservationClock();
  const a = row();
  const renewed = groups(row());
  await clock.read(async () => groups(a));
  mount(
    clock,
    [a],
    vi.fn(async () => {
      await clock.read(async () => renewed);
    }),
  );
  await tick(1000);
  expect(clock.isRenewal(renewed)).toBe(true);
  await act(async () => {
    await clock.read(async () => groups(), undefined, "receipt");
  });
  expect(clock.isRenewal(renewed)).toBe(false);
  expect(clock.canHoldRenewal(renewed)).toBe(true);
  act(() => clock.invalidate());
  expect(clock.canHoldRenewal(renewed)).toBe(false);
});

it("gives a newer first request precedence even if the older one arrives first", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row(2000, "a", "idle");
  const oldRead = clock.read(async () => groups(a));
  const newRead = clock.read(async () => groups(b));
  await Promise.all([oldRead, newRead]);
  const { result } = mount(clock, [a, b]);
  expect(result.current(a)).toBeUndefined();
  expect(result.current(b)).toEqual({ state: "idle" });
});

it("requires a post-reconnect read and cancels the timer on unmount", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row();
  const { result, rerender, unmount, refresh } = mount(clock, []);
  act(() => {
    window.dispatchEvent(new Event("offline"));
  });
  await clock.read(async () => groups(a));
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
  rerender([a]);
  expect(result.current(a)).toBeUndefined();
  await clock.read(async () => groups(b));
  rerender([b]);
  expect(result.current(b)).toBeDefined();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  await tick(2000);
  expect(refresh).not.toHaveBeenCalled();
});

it("refuses a delayed overflow response and drops prior marks on transit clock disagreement", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row(1000, "b");
  await clock.read(async () => groups(a));
  const { result, rerender, refresh } = mount(clock, [a]);
  expect(result.current(a)).toBeDefined();
  await act(async () => {
    await clock.read(
      async () => {
        vi.setSystemTime(Date.now() + 150);
        return { conversations: [b] };
      },
      undefined,
      "more",
    );
  });
  rerender([a, b]);
  expect(result.current(a)).toBeUndefined();
  expect(result.current(b)).toBeUndefined();
  await tick(1000);
  expect(refresh).not.toHaveBeenCalled();
});

it("discards an older overflow page after the first groups cursor changes", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row(2000, "b");
  await clock.read(
    async () => {
      await clock.read(async () => groups(a));
      return { conversations: [b] };
    },
    undefined,
    "more",
  );
  const { result } = mount(clock, [a, b]);
  expect(result.current(a)).toBeDefined();
  expect(result.current(b)).toBeUndefined();
});

it("does not reread when a previously hidden row first appears after its deadline", async () => {
  const clock = new ObservationClock();
  const a = row();
  await clock.read(async () => groups(a));
  const { result, refresh, rerender } = mount(clock, []);
  await tick(1100);
  rerender([a]);
  expect(result.current(a)).toBeUndefined();
  await tick(5000);
  expect(refresh).not.toHaveBeenCalled();
});

it.each([
  ["offline", "online"],
  ["pagehide", "pageshow"],
])("accepts fresh data after missing %s recovery while detached", async (leave, returnEvent) => {
  const clock = new ObservationClock();
  const initial = mount(clock, []);
  act(() => {
    window.dispatchEvent(new Event(leave));
  });
  initial.unmount();
  await Promise.resolve();
  window.dispatchEvent(Object.assign(new Event(returnEvent), { persisted: true }));
  const a = row();
  const { result, rerender } = mount(clock, []);
  await clock.read(async () => groups(a));
  rerender([a]);
  expect(result.current(a)).toEqual({ state: "running" });
});

it("retires visible and pending samples across a detached offline and online cycle", async () => {
  const clock = new ObservationClock();
  const a = row();
  const b = row(1000, "b");
  const c = row(1000, "c");
  await clock.read(async () => groups(a));
  const initial = mount(clock, [a]);
  expect(initial.result.current(a)).toBeDefined();
  let finish!: () => void;
  const pending = clock.read(
    async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return groups(b);
    },
    undefined,
    "more",
  );
  initial.unmount();
  await Promise.resolve();
  window.dispatchEvent(new Event("offline"));
  window.dispatchEvent(new Event("online"));
  await clock.read(async () => groups(c), undefined, "more");
  const { result, rerender, refresh } = mount(clock, [a, b, c]);
  finish();
  await pending;
  rerender([a, b, c]);
  expect([a, b, c].map(result.current)).toEqual([undefined, undefined, undefined]);
  await tick(2000);
  expect(refresh).not.toHaveBeenCalled();
});
