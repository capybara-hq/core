import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { fstatSync, fsyncSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const stop = vi.fn(async () => {
    ctx.running.delete(service);
    ctx.placements.confirmExit(service, "a".repeat(32));
  });
  ctx.running.set(service, {
    spec: { host: true },
    proc: { stop },
    gone: Promise.resolve(),
  } as unknown as Running);
  const calls: string[] = [];
  const slow = new Set<string>();
  let active = 0,
    peak = 0;
  const ack = (id: string, conn: EventEmitter) => {
    processes.delete(id);
    conn.emit("data", encodeServiceMessage(Buffer.from(JSON.stringify(tree(id)))));
  };
  const transport = {
    send(id: string, conn: EventEmitter) {
      if (!slow.has(id)) setTimeout(() => ack(id, conn), 1);
    },
  };
  ctx.dial = async () => {
    peak = Math.max(peak, ++active);
    const conn = new EventEmitter();
    let closed = false;
    return Object.assign(conn, {
      destroy() {
        if (!closed) active--;
        closed = true;
      },
      write(frame: Buffer) {
        const [body] = new ServiceMessageDecoder().push(frame);
        const control = body && parseServiceControlEnvelope(body);
        if (control?.kind !== "stopTree") throw Error("Unexpected dispatch");
        calls.push(control.treeId);
        transport.send(control.treeId, conn);
      },
    }) as unknown as Socket;
  };
  const read = () => ctx.placements.read(service);
  async function exit() {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    const start = wall.now();
    const done = supervisor.stopForExit(ctl.signal);
    expect(supervisor.stopForExit(ctl.signal)).toBe(done);
    const result = done.catch((e: unknown) => e).finally(() => clearTimeout(timer));
    await vi.runAllTimersAsync();
    const error = await result;
    const elapsed = performance.now();
    const ms = Math.round(wall.now() - start);
    expect(stop).toHaveBeenCalledOnce();
    expect(peak).toBeLessThanOrEqual(4);
    expect(elapsed).toBeLessThanOrEqual(10000);
    return { error, elapsed, ms };
  }
  return {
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
