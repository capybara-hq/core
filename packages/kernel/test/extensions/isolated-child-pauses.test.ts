import { channel } from "node:diagnostics_channel";
import { describe, expect, it } from "vitest";
import {
  ChildPauseMonitor,
  LOOP_SAMPLE_MS,
  LOOP_SAMPLES,
  PAUSE_IDLE_MS,
  type PauseSources,
} from "../../src/extensions/isolated/child-pauses.js";
import {
  ISOLATED_CHILD_PAUSE_DIAGNOSTICS,
  type IsolatedChildPauseDiagnostic,
} from "../../src/extensions/isolated/diagnostics.js";
import { pausedValue } from "../../src/extensions/isolated/lanes.js";
import {
  PG_ACQUIRE_DROPPED_MAX,
  PG_ACQUIRE_SAMPLE_LIMIT,
  PgAcquireReservoir,
} from "../../src/extensions/isolated/pg-acquire-metrics.js";

/** A monitor on a manual clock, timer and GC source; `timers` counts live timers. */
function harness() {
  let now = 1_000;
  let tick: (() => void) | undefined;
  let gcPending: [number, number][] = [];
  let onGc: ((start: number, duration: number) => void) | undefined;
  const counts = { timers: 0, observers: 0, ticks: 0 };
  const sources: PauseSources = {
    now: () => now,
    every(run) {
      counts.timers++;
      tick = () => {
        counts.ticks++;
        run();
      };
      return () => {
        counts.timers--;
        tick = undefined;
      };
    },
    observeGc(deliver) {
      counts.observers++;
      onGc = deliver;
      return {
        flush() {
          for (const [start, duration] of gcPending) deliver(start, duration);
          gcPending = [];
        },
        stop() {
          counts.observers--;
          onGc = undefined;
        },
      };
    },
  };
  return {
    monitor: new ChildPauseMonitor(sources),
    counts,
    /** Runs the loop on time for `ms`, firing the timer every sample. */
    run(ms: number) {
      for (let elapsed = 0; elapsed < ms; elapsed += LOOP_SAMPLE_MS) {
        now += LOOP_SAMPLE_MS;
        tick?.();
      }
    },
    /** The loop is blocked for `ms`: the next sample fires that late. */
    stall(ms: number) {
      now += LOOP_SAMPLE_MS + ms;
      tick?.();
    },
    /** The loop is blocked for `ms` and the invocation ends before the timer fires. */
    block(ms: number) {
      now += ms;
    },
    gc(start: number, duration: number, delivered = true) {
      if (delivered) onGc?.(start, duration);
      else gcPending.push([start, duration]);
    },
    at: () => now,
  };
}

describe("child pause monitor (#1519)", () => {
  it("runs nothing until a traced invocation, and stops after it stays idle", () => {
    const h = harness();
    expect(h.counts).toEqual({ timers: 0, observers: 0, ticks: 0 });
    expect(h.monitor.running).toBe(false);
    const start = h.monitor.begin();
    expect(h.counts.timers).toBe(1);
    expect(h.counts.observers).toBe(1);
    h.run(50);
    h.monitor.end(start);
    // A second traced invocation reuses the same timer and observer.
    h.monitor.end(h.monitor.begin());
    expect(h.counts.timers).toBe(1);
    h.run(PAUSE_IDLE_MS + LOOP_SAMPLE_MS);
    expect(h.monitor.running).toBe(false);
    expect(h.counts).toMatchObject({ timers: 0, observers: 0 });
  });

  it("wakes for a lane the kernel traces, and stops after it stays idle like an invocation", () => {
    const h = harness();
    h.monitor.wake();
    expect(h.monitor.running).toBe(true);
    // the traced invocation that follows reuses the woken timer and observer
    h.monitor.end(h.monitor.begin());
    h.monitor.wake();
    expect(h.counts).toMatchObject({ timers: 1, observers: 1 });
    h.run(PAUSE_IDLE_MS + LOOP_SAMPLE_MS);
    expect(h.monitor.running).toBe(false);
    expect(h.counts).toMatchObject({ timers: 0, observers: 0 });
  });

  it("keeps sampling while a traced invocation runs longer than the idle time", () => {
    const h = harness();
    const start = h.monitor.begin();
    h.run(PAUSE_IDLE_MS * 2);
    expect(h.monitor.running).toBe(true);
    h.stall(40);
    expect(h.monitor.end(start).loopMaxMs).toBe(40);
  });

  it("reports the longest stall inside the invocation, not one before it", () => {
    const h = harness();
    const earlier = h.monitor.begin();
    h.stall(70);
    h.monitor.end(earlier);
    const start = h.monitor.begin();
    h.run(30);
    h.stall(25);
    h.run(20);
    h.stall(12);
    expect(h.monitor.end(start)).toEqual({ loopMaxMs: 25, gcMs: 0, gcCount: 0 });
  });

  it("counts a stall still in progress at the end of the invocation", () => {
    const h = harness();
    const start = h.monitor.begin();
    h.run(20);
    h.block(55);
    expect(h.monitor.end(start).loopMaxMs).toBe(55 - LOOP_SAMPLE_MS);
  });

  it("sums the GC pause time that overlaps the invocation, flushing pending entries", () => {
    const h = harness();
    const start = h.monitor.begin();
    // Before it, clipped at its start, inside it, and one the observer has not delivered yet.
    h.gc(start - 20, 5);
    h.gc(start - 3, 8);
    h.run(40);
    h.gc(start + 10, 6);
    h.gc(start + 30, 4, false);
    h.run(10);
    expect(h.monitor.end(start)).toEqual({ loopMaxMs: 0, gcMs: 5 + 6 + 4, gcCount: 3 });
  });

  it("keeps a fixed amount of state however long it samples", () => {
    const h = harness();
    const start = h.monitor.begin();
    h.run((LOOP_SAMPLES + 500) * LOOP_SAMPLE_MS);
    h.stall(9);
    // Only the last LOOP_SAMPLES samples are kept, and the newest stall is among them.
    expect(h.monitor.end(start).loopMaxMs).toBe(9);
    h.monitor.stop();
    expect(h.counts).toMatchObject({ timers: 0, observers: 0 });
  });
});

describe("traced invocation reply (#1519)", () => {
  it("publishes the child's bounded pauses and returns the value", () => {
    const events: IsolatedChildPauseDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedChildPauseDiagnostic);
    channel(ISOLATED_CHILD_PAUSE_DIAGNOSTICS).subscribe(sink);
    try {
      const value = pausedValue(
        { value: { ok: 1 }, childPause: { loopMaxMs: 12.5, gcMs: 3, gcCount: 1 } },
        "call-1",
      );
      expect(value).toEqual({ ok: 1 });
      expect(events).toEqual([{ callId: "call-1", loopMaxMs: 12.5, gcMs: 3, gcCount: 1 }]);
    } finally {
      channel(ISOLATED_CHILD_PAUSE_DIAGNOSTICS).unsubscribe(sink);
    }
  });

  it("refuses a reply outside the shape it asked for", () => {
    for (const reply of [
      { ok: 1 },
      { value: 1, childPause: { loopMaxMs: -1, gcMs: 0, gcCount: 0 } },
      { value: 1, childPause: { loopMaxMs: 1, gcMs: Number.POSITIVE_INFINITY, gcCount: 0 } },
      { value: 1, childPause: { loopMaxMs: 1, gcMs: 0, gcCount: 1.5 } },
      { value: 1, childPause: { loopMaxMs: 1, gcMs: 0, gcCount: 0 }, extra: true },
    ]) {
      expect(() => pausedValue(reply, "call-1")).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
    }
  });
});

describe("pg acquire reservoir (#1519)", () => {
  it("keeps a bounded, rounded sample of one invocation's waits, taken once", () => {
    const reservoir = new PgAcquireReservoir();
    expect(reservoir.take()).toBeUndefined();
    reservoir.add(0.001_234_567_8, true);
    reservoir.add(120, true);
    reservoir.add(0.5, false);
    expect(reservoir.take()).toEqual({ samples: [0.001_235, 60], failed: [0.5], dropped: 0 });
    expect(reservoir.take()).toBeUndefined();
    // one reservoir over both outcomes
    for (let i = 0; i < PG_ACQUIRE_SAMPLE_LIMIT * 4; i++) reservoir.add(i / 1_000, i % 2 === 0);
    const report = reservoir.take();
    expect((report?.samples.length ?? 0) + (report?.failed.length ?? 0)).toBe(
      PG_ACQUIRE_SAMPLE_LIMIT,
    );
    // the waits beyond the reservoir are counted as dropped
    expect(report?.dropped).toBe(PG_ACQUIRE_SAMPLE_LIMIT * 3);
    // the encoded waits stay well under a kilobyte of the terminal frame
    expect(JSON.stringify(report?.samples).length).toBeLessThan(1_024);
    // the count saturates: one call never reports more than the cap
    for (let i = 0; i < PG_ACQUIRE_DROPPED_MAX * 2; i++) reservoir.add(0, true);
    expect(reservoir.take()?.dropped).toBe(PG_ACQUIRE_DROPPED_MAX);
  });
});
