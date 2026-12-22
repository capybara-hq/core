import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import type { FailedControl } from "./acceptance.js";
import { MultipartGates } from "./gates.ts";
import { Control, type Holder, type Injection, withdraw } from "./proof-control.ts";
import { PassiveProbe } from "./proof-runtime.ts";
import { type Lock, pairedWait, Sampler } from "./proof-sample.ts";
import { ProofTrace } from "./proof-trace.ts";
import { checkGate } from "./proof-verdict.ts";

function fixture(mode: Injection) {
  const log: string[] = [];
  const holder: Holder = {
    lock: async (kind) => {
      log.push(kind);
    },
    rollback: async () => {
      log.push("rollback");
    },
    close: async () => {
      log.push("close");
    },
    pid: 42,
  };
  const confirm = vi.fn(async (commit: () => void) => {
    log.push("withdraw");
    commit();
  });
  const control = new Control(
    mode,
    mode === "initial" || mode === "pair" ? holder : undefined,
    confirm,
    () => log.push("confirmed"),
  );
  return { control, log, holder, confirm };
}
const both = ["known", "pending"] as const;
it.each(["initial", "pair"] as const)(
  "opens %s only after whole commit and rolls back on second expiry",
  async (mode) => {
    const { control, log } = fixture(mode);
    control.arm();
    const tasks = both.map((label) =>
      control.run(label, mode === "initial" ? "initial" : "revalidate", async () => {
        log.push(label);
      }),
    );
    if (mode === "initial")
      tasks.push(
        control.run("known", "revalidate", async () => {
          log.push("known-capture");
        }),
      );
    else for (const label of both) control.verified(label);
    expect(log).toEqual([]);
    control.revoked();
    await Promise.all(tasks);
    expect(log[0]).toBe(mode === "initial" ? "install" : "config");
    control.sampled();
    control.expired("known");
    expect(log).not.toContain("rollback");
    control.expired("pending");
    expect(log).toContain("rollback");
    expect(await control.stop()).toEqual({ mode, result: "observed" });
    expect(log.slice(-2)).toEqual(["rollback", "close"]);
  },
);
it("fails the control on watchdog and still opens latches and closes a failed holder", async () => {
  vi.useFakeTimers();
  try {
    const { control, holder, log } = fixture("pair");
    holder.rollback = async () => {
      throw Error("secret");
    };
    control.arm();
    const pending = control.run("known", "revalidate", async () => log.push("released"));
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect((await control.stop()).result).not.toBe("observed");
    expect(log).toContain("released");
    expect(log).toContain("close");
  } finally {
    vi.useRealTimers();
  }
});
it("holds only pending successful results through the settlement snapshot", async () => {
  const { control, log } = fixture("held");
  control.arm();
  control.revoked();
  const run = (label: "pending" | "known", phase: "refresh" | "revalidate") =>
    control
      .run(label, phase, async () => {
        log.push(phase);
      })
      .then(() => log.push(label));
  await run("known", "refresh");
  await run("pending", "refresh");
  control.bound();
  const work = [run("pending", "revalidate"), run("pending", "refresh")];
  await Promise.resolve();
  expect(log).toEqual(["refresh", "known", "refresh", "pending", "revalidate", "refresh"]);
  control.settle("pending");
  await Promise.all(work);
  expect(log.slice(-2)).toEqual(["pending", "pending"]);
  expect(await control.stop()).toEqual({ mode: "held", result: "observed" });
});
it("requires both accepted proofs before withdrawal and opens captures only after confirmation", async () => {
  const { control, log, confirm } = fixture("withdrawal");
  control.arm();
  control.revoked();
  const work = both.map((label) => control.run(label, "revalidate", async () => log.push(label)));
  control.verified("known");
  expect(confirm).not.toHaveBeenCalled();
  control.verified("pending");
  await Promise.all(work);
  expect(log).toEqual(["withdraw", "confirmed", "known", "pending"]);
  expect(await control.stop()).toEqual({ mode: "withdrawal", result: "observed" });
});

it("binds both queued readers to the actual control session in a single sample", () => {
  const one = new ProofTrace(),
    two = new ProofTrace();
  const readers = [1, 2].map((pid) => ({
    pid,
    granted: false,
    kind: "install" as const,
    mode: "ShareLock",
    blockers: [3],
  }));
  const graph: Lock[] = [
    ...readers,
    { pid: 3, kind: "install", granted: true, mode: "ExclusiveLock", blockers: [] },
    { pid: 3, kind: "config", granted: false, mode: "ExclusiveLock", blockers: [4] },
    { pid: 4, kind: "config", granted: true, mode: "ExclusiveLock", blockers: [] },
  ];
  const live: Parameters<typeof pairedWait>[1] = [
    [1, { phase: "refresh", trace: one }],
    [2, { phase: "refresh", trace: two }],
    [3, { phase: "revalidate", trace: one }],
  ];
  expect(pairedWait(graph, live, "pair", 4)).toBe(true);
  expect(pairedWait(graph, live, "pair", 5)).toBe(false);
  expect(pairedWait(graph.slice(1), live, "pair", 4)).toBe(false);
  expect(pairedWait(graph, live.slice(0, 2), "pair", 4)).toBe(false);
  const initial: typeof live = [
    [1, { phase: "initial", trace: one }],
    [2, { phase: "initial", trace: two }],
  ];
  expect(pairedWait(graph, initial, "initial", 3)).toBe(true);
  expect(pairedWait(graph, initial, "initial", 4)).toBe(false);
  expect(
    pairedWait(
      graph,
      [...initial.slice(0, 1), [2, { phase: "initial", trace: one }]],
      "initial",
      3,
    ),
  ).toBe(false);
});

it.each(["initial", "pair"] as const)(
  "rejects %s when the lock sample returns after first expiry",
  async (mode) => {
    const { control } = fixture(mode);
    control.arm();
    control.revoked();
    for (const l of both) control.verified(l);
    const tasks = both.map((l) =>
      control.run(l, mode === "initial" ? "initial" : "revalidate", async () => {}),
    );
    if (mode === "initial") tasks.push(control.run("known", "revalidate", async () => {}));
    await Promise.all(tasks);
    control.expired("pending");
    control.sampled(); // A poll started earlier may finish only now.
    control.expired("known");
    expect((await control.stop()).result).toBe("missed");
  },
);

it("does not count a held credential alone or a late refresh as a successful injection", async () => {
  const { control } = fixture("held");
  control.arm();
  control.revoked();
  control.bound();
  const work = control.run("pending", "revalidate", async () => {});
  await Promise.resolve();
  control.settle("pending");
  await work;
  await control.run("pending", "refresh", async () => {});
  expect((await control.stop()).result).toBe("missed");
});

it("requires an exact historical CAS receipt and verifies disabled state after opening", async () => {
  const original = {
    generation: 2,
    revision: { version: "1", sha512: "digest" },
    cleanup: {
      alias: null,
      profileGeneration: "3",
      epoch: "7",
      state: "enabled" as const,
      deployment: "00000000-0000-4111-8111-000000000001",
    },
  };
  const order: string[] = [];
  const client = vi.fn(async (req: { method: string; payload?: unknown }) => {
    order.push(req.method);
    if (req.method === "POST") {
      expect(req.payload).toMatchObject({
        generation: 2,
        revision: original.revision,
        cleanup: { ...original.cleanup, state: "whole" },
        cleanupOnly: true,
      });
      return {
        statusCode: 200,
        json: () => ({ cleanup: { fenced: true, epoch: "8", drain: "pending" } }),
      };
    }
    return {
      statusCode: 200,
      json: () => ({
        storageCleanup: {
          ...original,
          cleanup: { ...original.cleanup, state: "disabled", epoch: "8" },
        },
      }),
    };
  });
  await expect(withdraw(client, original, "6", () => {})).rejects.toThrow();
  expect(client).not.toHaveBeenCalled();
  await withdraw(client, original, "7", () => order.push("open"));
  expect(order).toEqual(["POST", "open", "GET"]);
  const rejected = vi.fn();
  await expect(
    withdraw(
      async () => ({ statusCode: 409, json: () => ({ secret: "bad" }) }),
      original,
      "7",
      rejected,
    ),
  ).rejects.toThrow("Withdrawal not confirmed");
  expect(rejected).not.toHaveBeenCalled();
  await expect(
    withdraw(
      async (req) =>
        req.method === "POST"
          ? client(req)
          : { statusCode: 200, json: () => ({ storageCleanup: original }) },
      original,
      "7",
      () => {},
    ),
  ).rejects.toThrow("Withdrawal not observed");
});

it.each(["initial", "pair", "held", "withdrawal"] as const)(
  "requires %s gate stage, exact receipts and independent residue",
  (mode) => {
    const early = mode === "initial",
      held = mode === "held",
      sent = Number(held);
    const unsent = { deletes: 0, responses: 0, forwarded: 0 };
    const known = held
      ? { ...unsent, deletes: 1, responses: 1, matched: true, sameSocket: true, status: 204 }
      : { ...unsent };
    const residue = { objects: 0, active: 1, matched: true };
    const original = {
      failures: new Set(["abort replies", "gate", "residue", "terminal A", "wire"]),
      gate: {
        stage: early ? "check pending Create" : "wait for both DELETE replies",
        createHeld: early,
        knownHeld: held,
        pendingHeld: false,
        deletes: sent,
        responses: sent,
        released: 1,
        known,
        pending: unsent,
      },
      create: {
        invalid: false,
        known: { responded: true, terminalSeen: early },
        pending: { terminalSeen: early },
      },
      inspection: {
        known: held ? { objects: 0, active: 0, matched: false } : { ...residue },
        pending: { ...residue },
        lost: { ...residue },
      },
      wire: {
        known,
        pending: unsent,
        lost: unsent,
        held: 1,
        released: 1,
        invalid: false,
        gateInvalid: false,
        initiated: 2,
        deletes: sent,
        responses: sent,
        matched: sent,
        newConnections: 0,
        lostDeletes: 0,
        wrongSocket: 0,
        responseFailures: 0,
      },
    } as unknown as FailedControl;
    if (held) {
      expect(checkGate(mode, original)).toContain("held_order");
      original.heldOrder = { responseMs: 5010, closeMs: 5020, releaseMs: 5030 };
      expect(checkGate(mode, original)).toContain("held_order");
      original.heldOrder = { responseMs: 20, closeMs: 5001, releaseMs: 5030 };
    }
    expect(checkGate(mode, original)).toEqual([]);
    if (!original.gate || !original.inspection?.pending) throw Error("Missing fixture");
    original.gate.stage = "reject A";
    original.inspection.pending.active = 0;
    original.wire.newConnections = 1;
    original.wire.known.deletes = 2;
    expect(checkGate(mode, original)).toEqual(
      expect.arrayContaining(["gate", "wire", "pending.residue", "known.wire"]),
    );
  },
);

it("does not attribute the independent admin transaction to the waiting upload", async () => {
  const spy = vi.spyOn(Sampler.prototype, "start").mockImplementation(() => {});
  try {
    const probe = new PassiveProbe();
    const control = new Control(
      "withdrawal",
      undefined,
      async (commit) => {
        probe.edge("bodyOk");
        probe.edge("committed");
        commit();
      },
      () => {},
    );
    probe.control = control;
    control.arm();
    control.revoked();
    const tasks = both.map((label) => {
      probe.watch(label);
      const guard = {
        owners: { active: new Set<object>(), size: 0, drain: async () => true },
        reservation: {},
      };
      probe.intent(guard.reservation, {
        epoch: "1",
        present: async () => false,
        drain: async () => "drained",
      });
      probe.bind(guard);
      probe.cancel(guard, performance.now());
      control.verified(label);
      return probe.run(guard, "revalidate", async () => {
        probe.edge("denied");
      });
    });
    await Promise.all(tasks);
    expect(await control.stop()).toMatchObject({ result: "observed" });
    expect(spy.mock.calls).toHaveLength(2);
    for (const [trace] of spy.mock.calls)
      expect(trace.report().phases.revalidate.counts).toMatchObject({
        denied: 1,
        committed: 0,
        bodyOk: 0,
      });
  } finally {
    spy.mockRestore();
  }
});

it.each(["ok", "close-first", "late", "deadline", "opened", "other", "wrong-id", "dead"] as const)(
  "freezes the matched socket order for a held 204 (%s)",
  async (order) => {
    const gates = new MultipartGates();
    const url = new URL("https://test.invalid/revoke/partial.bin?uploadId=id");
    gates.arm(url.pathname, "/pending");
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readable: true,
      writable: true,
      readableEnded: false,
    }) as Socket;
    await gates.created(url, socket, "id");
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    try {
      gates.beginHeldWindow();
      if (order === "wrong-id") url.searchParams.set("uploadId", "other");
      gates.request(order === "other" ? ({} as Socket) : socket, "DELETE", url);
      if (order === "close-first") socket.emit("close");
      if (order === "dead") Reflect.set(socket, "destroyed", true);
      clock.mockReturnValue(order === "late" ? 5110 : order === "deadline" ? 5100 : 5099.99);
      const response = gates.holdReply(url, 204);
      if (order === "opened") gates.releaseAll();
      clock.mockReturnValue(5120);
      socket.emit("close");
      clock.mockReturnValue(5130);
      gates.releaseAll();
      await response;
      if (order === "ok")
        expect(gates.heldOrder()).toMatchObject({ closeMs: 5020, releaseMs: 5030 });
      else expect(gates.heldOrder()).toBeUndefined();
    } finally {
      clock.mockRestore();
      gates.releaseAll();
    }
  },
);
