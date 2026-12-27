import { randomUUID } from "node:crypto";
import { startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import {
  ObservationGenerations,
  observationKeys,
} from "../../src/dial-in/observation-generation.js";

let container: TestContainer;
let redis: Redis;
let a: ObservationGenerations;
let b: ObservationGenerations;

beforeAll(async () => {
  container = await startTestRedis();
  redis = new Redis(container.url);
  a = new ObservationGenerations(redis);
  b = new ObservationGenerations(redis);
});
afterAll(async () => {
  a?.close();
  b?.close();
  redis?.disconnect();
  await container?.stop();
});

async function fixture(deviceId: string = randomUUID()) {
  const c = { deviceId, token: randomUUID(), connectionId: randomUUID() };
  const s = {
    deviceId,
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
    placementId: s.placementId,
    digest: s.digest,
    generation: 1,
    incarnation: randomUUID(),
  } as const;
  await redis.set(deviceLeaseKey(deviceId), c.token, "PX", 120_000);
  return { c, s, f };
}
const ready = () => true;

it("reserves once, activates only while ready and never renews pending or closed state", async () => {
  const { c, s, f } = await fixture();
  const activate = await a.reserve(c);
  expect(activate).toBeDefined();
  expect(await b.reserve(c)).toBeUndefined();
  expect(await b.heartbeat(c)).toBe(false);
  expect(await b.register(c, s, f)).toBe(false);
  expect(await activate?.(ready)).toBe(true);
  expect(await activate?.(ready)).toBe(false);
  expect(await b.heartbeat(c)).toBe(true);
  expect(await b.register(c, s, f)).toBe(true);
  expect(await a.matches(c, s, f)).toBe(true);
  const wrong = { ...c, connectionId: randomUUID() };
  expect(await b.shutdown(wrong)).toBe(false);
  expect(await b.matches(wrong, s, f)).toBe(false);
  expect(await a.shutdown(c)).toBe(true);
  expect(await redis.get(deviceLeaseKey(c.deviceId))).toBe(c.token);
  expect(await b.matches(c, s, f)).toBe(false);
  expect(await b.heartbeat(c)).toBe(false);
  expect(await b.reserve(c)).toBeUndefined();
  const [, state, spent] = observationKeys(c);
  for (const key of [state, spent]) {
    expect(key).not.toContain(c.token);
    expect(await redis.pttl(key)).toBeGreaterThan(await redis.pttl(deviceLeaseKey(c.deviceId)));
  }
});

it("fences shutdown before a reserve or activation, and consumes a cancelled attempt", async () => {
  const { c } = await fixture();
  expect(await a.shutdown(c)).toBe(true);
  expect(await b.reserve(c)).toBeUndefined();
  const { c: pending } = await fixture();
  const activate = await a.reserve(pending);
  expect(await b.shutdown(pending)).toBe(true);
  expect(await activate?.(ready)).toBe(false);
  const { c: cancelled } = await fixture();
  const stopped = await b.reserve(cancelled);
  expect(await stopped?.(() => false)).toBe(false);
  expect(await stopped?.(ready)).toBe(false);
  expect(await b.heartbeat(cancelled)).toBe(false);
});

it("denies activation and reads when the lease is gone or an immediate successor holds it", async () => {
  const { c, s, f } = await fixture();
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  expect(await b.register(c, s, f)).toBe(true);
  const next = await fixture(c.deviceId);
  expect(await (await b.reserve(next.c))?.(ready)).toBe(true);
  expect(await b.register(next.c, s, f)).toBe(true);
  expect(await a.matches(c, s, f)).toBe(false);
  expect(await a.shutdown(c)).toBe(false);
  expect(await a.heartbeat(c)).toBe(false);
  expect(await a.matches(next.c, s, f)).toBe(true);
  await redis.del(deviceLeaseKey(c.deviceId));
  expect(await a.matches(next.c, s, f)).toBe(false);
  const { c: p } = await fixture();
  const activate = await a.reserve(p);
  await redis.del(deviceLeaseKey(p.deviceId));
  expect(await activate?.(ready)).toBe(false);
});

it("requires the server-authorized placement and full identity on every read", async () => {
  const { c, s, f } = await fixture();
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  for (const patch of [
    { placementId: randomUUID() },
    { digest: `sha256:${"b".repeat(64)}` },
    { generation: 0 },
    { generation: -1 },
    { generation: 1.5 },
    { generation: 0x100000000 },
    { incarnation: "bad" },
  ]) {
    expect(await a.register(c, s, { ...f, ...patch })).toBe(false);
  }
  expect(await a.register(c, { ...s, deviceId: randomUUID() }, f)).toBe(false);
  expect(await b.register(c, s, f)).toBe(true);
  for (const key of Object.keys(s))
    expect(await a.matches(c, { ...s, [key]: randomUUID() }, f)).toBe(false);
  expect(await a.matches(c, s, f)).toBe(true);
});

it("requires retirement before replacement and refuses stale callbacks, reuse and wraparound", async () => {
  const { c, s, f } = await fixture();
  const retire = { type: "retire", generation: 1, incarnation: f.incarnation } as const;
  const second = { ...f, generation: 2, incarnation: randomUUID() };
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  expect(await b.register(c, s, f)).toBe(true);
  expect(await a.register(c, s, second)).toBe(false);
  expect(await a.retire(c, { ...retire, incarnation: second.incarnation })).toBe(false);
  expect(await b.matches(c, s, f)).toBe(true);
  expect(await a.retire(c, retire)).toBe(true);
  expect(await b.matches(c, s, f)).toBe(false);
  expect(await b.register(c, s, { ...second, generation: 1 })).toBe(false);
  expect(await b.register(c, s, second)).toBe(true);
  expect(await a.retire(c, retire)).toBe(false);
  expect(await a.matches(c, s, second)).toBe(true);
  expect(await b.retire(c, { ...retire, generation: 2, incarnation: second.incarnation })).toBe(
    true,
  );
  expect(await a.register(c, s, { ...f, generation: 3 })).toBe(false);
  const last = { ...f, generation: 0xffffffff, incarnation: randomUUID() };
  expect(await a.register(c, s, last)).toBe(true);
  expect(
    await b.retire(c, { ...retire, generation: last.generation, incarnation: last.incarnation }),
  ).toBe(true);
  expect(await a.register(c, s, { ...f, incarnation: randomUUID() })).toBe(false);
});

it("refuses key loss before and after activation, including a replay of both commands", async () => {
  const { c, s, f } = await fixture();
  const pending = await a.reserve(c);
  await redis.del(observationKeys(c)[1]);
  expect(await pending?.(ready)).toBe(false);
  expect(await a.reserve(c)).toBeUndefined();
  const next = await fixture();
  expect(await (await a.reserve(next.c))?.(ready)).toBe(true);
  expect(await a.register(next.c, s, f)).toBe(false);
  await redis.del(observationKeys(next.c)[1]);
  expect(await b.reserve(next.c)).toBeUndefined();
  expect(await b.heartbeat(next.c)).toBe(false);
  expect(await b.register(next.c, next.s, next.f)).toBe(false);
});

it("uses an isolated no-replay connection and refuses uncertain server time", async () => {
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationGenerations(redis);
  try {
    const { c } = await fixture();
    expect(await own.reserve(c)).toBeDefined();
    const client = duplicate.mock.results[0]?.value as Redis;
    expect(client.options).toMatchObject({
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
    });
    const [sec, micro] = await client.time();
    const clock = vi.spyOn(client, "time");
    for (const offset of [-5, 5]) {
      clock.mockResolvedValueOnce([Number(sec) + offset, Number(micro)]);
      const target = await fixture();
      expect(await own.reserve(target.c)).toBeUndefined();
    }
    own.close();
    expect(await own.reserve((await fixture()).c)).toBeUndefined();
    expect(await redis.ping()).toBe("PONG");
  } finally {
    duplicate.mockRestore();
    own.close();
  }
});

it("bounds remembered launches without blocking retirement or other devices", async () => {
  const { c, s, f } = await fixture();
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  for (let generation = 1; generation <= 256; generation++) {
    const incarnation = randomUUID();
    expect(await a.register(c, s, { ...f, generation, incarnation })).toBe(true);
    if (generation === 256) {
      const last = { generation, incarnation };
      expect(await b.matches(c, s, last)).toBe(true);
      const replacement = { generation: 257, incarnation: randomUUID() };
      expect(await a.retire(c, { type: "retire", ...replacement })).toBe(false);
      expect(await b.matches(c, s, last)).toBe(false);
      expect(await a.register(c, s, { ...f, ...replacement })).toBe(false);
    }
    expect(await b.retire(c, { type: "retire", generation, incarnation })).toBe(true);
  }
  const [, key] = observationKeys(c);
  const fields = await redis.hlen(key);
  expect(await a.register(c, s, { ...f, generation: 257 })).toBe(false);
  expect(await b.retire(c, { type: "retire", generation: 258, incarnation: randomUUID() })).toBe(
    false,
  );
  expect(await redis.hlen(key)).toBe(fields);
  const next = await fixture();
  expect(await (await b.reserve(next.c))?.(ready)).toBe(true);
  expect(await b.register(next.c, next.s, next.f)).toBe(true);
  expect(await a.shutdown(c)).toBe(true);
  expect(await a.matches(next.c, next.s, next.f)).toBe(true);
});

it("honors a retirement delivered before the registration authority check finishes", async () => {
  const { c, s, f } = await fixture();
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  expect(
    await b.retire(c, { type: "retire", generation: f.generation, incarnation: f.incarnation }),
  ).toBe(true);
  expect(await a.register(c, s, f)).toBe(false);
  expect(await a.register(c, s, { ...f, generation: 2 })).toBe(false);
  expect(await a.register(c, s, { ...f, generation: 2, incarnation: randomUUID() })).toBe(true);
});

it("rejects duplicate reservation commands and a delayed activation with an expired or future sample", async () => {
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationGenerations(redis);
  try {
    await own.reserve((await fixture()).c);
    const client = duplicate.mock.results[0]?.value as Redis;
    const calls = vi.spyOn(client, "eval");
    const { c } = await fixture();
    expect(await (await own.reserve(c))?.(ready)).toBe(true);
    const [reserve, activate] = calls.mock.calls;
    expect(reserve).toBeDefined();
    expect(activate).toBeDefined();
    if (!reserve || !activate) throw Error("Expected the reservation and activation");
    const [, state, spent] = observationKeys(c);
    expect(await b.shutdown(c)).toBe(true);
    expect(await redis.eval(...reserve)).toBe(0);
    expect(await redis.eval(...activate)).toBe(0);
    await redis.del(state);
    expect(await redis.eval(...reserve)).toBe(0);
    expect(await redis.eval(...activate)).toBe(0);
    expect(await b.heartbeat(c)).toBe(false);
    for (const delta of [-5000, 5000]) {
      const original = Number(activate.at(-1));
      const altered = original + delta;
      await redis.hset(
        state,
        "connection",
        c.connectionId,
        "phase",
        "pending",
        "server",
        String(activate.at(-2)),
        "sample",
        altered,
      );
      await redis.pexpire(state, 5000);
      const changed = [...activate] as typeof activate;
      changed[changed.length - 1] = altered;
      expect(await redis.eval(...changed)).toBe(0);
      expect(await b.heartbeat(c)).toBe(false);
    }
    expect(await redis.exists(spent)).toBe(1);
  } finally {
    own.close();
    duplicate.mockRestore();
  }
});

it("cannot repair a missing spent receipt, even with the original lease still active", async () => {
  const { c, s, f } = await fixture();
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  expect(await b.register(c, s, f)).toBe(true);
  await redis.del(observationKeys(c)[2]);
  expect(await a.matches(c, s, f)).toBe(false);
  expect(await a.heartbeat(c)).toBe(false);
  expect(await a.reserve(c)).toBeUndefined();
  expect(await a.shutdown(c)).toBe(true);
  expect(await b.reserve(c)).toBeUndefined();
});

it("refuses a suspended local clock during the TIME request", async () => {
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationGenerations(redis);
  try {
    await own.reserve((await fixture()).c);
    const client = duplicate.mock.results[0]?.value as Redis;
    const time = await client.time();
    const now = Date.now();
    vi.spyOn(client, "time").mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 2000);
      return time;
    });
    const { c } = await fixture();
    expect(await own.reserve(c)).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    own.close();
  }
});

it("fences a newer retirement even before the current service has retired", async () => {
  const { c, s, f } = await fixture();
  const newer = { ...f, generation: 2, incarnation: randomUUID() };
  expect(await (await a.reserve(c))?.(ready)).toBe(true);
  expect(await b.register(c, s, f)).toBe(true);
  expect(await b.retire(c, { type: "retire", generation: 2, incarnation: newer.incarnation })).toBe(
    true,
  );
  expect(await a.matches(c, s, f)).toBe(false);
  expect(await b.heartbeat(c)).toBe(true);
  expect(await b.matches(c, s, f)).toBe(false);
  expect(await b.retire(c, { type: "retire", generation: 1, incarnation: f.incarnation })).toBe(
    true,
  );
  expect(await b.register(c, s, newer)).toBe(false);
  expect(await b.register(c, s, { ...newer, generation: 3 })).toBe(false);
  const next = { ...newer, generation: 3, incarnation: randomUUID() };
  expect(await a.register(c, s, next)).toBe(true);
  expect(await b.matches(c, s, next)).toBe(true);
});

it("never moves a pending activation to a new transport after a disconnect", async () => {
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationGenerations(redis);
  try {
    const { c } = await fixture();
    const activate = await own.reserve(c);
    const client = duplicate.mock.results[0]?.value as Redis;
    const disconnected = new Promise<void>((resolve) => client.once("end", resolve));
    client.disconnect();
    await disconnected;
    expect(await activate?.(ready)).toBe(false);
    expect(await activate?.(ready)).toBe(false);
    expect(duplicate).toHaveBeenCalledTimes(1);
    expect(await b.heartbeat(c)).toBe(false);
    expect(await b.shutdown(c)).toBe(true);
    const next = await fixture(c.deviceId);
    expect(await (await own.reserve(next.c))?.(ready)).toBe(true);
    expect(duplicate).toHaveBeenCalledTimes(2);
  } finally {
    duplicate.mockRestore();
    own.close();
  }
});

it("requires a known and unchanged server identity from reservation through service mutations", async () => {
  const duplicate = vi.spyOn(redis, "duplicate");
  const own = new ObservationGenerations(redis);
  try {
    const { c, s, f } = await fixture();
    const activate = await own.reserve(c);
    if (!activate) throw new Error("Missing reservation");
    const [, state] = observationKeys(c);
    const other = "0".repeat(40);
    await redis.hset(state, "server", other);
    expect(await activate(ready)).toBe(false);
    const client = duplicate.mock.results[0]?.value as Redis;
    const info = vi.spyOn(client, "info");
    for (const unavailable of ["", "run_id:bad\r\n", `run_id:${other}\r\n`]) {
      info.mockResolvedValueOnce(unavailable);
      expect(await own.reserve((await fixture()).c)).toBeUndefined();
    }
    const next = await fixture();
    expect(await (await own.reserve(next.c))?.(ready)).toBe(true);
    await redis.hdel(observationKeys(next.c)[1], "server");
    expect(await b.heartbeat(next.c)).toBe(false);
    expect(await b.register(next.c, next.s, next.f)).toBe(false);
    expect(await a.matches(c, s, f)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    own.close();
  }
});
