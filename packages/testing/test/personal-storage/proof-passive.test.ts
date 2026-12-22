import { EventEmitter } from "node:events";
import { Client, type Pool } from "pg";
import { expect, it, vi } from "vitest";
import { instrument, instrumentClaim } from "./proof-hooks.ts";
import { diagnose, finalTrace, inspectRoles } from "./proof-read.ts";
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
    [[frame, "DRAIN drained"], "exited"],
    [[frame, "DRAIN drained", frame, "DRAIN drained", "PROOF-END"], "malformed"],
    [[frame, "DRAIN drained", "DRAIN unknown", "PROOF-END"], "malformed"],
    [[frame, "PROOF-END"], "malformed"],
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
              yield "PROOF-END";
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
      let late: Promise<void> | undefined;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      for (const phase of ["check", "revalidate", "claim", "reservation_finish"] as const) {
        if (phase === "reservation_finish") {
          probe.handoff(guard);
          late = probe.run(
            guard,
            "check",
            async () => {
              await gate;
              probe.edge("bodyOk");
              probe.edge("committed");
              probe.edge("closed");
              probe.step(guard, "check", "error");
            },
            "notification",
          );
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
      release();
      await late;
    };
    await Promise.all([run("known"), run("pending")]);
    const result = await probe.final();
    const value = new TraceReceiver("A").read(result.frame);
    expect(checkControl("clean", "A", value, result.drain)).toEqual([]);
    expect(value).toMatchObject({
      slots: {
        known: {
          trace: {
            phases: { refresh: { counts: { closed: 1, denied: 0 } } },
            settlement: { states: { refresh: "pending" } },
          },
        },
      },
    });
    expect(drainStorage).toHaveBeenCalledTimes(1);
    if ("error" in value || value.role !== "A") throw Error("Missing A");
    const snapshot = value.slots.known.trace.settlement;
    snapshot.states.refresh = "closed";
    expect(checkControl("clean", "A", value, result.drain)).toContain("malformed");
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

it.each([true, false])(
  "takes one final report before operator disposal even on failure (%s)",
  async (fail) => {
    const order: string[] = [];
    const proof = vi.fn(async () => {
      order.push("proof");
      throw Error("untrusted");
    });
    const result = diagnose(
      { proof },
      { proof },
      async (wrap) => {
        try {
          if (fail) throw Error("original");
        } finally {
          await wrap(async () => {
            order.push("dispose");
          })();
        }
      },
      () => order.push("report"),
    );
    if (fail) await expect(result).rejects.toThrow("original");
    else await result;
    expect(order).toEqual(["proof", "proof", "report", "dispose"]);
  },
);

function observed() {
  const sampler = vi.spyOn(Sampler.prototype, "start").mockImplementation(() => {});
  const probe = new PassiveProbe();
  const guard = {
    reservation: {},
    owners: { active: new Set<object>(), size: 0, drain: async () => true },
  };
  probe.watch("known");
  probe.intent(guard.reservation, {
    epoch: "1",
    present: async () => false,
    drain: async () => "drained",
  });
  probe.bind(guard);
  probe.cancel(guard, performance.now());
  const trace = sampler.mock.calls[0]?.[0];
  sampler.mockRestore();
  if (!trace) throw Error("Missing trace");
  function success(kind: "check" | "claim" | "revalidate") {
    probe.run(guard, kind, () => {
      probe.edge("bodyOk");
      probe.edge("committed");
      probe.edge("returned");
    });
    probe.step(guard, kind, "consumed");
    probe.step(guard, kind, "accepted");
  }
  return { probe, guard, trace, success };
}

it.each([
  ["initial", "proof_expired", "initial"],
  ["concurrent", "proof_expired", "refresh"],
  ["handoff", "proof_expired", "refresh"],
  ["handoff", "budget_expired", "reply"],
  ["concurrent", "budget_expired", "revalidate"],
] as const)("attributes %s %s to %s by the live deadline", (stage, reason, phase) => {
  const { probe, guard, trace, success } = observed();
  if (stage === "initial") probe.run(guard, "check", () => {});
  else success("check");
  if (stage === "handoff") {
    success("revalidate");
    success("claim");
    probe.handoff(guard);
  } else probe.run(guard, "revalidate", () => {});
  if (stage !== "initial") probe.run(guard, "check", () => {}, "notification");
  probe.fail(guard, reason);
  expect(trace.report().failure?.phase).toBe(phase);
});

it("keeps a fresh claim consumed but unaccepted when final ready observes an expired proof", () => {
  const code = instrumentClaim(`if (fresh() <= 0 || this.claimRevision !== this.revision)
                throw new CleanupFenceError();
        }
        this.ready(method);`);
  expect(code).toMatch(
    /this\.ready\(method\);\s*if\(method==="DELETE"\)__proof.step\(this,"claim","accepted"\);/,
  );
  expect(code.match(/"accepted"/g)).toHaveLength(1);
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const { probe, guard, success, trace } = observed();
    success("check");
    vi.advanceTimersByTime(80);
    probe.run(guard, "claim", () => {
      vi.advanceTimersByTime(25);
      probe.edge("bodyOk");
      probe.edge("committed");
      probe.edge("returned");
    });
    probe.step(guard, "claim", "consumed");
    probe.fail(guard, "proof_expired");
    expect(trace.report().failure).toMatchObject({
      phase: "refresh",
      ms: 105,
      states: { claim: "consumed" },
    });
    expect(trace.report().phases.claim.counts.accepted).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["closed", "denied", "error"] as const)(
  "retains B's socket loss when the initial check ends with %s after terminal",
  async (edge) => {
    const open = vi.spyOn(Sampler.prototype, "open").mockResolvedValue();
    try {
      const probe = new PassiveProbe();
      await probe.open("B", "unused");
      const owners = { active: new Set<object>(), size: 0, drain: async () => true };
      probe.profile({ owners, drainStorage: async () => true });
      probe.watch("lost");
      const guard = { owners, reservation: {} };
      probe.intent(guard.reservation, {
        epoch: "1",
        present: async () => false,
        drain: async () => "drained",
      });
      probe.bind(guard);
      probe.cancel(guard, performance.now());
      const late = probe.run(guard, "check", async () => {
        await Promise.resolve();
        if (edge === "closed") {
          probe.edge("bodyOk");
          probe.edge("committed");
        }
        probe.edge(edge);
      });
      probe.outcome(guard, "connection_lost");
      probe.settle(guard);
      probe.run(guard, "reservation_finish", () => {
        probe.edge("bodyOk");
        probe.edge("committed");
        probe.edge("returned");
      });
      probe.step(guard, "reservation_finish", "consumed");
      probe.step(guard, "reservation_finish", "accepted");
      probe.removed(guard, true);
      probe.terminal(guard, performance.now(), {
        reason: "connection_lost",
        releaseConfirmed: true,
        idBound: true,
        claimed: false,
        handedOff: false,
        acknowledged: false,
        httpStatus: 0,
      });
      await late;
      const { frame, drain } = await probe.final();
      const value = new TraceReceiver("B").read(frame);
      expect(checkControl("clean", "B", value, drain)).toEqual([]);
      expect(value).toMatchObject({
        slots: {
          lost: {
            trace: {
              failure: { reason: "socket_lost", states: { initial: "pending" } },
              settlement: { states: { initial: "pending" } },
              phases: { initial: { first: { outcome: edge } } },
            },
          },
        },
      });
    } finally {
      open.mockRestore();
    }
  },
);

it("observes only the credential, pin, generation and policy predicates during capture", () => {
  const code = instrument(
    "extensions/storage-cleanup-consent.js",
    [
      "return (await this.checkReplica(expected)).policy;",
      "p.credential_generation !== original.credential_generation)))",
      "                throw new CleanupFenceError();",
      `expected.pin.integrity !== \`sha512-\${Buffer.from(p.sha512, "hex").toString("base64")}\`))`,
      "            throw new CleanupFenceError();",
      "if (!snapshot.signingMatches)",
      "                throw new CleanupFenceError();",
      "current.policy_digest !== p.policy_digest)",
      "                throw new CleanupFenceError();",
      "if (unrelated) throw new CleanupFenceError();",
    ].join("\n"),
  );
  expect(code.match(/__proof\.edge\("denied"\)/g)).toHaveLength(4);
  expect(code).toContain("if (unrelated) throw new CleanupFenceError();");
});

it("bounds the final fence wait before disposing both role channels and the operator", async () => {
  vi.useFakeTimers();
  try {
    const close = vi.fn(),
      dispose = vi.fn(async () => {}),
      report = vi.fn();
    const source = (role: "A" | "B") => ({
      proof: () =>
        finalTrace(
          role,
          (async function* () {
            yield `PS6 {"op":"proof","role":"${role}","error":"incomplete"}`;
            yield "DRAIN drained";
            await new Promise(() => {});
          })(),
          close,
        ),
    });
    const task = diagnose(
      source("A"),
      source("B"),
      async (wrap) => {
        await wrap(dispose)();
      },
      report,
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await task).toMatchObject({
      A: { trace: { error: "timeout" } },
      B: { trace: { error: "timeout" } },
    });
    expect(close).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
