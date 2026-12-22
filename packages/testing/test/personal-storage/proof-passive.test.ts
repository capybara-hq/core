import { EventEmitter } from "node:events";
import { Client, type Pool } from "pg";
import { expect, it, vi } from "vitest";
import { instrument } from "./proof-hooks.ts";
import { finalTrace, inspectRoles } from "./proof-read.ts";
import { checkControl, TraceReceiver } from "./proof-report.ts";
import { PassiveProbe } from "./proof-runtime.ts";
import { classify, type Lock, Sampler } from "./proof-sample.ts";
import { ProofTrace } from "./proof-trace.ts";

it("requires a single matching middle session holding install while waiting for config", () => {
  const graph: Lock[] = [
    { pid: 11, kind: "install", mode: "ShareLock", granted: false, blockers: [12] },
    { pid: 12, kind: "install", mode: "ExclusiveLock", granted: true, blockers: [] },
    { pid: 12, kind: "config", mode: "ExclusiveLock", granted: false, blockers: [13] },
    { pid: 13, kind: "config", mode: "ExclusiveLock", granted: true, blockers: [] },
  ];
  const result = (locks: Lock[]) => classify(locks, 11, new Set([12]));
  expect(result(graph)).toEqual({ wait: "install_shared", chain: true });
  for (const [index, change] of [
    [1, { pid: 14 }],
    [2, { pid: 14 }],
    [1, { granted: false }],
    [2, { mode: "ShareLock" }],
    [0, { blockers: [14] }],
    [3, { granted: false }],
    [3, { kind: "other" }],
  ] as const) {
    expect(result(graph.map((r, i) => (i === index ? { ...r, ...change } : r))).chain).toBe(false);
  }
  expect(classify(graph, 11, new Set()).chain).toBe(false);
});
it("refuses drift and ambiguous compiled observation anchors", () => {
  for (const code of ["", "req.end(); req.end();"])
    expect(() => instrument("net/multipart-exchange.js", code)).toThrow(/anchor/);
});
it("closes the dedicated reader on malformed, duplicate, or missing replies", async () => {
  const frame = 'PS6 {"op":"proof","role":"A","error":"incomplete"}';
  for (const [lines, error] of [
    [[frame], "exited"],
    [[frame, frame], "malformed"],
    [["PS6 secret"], "malformed"],
    [[], "exited"],
  ] as const) {
    let closed = false;
    const result = await finalTrace(
      "A",
      (async function* () {
        yield* lines;
      })(),
      () => {
        closed = true;
      },
    );
    expect(result).toEqual({ error });
    expect(closed).toBe(true);
  }
});

it("preserves the peer's evidence after timeout without another request", async () => {
  vi.useFakeTimers();
  try {
    const closed = vi.fn();
    const pending = inspectRoles(
      { proof: () => finalTrace("A", { next: () => new Promise(() => {}) }, closed) },
      {
        proof: () =>
          finalTrace(
            "B",
            (async function* () {
              yield 'PS6 {"op":"proof","role":"B","error":"incomplete"}';
              yield "DRAIN unknown";
            })(),
            closed,
          ),
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.A.trace).toEqual({ error: "timeout" });
    expect(result.B.trace).toEqual({ error: "incomplete" });
    expect(result.B.drain).toBe("unknown");
    expect(closed).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it("keeps concurrent guard operations separate through commit, consumption, release and drain", async () => {
  const open = vi.spyOn(Sampler.prototype, "open").mockResolvedValue();
  try {
    const probe = new PassiveProbe();
    await probe.open("A", "unused");
    const owners = { size: 0, active: new Set<object>(), drain: async () => true };
    const drainStorage = vi.fn(async () => true);
    probe.profile({ owners, drainStorage });
    const run = async (label: "known" | "pending") => {
      probe.watch(label);
      const reservation = {};
      probe.intent(reservation, {
        epoch: "7",
        present: async () => false,
        drain: async () => "drained",
      });
      const guard = { reservation, owners };
      probe.bind(guard);
      probe.cancel(guard, performance.now());
      for (const phase of ["check", "revalidate", "claim", "reservation_finish"] as const) {
        if (phase === "reservation_finish") {
          probe.handoff(guard);
          probe.reply(guard);
          probe.step(guard, "reply", "consumed");
          probe.outcome(guard, "abort_acknowledged");
          probe.settle(guard);
        }
        await probe.run(guard, phase, async () => {
          probe.edge("bodyOk");
          await Promise.resolve();
          probe.edge("committed");
          probe.edge("returned");
        });
        probe.step(guard, phase, "consumed");
        probe.step(guard, phase, "accepted");
      }
      probe.removed(guard, true);
      probe.terminal(guard, performance.now(), {
        reason: "abort_acknowledged",
        releaseConfirmed: true,
        idBound: true,
        claimed: true,
        handedOff: true,
        acknowledged: true,
        httpStatus: 204,
      });
    };
    await Promise.all([run("known"), run("pending")]);
    const result = await probe.final();
    const value = new TraceReceiver("A").read(result.frame);
    expect(checkControl("clean", "A", value, result.drain)).toEqual([]);
    expect(drainStorage).toHaveBeenCalledTimes(1);
  } finally {
    open.mockRestore();
  }
});

it("drops a sample if a backend is released and checked out again by the same operation", async () => {
  vi.useFakeTimers();
  let resolve!: (value: { rows: Lock[] }) => void;
  const sample = new Promise<{ rows: Lock[] }>((done) => {
    resolve = done;
  });
  const connect = vi.spyOn(Client.prototype, "connect").mockImplementation(async () => {});
  const query = vi.spyOn(Client.prototype, "query").mockImplementation(() => sample);
  const end = vi.spyOn(Client.prototype, "end").mockImplementation(async () => {});
  try {
    const pool = new EventEmitter();
    const sampler = new Sampler();
    const trace = new ProofTrace();
    const active = { trace, phase: "initial" as const };
    const client = { processID: 42, query: vi.fn() };
    await sampler.open("postgres://unused.invalid/test");
    sampler.attach(pool as Pool, () => active);
    pool.emit("connect", client);
    const at = performance.now();
    trace.cancel(at);
    trace.start("initial", at);
    sampler.start(trace, at);
    client.query();
    await vi.advanceTimersByTimeAsync(11);
    expect(query).toHaveBeenCalledTimes(1);
    pool.emit("release", undefined, client);
    client.query();
    resolve({
      rows: [{ pid: 42, mode: "ShareLock", kind: "install", blockers: [], granted: false }],
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(trace.report().waits.install_shared.samples).toBe(0);
    expect(await sampler.stop()).toEqual({ sampler: "ok", chain: "not_observed" });
  } finally {
    connect.mockRestore();
    query.mockRestore();
    end.mockRestore();
    vi.useRealTimers();
  }
});
