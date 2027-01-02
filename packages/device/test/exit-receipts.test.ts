import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance as wall } from "node:perf_hooks";
import {
  encodeServiceMessage,
  parseServiceControlEnvelope,
  type ServiceAdmission,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Running } from "../src/services/supervisor/types.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import { setFsForTest, writePrivate } from "../src/state.js";

const service = "local-agents.agents";
const tree = (treeId: string) => ({ service, placementId: "p", treeId });
const hash = (id: string) => createHash("sha256").update(id).digest("hex");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(count: number, unsent: string[] = []) {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"], loopLimit: 50000 });
  const dir = mkdtempSync(join(tmpdir(), "exit-receipts-"));
  onTestFinished(() => {
    vi.useRealTimers();
    setFsForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const restart = () =>
    new ServiceSupervisor({ deviceDir: dir, workspace: dir, launcher: () => undefined });
  const supervisor = restart();
  const ctx = supervisor["ctx"];
  const pending = Array.from({ length: count }, (_, i) => String(i));
  const processes = new Set(pending.filter((id) => !unsent.includes(id)));
  writePrivate(
    join(dir, "placements", `${service}.json`),
    JSON.stringify({
      placementId: "p",
      generation: 1,
      digest: "d",
      entry: "e",
      launch: { token: "a".repeat(32) },
      pending,
      unsent,
      stopping: [],
      stopped: [],
    }),
  );
  const receipt = (id: string, value = tree(id)) => {
    processes.delete(id);
    writePrivate(
      join(dir, "svc-host", service, ".cap-tree-stops", hash("p"), hash(id)),
      JSON.stringify(value),
    );
  };
  const gone = deferred();
  const stop = vi.fn(async () => {
    gone.resolve();
    ctx.running.delete(service);
    ctx.placements.confirmExit(service, "a".repeat(32));
  });
  ctx.running.set(service, {
    spec: { host: true, name: service },
    proc: { stop },
    gone: gone.promise,
  } as unknown as Running);
  const calls: string[] = [];
  const slow = new Set<string>();
  const active = new Map<string, number>();
  const peaks = new Map<string, number>();
  const sentBy = new Map<string, string[]>();
  const ack = (id: string, conn: EventEmitter) => {
    processes.delete(id);
    conn.emit("data", encodeServiceMessage(Buffer.from(JSON.stringify(tree(id)))));
  };
  const transport = {
    send(id: string, conn: EventEmitter, _name: string) {
      if (!slow.has(id)) setTimeout(() => ack(id, conn), 1);
    },
  };
  ctx.dial = async (r) => {
    const name = r.spec.name;
    const open = (active.get(name) ?? 0) + 1;
    active.set(name, open);
    peaks.set(name, Math.max(peaks.get(name) ?? 0, open));
    const conn = new EventEmitter();
    let closed = false;
    return Object.assign(conn, {
      destroy() {
        if (!closed) active.set(name, (active.get(name) ?? 0) - 1);
        closed = true;
      },
      write(frame: Buffer) {
        const [body] = new ServiceMessageDecoder().push(frame);
        const control = body && parseServiceControlEnvelope(body);
        if (control?.kind !== "stopTree") throw Error("Unexpected dispatch");
        calls.push(control.treeId);
        if (control.service !== name) throw Error("Wrong host");
        const sent = sentBy.get(name) ?? [];
        sent.push(control.treeId);
        sentBy.set(name, sent);
        transport.send(control.treeId, conn, name);
      },
    }) as unknown as Socket;
  };
  const read = () => ctx.placements.read(service);
  async function exit(legacy = false) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    const start = wall.now();
    const done = legacy
      ? supervisor.stopAll({ includeHost: true, signal: ctl.signal })
      : supervisor.stopForExit(ctl.signal);
    if (!legacy) expect(supervisor.stopForExit(ctl.signal)).toBe(done);
    const result = done.catch((e: unknown) => e).finally(() => clearTimeout(timer));
    await vi.runAllTimersAsync();
    const error = await result;
    const elapsed = performance.now();
    const ms = Math.round(wall.now() - start);
    expect(stop).toHaveBeenCalledOnce();
    for (const peak of peaks.values()) expect(peak).toBeLessThanOrEqual(4);
    expect(elapsed).toBeLessThanOrEqual(10000);
    return { error, elapsed, ms };
  }
  return {
    peaks,
    sentBy,
    gone,
    dir,
    file: join(dir, "placements", `${service}.json`),
    diagnostic: join(dir, "placements", `${service}.last-exit`),
    lastExit: () =>
      JSON.parse(readFileSync(join(dir, "placements", `${service}.last-exit`), "utf8")),
    stop,
    ctx,
    supervisor,
    exit,
    receipt,
    read,
    restart,
    calls,
    slow,
    processes,
    transport,
    ack,
  };
}

it.each([0, 1, 149, 353, 4096])("drains %i trees around four stalled controls", async (count) => {
  const f = fixture(count);
  if (count >= 149) for (const id of ["0", "1", "2", "3"]) f.slow.add(id);
  const { error, elapsed, ms } = await f.exit();
  const b = f.read();
  console.info({ count, confirmed: b?.stopped.length, elapsed, ms, mutation: b?.mutation });
  expect(b?.stopped.length).toBe(count - f.slow.size);
  expect(new Set(b?.stopped).size).toBe(b?.stopped.length);
  expect(b?.pending).toEqual([...f.slow]);
  expect(b?.stopping).toEqual(b?.pending);
  expect(f.processes).toEqual(f.slow);
  expect(f.calls.length).toBe(count);
  expect(new Set(f.calls).size).toBe(count);
  expect(b?.mutation).toBeLessThanOrEqual(2 + Math.ceil(count / 128));
  if (f.slow.size) {
    expect(error).toBeInstanceOf(Error);
    expect(f.lastExit().missing).toEqual(
      [...f.slow].map((treeId) => ({ treeId, reason: "timeout" })),
    );
  } else expect(error).toBeUndefined();
});

it("fences once before dialing, recovers late evidence and never trusts an empty process table", async () => {
  const f = fixture(5, ["0"]);
  f.receipt("1");
  f.receipt("4", tree("other"));
  let initial: ReturnType<typeof f.read>;
  f.transport.send = (id, conn) => {
    initial ??= f.read();
    f.processes.delete(id);
    if (id === "2") setTimeout(() => f.receipt(id), 750);
    conn.emit("error", Error("offline"));
  };
  await f.exit();
  expect(initial).toMatchObject({ mutation: 1, stopped: ["0", "1"], stopping: ["2", "3", "4"] });
  expect(f.calls).toEqual(["2", "3", "4"]);
  expect(f.read()?.pending).toEqual(["3", "4"]);
  expect(f.lastExit().missing).toEqual(
    ["3", "4"].map((treeId) => ({ treeId, reason: "no_verified_reply" })),
  );
  expect(f.processes.size).toBe(0);
  const next = f.restart();
  const replay = (id: string) =>
    next.control({ kind: "stopTree", ...tree(id) }, new AbortController().signal);
  await expect(replay("3")).rejects.toThrow(/pending/);
  f.receipt("3");
  for (let i = 0; i < 2; i++) await expect(replay("3")).resolves.toEqual(tree("3"));
  await expect(replay("4")).rejects.toThrow(/pending/);
  expect(() => next["ctx"].placements.reserve(tree("4"))).toThrow(/terminal/);
});

it("rejects an unsynced fence and still stops the host", async () => {
  const f = fixture(2);
  setFsForTest({
    fsyncSync(fd) {
      if (fstatSync(fd).isDirectory()) throw Error("EIO");
      fsyncSync(fd);
    },
  });
  expect((await f.exit()).error).toBeInstanceOf(Error);
  expect(f.calls).toEqual([]);
  expect(f.read()?.pending).toHaveLength(2);
});

it("closes admission during a registration and cancels its blocked dial", async () => {
  const f = fixture(0);
  const started = deferred();
  f.ctx.hostHolds = () => true;
  f.ctx.dial = async (_, signal) =>
    new Promise((_, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => reject(Error("closed")));
    });
  const request = () =>
    f.supervisor.request(service, Buffer.alloc(0), {
      signal: new AbortController().signal,
      timeoutMs: 500,
      admission: tree("late") as ServiceAdmission,
    });
  const blocked = request().catch((e: unknown) => e);
  await started.promise;
  f.supervisor.beginExit();
  await expect(request()).rejects.toThrow(/shutting down/);
  expect(f.read()?.stopped).toEqual(["late"]);
  await f.exit();
  expect(await blocked).toBeInstanceOf(Error);
  expect(f.calls).toEqual([]);
});

it("reads receipts written while the host exits without treating exit itself as proof", async () => {
  const f = fixture(2);
  f.transport.send = (_, conn) => conn.emit("error", Error("disconnected"));
  const stop = f.stop.getMockImplementation();
  f.stop.mockImplementationOnce(async () => {
    f.receipt("0");
    await stop?.();
  });
  const result = await f.exit();
  expect(result.error).toEqual(
    expect.objectContaining({ message: expect.stringMatching(/1 without verified receipts/) }),
  );
  expect(f.read()?.pending).toEqual(["1"]);
  expect(f.read()?.stopped).toEqual(["0"]);
});

it("replays a crash after receipt publication but keeps the pre-publication crash fenced", async () => {
  const f = fixture(3);
  f.supervisor.beginExit();
  f.receipt("0");
  f.receipt("1");
  f.processes.clear();
  await f.stop();
  const online = f.restart();
  expect(f.read()).toMatchObject({
    pending: ["2"],
    stopping: ["2"],
    stopped: ["0", "1"],
    mutation: 3,
  });
  const signal = new AbortController().signal;
  const replay = (id: string) => online.control({ kind: "stopTree", ...tree(id) }, signal);
  await expect(Promise.all([replay("0"), replay("0"), replay("1")])).resolves.toEqual([
    tree("0"),
    tree("0"),
    tree("1"),
  ]);
  await expect(replay("2")).rejects.toThrow(/pending/);
  expect(f.read()?.mutation).toBe(3);
  expect(() =>
    online["ctx"].placements.install(service, { generation: 2, placementId: "new" }, "d", "e"),
  ).toThrow(/unsettled/);
});

it("never echoes a visible but unsynced batch until the directory sync succeeds", async () => {
  const f = fixture(1);
  let dirs = 0;
  setFsForTest({
    fsyncSync(fd) {
      if (fstatSync(fd).isDirectory() && ++dirs >= 2) throw Error("EIO");
      fsyncSync(fd);
    },
  });
  expect((await f.exit()).error).toBeInstanceOf(Error);
  const online = f.restart();
  const replay = () =>
    online.control({ kind: "stopTree", ...tree("0") }, new AbortController().signal);
  await expect(replay()).rejects.toThrow(/EIO/);
  setFsForTest(undefined);
  await expect(replay()).resolves.toEqual(tree("0"));
});

it("keeps the shared cutoff when the queue drains late and rejects a last-moment registration", async () => {
  const f = fixture(10);
  const barrier = deferred();
  const queued = f.ctx.serialize(service, () => barrier.promise);
  let late: Promise<unknown> | undefined;
  setTimeout(() => {
    late = f.supervisor
      .request(service, Buffer.alloc(0), {
        signal: new AbortController().signal,
        timeoutMs: 500,
        admission: tree("late") as ServiceAdmission,
      })
      .catch((e: unknown) => e);
    f.receipt("9");
    barrier.resolve();
  }, 9999);
  const result = await f.exit();
  await queued;
  expect(result.error).toBeInstanceOf(Error);
  expect(await late).toEqual(
    expect.objectContaining({ message: expect.stringMatching(/shutting down/) }),
  );
  expect(f.read()?.stopped).toEqual(["9"]);
  expect(f.read()?.stopping).toHaveLength(9);
  expect(f.lastExit().missing).toEqual(
    f.read()?.pending.map((treeId) => ({ treeId, reason: "budget" })),
  );
  expect(f.calls).toEqual([]);
});

it("keeps the slow lane open for a delayed exact reply and rejects a mismatched one", async () => {
  const f = fixture(6);
  f.transport.send = (id, conn) => {
    if (id === "1") f.ack("other", conn);
    else setTimeout(() => f.ack(id, conn), id === "0" ? 1000 : 1);
  };
  await f.exit();
  expect(f.read()?.pending).toEqual(["1"]);
  expect(f.read()?.stopped).toHaveLength(5);
});

it("takes over an in-flight stop without resending it or waiting for its old timeout", async () => {
  const f = fixture(2);
  const sent = deferred();
  f.transport.send = (id, conn) => {
    if (id === "0") {
      sent.resolve();
      setTimeout(() => f.receipt(id), 300);
    } else f.ack(id, conn);
  };
  const first = f.supervisor
    .control({ kind: "stopTree", ...tree("0") }, new AbortController().signal)
    .catch((e: unknown) => e);
  await sent.promise;
  const result = await f.exit();
  await first;
  expect(result.error).toBeUndefined();
  expect(f.calls).toEqual(["0", "1"]);
  expect(f.read()?.pending).toEqual([]);
});

// The old four waiters still serve non-terminal withdrawal. Only the daemon
// clock models disk/ps latency here. Do not benchmark the runner's disk.
async function simulate(count: number, stuck: number, legacy: boolean) {
  const f = fixture(count);
  setFsForTest({ fsyncSync: () => {} });
  const root = join(f.dir, "svc-host", service, ".cap-tree-stops", hash("p"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const running = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let peak = 0,
    failed = 0;
  f.transport.send = (id, conn) => {
    running.add(id);
    peak = Math.max(peak, running.size);
    if (Number(id) < stuck) return;
    const duration = 50 + ((Number(id) * 137) % 751);
    const finish = performance.now() + duration;
    // Like rc.36, keep checking even after the reply socket goes away.
    function poll() {
      if (running.size > 16) {
        failed++;
        running.delete(id);
        conn.emit("data", encodeServiceMessage(Buffer.from('{"ok":false}')));
        return;
      }
      if (performance.now() < finish) {
        schedule();
        return;
      }
      running.delete(id);
      writeFileSync(join(root, hash(id)), JSON.stringify(tree(id)), { mode: 0o600 });
      f.ack(id, conn);
    }
    function schedule() {
      const timer = setTimeout(
        () => {
          timers.delete(timer);
          poll();
        },
        Math.min(25, finish - performance.now()),
      );
      timers.add(timer);
    }
    schedule();
  };
  const stop = f.stop.getMockImplementation();
  f.stop.mockImplementationOnce(async () => {
    for (const timer of timers) clearTimeout(timer);
    await stop?.();
  });
  const { elapsed } = await f.exit(legacy);
  expect(new Set(f.calls).size).toBe(f.calls.length);
  return { settled: f.read()?.stopped.length ?? 0, peak, failed, elapsed };
}

it.each([75, 149, 353].flatMap((n) => [0, 4].map((stuck) => [n, stuck] as const)))(
  "bounds daemon work for %i trees with %i stuck",
  async (count, stuck) => {
    const old = await simulate(count, stuck, true);
    const current = await simulate(count, stuck, false);
    console.info(JSON.stringify({ count, stuck, old, current }));
    expect(current.settled).toBeGreaterThanOrEqual(old.settled);
    expect(current.peak).toBeLessThanOrEqual(12);
    expect(current.failed).toBe(0);
    const baseline = new Map([
      [75, [75, 71]],
      [149, [149, 144]],
      [353, [223, 144]],
    ]);
    expect(current.settled).toBeGreaterThanOrEqual(
      baseline.get(count)?.[stuck === 0 ? 0 : 1] ?? count,
    );
  },
);

it("holds sent slots after disconnect and rate limits receipt scans", async () => {
  const f = fixture(40);
  const scans = vi.spyOn(f.ctx.placements as unknown as { receipts(): unknown }, "receipts");
  f.transport.send = (_, conn) => conn.emit("error", Error("offline"));
  const { error } = await f.exit();
  expect(error).toBeInstanceOf(Error);
  expect(f.calls).toHaveLength(12);
  expect(scans.mock.calls.length).toBeLessThan(205);
  expect(f.read()?.pending).toHaveLength(40);
});

it("wakes on host exit and catches its last receipt", async () => {
  const f = fixture(2);
  f.transport.send = () => {};
  setTimeout(() => {
    f.receipt("0");
    f.gone.resolve();
  }, 175);
  const { elapsed, error } = await f.exit();
  expect(elapsed).toBe(175);
  expect(error).toBeInstanceOf(Error);
  expect(f.read()?.pending).toEqual(["1"]);
});

it("returns immediately after definite dial failures", async () => {
  const f = fixture(20);
  f.ctx.dial = async () => {
    throw Error("not listening");
  };
  const { elapsed, error } = await f.exit();
  expect(error).toBeInstanceOf(Error);
  expect(elapsed).toBe(0);
  expect(f.read()?.pending).toHaveLength(20);
});

it("ends the wait after explicit failure replies without freeing sent slots", async () => {
  const f = fixture(20);
  f.transport.send = (_, conn) =>
    conn.emit("data", encodeServiceMessage(Buffer.from('{"ok":false}')));
  const { elapsed, error } = await f.exit();
  expect(error).toBeInstanceOf(Error);
  expect(elapsed).toBe(0);
  expect(f.calls).toHaveLength(12);
  expect(f.read()?.pending).toHaveLength(20);
});

it("retries an interrupted stop at the tail only once when still unconfirmed", async () => {
  const f = fixture(3);
  const sent = deferred();
  f.transport.send = (id, conn) => {
    if (id === "0" && f.calls.length === 1) sent.resolve();
    else f.ack(id, conn);
  };
  const first = f.supervisor
    .control({ kind: "stopTree", ...tree("0") }, new AbortController().signal)
    .catch(() => {});
  await sent.promise;
  const { error } = await f.exit();
  await first;
  expect(f.calls).toEqual(["0", "1", "2", "0"]);
  expect(error).toBeUndefined();
  expect(f.read()?.pending).toEqual([]);
});

it("resyncs an empty visible placement before recovery can return", async () => {
  const f = fixture(1);
  await f.stop();
  f.receipt("0");
  setFsForTest({
    fsyncSync(fd) {
      if (fstatSync(fd).isDirectory()) throw Error("sync failed");
      fsyncSync(fd);
    },
  });
  expect(() => f.ctx.recoverStops(service)).toThrow(/sync failed/);
  expect(f.read()?.pending).toEqual([]);
  expect(() => f.ctx.recoverStops(service)).toThrow(/sync failed/);
  setFsForTest(undefined);
  expect(() => f.ctx.recoverStops(service)).not.toThrow();
});

it("ignores a bad filename only during startup receipt recovery", async () => {
  const f = fixture(1);
  f.supervisor.beginExit();
  await f.stop();
  f.receipt("0");
  writePrivate(join(f.dir, "placements", "bad name.json"), "{}");
  f.restart();
  expect(f.read()?.stopped).toEqual(["0"]);
  expect(() => f.ctx.placements.names()).toThrow(/Invalid/);
});

it("removes the last exit diagnostic on clean shutdown", async () => {
  const f = fixture(1);
  writePrivate(f.diagnostic, "{}");
  expect((await f.exit()).error).toBeUndefined();
  expect(existsSync(f.diagnostic)).toBe(false);
});

it("dates incomplete exit diagnostics and removes them on replacement", async () => {
  const f = fixture(1);
  f.slow.add("0");
  await f.exit();
  expect(Number.isFinite(Date.parse(f.lastExit().at))).toBe(true);
  f.receipt("0");
  f.ctx.placements.drain(service, "receipts");
  expect(existsSync(f.diagnostic)).toBe(true);
  f.ctx.placements.install(service, { placementId: "next", generation: 2 }, "d", "e");
  expect(existsSync(f.diagnostic)).toBe(false);
});

it("rejects a batch reply from a replaced placement", () => {
  const f = fixture(1);
  f.supervisor.beginExit();
  writePrivate(f.file, JSON.stringify({ ...f.read(), placementId: "replacement" }));
  expect(() => f.ctx.placements.drain(service, { placementId: "p", ids: new Set(["0"]) })).toThrow(
    /Wrong service placement/,
  );
  expect(f.read()?.pending).toEqual(["0"]);
});

it("does not consume receipts for unfenced trees", () => {
  const f = fixture(1);
  f.receipt("0");
  expect(f.ctx.placements.drain(service, "receipts").pending).toEqual(["0"]);
  expect(f.read()?.stopped).toEqual([]);
});

it("does not overwrite a concurrent mutation before publication", () => {
  const f = fixture(1);
  setFsForTest({
    fsyncSync(fd) {
      fsyncSync(fd);
      if (!fstatSync(fd).isDirectory())
        writeFileSync(f.file, JSON.stringify({ ...f.read(), mutation: 10 }));
    },
  });
  expect(() => f.ctx.placements.drain(service, "fence")).toThrow(/Stale placement/);
  expect(f.read()).toMatchObject({ mutation: 10, stopping: [] });
});

it("isolates a receipt read failure and validates its directory once", () => {
  const f = fixture(3);
  f.receipt("0");
  f.receipt("1");
  const store = f.ctx.placements as unknown as { receipts(): unknown; hasReceipt(): boolean };
  const dirs = vi.spyOn(store, "receipts");
  vi.spyOn(store, "hasReceipt").mockImplementationOnce(() => {
    throw Error("EIO");
  });
  expect(f.ctx.placements.drain(service, "fence").stopped).toEqual(["1"]);
  expect(f.read()?.stopping).toEqual(["0", "2"]);
  expect(dirs).toHaveBeenCalledOnce();
});

it("skips startup recovery for an unverified host exit", () => {
  const f = fixture(1);
  f.supervisor.beginExit();
  f.receipt("0");
  f.restart();
  expect(f.read()?.pending).toEqual(["0"]);
});

it("reports failure of just the acknowledgement batch despite successful host exit", async () => {
  const f = fixture(1);
  let files = 0;
  setFsForTest({
    fsyncSync(fd) {
      if (!fstatSync(fd).isDirectory() && ++files === 2) throw Error("batch EIO");
      fsyncSync(fd);
    },
  });
  const { error } = await f.exit();
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toMatch(/placement write failed/);
  expect(f.read()).toMatchObject({ launch: "exited", pending: ["0"], stopped: [] });
  expect(files).toBeGreaterThanOrEqual(3);
});

it("refuses new control requests during exit before changing a fence", async () => {
  const f = fixture(1);
  f.supervisor.beginExit();
  const serialize = vi.spyOn(f.ctx, "serialize");
  const control = (id: string) =>
    f.supervisor.control({ kind: "stopTree", ...tree(id) }, new AbortController().signal);
  await expect(control("late")).rejects.toThrow(/shutting down/);
  expect(serialize).not.toHaveBeenCalled();
  expect(f.read()?.pending).toEqual(["0"]);
  f.receipt("0");
  await expect(control("0")).rejects.toThrow(/pending|shutting down/);
  expect(f.read()?.pending).toEqual(["0"]);
  expect(f.calls).toEqual([]);
});

it("rejects a queued control when exit starts before its turn", async () => {
  const f = fixture(1);
  const barrier = deferred();
  const first = f.ctx.serialize(service, () => barrier.promise);
  const control = f.supervisor.control(
    { kind: "stopTree", ...tree("late") },
    new AbortController().signal,
  );
  f.supervisor.beginExit();
  barrier.resolve();
  await first;
  await expect(control).rejects.toThrow(/shutting down/);
  expect(f.read()?.pending).toEqual(["0"]);
  expect(f.calls).toEqual([]);
});

type Fixture = ReturnType<typeof fixture>;

function addHost(f: Fixture, name: string, count: number) {
  const pending = Array.from({ length: count }, (_, i) => String(i));
  writePrivate(join(f.dir, "placements", `${name}.json`), JSON.stringify({ ...f.read(), pending }));
  const gone = deferred();
  const stop = vi.fn(async () => {
    f.ctx.running.delete(name);
    f.ctx.placements.confirmExit(name, "a".repeat(32));
    gone.resolve();
  });
  f.ctx.running.set(name, {
    spec: { host: true, name },
    proc: { stop },
    gone: gone.promise,
  } as unknown as Running);
  return { stop, read: () => f.ctx.placements.read(name) };
}

it("splits twelve slots evenly across simultaneous host exits", async () => {
  const f = fixture(24);
  const other = addHost(f, "other.agents", 24);
  f.transport.send = (_, conn) => conn.emit("error", Error("offline"));
  await f.exit();
  expect(f.calls).toHaveLength(12);
  for (const name of [service, "other.agents"]) expect(f.sentBy.get(name)).toHaveLength(6);
  expect(other.stop).toHaveBeenCalledOnce();
});

it("charges the interrupted control while the other slots fill", async () => {
  const f = fixture(40);
  const sent = deferred();
  f.transport.send = (id, conn) => {
    if (id === "0") sent.resolve();
    else conn.emit("error", Error("offline"));
  };
  const first = f.supervisor
    .control({ kind: "stopTree", ...tree("0") }, new AbortController().signal)
    .catch(() => {});
  await sent.promise;
  await f.exit();
  await first;
  expect(new Set(f.calls).size).toBe(12);
  expect(f.calls.filter((id) => id === "0")).toHaveLength(2);
  expect(f.read()?.pending).toHaveLength(40);
});

it("checks disk before giving up a full window of failed replies", async () => {
  const f = fixture(13);
  f.transport.send = (id, conn) => {
    if (id === "0") f.receipt(id);
    if (id === "12") f.ack(id, conn);
    else conn.emit("data", encodeServiceMessage(Buffer.from('{"ok":false}')));
  };
  const { elapsed } = await f.exit();
  expect(elapsed).toBe(0);
  expect(f.calls).toHaveLength(13);
  expect(f.read()?.stopped).toEqual(["0", "12"]);
});

it("rejects an equal sized receipt belonging to a different tree", () => {
  const f = fixture(1);
  f.receipt("0", tree("1"));
  f.supervisor.beginExit();
  expect(f.read()).toMatchObject({ stopping: ["0"], stopped: [] });
});

it("clears the diagnostic on clean exit even if the host has already gone", async () => {
  const f = fixture(0);
  await f.stop();
  writePrivate(f.diagnostic, "{}");
  expect((await f.exit()).error).toBeUndefined();
  expect(existsSync(f.diagnostic)).toBe(false);
});

function rejectStop(conn: EventEmitter) {
  conn.emit("data", encodeServiceMessage(Buffer.from('{"ok":false}')));
}

function reply(name: string, id: string, conn: EventEmitter) {
  conn.emit(
    "data",
    encodeServiceMessage(Buffer.from(JSON.stringify({ ...tree(id), service: name }))),
  );
}

async function interrupt(f: Fixture) {
  const sent = deferred();
  f.transport.send = () => sent.resolve();
  const first = f.supervisor
    .control({ kind: "stopTree", ...tree("0") }, new AbortController().signal)
    .catch(() => {});
  await sent.promise;
  return { first };
}

it.each(["disconnect", "reject", "gone", "interrupted"])(
  "drains the healthy host independently of %s",
  async (mode) => {
    const f = fixture(24);
    const b = addHost(f, "other.agents", 20);
    const interrupted = mode === "interrupted" ? await interrupt(f) : undefined;
    f.transport.send = (id, conn, name) => {
      if (name !== service) setTimeout(() => reply(name, id, conn), 1);
      else if (mode === "reject") rejectStop(conn);
      else conn.emit("error", Error("offline"));
    };
    if (mode === "gone" || mode === "interrupted") setTimeout(f.gone.resolve, 50);
    let healthyAt = -1;
    const finish = b.stop.getMockImplementation();
    b.stop.mockImplementationOnce(async () => {
      healthyAt = performance.now();
      await finish?.();
    });
    const result = await f.exit();
    await interrupted?.first;
    console.info({ mode, healthy: b.read()?.stopped.length, healthyAt, elapsed: result.elapsed });
    expect(healthyAt).toBe(5);
    expect(b.read()?.stopped).toHaveLength(20);
    expect(b.read()?.pending).toEqual([]);
    expect(b.stop).toHaveBeenCalledOnce();
    expect(f.sentBy.get(service)).toHaveLength(6);
    expect(f.read()?.pending).toHaveLength(24);
    expect(result.error).toBeInstanceOf(Error);
  },
);

it("retries once while a second host fills its waiters until 8000 ms", async () => {
  const f = fixture(1);
  const b = addHost(f, "busy.agents", 1000);
  const { first } = await interrupt(f);
  let last = 0,
    retryAt = -1;
  f.transport.send = (id, conn, name) => {
    if (name === service) {
      retryAt = performance.now();
      f.ack(id, conn);
    } else {
      last = performance.now();
      setTimeout(() => reply(name, id, conn), 40);
    }
  };
  await f.exit();
  await first;
  expect(last).toBe(7960);
  expect(b.read()?.stopped.length).toBeGreaterThan(0);
  expect(f.sentBy.get(service)).toEqual(["0", "0"]);
  expect(retryAt).toBe(300);
  expect(f.read()?.stopped).toEqual(["0"]);
});

it.each([1, 16])("counts explicit retry failure once among %i trees", async (count) => {
  const f = fixture(count);
  const { first } = await interrupt(f);
  f.transport.send = (_, conn) => rejectStop(conn);
  const { elapsed, error } = await f.exit();
  await first;
  console.info({ count, elapsed, attempts: f.calls.length });
  expect(error).toBeInstanceOf(Error);
  expect(f.calls.filter((id) => id === "0")).toHaveLength(2);
  expect(f.calls).toHaveLength(Math.min(12, count) + 1);
  expect(elapsed).toBe(count === 1 ? 300 : 7500);
  expect(f.read()?.pending).toHaveLength(count);
});

function slowScans(f: Fixture, delay: number) {
  const now = performance.now.bind(performance);
  let offset = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  onTestFinished(() => clock.mockRestore());
  const scans: { start: number; end: number }[] = [];
  const read = f.ctx.placements.readReceipts.bind(f.ctx.placements);
  vi.spyOn(f.ctx.placements, "readReceipts").mockImplementation((name, placement, ids) => {
    if (!(ids instanceof Set)) return read(name, placement, ids);
    const start = performance.now();
    offset += delay;
    scans.push({ start, end: performance.now() });
    return read(name, placement, ids);
  });
  return scans;
}

it("spaces normal scans from the end of a 60 ms disk read", async () => {
  const f = fixture(24);
  const scans = slowScans(f, 60);
  f.transport.send = (_, conn) => conn.emit("error", Error("offline"));
  await f.exit();
  const gaps = scans.slice(1).map((scan, i) => scan.start - (scans[i]?.end ?? 0));
  console.info({ scans: scans.length, minGap: Math.min(...gaps) });
  expect(scans.length).toBeGreaterThan(2);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(50);
});

it("forces a final scan when the last rejection fills the window", async () => {
  const f = fixture(13);
  let issued = -1;
  f.transport.send = (id, conn) => {
    if (id === "11")
      setTimeout(() => {
        f.receipt(id);
        rejectStop(conn);
      }, 5);
    else if (id === "12") {
      issued = performance.now();
      f.ack(id, conn);
    } else rejectStop(conn);
  };
  await f.exit();
  expect(issued).toBe(5);
  expect(f.calls).toHaveLength(13);
  expect(f.read()?.stopped).toEqual(["11", "12"]);
});

it("rechecks the dispatch deadline after a slow scan frees a slot", async () => {
  const f = fixture(13);
  slowScans(f, 60);
  const barrier = deferred();
  const queued = f.ctx.serialize(service, () => barrier.promise);
  setTimeout(barrier.resolve, 7970);
  f.transport.send = (id, conn) => {
    if (id === "0") f.receipt(id);
    conn.emit("error", Error("offline"));
  };
  await f.exit();
  await queued;
  expect(f.calls).toHaveLength(12);
  expect(f.read()?.stopped).toEqual(["0"]);
});

it.each([
  [1, 12],
  [3, 4],
  [5, 2],
  [7, 2],
])("fixes the share for %i pending hosts at %i despite idle hosts", async (n, share) => {
  const f = fixture(20);
  for (let i = 1; i < n; i++) addHost(f, `host${i}.agents`, 20);
  addHost(f, "idle.agents", 0);
  f.transport.send = (_, conn) => conn.emit("error", Error("offline"));
  await f.exit();
  expect(f.sentBy.size).toBe(n);
  for (const calls of f.sentBy.values()) expect(calls).toHaveLength(share);
  for (const peak of f.peaks.values()) expect(peak).toBe(Math.min(4, share));
});

it("performs only one forced scan when every waiter sees a rejected window", async () => {
  const f = fixture(20);
  const scans = slowScans(f, 0);
  f.transport.send = (_, conn) => rejectStop(conn);
  await f.exit();
  expect(scans).toHaveLength(1);
  expect(f.calls).toHaveLength(12);
});

it("skips the retry when its receipt scan crosses the dispatch deadline", async () => {
  const f = fixture(1);
  const { first } = await interrupt(f);
  slowScans(f, 60);
  const barrier = deferred();
  const queued = f.ctx.serialize(service, () => barrier.promise);
  setTimeout(barrier.resolve, 7970);
  f.transport.send = (_, conn) => rejectStop(conn);
  const { error } = await f.exit();
  await first;
  await queued;
  expect(error).toBeInstanceOf(Error);
  expect(f.calls).toEqual(["0"]);
  expect(f.read()?.pending).toEqual(["0"]);
});

it("starts no spare waiters above a two-slot share", async () => {
  const f = fixture(20);
  for (let i = 1; i < 5; i++) addHost(f, `host${i}.agents`, 20);
  f.transport.send = (_, conn) => rejectStop(conn);
  const { elapsed } = await f.exit();
  expect(elapsed).toBe(0);
  expect(f.calls).toHaveLength(10);
});

it("keeps a second slot for progress beside an interrupted tree with seven hosts", async () => {
  const f = fixture(4);
  for (let i = 1; i < 7; i++) addHost(f, `host${i}.agents`, 3);
  const { first } = await interrupt(f);
  f.transport.send = (id, conn, name) => reply(name, id, conn);
  const { error } = await f.exit();
  await first;
  expect(error).toBeUndefined();
  expect(f.sentBy.get(service)).toEqual(["0", "1", "2", "3", "0"]);
  expect(f.read()?.pending).toEqual([]);
});

it("isolates rejections while another host refills from disk receipts", async () => {
  const f = fixture(20);
  const other = "other.agents";
  const b = addHost(f, other, 7);
  f.transport.send = (id, conn, name) => {
    if (name === service) rejectStop(conn);
    else if (id === "6") reply(name, id, conn);
    else {
      conn.emit("error", Error("offline"));
      setTimeout(
        () =>
          writePrivate(
            join(f.dir, "svc-host", name, ".cap-tree-stops", hash("p"), hash(id)),
            JSON.stringify({ ...tree(id), service: name }),
          ),
        75,
      );
    }
  };
  await f.exit();
  expect(b.read()?.stopped).toHaveLength(7);
  expect(f.read()?.pending).toHaveLength(20);
});

vi.mock("../src/boot-id.js", async (original) => ({
  ...(await original<typeof import("../src/boot-id.js")>()),
  currentBootId: () => "bafbdedc-3743-4eee-8000-4237be6f70ec",
}));
