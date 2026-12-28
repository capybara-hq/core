import { randomUUID } from "node:crypto";
import type { LocalObservationMachineFrame } from "@capybara-hq/plugin-sdk";
import {
  decodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as bindings from "../../src/conversations/external/local-observation-bindings.js";
import * as authority from "../../src/dial-in/observation-authority.js";
import { ObservationController } from "../../src/dial-in/observation-connection.js";
import {
  ObservationGenerations,
  observationKeys,
} from "../../src/dial-in/observation-generation.js";
import { ObservationReceipts } from "../../src/dial-in/observation-receipts.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";

type Report = Extract<LocalObservationMachineFrame, { type: "report" }>;
let container: TestContainer;
let redis: Redis;
let lifecycle: ObservationGenerations;
let a: ObservationReceipts;
let b: ObservationReceipts;

beforeAll(async () => {
  container = await startTestRedis();
  redis = new Redis(container.url);
  lifecycle = new ObservationGenerations(redis);
  a = new ObservationReceipts(redis);
  b = new ObservationReceipts(redis);
});
afterAll(async () => {
  a?.close();
  b?.close();
  lifecycle?.close();
  redis?.disconnect();
  await container?.stop();
});

function binding() {
  return {
    treeId: randomUUID(),
    bindingId: randomUUID(),
    revision: 1,
    conversationId: randomUUID(),
  };
}

async function fixture() {
  const c = { deviceId: randomUUID(), token: randomUUID(), connectionId: randomUUID() };
  const s = {
    deviceId: c.deviceId,
    orgId: randomUUID(),
    accountId: randomUUID(),
    machineId: randomUUID(),
    epoch: "3",
    instanceId: randomUUID(),
    placementId: randomUUID(),
    digest: `sha256:${"a".repeat(64)}`,
  };
  const f = {
    type: "register",
    generation: 1,
    incarnation: randomUUID(),
    digest: s.digest,
    placementId: s.placementId,
  } as const;
  const [lease, state, spent] = observationKeys(c);
  await redis.set(lease, c.token, "PX", 120_000);
  expect(await (await lifecycle.reserve(c))?.(() => true)).toBe(true);
  expect(await lifecycle.register(c, s, f)).toBe(true);
  const x = binding(),
    y = binding();
  const picks = [x, y];
  const challenge = await a.issue(c, s, f, picks);
  if (!challenge) throw new Error("Missing challenge");
  const report = (seq: number, ...rows: Report["rows"]): Report => {
    return {
      type: "report",
      generation: f.generation,
      incarnation: f.incarnation,
      challenge,
      seq,
      rows: rows.length ? rows : [{ treeId: x.treeId, state: "running" }],
    };
  };
  const read = async () => (await b.read(s, picks))(picks);
  return { c, s, f, x, y, picks, report, read, lease, state, spent, key: `${state}:receipts` };
}

it("keeps fresh positives across windows, rejects delayed reports, and hints only on changes", async () => {
  const { c, s, f, x, y, picks, report, read, key } = await fixture();
  expect(await b.accept(c, s, report(1), [x])).toEqual({ changed: true });
  const original = await redis.hget(key, `p:${x.treeId}`);
  const challenge = await b.issue(c, s, f, picks);
  if (!challenge) throw new Error("Missing challenge");
  expect(await a.accept(c, s, report(2), [x])).toBeUndefined();
  expect((await read()).get(x.treeId)?.state).toBe("running");
  expect(await redis.hget(key, `p:${x.treeId}`)).toBe(original);
  const renewed = { ...report(1), challenge };
  expect(await a.accept(c, s, renewed, [x])).toEqual({ changed: false });
  const withdrawn = { treeId: x.treeId, state: "withdrawn" } as const;
  const idle = { treeId: y.treeId, state: "idle" } as const;
  expect(await a.accept(c, s, { ...report(3, withdrawn, idle), challenge }, picks)).toEqual({
    changed: true,
  });
  expect(await b.accept(c, s, { ...renewed, seq: 2 }, [x])).toBeUndefined();
  expect(await b.accept(c, s, { ...renewed, seq: 3 }, [x])).toBeUndefined();
  expect([...(await read()).keys()]).toEqual([y.treeId]);
  expect(await b.accept(c, s, { ...renewed, seq: 4 }, [x])).toEqual({ changed: true });
  expect((await read()).size).toBe(2);
});

it("binds all rows to the selected identities and withholds rows absent from PG revalidation", async () => {
  const { c, s, x, y, picks, report, read } = await fixture();
  const running = { treeId: x.treeId, state: "running" } as const;
  const idle = { treeId: y.treeId, state: "idle" } as const;
  const both = report(1, running, idle);
  for (const other of [
    { bindingId: randomUUID() },
    { revision: 2 },
    { conversationId: randomUUID() },
  ]) {
    expect(await b.accept(c, s, both, [x, { ...y, ...other }])).toBeUndefined();
  }
  for (const bad of [running, { ...idle, state: "dead" }, { ...idle, treeId: randomUUID() }]) {
    expect(await b.accept(c, s, report(1, running, bad as typeof running), picks)).toBeUndefined();
  }
  expect((await read()).size).toBe(0);
  expect(await b.accept(c, s, both, [x])).toEqual({ changed: true });
  expect([...(await read()).keys()]).toEqual([x.treeId]);
  const wrong = [{ ...x, revision: 2 }];
  expect((await (await a.read(s, wrong))(picks)).size).toBe(0);
  expect((await (await a.read(s, picks))(wrong)).size).toBe(0);
  expect(await a.accept(c, s, report(2), [])).toEqual({ changed: true });
  expect((await read()).size).toBe(0);
  expect(await b.accept(c, s, both, picks)).toBeUndefined();
});

it("does not accept reports or project state across owner, placement, or incarnation changes", async () => {
  const { c, s, f, x, report, read } = await fixture();
  expect(await b.accept(c, s, report(1), [x])).toBeTruthy();
  for (const other of [
    { accountId: randomUUID() },
    { machineId: randomUUID() },
    { epoch: "4" },
    { placementId: randomUUID() },
  ]) {
    expect(await b.issue(c, { ...s, ...other }, f, [x])).toBeUndefined();
    expect(await a.accept(c, { ...s, ...other }, report(2), [x])).toBeUndefined();
    expect((await (await b.read({ ...s, ...other }, [x]))([x])).size).toBe(0);
  }
  const finish = await a.read(s, [x]);
  expect(
    await lifecycle.retire(c, {
      type: "retire",
      generation: f.generation,
      incarnation: f.incarnation,
    }),
  ).toBe(true);
  const next = { ...f, generation: 2, incarnation: randomUUID() };
  expect(await lifecycle.register(c, s, next)).toBe(true);
  expect(
    await a.accept(c, s, { ...report(2), generation: 2, incarnation: next.incarnation }, [x]),
  ).toBeUndefined();
  expect((await read()).size).toBe(0);
  const challenge = await a.issue(c, s, next, [x]);
  if (!challenge) throw new Error("Missing challenge");
  expect((await read()).size).toBe(0);
  expect(
    await a.accept(
      c,
      s,
      { ...report(1), challenge, generation: 2, incarnation: next.incarnation },
      [x],
    ),
  ).toEqual({ changed: true });
  expect((await finish([x])).size).toBe(0);
  expect((await read()).size).toBe(1);
});

it("rechecks connection and positive state after PG revalidation", async () => {
  for (const loss of ["lease", "state", "spent", "shutdown", "withdrawal", "receipts"]) {
    const { c, s, x, report, read, lease, state, spent, key } = await fixture();
    expect(await a.accept(c, s, report(1), [x])).toBeTruthy();
    const finish = await b.read(s, [x]);
    if (loss === "lease") await redis.set(lease, randomUUID(), "PX", 120_000);
    if (loss === "state") await redis.del(state);
    if (loss === "spent") await redis.del(spent);
    if (loss === "shutdown") await lifecycle.shutdown(c);
    if (loss === "receipts") await redis.del(key);
    if (loss === "withdrawal")
      expect(
        await a.accept(c, s, report(2, { treeId: x.treeId, state: "withdrawn" }), [x]),
      ).toEqual({ changed: true });
    expect((await finish([x])).size).toBe(0);
    expect(await a.accept(c, s, report(2), [x])).toBeUndefined();
    expect((await read()).size).toBe(0);
  }
});

it("never extends the original sample and refuses uncertain or expired evidence", async () => {
  const { c, s, f, x, y, report, key, read } = await fixture();
  const issued = Number(await redis.hget(key, "issued"));
  expect(issued).toBeGreaterThan(0);
  expect(await redis.pttl(key)).toBeLessThanOrEqual(25_000);
  await redis.hset(key, "issued", issued - 20_000);
  expect(await b.accept(c, s, report(1), [x])).toBeTruthy();
  const ms = (await read()).get(x.treeId)?.remainingMs;
  expect(ms).toBeGreaterThan(0);
  expect(ms).toBeLessThan(5000);
  const finish = await b.read(s, [x]);
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
    expect((await finish([x])).size).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
  await redis.hset(key, "issued", issued - 25_000);
  expect(
    await a.accept(c, s, report(2, { treeId: x.treeId, state: "withdrawn" }), [x]),
  ).toBeUndefined();
  await a.issue(c, s, f, [y]);
  expect((await read()).size).toBe(1);
  const field = `p:${x.treeId}`;
  const value = await redis.hget(key, field);
  if (!value) throw new Error("Missing value");
  await redis.hset(key, field, value.replace(/^\d+/, String(issued - 25_000)));
  expect((await read()).size).toBe(0);
});

it("bounds the selection and reports across replicas, even under contention", async () => {
  const { c, s, f, x, report } = await fixture();
  expect(await a.issue(c, s, f, [x, x])).toBeUndefined();
  expect(await a.issue(c, s, f, Array.from({ length: 513 }, binding))).toBeUndefined();
  const results = await Promise.all([
    a.accept(c, s, report(1), [x]),
    b.accept(c, s, report(1), [x]),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  for (let i = 2; i <= 8; i++)
    expect(await b.accept(c, s, report(i), [x])).toEqual({ changed: false });
  expect(await a.accept(c, s, report(9), [x])).toBeUndefined();
});

it("bounds retained positives across repeated full windows and a shorter window", async () => {
  const { c, s, f, x, report } = await fixture();
  const windows = Array.from({ length: 4 }, () => Array.from({ length: 512 }, binding));
  for (const window of windows) {
    const challenge = await a.issue(c, s, f, window);
    if (!challenge) throw new Error("Missing challenge");
    const reversed = window.slice().reverse();
    for (let i = 0; i < 8; i++) {
      const batch = reversed.slice(i * 64, (i + 1) * 64);
      const rows = batch.map(({ treeId }) => ({ treeId, state: "idle" as const }));
      expect(await b.accept(c, s, { ...report(i + 1, ...rows), challenge }, batch)).toEqual({
        changed: true,
      });
    }
  }
  const challenge = await b.issue(c, s, f, [x]);
  if (!challenge) throw new Error("Missing challenge");
  expect(await a.accept(c, s, { ...report(1), challenge }, [x])).toBeUndefined();
  for (const window of windows) {
    expect((await (await a.read(s, window))(window)).size).toBe(512);
  }
});

it("does not retry on transport loss or leak connection credentials", async () => {
  const { c, s, f, x, report, key } = await fixture();
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationReceipts(redis);
  try {
    expect(await own.accept(c, s, report(1), [x])).toEqual({ changed: true });
    expect(duplicate).toHaveBeenCalledWith(
      expect.objectContaining({
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        retryStrategy: null,
        reconnectOnError: null,
        maxRetriesPerRequest: 0,
      }),
    );
    const finish = await own.read(s, [x]);
    own.close();
    expect((await finish([x])).size).toBe(0);
    expect(await own.issue(c, s, f, [x])).toBeUndefined();
    expect(await own.accept(c, s, report(2), [x])).toBeUndefined();
    expect(duplicate).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(await redis.hgetall(key));
    for (const privateId of [c.token, x.conversationId, x.bindingId])
      expect(saved).not.toContain(privateId);
  } finally {
    own.close();
    duplicate.mockRestore();
  }
});

it("rejects a restored active generation even with an intact lease, service and unexpired receipt", async () => {
  const { c, s, f, state, report, x, read } = await fixture();
  expect(await a.accept(c, s, report(1), [x])).toEqual({ changed: true });
  const finish = await b.read(s, [x]);
  await redis.hset(state, "server", "0".repeat(40));
  expect((await finish([x])).size).toBe(0);
  expect((await read()).size).toBe(0);
  expect(await lifecycle.heartbeat(c)).toBe(false);
  expect(await lifecycle.matches(c, s, f)).toBe(false);
  expect(await b.accept(c, s, report(2), [x])).toBeUndefined();
  expect(await b.issue(c, s, f, [x])).toBeUndefined();
  expect(
    await lifecycle.retire(c, {
      type: "retire",
      generation: f.generation,
      incarnation: f.incarnation,
    }),
  ).toBe(false);
  expect(await lifecycle.reserve(c)).toBeUndefined();
  expect(await lifecycle.shutdown(c)).toBe(true);
});

it("shares the early issue budget across replicas and lease changes without charging heartbeats", async () => {
  const { c, s, f, picks, lease } = await fixture();
  const attempts = await Promise.all([
    a.issue(c, s, f, picks, "early"),
    b.issue(c, s, f, picks, "early"),
  ]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(await a.issue(c, s, f, picks)).toBeTruthy();
  const next = { ...c, token: randomUUID(), connectionId: randomUUID() };
  await redis.set(lease, next.token, "PX", 120_000);
  expect(await (await lifecycle.reserve(next))?.(() => true)).toBe(true);
  expect(await lifecycle.register(next, s, f)).toBe(true);
  expect(await b.issue(next, s, f, picks, "early")).toBeUndefined();
  expect(await b.issue(next, s, f, picks)).toBeTruthy();
  const key = `capk:observation-early:${c.deviceId}`;
  const ttl = await redis.pttl(key);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(20_000);
  await redis.pexpire(key, 10_000);
  expect(await a.issue(next, s, f, picks, "early")).toBeUndefined();
  expect(await redis.pttl(key)).toBeLessThanOrEqual(10_000);
  await redis.pexpireat(key, 1);
  expect(await b.issue(next, s, f, picks, "early")).toBeTruthy();
});

function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["retire", "replace"] as const)(
  "fences receipts on %s while PG validation is held",
  async (action) => {
    const { c, s, f, picks, x, lease, read } = await fixture();
    const holder = { ...c, token: randomUUID(), connectionId: randomUUID() };
    await redis.set(lease, holder.token, "PX", 120000);
    const { generation, incarnation } = f;
    const successor = { ...f, generation: 2, incarnation: randomUUID() };
    const previous = { type: "retire" as const, generation, incarnation };
    const challenge = signal<string>();
    const accepted = signal<void>();
    const stalled = signal<void>(),
      resume = signal<void>();
    const retired = signal<void>();
    const check = vi.spyOn(authority, "readObservationService").mockResolvedValue(s);
    const recheck = vi.spyOn(authority, "revalidateObservationService").mockResolvedValue(s);
    const page = vi
      .spyOn(bindings, "selectObservationBindings")
      .mockResolvedValue({ bindings: picks });
    const verify = vi.spyOn(bindings, "revalidateObservationBindings").mockResolvedValue(picks);
    const original = lifecycle.retire.bind(lifecycle);
    const cleanup = vi.spyOn(lifecycle, "retire").mockImplementation(async (...args) => {
      const ok = await original(...args);
      retired.resolve();
      return ok;
    });
    const controller = new ObservationController(
      {
        identity: s,
        connection: holder,
        maxFrameBytes: 1024,
        ready: () => true,
        send: (bytes) => {
          challenge.resolve(decodeLocalObservationKernelFrame(bytes, 1024).challenge);
          return true;
        },
        invalidate: () => {
          if (verify.mock.calls.length) accepted.resolve();
        },
      },
      { db: {} as KernelDb, generations: lifecycle, receipts: a },
    );
    try {
      controller.start();
      controller.offer(encodeLocalObservationMachineFrame(f, 1024));
      const key = await challenge.promise;
      const report = (seq: number) =>
        controller.offer(
          encodeLocalObservationMachineFrame(
            {
              type: "report",
              generation,
              incarnation,
              challenge: key,
              seq,
              rows: [{ treeId: x.treeId, state: "running" }],
            },
            1024,
          ),
        );
      report(1);
      await accepted.promise;
      expect((await read()).get(x.treeId)?.state).toBe("running");
      const finalize = await b.read(s, picks);
      const hold = async () => {
        stalled.resolve();
        await resume.promise;
      };
      if (action === "retire") {
        verify.mockImplementationOnce(async () => {
          await hold();
          return picks;
        });
        report(2);
      } else {
        page.mockImplementationOnce(async () => {
          await hold();
          return { bindings: picks };
        });
        controller.heartbeat();
      }
      await stalled.promise;
      controller.offer(
        encodeLocalObservationMachineFrame(action === "retire" ? previous : successor, 1024),
      );
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(holder, previous);
      await retired.promise;
      expect((await finalize(picks)).size).toBe(0);
      expect((await read()).size).toBe(0);
    } finally {
      controller.close();
      resume.resolve();
      for (const spy of [check, recheck, page, verify, cleanup]) spy.mockRestore();
    }
  },
);
