import { randomBytes, randomUUID } from "node:crypto";
import {
  DialInAnswerTimeoutError,
  type ExtensionContext,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
} from "@capybara-hq/plugin-sdk";
import { startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBus, createBusSubscriber } from "../../src/ctx/bus.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { storedResult } from "../../src/dial-in/envelope.js";
import {
  deviceLeaseKey,
  deviceReqKey,
  deviceResKey,
  deviceResTopic,
  deviceRestartKey,
  deviceTransportKey,
} from "../../src/dial-in/keys.js";
import {
  answerMarginMs,
  DialInFrameTooLargeError,
  DialInRelay,
  HOLDER_POLL_MS,
  LEASE_CHECK_TIMEOUT_MS,
  LIST_TTL_MARGIN_MS,
  RELAY_ANSWER_MARGIN_MS,
} from "../../src/dial-in/relay.js";
import { type DeviceTargetState, DeviceTargets } from "../../src/dial-in/targets.js";
import { ApiError } from "../../src/errors.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import {
  type KernelReq,
  TEST_HOLDER_CONNECTION,
  TEST_HOLDER_TOKEN,
  TestHolder,
} from "../helpers/test-holder.js";

/**
 * The caller side of the device relay (environments spec §13.4): requests go through a Redis list
 * per device, results come back under the request id; the caller waits within its own call
 * for the deadline plus the reconnect grace.
 */

let rd: TestContainer;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
let bus: ExtensionContext["bus"];
let relay: DialInRelay;
let graceSeconds = 5;
/** What the stubbed PG says about each device (absent: active). */
const states = new Map<string, DeviceTargetState>();
/** The connection a holder published, read as the gateway's (no database). */
let published: DeviceTargets;
const targets = {
  state: async (env: string) => states.get(env) ?? "active",
  current: (env: string) => published.current(env),
} as Pick<DeviceTargets, "state" | "current"> as DeviceTargets;
const log = createLogger("error", { write: () => {} });
const keyring = createKeyring(randomBytes(32), []);

const EXEC_RESULT = { exitCode: 0, stdout: "hi\n", stderr: "", truncated: false, timedOut: false };
const LIMITS = {
  cpu: 1,
  memoryMb: 512,
  diskMb: 1024,
  network: { kind: "allowlist" as const, hosts: [] },
};
const execArgs = {
  command: "echo hi",
  timeoutMs: 1000,
  maxOutputBytes: 1000,
  tag: "t1",
  actor: { accountId: "a", conversationId: "c" },
  limits: LIMITS,
};
/** The request bodies the tests send (opaque to the relay). */
const execBody = { op: "exec", args: execArgs };
const statBody = { op: "stat", args: { path: "/w", limits: { mode: "sandbox" } } };
const EXEC_ANSWER = { ok: true, result: EXEC_RESULT };
const signal = () => AbortSignal.timeout(30_000);
const isOffline = (e: unknown) => isDeviceOfflineError(e);
const rejection = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A relay over `r` (the test's connection unless given). */
const relayOver = (r: Redis) =>
  new DialInRelay(
    r,
    bus,
    new LockService(r, log),
    {
      get: () => ({ devices: { dialIn: { reconnectGraceSeconds: graceSeconds } } }),
    } as unknown as KernelConfigService,
    log,
    targets,
    keyring,
  );

/**
 * A relay whose request push is followed, before the push returns, by `onPush` (a holder that
 * answers within the push itself): the caller's ordering around the push decides what it sees.
 */
const relayAnsweringInPush = (onPush: (req: { id: string }) => Promise<void>) => {
  const proxied = new Proxy(redis, {
    get(target, prop) {
      if (prop === "eval") {
        return async (...a: unknown[]) => {
          const out = await (target.eval as (...x: unknown[]) => Promise<unknown>)(...a);
          // the push script has 5 arguments (script, 1, key, frame, ttl); giving up has 6
          if (a.length === 5) {
            const f = JSON.parse(a[3] as string) as { type: string; id: string };
            if (f.type === "req") await onPush(f);
          }
          return out;
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return relayOver(proxied);
};

/** Holds the lease without draining: requests stay queued (a machine that has not taken them). */
const holdLeaseOnly = async (env: string) => {
  await redis.set(deviceLeaseKey(env), TEST_HOLDER_TOKEN, "PX", 60_000);
  await redis.set(
    deviceTransportKey(env, TEST_HOLDER_TOKEN),
    JSON.stringify(TEST_HOLDER_CONNECTION),
    "PX",
    60_000,
  );
};

beforeAll(async () => {
  rd = await startTestRedis();
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  bus = createBus(redis, sub, "kernel");
  published = new DeviceTargets(undefined as never, redis, new LockService(redis, log));
  relay = relayOver(redis);
});
afterAll(async () => {
  await sub?.close();
  redis?.disconnect();
  await rd?.stop();
});
beforeEach(() => {
  graceSeconds = 5;
  states.clear();
});

it("requires a matching expiring restart channel on the current lease, even during cleanup", async () => {
  const id = randomUUID();
  const machineId = randomUUID();
  const bootId = randomUUID();
  const token = randomUUID();
  const ordinary = {
    machineId,
    programRunId: "run:1",
    connectionId: randomUUID(),
    maxFrameBytes: 65536,
    draining: true,
  };
  const lease = deviceLeaseKey(id);
  const transport = deviceTransportKey(id, token);
  const marker = deviceRestartKey(id, token);
  const { draining: _, ...connection } = ordinary;
  const channel = { ...connection, bootId };
  const read = () => published.restart(id, machineId);
  await redis.set(lease, token, "PX", 60000);
  await redis.set(transport, JSON.stringify(ordinary), "PX", 60000);
  expect(await read()).toBeNull();
  for (const raw of ["{", "null", JSON.stringify({ ...channel, bootId: "invalid" })]) {
    await redis.set(marker, raw, "PX", 60000);
    expect(await read()).toBeNull();
  }
  await redis.set(marker, JSON.stringify(channel), "PX", 60000);
  expect(await read()).toEqual(channel);
  expect(await published.deliveryHeld(id)).toBe(true);
  expect(await published.current(id)).toEqual({
    connectionId: ordinary.connectionId,
    maxFrameBytes: ordinary.maxFrameBytes,
    programRunId: ordinary.programRunId,
  });
  expect(await published.restart(id, randomUUID())).toBeNull();
  for (const patch of [
    { machineId: randomUUID() },
    { programRunId: randomUUID() },
    { connectionId: randomUUID() },
    { maxFrameBytes: 32768 },
  ]) {
    await redis.set(transport, JSON.stringify({ ...ordinary, ...patch }), "PX", 60000);
    expect(await read()).toBeNull();
  }
  await redis.set(transport, JSON.stringify(ordinary), "PX", 60000);
  for (const key of [lease, transport, marker]) {
    await redis.persist(key);
    expect(await read()).toBeNull();
    await redis.pexpire(key, 60000);
  }
  await redis.set(lease, randomUUID(), "PX", 60000);
  expect(await read()).toBeNull();
});

const holder = (answer?: (req: KernelReq) => Parameters<TestHolder["respond"]>[1] | undefined) =>
  new TestHolder(redis, bus, randomUUID(), answer);

describe("DialInRelay", () => {
  it("offline when no holder: device.offline at once, nothing queued", async () => {
    const env = randomUUID();
    const t0 = Date.now();
    const e = await rejection(relay.request(env, execBody, { timeoutMs: 5000, signal: signal() }));
    expect(isOffline(e)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await redis.exists(deviceReqKey(env))).toBe(0);
    expect(await relay.online(env)).toBe(false);
  });

  it("exec round-trip returns the ExecResult", async () => {
    const h = holder(() => ({ ok: true, result: EXEC_RESULT }));
    await h.connect();
    expect(await relay.online(h.deviceId)).toBe(true);
    const r = await relay.request(h.deviceId, execBody, {
      timeoutMs: 6000,
      signal: signal(),
    });
    expect(r).toEqual(EXEC_ANSWER);
    const req = h.frames[0] as KernelReq;
    expect(req).toMatchObject({ type: "req", op: "exec", args: execArgs, deadlineMs: 6000 });
    // the result key is consumed
    expect(await redis.exists(deviceResKey(req.id))).toBe(0);
    await h.disconnect();
  });

  it("requires the pinned socket and an exact host retirement receipt", async () => {
    const env = randomUUID();
    await holdLeaseOnly(env);
    const stop = { service: "ext.agent", machineId: randomUUID(), placementId: "one" };
    const body = { op: "service.stopHost", ...stop };
    const opts = { timeoutMs: 5000, expectedConnectionId: TEST_HOLDER_CONNECTION.connectionId };
    expect(
      isDeviceRequestNotSent(await rejection(relay.request(env, body, { timeoutMs: 5000 }))),
    ).toBe(true);
    expect(await relay.notify(env, body)).toBe(false);
    expect(await redis.exists(deviceReqKey(env))).toBe(0);
    const answer = (result: unknown) =>
      relayAnsweringInPush(async ({ id }) => {
        await bus.publish(
          deviceResTopic(id),
          storedResult({ id, body: { ok: true, result } }, TEST_HOLDER_CONNECTION),
        );
      }).request(env, body, opts);
    await expect(answer(stop)).resolves.toEqual({ ok: true, result: stop });
    for (const result of [
      null,
      { ...stop, machineId: randomUUID() },
      { ...stop, placementId: "two" },
    ])
      await expect(answer(result)).rejects.toThrow();
    await redis.del(deviceLeaseKey(env), deviceReqKey(env));
  });

  it("a result stored before the publish could reach anyone is found by the read after pushing", async () => {
    const env = randomUUID();
    await holdLeaseOnly(env);
    const r = relayAnsweringInPush(async (req) => {
      await redis.set(
        deviceResKey(req.id),
        JSON.stringify(storedResult({ id: req.id, body: EXEC_ANSWER }, TEST_HOLDER_CONNECTION)),
        "PX",
        60_000,
      );
    });
    const t0 = Date.now();
    expect(await r.request(env, execBody, { timeoutMs: 20_000, signal: signal() })).toEqual(
      EXEC_ANSWER,
    );
    expect(Date.now() - t0).toBeLessThan(2000);
    await redis.del(deviceLeaseKey(env), deviceReqKey(env));
  });

  it("a result published as soon as the request is queued reaches the caller (it subscribed first)", async () => {
    const env = randomUUID();
    await holdLeaseOnly(env);
    const r = relayAnsweringInPush(async (req) => {
      await bus.publish(
        deviceResTopic(req.id),
        storedResult({ id: req.id, body: EXEC_ANSWER }, TEST_HOLDER_CONNECTION),
      );
    });
    const call = r.request(env, execBody, { timeoutMs: 20_000, signal: signal() });
    const late = sleep(2000).then(() => "too late");
    expect(await Promise.race([call, late])).toEqual(EXEC_ANSWER);
    await redis.del(deviceLeaseKey(env), deviceReqKey(env));
  });

  it("result produced during a disconnect is delivered after reconnect", async () => {
    graceSeconds = 5;
    const h = holder();
    await h.connect();
    const call = relay.request(h.deviceId, execBody, {
      timeoutMs: 1000,
      signal: signal(),
    });
    const req = await h.next();
    await h.disconnect();
    await sleep(2000);
    await h.connect();
    await h.respond(req.id, { ok: true, result: EXEC_RESULT });
    expect(await call).toEqual(EXEC_ANSWER);
    await h.disconnect();
  });

  it("a stored result whose publish was lost is still found before giving up", async () => {
    graceSeconds = 1;
    const h = holder();
    await h.connect();
    const call = relay.request(h.deviceId, execBody, {
      timeoutMs: 500,
      signal: signal(),
    });
    const req = await h.next();
    await h.respond(req.id, { ok: true, result: EXEC_RESULT }, { publish: false });
    expect(await call).toEqual(EXEC_ANSWER);
    await h.disconnect();
  });

  it("a connected machine that took a request and never answers: given up at the deadline plus the answer margin, a cancel queued", async () => {
    graceSeconds = 1;
    const h = holder();
    await h.connect();
    const t0 = Date.now();
    const call = rejection(
      relay.request(h.deviceId, execBody, { timeoutMs: 500, signal: signal() }),
    );
    const req = await h.next();
    // the lease stays (a holder that took the request and never answers)
    await h.disconnect();
    await holdLeaseOnly(h.deviceId);
    const e = await call;
    // still connected: not offline, the answer is overdue
    expect(e).toBeInstanceOf(DialInAnswerTimeoutError);
    expect(isOffline(e)).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    // the cancel waits on the list for the next connect, under a TTL
    const listKey = deviceReqKey(h.deviceId);
    const queued = await redis.lrange(listKey, 0, -1);
    expect(queued.map((x) => JSON.parse(x))).toEqual([{ type: "cancel", id: req.id }]);
    expect(await redis.pttl(listKey)).toBeGreaterThan(0);
    await h.connect();
    expect(await h.next((f) => f.type === "cancel")).toEqual({ type: "cancel", id: req.id });
    await h.disconnect();
  });

  it("the reconnect grace is not added while the machine stays connected", async () => {
    // a long grace: only the answer margin (the test seam) follows the deadline
    graceSeconds = 60;
    const r = relayOver(redis);
    r.answerMarginOverrideMs = 300;
    const env = randomUUID();
    await holdLeaseOnly(env);
    const t0 = Date.now();
    const e = await rejection(r.request(env, execBody, { timeoutMs: 500, signal: signal() }));
    // never taken by the connected machine: not sent, nothing ran
    expect(isDeviceRequestNotSent(e)).toBe(true);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(800);
    expect(took).toBeLessThan(800 + 3000);
    await redis.del(deviceReqKey(env), deviceLeaseKey(env));
  });

  it("the answer margin is at least the device lease TTL, at most the grace", () => {
    expect(answerMarginMs(120_000)).toBe(RELAY_ANSWER_MARGIN_MS);
    expect(answerMarginMs(120_000, 30_000)).toBe(30_000);
    expect(answerMarginMs(1000, 30_000)).toBe(1000);
  });

  it("a lease that outlives the socket: a result held for the reconnect still arrives after the deadline", async () => {
    graceSeconds = 60;
    const r = relayOver(redis);
    r.answerMarginOverrideMs = 3000;
    const h = holder();
    await h.connect();
    const t0 = Date.now();
    const call = r.request(h.deviceId, execBody, { timeoutMs: 500, signal: signal() });
    const req = await h.next();
    // the socket dies, the lease stays (a crashed holder or a half-open socket)
    await h.disconnect();
    await holdLeaseOnly(h.deviceId);
    await sleep(Math.max(0, 1500 - (Date.now() - t0)));
    // the machine comes back past the deadline, within the margin, with its held result
    await h.connect();
    await h.respond(req.id, { ok: true, result: EXEC_RESULT });
    expect(await call).toEqual(EXEC_ANSWER);
    await h.disconnect();
  });

  it("a machine lost before the deadline and back after it: the wait goes on a margin past the reconnect", async () => {
    graceSeconds = 3;
    const r = relayOver(redis);
    r.answerMarginOverrideMs = 1500;
    const h = holder();
    await h.connect();
    const t0 = Date.now();
    const at = (ms: number) => sleep(Math.max(0, ms - (Date.now() - t0)));
    const call = r.request(h.deviceId, execBody, { timeoutMs: 500, signal: signal() });
    const req = await h.next();
    await h.disconnect();
    // the first poll (~2 s, the connected bound) sees it lost: the wait is capped at ~3.5 s
    await at(2600);
    await h.connect();
    // the poll at ~3.5 s sees it back: the wait goes on to ~5 s; answered in between
    await at(4200);
    await h.respond(req.id, { ok: true, result: EXEC_RESULT });
    expect(await call).toEqual(EXEC_ANSWER);
    await h.disconnect();
  });

  it("a request given up on before the machine took it is removed: nothing reaches the machine", async () => {
    graceSeconds = 1;
    const env = randomUUID();
    await holdLeaseOnly(env);
    const e = await rejection(relay.request(env, execBody, { timeoutMs: 500, signal: signal() }));
    // connected all along and never taken: removed from the list, provably not sent
    expect(isDeviceRequestNotSent(e)).toBe(true);
    const ac = new AbortController();
    const aborted = rejection(relay.request(env, statBody, { timeoutMs: 5000, signal: ac.signal }));
    await sleep(100);
    ac.abort(new Error("stop"));
    expect(((await aborted) as Error).message).toBe("stop");
    expect(await redis.exists(deviceReqKey(env))).toBe(0);
    const h = new TestHolder(redis, bus, env);
    await h.connect();
    await sleep(200);
    expect(h.frames).toEqual([]);
    await h.disconnect();
  });

  it("a holder lost mid-call ends the wait one grace after the loss, not at the deadline", async () => {
    graceSeconds = 1;
    const h = holder();
    await h.connect();
    const t0 = Date.now();
    const call = rejection(
      relay.request(h.deviceId, execBody, { timeoutMs: 30_000, signal: signal() }),
    );
    const req = await h.next();
    await h.disconnect();
    const e = await call;
    expect(isOffline(e)).toBe(true);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1000);
    expect(took).toBeLessThan(HOLDER_POLL_MS + 1000 + 2000);
    const queued = await redis.lrange(deviceReqKey(h.deviceId), 0, -1);
    expect(queued.map((x) => JSON.parse(x))).toEqual([{ type: "cancel", id: req.id }]);
    await redis.del(deviceReqKey(h.deviceId));
  });

  it.each([
    ["revoked", "device.forbidden"],
    ["deleted", "device.not_found"],
  ] as const)(
    "a machine %s while a call waits fails it at the next lease check with %s (ruling R27)",
    async (state, code) => {
      graceSeconds = 60;
      const h = holder();
      await h.connect();
      const t0 = Date.now();
      const call = rejection(
        relay.request(h.deviceId, execBody, { timeoutMs: 30_000, signal: signal() }),
      );
      await h.next();
      states.set(h.deviceId, state);
      await h.disconnect();
      const e = await call;
      expect(e instanceof ApiError && e.code === code).toBe(true);
      // within one poll, far from the 90 s the deadline plus the grace would take
      expect(Date.now() - t0).toBeLessThan(HOLDER_POLL_MS + 2000);
      // a new call is refused the same way at once, not as offline
      const again = await rejection(
        relay.request(h.deviceId, execBody, { timeoutMs: 1000, signal: signal() }),
      );
      expect(again instanceof ApiError && again.code === code).toBe(true);
      await redis.del(deviceReqKey(h.deviceId));
    },
    15_000,
  );

  it("a reconnect within the grace restores the full wait: a long command still delivers", async () => {
    graceSeconds = 3;
    const h = holder();
    await h.connect();
    const t0 = Date.now();
    const call = relay.request(h.deviceId, execBody, {
      timeoutMs: 15_000,
      signal: signal(),
    });
    const req = await h.next();
    const at = (ms: number) => sleep(Math.max(0, ms - (Date.now() - t0)));
    // the lease is gone across the first lease check (~5 s), which caps the wait at ~8 s, and back
    // well before the capped time; each step leaves 1.5 s or more of slack
    await at(HOLDER_POLL_MS - 1500);
    await h.disconnect();
    await at(HOLDER_POLL_MS + 1500);
    await h.connect();
    // answered well after the capped give-up time, well before the full one (~18 s)
    await at(HOLDER_POLL_MS + 3000 + 2500);
    await h.respond(req.id, { ok: true, result: EXEC_RESULT });
    expect(await call).toEqual(EXEC_ANSWER);
    await h.disconnect();
  });

  it("a stalled lease check does not hold the give-up back", async () => {
    graceSeconds = 1;
    const env = randomUUID();
    await holdLeaseOnly(env);
    let stall = false;
    const stalling = new DialInRelay(
      redis,
      bus,
      {
        holderOf: (key: string) => (stall ? new Promise<string | null>(() => {}) : redis.get(key)),
      } as unknown as LockService,
      {
        get: () => ({ devices: { dialIn: { reconnectGraceSeconds: graceSeconds } } }),
      } as unknown as KernelConfigService,
      log,
      targets,
      keyring,
    );
    const t0 = Date.now();
    const call = rejection(stalling.request(env, execBody, { timeoutMs: 500, signal: signal() }));
    await sleep(100);
    stall = true;
    // never seen disconnected and never taken: given up at the deadline plus the margin, not sent
    expect(isDeviceRequestNotSent(await call)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1500 + LEASE_CHECK_TIMEOUT_MS + 1000);
    await redis.del(deviceLeaseKey(env), deviceReqKey(env));
  });

  it("abort of a taken request queues a cancel and rejects with the abort reason", async () => {
    const h = holder();
    await h.connect();
    const ac = new AbortController();
    const call = rejection(
      relay.request(h.deviceId, execBody, { timeoutMs: 5000, signal: ac.signal }),
    );
    const req = await h.next();
    const reason = new Error("stopped");
    ac.abort(reason);
    expect(await call).toBe(reason);
    expect(await h.next((f) => f.type === "cancel")).toEqual({ type: "cancel", id: req.id });
    await h.disconnect();
  });

  it("an already aborted signal rejects without queueing", async () => {
    const h = holder();
    await h.connect();
    const ac = new AbortController();
    ac.abort(new Error("early"));
    const e = await rejection(
      relay.request(h.deviceId, statBody, { timeoutMs: 5000, signal: ac.signal }),
    );
    expect((e as Error).message).toBe("early");
    expect(await redis.exists(deviceReqKey(h.deviceId))).toBe(0);
    expect(h.frames).toEqual([]);
    await h.disconnect();
  });

  it("a request fenced to a replaced connection is refused as not sent before anything is queued", async () => {
    const h = holder();
    await h.connect();
    const e = await rejection(
      relay.request(h.deviceId, execBody, {
        timeoutMs: 1000,
        signal: signal(),
        connection: { connectionId: "an-old-connection", maxFrameBytes: 69632 },
      }),
    );
    expect(isDeviceRequestNotSent(e)).toBe(true);
    expect(h.frames).toEqual([]);
    await h.disconnect();
  });

  it("a request larger than the connection's capacity is refused before it is queued", async () => {
    const h = holder();
    await h.connect();
    const e = await rejection(
      relay.request(h.deviceId, { blob: "x".repeat(70_000) }, { timeoutMs: 1000 }),
    );
    expect(e).toBeInstanceOf(DialInFrameTooLargeError);
    expect(await redis.exists(deviceReqKey(h.deviceId))).toBe(0);
    await h.disconnect();
  });

  it("the gateway's not-sent refusal rejects with DeviceRequestNotSentError", async () => {
    const h = holder();
    await h.connect();
    const call = rejection(relay.request(h.deviceId, execBody, { timeoutMs: 5000 }));
    const req = await h.next();
    const refused = storedResult({ id: req.id }, TEST_HOLDER_CONNECTION, "connection changed");
    await redis.set(deviceResKey(req.id), JSON.stringify(refused), "PX", 60_000);
    await bus.publish(deviceResTopic(req.id), refused);
    const e = await call;
    expect(isDeviceRequestNotSent(e)).toBe(true);
    expect((e as Error).message).toBe("connection changed");
    await h.disconnect();
  });

  it("a malformed stored result: the key is deleted, the request cancelled, an error thrown", async () => {
    const h = holder();
    await h.connect();
    const call = rejection(
      relay.request(h.deviceId, execBody, { timeoutMs: 5000, signal: signal() }),
    );
    const req = await h.next();
    await redis.set(deviceResKey(req.id), '{"type":"res","ok":"maybe"}', "PX", 60_000);
    await bus.publish(deviceResTopic(req.id), { type: "res", id: req.id, ok: "maybe" });
    const e = await call;
    expect((e as Error).message).toMatch(/invalid result/);
    expect(await redis.exists(deviceResKey(req.id))).toBe(0);
    expect(await h.next((f) => f.type === "cancel")).toEqual({ type: "cancel", id: req.id });
    await h.disconnect();
  });

  it("stop is queued only while a replica holds the connection, fenced to its machine", async () => {
    const env = randomUUID();
    await relay.stop(env, "drain");
    expect(await redis.exists(deviceReqKey(env))).toBe(0);
    await holdLeaseOnly(env);
    await relay.stop(env, "stop", { machineId: "m-1" });
    expect((await redis.lrange(deviceReqKey(env), 0, -1)).map((x) => JSON.parse(x))).toEqual([
      { type: "stop", reason: "stop", machineId: "m-1" },
    ]);
    expect(await redis.pttl(deviceReqKey(env))).toBeGreaterThan(0);
    await redis.del(deviceLeaseKey(env), deviceReqKey(env));
  });

  it("a failing cancel push does not replace the outcome", async () => {
    const h = holder();
    await h.connect();
    let failGiveUp = true;
    const proxied = new Proxy(redis, {
      get(target, prop) {
        if (prop === "eval") {
          return async (...a: unknown[]) => {
            if (a.length === 6 && failGiveUp) throw new Error("redis down");
            return (target.eval as (...x: unknown[]) => Promise<unknown>)(...a);
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const r = relayOver(proxied);
    const ac = new AbortController();
    const call = rejection(r.request(h.deviceId, execBody, { timeoutMs: 5000, signal: ac.signal }));
    await h.next();
    const reason = new Error("aborted by the run");
    ac.abort(reason);
    expect(await call).toBe(reason);
    failGiveUp = false;
    await h.disconnect();
  });

  it("the request list always has a TTL; a short request never shortens it", async () => {
    graceSeconds = 5;
    const env = randomUUID();
    await holdLeaseOnly(env);
    const ac = new AbortController();
    const long = rejection(relay.request(env, execBody, { timeoutMs: 20_000, signal: ac.signal }));
    await sleep(200);
    const listKey = deviceReqKey(env);
    const first = await redis.pttl(listKey);
    expect(first).toBeGreaterThan(20_000 + 5000);
    expect(first).toBeLessThanOrEqual(20_000 + 5000 + LIST_TTL_MARGIN_MS);
    const short = rejection(relay.request(env, statBody, { timeoutMs: 100, signal: ac.signal }));
    await sleep(200);
    expect(await redis.llen(listKey)).toBe(2);
    expect(await redis.pttl(listKey)).toBeGreaterThan(20_000 + 5000);
    ac.abort(new Error("done"));
    await Promise.all([long, short]);
    // neither request was taken: both were removed, no cancel queued
    expect(await redis.exists(listKey)).toBe(0);
    await redis.del(deviceLeaseKey(env));
  });
});

it("an ordinary caller cannot select the isolated queue or its wire id through body fields", async () => {
  const env = randomUUID();
  await holdLeaseOnly(env);
  const id = randomUUID();
  const body = {
    type: "isolated.req.v1",
    pin: { connectionId: randomUUID() },
    id,
    request: { deadlineMs: 1000, body: statBody },
  };
  const r = relayAnsweringInPush(async (req) => {
    await redis.set(
      deviceResKey(req.id),
      JSON.stringify(storedResult({ id: req.id, body: EXEC_ANSWER }, TEST_HOLDER_CONNECTION)),
      "PX",
      60000,
    );
  });
  expect(await r.request(env, body, { timeoutMs: 20000, signal: signal() })).toEqual(EXEC_ANSWER);
  const items = await redis.lrange(deviceReqKey(env), 0, -1);
  expect(items).toHaveLength(1);
  const queued = JSON.parse(items[0] ?? "null");
  expect(queued).toMatchObject({ type: "req", body });
  expect(queued.id).not.toBe(id);
  expect(queued).not.toHaveProperty("pin");
  await redis.del(deviceLeaseKey(env), deviceReqKey(env));
});

it("marks offline only before enqueue and keeps both offline errors public", async () => {
  graceSeconds = 1;
  const h = holder();
  const request = () =>
    rejection(relay.request(h.deviceId, execBody, { timeoutMs: 30000, signal: signal() }));
  const before = await request();
  await h.connect();
  const waiting = request();
  await h.next();
  await h.disconnect();
  const after = await waiting;
  expect(isOffline(before)).toBe(true);
  expect(isOffline(after)).toBe(true);
  expect((before as Error).message).toBe((after as Error).message);
  expect(after).not.toHaveProperty("beforeEnqueue");
  expect(before).toHaveProperty("beforeEnqueue", true);
});

it("does not certify a denial replayed through a replacement connection", async () => {
  const h = holder();
  await h.connect();
  try {
    const pending = relay.request(
      h.deviceId,
      { op: "service.request", admission: { action: { kind: "answer" } } },
      { timeoutMs: 5000, signal: signal() },
    );
    const req = await h.next();
    const body = {
      ok: false,
      error: { kind: "denied", message: "The answer was cancelled before dispatch." },
    };
    const frame = storedResult(
      { id: req.id, body },
      { ...TEST_HOLDER_CONNECTION, connectionId: randomUUID() },
    );
    await bus.publish(deviceResTopic(req.id), frame);
    await expect(pending).resolves.toEqual(body);
  } finally {
    await h.disconnect();
  }
});
