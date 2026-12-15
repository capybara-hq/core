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
