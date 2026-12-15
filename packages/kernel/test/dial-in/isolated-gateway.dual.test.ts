import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { parseDialInKernelFrame, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_BACKOFF, OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_FAST_PATH_SETTLED } from "../../src/infra/outbox/outbox.module.js";
import { OutboxRelay } from "../../src/infra/outbox/outbox.relay.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { DeviceProviders, LOCAL_DEVICE_PROVIDER } from "../../src/sandbox/providers.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { helloEnvelope } from "../helpers/dial-in-machine.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  gate,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const provider = LOCAL_DEVICE_PROVIDER;
const queue = MAINTENANCE_QUEUE_NAME;
const passes: Promise<void>[][] = [[], []];
let retention = false;
let pg: TestContainer, redis: TestContainer;
let raw: ReturnType<typeof createDb>, db: KernelSchemaDb;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let a: TestKernel, b: TestKernel;
let orgId: string, ownerId: string;
const sockets = new Set<WebSocket>();
const jobs = (k: TestKernel) => k.app.get<Queue>(getQueueToken(queue));
async function noConsumers() {
  for (const k of [a, b]) {
    expect(() => k.app.get(OutboxRelay)).toThrow();
    expect(() => k.app.get(MaintenanceProcessor)).toThrow();
    expect(await jobs(k).getWorkers()).toHaveLength(0);
  }
}
async function flush() {
  for (;;) {
    const pending = passes.flatMap((list) => list.splice(0));
    if (!pending.length) return;
    await Promise.all(pending);
  }
}
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 3);
  db = legacyDbFor(raw);
  bootstrap = await bootstrapFixture([
    {
      bytes: await fakeDialInPkg({ name: provider, protocol: DEVICE_DIAL_IN_PROTOCOL }),
      required: false,
    },
  ]);
  const start = (index: number) =>
    startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api", "gateway"] }), {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
      overrides: [
        {
          provide: OUTBOX_FAST_PATH_SETTLED,
          useValue: (pass) => {
            passes[index]?.push(pass);
          },
        },
        { provide: OUTBOX_DISPATCH_FAILS, useValue: (name) => retention && name === queue },
      ],
    });
  a = await start(0);
  b = await start(1);
  ownerId = (
    await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "Owner" })
  ).id;
  orgId = await createOrg(await session(b, "owner"));
  await enableExtensions(raw, orgId, provider);
  for (const k of [a, b]) {
    await waitFor(async () => k.app.get(DeviceProviders).forDevice(provider) ?? null);
    await jobs(k).waitUntilReady();
  }
  await flush();
  await noConsumers();
});
afterEach(async () => {
  for (const dispose of releases) dispose();
  releases.clear();
  for (const ws of sockets) ws.terminate();
  sockets.clear();
  await flush();
  retention = false;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await b?.close();
  await a?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function enroll() {
  const login = "m-" + randomUUID().slice(0, 8);
  const accountId = (await accountsFor(db).createLocal({ login, password: PW, displayName: login }))
    .id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  return withOrgScope(orgId, () =>
    b.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await b.app
        .get(DevicesService)
        .createDialIn(orgId, accountId, provider, "Box");
      const who = { orgId, deviceId, accountId };
      const issued = await b.app
        .get(DialInMachines)
        .issue({ ...who, name: "box", os: "linux", arch: "x64", programVersion: "0.1.0" });
      await b.app
        .get(KernelDb)
        .db.insertInto("device_instances")
        .values({
          org_id: orgId,
          device_id: deviceId,
          provider,
          status: "running",
          handle: JSON.stringify({ id: deviceId }),
        })
        .execute();
      return {
        who,
        ...issued,
        consent: { epoch: randomUUID(), revision: 1, hostServices: true, outsideSandbox: true },
      };
    }),
  );
}
type Enrollment = Awaited<ReturnType<typeof enroll>>;
async function machine(m: Enrollment) {
  return db
    .selectFrom("device_machines")
    .select(["consent", "consent_revision", "pending_ceiling_reductions", "program_run_id"])
    .where("org_id", "=", orgId)
    .where("id", "=", m.machineId)
    .executeTakeFirstOrThrow();
}
async function connect(k: TestKernel, m: Enrollment, programRunId = randomUUID()) {
  const scans = gate();
  const machines = k.app.get(DialInMachines);
  const reductions = machines.oweConnectedReductions.bind(machines);
  const stops = vi.spyOn(machines, "oweConnectedStops");
  let seen: string | undefined;
  const observe = vi
    .spyOn(machines, "oweConnectedReductions")
    .mockImplementation(async (...args) => {
      await reductions(...args);
      if (args[0].machineId === m.machineId) {
        seen = args[2];
        scans.open();
      }
    });
  const ws = new WebSocket(`ws://127.0.0.1:${k.port}/device/connect`, {
    headers: {
      Authorization: `Bearer ${m.credential}`,
      "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
    },
  });
  sockets.add(ws);
  const frames: ReturnType<typeof parseDialInKernelFrame>[] = [];
  ws.on("message", (data) => frames.push(parseDialInKernelFrame(data.toString(), 65536)));
  await once(ws, "open");
  const hello = helloEnvelope({ bootId: randomUUID(), programRunId });
  ws.send(
    JSON.stringify({
      ...hello,
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      transport: { maxFrameBytes: 65536 },
      body: {
        roots: { workspace: "/w", skills: "/s", tmp: "/t" },
        sessionIsolation: false,
        consent: m.consent,
      },
    }),
  );
  const ready = await waitFor(async () => {
    if (ws.readyState === WebSocket.CLOSED) throw Error("Socket closed before ready");
    return frames.find((f) => f.type === "ready");
  });
  await scans.promise;
  expect(seen).toBe(ready.connectionId);
  expect(stops).toHaveBeenCalledWith(
    expect.objectContaining({ machineId: m.machineId }),
    ready.connectionId,
  );
  stops.mockRestore();
  observe.mockRestore();
  await flush();
  expect((await machine(m)).program_run_id).toBe(programRunId);
  return { ws, ready, frames, programRunId };
}
const clock = async () =>
  Number(
    (await sql<{ t: string }>`select extract(epoch from clock_timestamp()) * 1000 as t`.execute(db))
      .rows[0]?.t,
  );
async function owed(m: Enrollment, revision: number, suffix = "") {
  const id = `device-lower-ceiling-${m.machineId}-${revision}${suffix}`;
  const data = {
    orgId,
    deviceId: m.who.deviceId,
    machineId: m.machineId,
    epoch: m.consent.epoch,
    revision,
  };
  const rows = await db
    .selectFrom("outbox")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("queue", "=", queue)
    .where("job_id", "=", id)
    .execute();
  const job = await jobs(b).getJob(id);
  if (!retention) {
    expect(rows).toHaveLength(0);
    expect(job).toMatchObject({ name: "device-lower-ceiling", id, data, attemptsMade: 0 });
    expect(await job?.getState()).toBe("waiting");
    return;
  }
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    job_name: "device-lower-ceiling",
    data,
    attempts: 1,
    dead_at: null,
    last_error: "outbox dispatch failure (test seam)",
  });
  expect(job).toBeUndefined();
  return rows[0];
}
async function lower(
  m: Enrollment,
  change: { outsideSandbox?: false; hostServices?: false } = {
    outsideSandbox: false,
    hostServices: false,
  },
) {
  const before = await machine(m);
  const { revision: ceilingRevision, epoch } = parseMachineConsent(before.consent);
  const revision = ceilingRevision + 1;
  const audits = () =>
    db
      .selectFrom("audit_events")
      .select(["id", "action", "actor_account_id", "detail"])
      .where("org_id", "=", orgId)
      .where("target", "=", m.who.deviceId)
      .where("action", "in", ["device.consent_reported", "device.ceiling_lowered"])
      .execute();
  const old = await audits();
  const start = await clock();
  const answer = await withOrgScope(orgId, () =>
    b.app
      .get(OwnerDecisions)
      .lower(m.who, { machineId: m.machineId, epoch, ceilingRevision, ...change }),
  );
  expect(passes[1]?.length).toBeGreaterThan(0);
  await flush();
  const end = await clock();
  const pair = {
    lower: { epoch, revision, ...change },
    expected: { ...parseMachineConsent(before.consent), revision, ...change },
  };
  expect(answer).toEqual({ pending: true, ceiling: pair.expected });
  const pending = [...before.pending_ceiling_reductions, pair];
  expect(await machine(m)).toMatchObject({
    consent_revision: revision,
    consent: pair.expected,
    pending_ceiling_reductions: pending,
  });
  const added = (await audits()).filter((row) => !old.some((x) => x.id === row.id));
  expect(added).toHaveLength(2);
  expect(added).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "device.consent_reported",
        actor_account_id: m.who.accountId,
        detail: expect.objectContaining({ revision, epoch }),
      }),
      expect.objectContaining({
        action: "device.ceiling_lowered",
        actor_account_id: m.who.accountId,
        detail: expect.objectContaining(pair),
      }),
    ]),
  );
  const row = await owed(m, revision);
  if (row) {
    const due = row.next_attempt_at.getTime();
    expect(due).toBeGreaterThanOrEqual(Math.floor(start) + OUTBOX_BACKOFF.baseMs);
    expect(due).toBeLessThanOrEqual(Math.ceil(end) + OUTBOX_BACKOFF.baseMs);
  }
  return { pair, row };
}
it.each([false, true])(
  "observes the owner transaction with maintenance retention=%s",
  async (hold) => {
    const m = await enroll();
    await connect(a, m);
    expect((await machine(m)).pending_ceiling_reductions).toEqual([]);
    retention = hold;
    const { pair, row } = await lower(m);
    await noConsumers();
    expect((await machine(m)).pending_ceiling_reductions).toEqual([pair]);
    expect(await owed(m, 2)).toEqual(row);
  },
);

type SocketFixture = Awaited<ReturnType<typeof connect>>;
async function closeSocket({ ws }: SocketFixture) {
  const closed = once(ws, "close");
  ws.close();
  await closed;
  sockets.delete(ws);
}
function reply(socket: SocketFixture, id: string, body: unknown) {
  socket.ws.send(JSON.stringify({ type: "res", id, body }));
}

it("preserves the ordinary relay's same-run result after a socket reconnect", async () => {
  const m = await enroll();
  const first = await connect(a, m);
  const body = { op: "stat", args: { path: "/w/file" } };
  const call = withOrgScope(orgId, () =>
    b.app.get(DialInRelay).request(m.who.deviceId, body, { timeoutMs: 20000 }),
  );
  const req = await waitFor(async () =>
    first.frames.find((f) => f.type === "req" && (f.body as { op: string }).op === "stat"),
  );
  if (req.type !== "req") throw Error("Expected a request");
  expect(req.body).toEqual(body);
  await closeSocket(first);
  const second = await connect(b, m, first.programRunId);
  expect(first.ready.connectionId).not.toEqual(second.ready.connectionId);
  const answer = { ok: true, result: null };
  reply(second, req.id, answer);
  await expect(call).resolves.toEqual(answer);
});

it("accounts for the original and connected jobs for both pending heads", async () => {
  const m = await enroll();
  const first = await connect(a, m);
  retention = true;
  const one = await lower(m, { outsideSandbox: false });
  const two = await lower(m, { hostServices: false });
  await closeSocket(first);
  const second = await connect(b, m);
  const suffix = "-" + second.ready.connectionId;
  for (const { row, pair } of [one, two]) {
    expect(await owed(m, pair.expected.revision)).toEqual(row);
    expect(await owed(m, pair.expected.revision, suffix)).toBeDefined();
  }
  expect((await machine(m)).pending_ceiling_reductions).toEqual([one.pair, two.pair]);
  await noConsumers();
});

async function bytes(
  m: Enrollment,
  expected: string,
  sender: ReturnType<typeof install>["caller"],
) {
  const machines = a.app.get(DialInMachines);
  return withOrgScope(orgId, async () => {
    const who = { ...m.who, machineId: m.machineId };
    const bound = await sender.capture(m.who.deviceId, "lowerCeiling", 5000);
    expect(Buffer.from(bound.dispatchGeneration)).toEqual(Buffer.from(expected));
    bound.dispose();
    await expect(bound.check()).rejects.toThrow();
    for (const draining of [true, false]) {
      const actual = await machines.dispatchGeneration(who, m.credential, true, draining);
      expect(Buffer.from(actual ?? "")).toEqual(Buffer.from(expected));
      expect(await machines.dispatchGeneration(who, m.credential, false, draining)).toBeUndefined();
    }
  });
}

it("preserves the authenticated generation pair at the pending head", async () => {
  install(a);
  const { caller } = install(b);
  retention = true;
  const m = await enroll();
  await connect(a, m);
  await lower(m, { outsideSandbox: false });
  await advance(m);
  const authority = async () =>
    db
      .selectFrom("permission_authority_epochs")
      .select("revision")
      .where("kind", "=", "device")
      .where("id", "=", m.who.deviceId)
      .executeTakeFirst();
  expect(await authority()).toEqual({ revision: 3 });
  await bytes(m, "[3,2]", caller);
  await lower(m, { hostServices: false });
  expect(await authority()).toEqual({ revision: 4 });
  await bytes(m, "[4,3]", caller);
});

import { DialInGateway } from "../../src/dial-in/gateway.js";
import { deviceLeaseKey, deviceTransportKey } from "../../src/dial-in/keys.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";

const optIn = {
  [KERNEL_ISOLATION_TEST_SEAMS]: {
    admission: { "device-local": { deviceProviderFixture: true as const } },
  },
};
const releases = new Set<() => void>();
function install(k: TestKernel) {
  const holder = k.app.get(DialInGateway).installIsolatedForTest(k.app.get(KernelDb), optIn);
  releases.add(holder.dispose);
  const caller = k.app.get(DialInRelay).installIsolatedForTest(k.app.get(KernelDb), optIn);
  releases.add(caller.dispose);
  return { holder, caller };
}
async function advance(m: Enrollment) {
  return withOrgScope(orgId, () =>
    b.app.get(TransactionHost).run(async () => {
      const writes = b.app.get(PermissionCeilingWrites);
      await writes.lock(m.who, "device");
      await writes.publishLocked(m.who, "device", false);
    }),
  );
}
it("requires the named test admission on both instances and refuses a disabled holder", async () => {
  const gateway = a.app.get(DialInGateway);
  for (const service of [gateway, b.app.get(DialInRelay)]) {
    for (const options of [
      {},
      { [KERNEL_ISOLATION_TEST_SEAMS]: {} },
      {
        [KERNEL_ISOLATION_TEST_SEAMS]: {
          admission: { other: { deviceProviderFixture: true as const } },
        },
      },
      { [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { "device-local": {} } } },
    ])
      expect(() => service.installIsolatedForTest(a.app.get(KernelDb), options)).toThrow();
  }
  const { caller } = install(b);
  const m = await enroll();
  retention = true;
  const calls = vi.spyOn(gateway.redis, "eval");
  await connect(a, m);
  const token = await gateway.redis.get(deviceLeaseKey(m.who.deviceId));
  const publication = await gateway.redis.get(deviceTransportKey(m.who.deviceId, token!));
  expect(JSON.parse(publication!)).not.toHaveProperty("isolatedV1");
  await lower(m);
  await expect(
    withOrgScope(orgId, () => caller.capture(m.who.deviceId, "lowerCeiling", 4000)),
  ).rejects.toThrow();
  expect(calls.mock.calls.some(([s]) => String(s).includes("isolated:take"))).toBe(false);
});

import { isolatedKeys } from "../../src/dial-in/envelope.js";
import { deviceReqKey } from "../../src/dial-in/keys.js";
import { isDeviceRequestNotSent } from "../../src/dial-in/relay.js";

const scoped = <T>(fn: () => Promise<T>) => withOrgScope(orgId, fn);
async function setup(change?: Parameters<typeof lower>[1]) {
  retention = true;
  const holder = install(a).holder;
  const caller = install(b).caller;
  const m = await enroll();
  const socket = await connect(a, m);
  const debt = await lower(m, change);
  const deviceId = m.who.deviceId;
  const keys = isolatedKeys(deviceId, socket.ready.connectionId);
  const cache = a.app.get(DialInGateway).redis;
  const capture = (ms = 10000) => scoped(() => caller.capture(deviceId, "lowerCeiling", ms));
  return { holder, caller, m, socket, debt, deviceId, keys, cache, capture };
}
type Captured = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["capture"]>>;
function transmit(call: Captured, timeout = 10000, change: Record<string, unknown> = {}) {
  const g = call.gateway;
  const frame = {
    type: "req",
    id: g.requestId(),
    deadlineMs: timeout,
    body: { op: "lowerCeiling", args: call.lower },
  };
  return scoped(() =>
    g.send(
      JSON.stringify({
        deviceId: g.deviceId,
        expectedConnectionId: g.connectionId,
        maxFrameBytes: g.maxFrameBytes,
        frame,
        ...change,
      }),
      call.signal,
    ),
  ).catch((error: unknown) => error);
}

// Pause outside Redis. Every command reaches the original client with the original arguments.
function barrier(k: TestKernel, name: string, after = false) {
  const hit = gate(),
    resume = gate();
  releases.add(resume.open);
  const redis = k.app.get(DialInGateway).redis;
  const actual = redis.eval.bind(redis);
  let armed = true;
  const hook = vi.spyOn(redis, "eval");
  hook.mockImplementation((async (...args: Parameters<typeof actual>) => {
    if (!armed || !String(args[0]).includes("isolated:" + name)) return actual(...args);
    armed = false;
    if (after) {
      const answer = await actual(...args);
      hit.open();
      await resume.promise;
      return answer;
    }
    hit.open();
    await resume.promise;
    return actual(...args);
  }) as typeof actual);
  return { hit: hit.promise, release: resume.open };
}

it("requires org, live installation, the original holder and the exact wrapper", async () => {
  const { capture, caller, cache, keys, deviceId } = await setup();
  await expect(caller.capture(deviceId, "lowerCeiling", 5000)).rejects.toThrow();
  const another = await createOrg(await session(b, "owner"), "Second");
  await expect(
    withOrgScope(another, () => caller.capture(deviceId, "lowerCeiling", 5000)),
  ).rejects.toThrow();
  for (const change of [
    { deviceId: randomUUID() },
    { expectedConnectionId: randomUUID() },
    { maxFrameBytes: 8192 },
    { frame: {} },
    { pin: {} },
  ]) {
    const c = await capture();
    expect(isDeviceRequestNotSent(await transmit(c, 10000, change))).toBe(true);
    expect(await cache.exists(keys.state(c.gateway.requestId()))).toBe(0);
    c.dispose();
  }
  const c = await capture();
  caller.dispose();
  await expect(capture()).rejects.toThrow();
  await expect(scoped(c.check)).rejects.toThrow();
  expect(isDeviceRequestNotSent(await transmit(c))).toBe(true);
  expect(await cache.llen(keys.list)).toBe(0);
});

it.each(["lease", "publication"])(
  "fails admission if the %s changes inside the enqueue gap",
  async (kind) => {
    const { capture, cache, keys, deviceId } = await setup();
    const c = await capture();
    const block = barrier(b, "enqueue");
    const sent = transmit(c);
    await block.hit;
    const key = deviceLeaseKey(deviceId);
    const token = await cache.get(key);
    if (kind === "lease") await cache.del(key);
    else {
      const target = deviceTransportKey(deviceId, token!);
      const original = JSON.parse((await cache.get(target))!);
      await cache.set(target, JSON.stringify({ ...original, maxFrameBytes: 32768 }), "KEEPTTL");
    }
    block.release();
    expect(isDeviceRequestNotSent(await sent)).toBe(true);
    expect(await cache.exists(keys.state(c.gateway.requestId()), keys.list, keys.pending)).toBe(0);
    c.dispose();
  },
);

it("cancels a queued attempt exactly once before claim", async () => {
  const { capture, cache, keys, deviceId } = await setup();
  const c = await capture();
  const state = keys.state(c.gateway.requestId());
  const stalled = barrier(a, "take");
  const sent = transmit(c);
  await waitFor(async () => ((await cache.llen(keys.list)) === 1 ? true : null));
  expect(await cache.hget(state, "phase")).toBe("queued");
  expect(await cache.pttl(state)).toBeGreaterThan(0);
  expect(await cache.zcard(keys.pending)).toBe(1);
  expect(await cache.llen(deviceReqKey(deviceId))).toBe(0);
  c.dispose();
  expect(isDeviceRequestNotSent(await sent)).toBe(true);
  expect(await cache.hget(state, "phase")).toBe("refused");
  expect(await cache.zcard(keys.pending)).toBe(0);
  expect(await cache.llen(keys.list)).toBe(0);
  stalled.release();
});

it.each(["program", "cap", "machine", "connection", "v1"] as const)(
  "rejects missing %s publication evidence",
  async (field) => {
    const { cache, capture, deviceId } = await setup();
    const token = await cache.get(deviceLeaseKey(deviceId));
    const key = deviceTransportKey(deviceId, token!);
    const published = JSON.parse((await cache.get(key))!);
    delete published[
      {
        program: "programRunId",
        cap: "maxFrameBytes",
        machine: "machineId",
        connection: "connectionId",
        v1: "isolatedV1",
      }[field]
    ];
    await cache.set(key, JSON.stringify(published), "KEEPTTL");
    await expect(capture()).rejects.toThrow();
  },
);
it.each(["revocation", "instance", "owner", "program", "revision"] as const)(
  "refuses a changed %s on the original host binding",
  async (field) => {
    const { capture, deviceId, m, cache, keys } = await setup();
    const c = await capture();
    const machines = db
      .updateTable("device_machines")
      .where("org_id", "=", orgId)
      .where("id", "=", m.machineId);
    if (field === "revocation") await machines.set({ revoked_at: new Date() }).execute();
    if (field === "program") await machines.set({ program_run_id: randomUUID() }).execute();
    if (field === "revision") await advance(m);
    if (field === "owner")
      await db
        .deleteFrom("memberships")
        .where("org_id", "=", orgId)
        .where("account_id", "=", m.who.accountId)
        .execute();
    if (field === "instance")
      await db
        .deleteFrom("device_instances")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
    await expect(scoped(c.check)).rejects.toThrow();
    expect(isDeviceRequestNotSent(await transmit(c))).toBe(true);
    expect(await cache.exists(keys.state(c.gateway.requestId()), keys.list)).toBe(0);
    c.dispose();
  },
);
