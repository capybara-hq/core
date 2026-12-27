import {
  decodeLocalObservationKernelFrame as decode,
  encodeLocalObservationMachineFrame as encode,
  type LocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  ObservationLane,
  observationFragments,
  observationSelectionLimit,
} from "../../src/dial-in/observation-lane.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const launch = { generation: 1, incarnation: id(1) };
const windowA = { ...launch, challenge: id(3) };
const windowB = { ...launch, challenge: id(4) };
const next = { generation: 2, incarnation: id(5), challenge: id(6) };
const register = encode(
  { ...launch, type: "register", placementId: id(7), digest: `sha256:${"aa".repeat(32)}` },
  8192,
);
const retire = encode({ ...launch, type: "retire" }, 8192);
function report(seq: number, target = windowA, count = 1) {
  return encode(
    {
      ...target,
      type: "report",
      seq,
      rows: Array.from({ length: count }, (_, i) => ({ treeId: id(seq * 100 + i), state: "idle" })),
    },
    8192,
  );
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe("a negotiated connection's observation lane", () => {
  it("serializes disjoint reports and continues after failed validation", async () => {
    const start = signal(),
      resume = signal(),
      end = signal();
    const events: string[] = [];
    const lane = new ObservationLane(
      1024,
      async (frame) => {
        if (frame.type !== "report") throw new Error();
        events.push(`start${frame.seq}`);
        if (frame.seq === 1) {
          start.resolve();
          await resume.promise;
          throw new Error("validation unavailable");
        }
        events.push(`end${frame.seq}`);
        end.resolve();
      },
      vi.fn(),
    );
    expect(lane.offer(report(1))).toBe(false);
    lane.rotate(windowA);
    lane.offer(report(1));
    lane.offer(report(2));
    await start.promise;
    expect(events).toEqual(["start1"]);
    resume.resolve();
    await end.promise;
    expect(events).toEqual(["start1", "start2", "end2"]);
  });

  it("drops queued reports on rotation and fences in-flight validation even on close", async () => {
    const start = signal(),
      resume = signal(),
      end = signal();
    const calls: number[] = [];
    let valid!: () => boolean;
    const lane = new ObservationLane(
      1024,
      async (frame, current) => {
        if (frame.type !== "report") return;
        calls.push(frame.seq);
        valid = current;
        if (frame.seq === 1) {
          start.resolve();
          await resume.promise;
        } else end.resolve();
      },
      vi.fn(),
    );
    lane.rotate(windowA);
    lane.offer(report(1));
    lane.offer(report(2));
    await start.promise;
    expect(valid()).toBe(true);
    lane.rotate(windowB);
    expect(valid()).toBe(false);
    expect(lane.offer(report(3))).toBe(false);
    expect(lane.offer(report(4, { ...windowB, incarnation: id(42) }))).toBe(false);
    expect(lane.offer(report(5, { ...windowB, generation: 3 }))).toBe(false);
    lane.offer(report(6, windowB));
    lane.offer(report(7, windowB));
    resume.resolve();
    await end.promise;
    lane.close();
    expect(valid()).toBe(false);
    lane.rotate(windowA);
    expect(lane.offer(report(1))).toBe(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toEqual([1, 6]);
  });

  it("invalidates only the retired launch, even during registration", async () => {
    const started = signal(),
      resume = signal(),
      finished = signal();
    const calls: string[] = [];
    let valid!: () => boolean;
    const lane = new ObservationLane(
      1024,
      async (frame, current) => {
        calls.push(frame.type);
        valid = current;
        if (frame.type === "register") {
          started.resolve();
          await resume.promise;
        }
        if (frame.type === "report") {
          finished.resolve();
          await resume.promise;
        }
      },
      vi.fn(),
    );
    lane.offer(register);
    await started.promise;
    lane.offer(retire);
    expect(valid()).toBe(false);
    resume.resolve();
    lane.rotate(next);
    lane.offer(report(1, next));
    await finished.promise;
    expect(calls).toEqual(["register", "report"]);
    expect(valid()).toBe(true);
    lane.offer(retire);
    expect(valid()).toBe(true);
    expect(lane.offer(report(2, next))).toBe(true);
    lane.close();
  });

  it("rejects first issuance after retirement even if shared retirement fails", async () => {
    const registered = signal(),
      retired = signal();
    const lane = new ObservationLane(
      1024,
      async (frame) => {
        if (frame.type === "register") registered.resolve();
        if (frame.type === "retire") {
          retired.resolve();
          throw new Error("shared retirement failed");
        }
      },
      vi.fn(),
    );
    lane.offer(register);
    await registered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    lane.offer(retire);
    lane.rotate(windowA);
    expect(lane.offer(report(1))).toBe(false);
    await retired.promise;
    lane.rotate(windowB);
    expect(lane.offer(report(2, windowB))).toBe(false);
    lane.rotate(next);
    expect(lane.offer(report(3, next))).toBe(true);
    lane.close();
  });

  it("fences previous launches when a successor retires before its first window and allows exact cleanup", async () => {
    const finished = signal();
    const cleaned: number[] = [];
    const lane = new ObservationLane(
      1024,
      async (frame) => {
        if (frame.type === "retire") {
          cleaned.push(frame.generation);
          if (frame.generation === 1) finished.resolve();
        }
      },
      vi.fn(),
    );
    lane.rotate(windowA);
    lane.offer(
      encode({ generation: next.generation, incarnation: next.incarnation, type: "retire" }, 1024),
    );
    expect(lane.offer(report(1))).toBe(false);
    lane.offer(retire);
    await finished.promise;
    expect(cleaned).toEqual([2, 1]);
    lane.rotate(next);
    expect(lane.offer(report(2, next))).toBe(false);
    lane.rotate(windowB);
    expect(lane.offer(report(3, windowB))).toBe(false);
    const successor = { generation: 3, incarnation: id(8), challenge: id(9) };
    lane.rotate(successor);
    lane.offer(retire);
    expect(lane.offer(report(4, successor))).toBe(true);
    lane.close();
  });

  it("a matching retire withdraws reports synchronously and still goes through the ordered lane", async () => {
    const done = signal();
    const received: LocalObservationMachineFrame[] = [];
    const lane = new ObservationLane(
      1024,
      async (frame) => {
        received.push(frame);
        done.resolve();
      },
      vi.fn(),
    );
    lane.rotate(windowA);
    lane.offer(report(1));
    lane.offer(retire);
    expect(lane.offer(report(2))).toBe(false);
    // A heartbeat that began before retirement must not revive the same launch.
    lane.rotate(windowB);
    expect(lane.offer(report(3, windowB))).toBe(false);
    await done.promise;
    expect(received).toEqual([{ ...launch, type: "retire" }]);
  });

  it("keeps the last issued generation fenced while the next challenge is pending", async () => {
    const entered = signal(),
      resume = signal();
    let current!: () => boolean;
    const lane = new ObservationLane(
      1024,
      async (_frame, check) => {
        current = check;
        entered.resolve();
        await resume.promise;
      },
      vi.fn(),
    );
    lane.rotate(windowA);
    lane.offer(retire);
    await entered.promise;
    lane.rotate(next);
    expect(current()).toBe(false);
    lane.rotate(undefined);
    expect(current()).toBe(false);
    lane.rotate(windowB);
    expect(lane.offer(report(1, windowB))).toBe(false);
    lane.close();
    resume.resolve();
  });

  it("accepts eight full frames while an earlier validation is blocked", async () => {
    const started = signal(),
      resume = signal(),
      finished = signal();
    const received: number[] = [];
    const lane = new ObservationLane(
      8192,
      async (frame) => {
        if (frame.type !== "report") return;
        received.push(frame.seq);
        if (frame.seq === 1) {
          started.resolve();
          await resume.promise;
        }
        if (frame.seq === 8) finished.resolve();
      },
      vi.fn(),
    );
    lane.rotate(windowA);
    lane.offer(report(1, windowA, 64));
    await started.promise;
    for (let seq = 2; seq <= 8; seq++) expect(lane.offer(report(seq, windowA, 64))).toBe(true);
    expect(lane.offer(report(9))).toBe(false);
    expect(received).toEqual([1]);
    resume.resolve();
    await finished.promise;
    expect(received).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    lane.close();
  });

  it("charges malformed frames before decoding and cannot reset the budget with the same challenge", () => {
    const disable = vi.fn();
    const lane = new ObservationLane(1024, async () => {}, disable);
    lane.rotate(windowA);
    expect(lane.offer(Uint8Array.of(1))).toBe(false);
    for (let i = 0; i < 7; i++) expect(lane.offer(Uint8Array.of(2))).toBe(false);
    expect(lane.offer(report(1))).toBe(true);
    lane.rotate({ ...windowA });
    for (let i = 0; i < 10000; i++) if (lane.offer(report(2))) throw new Error("overflow");
    expect(disable).not.toHaveBeenCalled();
    lane.rotate(windowB);
    expect(lane.offer(report(2, windowB))).toBe(true);
    expect(lane.offer(retire)).toBe(true);
    lane.close();
  });

  it("charges excessive byte lengths, declared counts and undeclared row bytes", () => {
    const lane = new ObservationLane(8192, async () => {}, vi.fn());
    lane.rotate(windowA);
    const oversized = new Uint8Array(65536);
    oversized[0] = 2;
    expect(lane.offer(oversized)).toBe(false);
    expect(lane.offer(report(1))).toBe(false);
    lane.rotate(windowB);
    const truncated = report(1, windowB);
    truncated[43] = 255;
    expect(lane.offer(truncated)).toBe(false);
    expect(lane.offer(truncated)).toBe(false);
    expect(lane.offer(report(3, windowB, 3))).toBe(false);
    lane.rotate(next);
    const forged = new Uint8Array(8192);
    forged.set(report(1, next));
    expect(lane.offer(forged)).toBe(false);
    expect(lane.offer(report(2, next, 40))).toBe(false);
    lane.close();
  });

  it("bounds control churn separately and disables only observations on overflow", async () => {
    const disabled = vi.fn(),
      validate = vi.fn(async () => {});
    const lane = new ObservationLane(1024, validate, disabled);
    for (let i = 0; i < 8; i++) expect(lane.offer(register)).toBe(true);
    for (let i = 0; i < 10000; i++) lane.offer(retire);
    expect(disabled).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(validate).not.toHaveBeenCalled();
    lane.rotate(windowA);
    expect(lane.offer(report(1))).toBe(false);
  });
});

describe("server-selected observation window", () => {
  it.each([
    [1024, 456, 3],
    [1131, 504, 3],
    [1132, 512, 2],
    [65536, 512, 2],
  ])("covers reversed device order at %i bytes", (cap, limit, rounds) => {
    const trees = Array.from({ length: 1024 }, (_, i) => id(i));
    const local = [...trees].reverse();
    const seen = new Set<string>();
    expect(observationSelectionLimit(cap)).toBe(limit);
    let turns = 0;
    for (let start = 0; start < trees.length; start += limit) {
      const page = trees.slice(start, start + limit);
      const window = { ...launch, challenge: id(++turns) };
      const fragments = observationFragments(cap, window, page);
      expect(fragments.length).toBeLessThanOrEqual(8);
      let sent = 0,
        returned = 0;
      for (const [index, bytes] of fragments.entries()) {
        const f = decode(bytes, cap);
        expect(f).toMatchObject({ ...window, index, total: fragments.length });
        sent += bytes.byteLength;
        const selected = new Set(f.treeIds);
        const rows = local
          .filter((t) => selected.has(t))
          .map((treeId) => ({ treeId, state: "running" as const }));
        returned += encode({ ...window, type: "report", seq: index + 1, rows }, cap).byteLength;
        for (const { treeId } of rows) seen.add(treeId);
      }
      expect(sent).toBeLessThanOrEqual(65536);
      expect(returned).toBeLessThanOrEqual(65536);
    }
    expect(turns).toBe(rounds);
    expect(seen.size).toBe(1024);
  });
  it("never truncates an oversized page, repeats IDs across fragments or issues an impossible request", () => {
    expect(observationSelectionLimit(60)).toBe(0);
    expect(observationFragments(60, windowA, [id(0)])).toEqual([]);
    expect(observationFragments(1024, windowA, [])).toEqual([]);
    expect(
      observationFragments(
        1024,
        windowA,
        Array.from({ length: 457 }, (_, i) => id(i)),
      ),
    ).toEqual([]);
    expect(
      observationFragments(1024, windowA, [...Array.from({ length: 57 }, (_, i) => id(i)), id(0)]),
    ).toEqual([]);
    expect(observationFragments(1024, windowA, ["bad"])).toEqual([]);
  });
});
