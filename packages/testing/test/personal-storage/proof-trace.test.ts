import { expect, it } from "vitest";
import {
  checkControl,
  encodeTrace,
  projectDrain,
  projectTrace,
  TraceReceiver,
} from "./proof-report.ts";
import { ProofTrace, phases, waits } from "./proof-trace.ts";

const base = 1234567;
function held(variant?: "tail" | "deadline" | "fresh") {
  const t = new ProofTrace();
  const first = t.start("initial", base);
  t.cancel(base);
  for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
    first(edge, base + 1);
  for (const phase of ["revalidate", "claim", "handoff"] as const) {
    const mark = t.start(phase, base + 2);
    if (phase !== "handoff") {
      mark("bodyOk", base + 3);
      mark("committed", base + 3);
    }
    mark("returned", base + 3);
    mark("consumed", base + 3);
    mark("accepted", base + 3);
  }
  t.start("reply", base + 4);
  for (let i = 0; i <= 100; i++) {
    if (variant === "tail" && i < 99) continue;
    const at = base + 50 * i + 5;
    const refresh = t.start("refresh", at, "periodic", at - 1);
    if (i < 100)
      for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
        refresh(
          edge,
          i === 1 && (variant === "deadline" || variant === "fresh")
            ? at + (variant === "deadline" ? 50 : 49.99)
            : at + 1,
        );
    for (let j = 0; j < (i === 100 ? 1 : 5); j++)
      t.sample("refresh", i % 2 ? "none_seen" : "install_shared", at + j * 10);
  }
  t.fail("reply", "budget_expired", base + 5005);
  t.start("settle", base + 5006);
  t.start("guard_finish", base + 5007);
  t.start("terminal", base + 5008);
  return t.report();
}
it("retains the whole window without a growing list of events", () => {
  const s = held();
  expect(s.phases.refresh).toMatchObject({
    first: { start: 5 },
    latest: { start: 5005 },
    completed: { start: 4955 },
    counts: { start: 101, accepted: 100 },
  });
  expect(s.waits.install_shared).toMatchObject({ samples: 251, runs: 51, maxSpan: 40 });
  expect(s.waits.none_seen.samples).toBe(250);
  expect(s.failure).toMatchObject({
    ms: 5005,
    wait: "install_shared",
    states: { refresh: "pending", claim: "accepted" },
  });
});
it("freezes expiry and settle entry before late credential and claim results", () => {
  const t = new ProofTrace();
  t.cancel(base);
  const r = t.start("revalidate", base);
  r("bodyOk", base + 2);
  r("committed", base + 4);
  r("returned", base + 6);
  const c = t.start("claim", base + 9);
  c("bodyOk", base + 10);
  t.fail("claim", "proof_expired", base + 100);
  r("consumed", base + 101);
  t.start("settle", base + 102);
  c("committed", base + 107);
  c("returned", base + 108);
  t.fail("claim", "denied", base + 109);
  const s = t.report();
  expect(s.failure).toMatchObject({
    reason: "proof_expired",
    states: { claim: "pending", revalidate: "returned_unconsumed" },
  });
  expect(s.settlement?.states).toMatchObject({ claim: "pending", revalidate: "consumed" });
  expect(s.phases.claim.latest).toMatchObject({ bodyOk: 10, committed: 107, returned: 108 });
});
const terminal = {
  reason: "route_refused",
  releaseConfirmed: true,
  idBound: true,
  claimed: false,
  handedOff: false,
  acknowledged: false,
  httpStatus: 0,
};
function packet() {
  const trace = held();
  return {
    role: "A",
    localDrain: false,
    chain: "not_observed",
    sampler: "ok",
    slots: {
      known: {
        trace,
        beforeRelease: "deadline_expired",
        withdrawalLost: false,
        terminal: {
          ...terminal,
          reason: "release_unconfirmed",
          releaseConfirmed: false,
          claimed: true,
          handedOff: true,
        },
        removed: true,
        clean: false,
        present: true,
      },
      pending: {
        trace: pending(),
        beforeRelease: "route_refused",
        withdrawalLost: false,
        terminal: { ...terminal },
        removed: true,
        clean: true,
        present: false,
      },
    },
  };
}
it("checks both boundaries and never projects an untrusted payload", () => {
  const good = packet();
  const frame = encodeTrace("A", good);
  expect(Buffer.byteLength(frame)).toBeLessThan(65536);
  expect(new TraceReceiver("A").read(frame)).toEqual(good);
  const bad = structuredClone(good);
  Object.assign(bad.slots.pending.trace.phases.refresh.first ?? {}, { sql: "secret-sentinel" });
  expect(encodeTrace("A", bad)).not.toContain("secret-sentinel");
  expect(new TraceReceiver("A").read(JSON.stringify({ op: "proof", value: bad }))).toEqual({
    error: "malformed",
  });
  expect(projectTrace("A", bad)).toEqual({ error: "malformed" });
});
it("preserves independent release, removal and drain mismatches", () => {
  const a = packet();
  a.slots.pending.terminal.releaseConfirmed = false;
  a.slots.known.removed = false;
  a.localDrain = true;
  expect(checkControl("held", "A", a, "unknown")).toEqual(
    expect.arrayContaining(["pending.release", "known.removal", "local_drain", "pg_drain"]),
  );
});
function pending(earlier = false, prior: "none" | "before" | "after" | "overlap" = "none") {
  const t = new ProofTrace();
  t.cancel(base);
  const complete = t.start("initial", base);
  for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
    complete(edge, base + 5);
  if (prior === "after") t.bound(base + 6.1);
  if (prior !== "none") {
    const mark = t.start("refresh", base + 6.1, "notification");
    if (prior === "overlap") t.bound(base + 6.2);
    for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
      mark(edge, base + 6.2);
  }
  if (prior === "none" || prior === "before") t.bound(base + 6.2);
  for (const phase of ["revalidate", "refresh"] as const) {
    if (earlier && phase === "refresh") {
      const prior = t.start("refresh", base + 20, "notification");
      for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
        prior(edge, base + 21);
    }
    const mark =
      phase === "refresh"
        ? t.start(phase, base + 50, "periodic", base + 50)
        : t.start(phase, base + 7);
    for (const edge of ["bodyOk", "committed", "returned"] as const)
      if (!(earlier && phase === "refresh" && edge === "committed")) mark(edge, base + 60);
  }
  t.fail("refresh", "proof_expired", base + 100);
  t.start("settle", base + 100);
  const release = t.start("reservation_finish", base + 101);
  for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
    release(edge, base + 102);
  t.start("guard_finish", base + 103);
  t.start("terminal", base + 104);
  return t.report();
}

it("separates late-result proof expiry from a held upstream success", () => {
  const data = packet();
  expect(checkControl("held", "A", data, "pending")).toEqual([]);
  data.slots.known.beforeRelease = "route_refused";
  data.slots.pending.trace = held();
  expect(checkControl("held", "A", data, "pending")).toEqual(
    expect.arrayContaining(["known.proof", "pending.proof"]),
  );
});
it.each(["known", "pending"] as const)("retains release disagreement for %s", (label) => {
  const data = packet();
  const slot = data.slots[label];
  slot.terminal.releaseConfirmed = !slot.terminal.releaseConfirmed;
  expect(checkControl("held", "A", data, "pending")).toEqual([`${label}.release`]);
});
it.each([
  "exited",
  "timeout",
  "missing",
  "malformed",
  "incomplete",
  "sampler_lost",
  "sampler_timeout",
] as const)("closes on %s and refuses late data", (error) => {
  const r = new TraceReceiver("A");
  expect(r.stop(error)).toEqual({ error });
  expect(r.read(encodeTrace("A", packet()))).toEqual({ error: "malformed" });
  expect(projectTrace("A", { error })).toEqual({ error });
});
it("rejects wrong envelope, role, oversized and duplicate frames without copying input", () => {
  const r = new TraceReceiver("A");
  const valid = encodeTrace("A", packet());
  expect(r.read(valid)).toEqual(packet());
  expect(r.read(valid)).toEqual({ error: "malformed" });
  for (const frame of [
    valid.replace('"proof"', '"other"'),
    valid + " ".repeat(65536),
    "{secret-sentinel",
    JSON.stringify({ op: "proof", value: packet(), extra: "secret-sentinel" }),
    JSON.stringify({ op: "proof", role: "B", error: "exited" }),
  ])
    expect(new TraceReceiver("A").read(frame)).toEqual({ error: "malformed" });
  expect(new TraceReceiver("B").read(valid)).toEqual({ error: "malformed" });
  expect(new TraceReceiver("A").read(undefined)).toEqual({ error: "missing" });
});
it("keeps independent evidence after sampler loss without accepting a chain", () => {
  const data = packet();
  data.sampler = "sampler_lost";
  data.chain = "unavailable";
  expect(new TraceReceiver("A").read(encodeTrace("A", data))).toEqual(data);
  expect(checkControl("held", "A", data, "pending")).toEqual(["sampler_lost"]);
  data.chain = "config_blocks_install_reader";
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});
it("rejects impossible counts, time travel, invalid enums, role slots and malformed nested records", () => {
  const attacks: Array<(data: ReturnType<typeof packet>) => void> = [
    (d) => {
      d.slots.known.trace.phases.refresh.counts.accepted = 102;
    },
    (d) => {
      d.slots.known.trace.phases.refresh.counts.start = 65536;
    },
    (d) => {
      d.slots.known.trace.phases.initial.counts.bodyOk = 0;
    },
    (d) => {
      d.slots.known.trace.phases.refresh.counts.start = Number.NaN;
    },
    (d) => {
      d.slots.known.trace.waits.install_shared.runs = 300;
    },
    (d) => {
      d.slots.known.trace.waits.install_shared.samples = Infinity;
    },
    (d) => {
      Object.assign(d.slots.known.trace.phases.claim.latest ?? {}, { start: 240001 });
    },
    (d) => {
      Object.assign(d.slots.known.trace.phases.initial.first ?? {}, { committed: -1 });
    },
    (d) => {
      Object.assign(d.slots.known.trace.phases.refresh.latest ?? {}, {
        trigger: "secret-sentinel",
      });
    },
    (d) => {
      Object.assign(d.slots.known.trace.failure?.states ?? {}, { claim: "not_started" });
    },
    (d) => {
      Object.assign(d.slots.pending.trace.settlement?.states ?? {}, { refresh: "accepted" });
    },
    (d) => {
      Object.assign(d.slots.pending.trace.failure ?? {}, { ms: 239999 });
    },
    (d) => {
      Object.assign(d.slots, { lost: d.slots.pending });
    },
    (d) => {
      Reflect.deleteProperty(d.slots, "pending");
    },
    (d) => {
      Reflect.deleteProperty(d.slots.pending.trace.phases, "terminal");
    },
    (d) => {
      d.slots.pending.terminal.reason = "secret-sentinel";
    },
    (d) => {
      d.slots.pending.terminal.httpStatus = 99;
    },
    (d) => {
      Object.assign(d.slots.pending.trace.phases.refresh.counts, { extra: 1 });
    },
  ];
  for (const [i, attack] of attacks.entries()) {
    const data = packet();
    attack(data);
    expect(projectTrace("A", data), String(i)).toEqual({ error: "malformed" });
    expect(new TraceReceiver("A").read(encodeTrace("A", data)), String(i)).toEqual({
      error: "malformed",
    });
    expect(
      new TraceReceiver("A").read(JSON.stringify({ op: "proof", value: data })),
      String(i),
    ).toEqual({ error: "malformed" });
  }
});
it("merges adjacent waits only within the same phase and round", () => {
  const t = new ProofTrace();
  t.cancel(base);
  t.start("initial", base);
  t.sample("initial", "config", base + 1);
  t.sample("initial", "config", base + 11);
  t.gap();
  t.sample("initial", "config", base + 21);
  t.sample("initial", "unavailable", base + 31);
  t.sample("initial", "config", base + 41);
  t.start("revalidate", base + 45);
  t.sample("revalidate", "config", base + 51);
  expect(t.report().waits.config).toMatchObject({
    runs: 4,
    samples: 5,
    maxSpan: 10,
    first: { start: 1, end: 11 },
    latest: { start: 51, end: 51 },
  });
});
it("saturates without allocating a growing log", () => {
  const t = new ProofTrace();
  t.cancel(base);
  t.start("initial", base);
  for (let i = 0; i < 65536; i++) t.sample("initial", "row", base + i);
  expect(t.report()).toMatchObject({ incomplete: true, waits: { row: { samples: 65535 } } });
});
it("does not attribute a late return to a newer refresh", () => {
  const t = new ProofTrace();
  t.cancel(base);
  const previous = t.start("refresh", base, "read");
  t.start("refresh", base + 10, "notification");
  previous("returned", base + 20);
  expect(t.report().phases.refresh).toMatchObject({
    counts: { returned: 1 },
    first: { returned: 20 },
    latest: { outcome: "pending" },
  });
});

// Construct role evidence without a kernel, a Docker daemon or a database.
function controlSlot(
  mode: "clean" | "initial" | "pair" | "withdrawal" | "lost",
  pending = false,
  prior?: "proof_expired" | "socket_lost" | "notification",
  order: "before" | "after" | "missing" | "other" | "backdated" | "future" = "before",
) {
  const t = new ProofTrace();
  t.cancel(base);
  function done(phase: "initial" | "revalidate" | "claim" | "reservation_finish", delta: number) {
    const mark = t.start(phase, base + delta);
    for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
      mark(edge, base + delta + 1);
  }
  const sent = mode === "clean";
  const unbound = mode === "initial" && pending;
  const reason = sent
    ? "abort_acknowledged"
    : mode === "lost"
      ? "connection_lost"
      : unbound
        ? "id_unavailable"
        : "route_refused";
  if (mode === "initial") {
    t.start("initial", base);
    t.sample("initial", "install_shared", base + 80);
    t.fail("initial", "proof_expired", base + 100);
  } else {
    done("initial", 0);
    if (sent) {
      done("revalidate", 2);
      done("claim", 4);
      t.start("handoff", base + 6);
      const reply = t.start("reply", base + 7);
      reply("returned", base + 8);
      reply("consumed", base + 9);
      reply("accepted", base + 9);
    } else if (mode === "pair") {
      t.start("revalidate", base + 4);
      t.sample("revalidate", "config", base + 10);
      t.start("refresh", base + 50, "periodic", base + 49);
      t.sample("refresh", "install_shared", base + 70);
      t.fail("refresh", "proof_expired", base + 100);
    } else if (mode === "withdrawal") {
      const reject = t.start("revalidate", base + 10);
      t.withdrawal("confirmed", base + 11);
      if (prior === "notification") {
        const notify = t.start("refresh", base + 11, "notification");
        notify("denied", base + 12);
        if (order === "before") notify("consumed", base + 12.1);
        if (order === "future") notify("consumed", base + 12.3);
        if (order === "other") {
          const other = t.start("refresh", base + 12.01, "notification");
          other("denied", base + 12.02);
          other("consumed", base + 12.03);
        }
        t.withdrawal("disconnect", base + (order === "before" ? 12.2 : 12.1));
        if (order === "after") notify("consumed", base + 12.2);
        if (order === "backdated") notify("consumed", base + 12.05);
      }
      if (prior && prior !== "notification") t.fail("refresh", prior, base + 12);
      reject("denied", base + 15);
      if (!prior) reject("consumed", base + 16);
    } else t.fail("handoff", "socket_lost", base + 2);
  }
  t.start("settle", base + 101);
  done("reservation_finish", 102);
  t.start("guard_finish", base + 104);
  t.start("terminal", base + 105);
  return {
    trace: t.report(),
    terminal: {
      ...terminal,
      reason,
      idBound: !unbound,
      claimed: sent,
      handedOff: sent,
      acknowledged: sent,
      httpStatus: sent ? 204 : 0,
    },
    removed: true,
    clean: true,
    present: false,
    withdrawalLost: false,
    beforeRelease: reason,
  };
}
it.each(["clean", "initial", "pair", "withdrawal"] as const)(
  "validates both sides of %s independently of B",
  (mode) => {
    const data = {
      role: "A",
      sampler: "ok",
      chain: mode === "pair" ? "config_blocks_install_reader" : "not_observed",
      localDrain: true,
      slots: { known: controlSlot(mode), pending: controlSlot(mode, true) },
    };
    const right = {
      role: "B",
      sampler: "ok",
      chain: "not_observed",
      localDrain: true,
      slots: { lost: controlSlot("lost") },
    };
    expect(
      checkControl(mode, "A", new TraceReceiver("A").read(encodeTrace("A", data)), "drained"),
    ).toEqual([]);
    expect(
      checkControl(mode, "B", new TraceReceiver("B").read(encodeTrace("B", right)), "drained"),
    ).toEqual([]);
    expect(checkControl("held", "B", right, "pending")).toEqual([]);
    if (mode === "pair") {
      data.chain = "not_observed";
      expect(checkControl(mode, "A", data, "drained")).toContain("chain");
    }
    if (mode === "withdrawal") {
      const s = data.slots.pending;
      s.beforeRelease = "connection_lost";
      s.terminal.reason = "connection_lost";
      expect(checkControl(mode, "A", data, "drained")).toContain("pending.proof");
      s.withdrawalLost = true;
      s.trace = controlSlot("withdrawal", true, "notification").trace;
      expect(checkControl(mode, "A", data, "drained")).toEqual([]);
      s.trace = controlSlot("lost").trace;
      expect(checkControl(mode, "A", data, "drained")).toEqual(["malformed"]);
    }
  },
);
it("rejects release without commit proof even when all terminal flags agree", () => {
  const data = packet();
  const r = data.slots.pending.trace.phases.reservation_finish;
  for (const item of [r.first, r.latest]) if (item) delete item.committed;
  r.counts.committed = 0;
  expect(checkControl("held", "A", data, "pending")).toContain("pending.release");
});
it("bounds the full two-slot frame including all wait classes", () => {
  const data = packet();
  for (const slot of Object.values(data.slots)) {
    const t = new ProofTrace();
    t.cancel(base);
    let ms = base + 230000;
    for (const phase of phases) {
      const refresh = phase === "refresh";
      for (let round = 0; round < (refresh ? 3 : 1); round++) {
        const mark = t.start(
          phase,
          ms,
          refresh ? "periodic" : undefined,
          refresh ? ms - 1 : undefined,
        );
        if (refresh) {
          for (const kind of waits) {
            t.sample(phase, kind, ms);
            t.sample(phase, kind, ms + 10);
            ms += 20;
          }
        }
        for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const) {
          if (refresh && round === 2 && edge === "accepted") break;
          mark(edge, ms);
        }
        ms++;
      }
      if (phase === "reply") t.fail("reply", "error", ms);
    }
    slot.trace = t.report();
  }
  const encoded = encodeTrace("A", data);
  expect(new TraceReceiver("A").read(encoded)).toEqual(data);
  expect(Buffer.byteLength(encoded)).toBeLessThan(65536);
});
it("preserves unknown as a result and never prints a database error", () => {
  expect(projectDrain("unknown")).toBe("unknown");
  expect(projectDrain(new Error("secret-sentinel"))).toBe("unavailable");
  expect(checkControl("held", "A", packet(), undefined)).toEqual(["pg_drain"]);
});
it("keeps an uncertain commit distinct from explicit denial", () => {
  const t = new ProofTrace();
  t.cancel(base);
  const claim = t.start("claim", base);
  claim("bodyOk", base + 5);
  claim("uncertain", base + 10);
  const s = t.report();
  expect(s.failure?.states.claim).toBe("uncertain");
  expect(s.phases.claim.counts).toMatchObject({ uncertain: 1, denied: 0, bodyOk: 1, committed: 0 });
});

it("does not infer claim staleness from a long unresolved await", () => {
  const data = packet();
  const trace = data.slots.known.trace;
  if (!trace.failure) throw Error("Missing test snapshot");
  trace.failure.phase = "claim";
  trace.failure.reason = "claim_stale";
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});
it("requires real proof waits and continuous refresh evidence in the controlled paths", () => {
  const data = packet();
  const trace = data.slots.known.trace;
  if (!trace.failure) throw Error("Missing test snapshot");
  trace.failure.ms = 20000;
  if (trace.settlement) trace.settlement.ms = 20001;
  for (const name of ["settle", "guard_finish", "terminal"] as const) {
    const phase = trace.phases[name];
    for (const r of [phase.first, phase.latest]) if (r) r.start = 20001;
  }
  expect(checkControl("held", "A", data, "pending")).toContain("known.proof");
});

it.each(["proof_expired", "socket_lost"] as const)(
  "cannot replace initial %s with a later withdrawal denial",
  (reason) => {
    const data = {
      role: "A",
      localDrain: true,
      sampler: "ok",
      chain: "not_observed",
      slots: { known: controlSlot("withdrawal"), pending: controlSlot("withdrawal", true, reason) },
    };
    expect(checkControl("withdrawal", "A", data, "drained")).toContain("pending.proof");
  },
);
it("rejects a disconnected result backed only by a withdrawal flag", () => {
  const s = controlSlot("withdrawal");
  s.withdrawalLost = true;
  s.beforeRelease = "connection_lost";
  s.terminal.reason = "connection_lost";
  const data = {
    role: "A",
    localDrain: true,
    sampler: "ok",
    chain: "not_observed",
    slots: { known: s, pending: controlSlot("withdrawal") },
  };
  expect(checkControl("withdrawal", "A", data, "drained")).toEqual(["malformed"]);
});
it.each(["tail", "deadline"] as const)(
  "rejects a broken refresh chain even after valid late refreshes (%s)",
  (variant) => {
    const data = packet();
    data.slots.known.trace = held(variant);
    expect(checkControl("held", "A", data, "pending")).toContain("known.proof");
  },
);
it("uses unrounded acceptance before the previous horizon", () => {
  const data = packet();
  data.slots.known.trace = held("fresh");
  expect(checkControl("held", "A", data, "pending")).toEqual([]);
});
it("cannot borrow an earlier consumed refresh commit for a withheld result", () => {
  const data = packet();
  data.slots.pending.trace = pending(true);
  expect(checkControl("held", "A", data, "pending")).toContain("pending.proof");
});
it("retains exactly one rejection consumption without moving the first failure", () => {
  const t = new ProofTrace();
  t.cancel(base);
  const reject = t.start("revalidate", base + 1);
  reject("denied", base + 2);
  reject("consumed", base + 3);
  expect(t.report()).toMatchObject({
    incomplete: false,
    failure: { ms: 2, states: { revalidate: "denied" } },
    phases: {
      revalidate: {
        counts: { consumed: 1, denied: 1 },
        latest: { failed: 2, consumed: 3, outcome: "denied" },
      },
    },
  });
  reject("consumed", base + 4);
  expect(t.report()).toMatchObject({
    incomplete: true,
    phases: { revalidate: { counts: { consumed: 1 }, latest: { consumed: 3 } } },
  });
});
it("rejects a release confirmed only after guard removal", () => {
  const data = packet();
  const release = data.slots.pending.trace.phases.reservation_finish;
  for (const r of [release.first, release.latest])
    Object.assign(r ?? {}, { returned: 110, consumed: 110, accepted: 110 });
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});
it("checks a snapshot against the first of two refreshes before the second starts", () => {
  const data = packet();
  const t = new ProofTrace();
  t.cancel(base);
  const first = t.start("refresh", base + 1, "read");
  first("returned", base + 2);
  first("consumed", base + 3);
  first("accepted", base + 4);
  t.fail("claim", "error", base + 5);
  t.start("refresh", base + 6, "notification");
  t.start("settle", base + 7);
  t.start("guard_finish", base + 8);
  t.start("terminal", base + 9);
  data.slots.known.trace = t.report();
  expect(projectTrace("A", data)).toEqual(data);
  if (!data.slots.known.trace.failure) throw Error("Missing snapshot");
  data.slots.known.trace.failure.states.refresh = "pending";
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});

it("preserves a late PG release without confirming it retroactively", () => {
  const data = packet();
  const t = new ProofTrace();
  t.cancel(base);
  t.start("settle", base + 100);
  const mark = t.start("reservation_finish", base + 101);
  mark("bodyOk", base + 102);
  t.start("guard_finish", base + 103);
  t.start("terminal", base + 104);
  mark("committed", base + 110);
  mark("returned", base + 111);
  const s = data.slots.known;
  s.trace = t.report();
  expect(s.trace.releaseBeforeRemoval).toBe(false);
  expect(new TraceReceiver("A").read(encodeTrace("A", data))).toEqual(data);
  s.terminal.releaseConfirmed = true;
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});
it("cannot confirm a release that finishes just after removal at the same rounded offset", () => {
  const data = packet();
  const t = new ProofTrace();
  t.cancel(base);
  t.start("settle", base + 100);
  const mark = t.start("reservation_finish", base + 101);
  mark("bodyOk", base + 102);
  t.start("guard_finish", base + 103);
  for (const edge of ["committed", "returned", "consumed", "accepted"] as const)
    mark(edge, base + 103.1);
  t.start("terminal", base + 104);
  data.slots.pending.trace = t.report();
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});
it("cannot attribute an already observed denial to later withdrawal confirmation", () => {
  const s = controlSlot("withdrawal");
  const t = new ProofTrace();
  t.cancel(base);
  const initial = t.start("initial", base);
  for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
    initial(edge, base + 1);
  t.start("revalidate", base + 2)("denied", base + 10);
  t.withdrawal("confirmed", base + 10.1);
  t.start("settle", base + 11);
  const release = t.start("reservation_finish", base + 12);
  for (const edge of ["bodyOk", "committed", "returned", "consumed", "accepted"] as const)
    release(edge, base + 13);
  t.start("guard_finish", base + 14);
  t.start("terminal", base + 15);
  s.trace = t.report();
  const data = {
    role: "A",
    localDrain: true,
    sampler: "ok",
    chain: "not_observed",
    slots: { known: s, pending: controlSlot("withdrawal") },
  };
  expect(checkControl("withdrawal", "A", data, "drained")).toContain("known.proof");
});

function disconnected(order: Parameters<typeof controlSlot>[3]) {
  const pending = controlSlot("withdrawal", true, "notification", order);
  pending.beforeRelease = "connection_lost";
  pending.terminal.reason = "connection_lost";
  pending.withdrawalLost = true;
  return {
    role: "A",
    localDrain: true,
    sampler: "ok",
    chain: "not_observed",
    slots: { known: controlSlot("withdrawal"), pending },
  };
}
it.each(["after", "missing", "other", "backdated", "future"] as const)(
  "refuses disconnect without contemporaneous consumption of the original notification (%s)",
  (order) => {
    const data = disconnected(order);
    expect(data.slots.pending.trace.incomplete).toBe(true);
    expect(data.slots.pending.trace.withdrawalConsumedAtDisconnect).toBeUndefined();
    expect(checkControl("withdrawal", "A", data, "drained")).toContain("pending.proof");
  },
);
it("keeps same-millisecond denial consumption before disconnect and rejects inconsistent projections", () => {
  const data = disconnected("before");
  const trace = data.slots.pending.trace;
  expect(trace.phases.refresh.completed).toMatchObject({ failed: 12, consumed: 12 });
  expect(
    checkControl("withdrawal", "A", new TraceReceiver("A").read(encodeTrace("A", data)), "drained"),
  ).toEqual([]);
  for (const value of [undefined, 11, 13]) {
    const bad = structuredClone(data);
    if (value === undefined)
      Reflect.deleteProperty(bad.slots.pending.trace, "withdrawalConsumedAtDisconnect");
    else Object.assign(bad.slots.pending.trace, { withdrawalConsumedAtDisconnect: value });
    expect(projectTrace("A", bad)).toEqual({ error: "malformed" });
    expect(new TraceReceiver("A").read(JSON.stringify({ op: "proof", value: bad }))).toEqual({
      error: "malformed",
    });
  }
});
it("rejects a complete disconnect report stripped of both frozen offsets", () => {
  const data = disconnected("before");
  const trace = data.slots.pending.trace;
  delete trace.withdrawalDisconnect;
  delete trace.withdrawalConsumedAtDisconnect;
  expect(projectTrace("A", data)).toEqual({ error: "malformed" });
});

it.each(["before", "after", "overlap"] as const)(
  "freezes the refresh count at ID binding (%s)",
  (prior) => {
    const data = packet();
    data.slots.pending.trace = pending(false, prior);
    const issues = checkControl("held", "A", data, "pending");
    if (prior === "before") expect(issues).toEqual([]);
    else expect(issues.length).toBeGreaterThan(0);
  },
);
it("does not borrow a pre-ID commit for the first post-ID refresh", () => {
  const data = packet();
  const trace = pending(false, "before");
  data.slots.pending.trace = trace;
  if (!trace.phases.refresh.latest) throw Error("Missing held refresh");
  delete trace.phases.refresh.latest.committed;
  trace.phases.refresh.counts.committed--;
  expect(checkControl("held", "A", data, "pending")).toContain("pending.proof");
});
