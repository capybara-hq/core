import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  SERVICE_EVENTS_JOB,
  SERVICE_EVENTS_QUEUE,
  ServiceEventProcessor,
  ServiceEventSweepJob,
  ServiceEvents,
  serviceEventsJobId,
} from "../../src/device-access/service-events.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { createLogger } from "../../src/log.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import {
  type FakeServiceEvent,
  fakeServiceEvents,
  setFakeServiceEventFail,
  setFakeServiceEventGate,
} from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrgWithProviders,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * Device service events (local agents spec, Part 1): a host service's events, reported by the
 * device's provider (`ctx.devices.serviceEvent`, here `ServiceEvents.record` as `fake-dial-in`),
 * stored once per seq and delivered to the `fake-device-access` extension's `onServiceEvent`
 * handler in seq order, through the outbox and the `cap-device-service-events` queue.
 */

const EXT = "fake-device-access";
const PROVIDER = "fake-dial-in";
const SERVICE = "echo-host";
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

/** Listeners on a processor's stop signal (plan 2.7a-4: a call follows it only while it runs). */
const stopListeners = (cls: abstract new (...a: never[]) => unknown) =>
  getEventListeners(
    (k.app.get(cls) as unknown as { stopping: AbortController }).stopping.signal,
    "abort",
  ).length;
let ownerId: string;
let orgId: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
/** The `OUTBOX_DISPATCH_FAILS` seam: while true, the fast path and the relay deliver nothing. */
let holdDeliveries = false;
const logLines: string[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { roles: ["api", "worker", "gateway"], extensions: [MODEL_FAKE, FAKE_DEVICE_ACCESS] },
    ),
    {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
      logger: createLogger("info", { write: (line) => void logLines.push(line) }),
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => holdDeliveries && queue === SERVICE_EVENTS_QUEUE,
        },
      ],
    },
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await enableExtensions(raw, orgId, PROVIDER, EXT);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice(PROVIDER) ?? null);
});

/** The devices a test made (an owner may have at most 10 in an org): deleted after it. */
const madeDevices: string[] = [];

afterEach(async () => {
  for (const id of madeDevices.splice(0))
    await db.deleteFrom("devices").where("id", "=", id).execute();
  holdDeliveries = false;
  setFakeServiceEventFail(undefined);
  setFakeServiceEventGate(undefined);
  fakeServiceEvents().splice(0);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** A `fake-dial-in` device of the owner's with the host service placed on it. */
async function deviceWithHostService(): Promise<string> {
  const deviceId = await withOrgScope(orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const { id } = await k.app
        .get(DevicesService)
        .createDialIn(orgId, ownerId, PROVIDER, `Box ${randomUUID().slice(0, 6)}`);
      return id;
    }),
  );
  madeDevices.push(deviceId);
  await db
    .insertInto("device_host_services")
    .values({ org_id: orgId, device_id: deviceId, extension: EXT, service: SERVICE })
    .execute();
  return deviceId;
}

/** The provider reports one event of the host service (`body` as UTF-8 text). */
const report = (deviceId: string, seq: number, body: string, provider = PROVIDER) =>
  k.app.get(ServiceEvents).record(provider, {
    deviceId,
    service: `${EXT}.${SERVICE}`,
    seq,
    body: new TextEncoder().encode(body),
  });

const rowsOf = (deviceId: string) =>
  db
    .selectFrom("device_service_events")
    .select(["org_id", "seq", "body", "delivered_at"])
    .where("device_id", "=", deviceId)
    .orderBy("seq")
    .execute();

const seen = (deviceId: string): FakeServiceEvent[] =>
  fakeServiceEvents().filter((e) => e.deviceId === deviceId);

/**
 * Waits until `count` events of `deviceId` are marked delivered in PostgreSQL (both the event
 * rows' `delivered_at` and the service's cursor have committed, not just the handler's start).
 */
const waitDelivered = (deviceId: string, count: number, label: string, timeoutMs = 30_000) =>
  waitFor(
    async () => {
      const rows = await rowsOf(deviceId);
      return rows.length === count && rows.every((r) => r.delivered_at !== null);
    },
    timeoutMs,
    label,
  );

/** Lets the held deliveries go: the owed rows due now, then the relay pass until none is left. */
async function release(): Promise<void> {
  holdDeliveries = false;
  await asPlatform("test: make the held deliveries due", () =>
    k.app.get(TransactionHost).run(() =>
      db
        .updateTable("outbox")
        .set({ next_attempt_at: sql<Date>`now()` as unknown as Date })
        .where("queue", "=", SERVICE_EVENTS_QUEUE)
        .execute(),
    ),
  );
  await drainOutbox(k.app, { queue: SERVICE_EVENTS_QUEUE });
}

it("delivers events in seq order to the handler", async () => {
  const listening = stopListeners(ServiceEventProcessor);
  const deviceId = await deviceWithHostService();
  holdDeliveries = true;
  // reported out of order (a resend after a reconnect): delivered by seq
  for (const seq of [3, 1, 2]) expect(await report(deviceId, seq, `e${seq}`)).toBe("stored");
  // each event owes its delivery in the transaction that stored it
  const owed = await db
    .selectFrom("outbox")
    .select(["queue", "job_name", "job_id", "data", "org_id"])
    .where("queue", "=", SERVICE_EVENTS_QUEUE)
    .where("job_id", "like", `dse-${deviceId}-%`)
    .orderBy("job_id")
    .execute();
  const data = { orgId, deviceId, extension: EXT, service: SERVICE };
  expect(owed).toEqual(
    [1, 2, 3].map((seq) => ({
      queue: SERVICE_EVENTS_QUEUE,
      job_name: SERVICE_EVENTS_JOB,
      job_id: serviceEventsJobId(data, seq),
      data,
      org_id: orgId,
    })),
  );
  expect(seen(deviceId)).toEqual([]);

  await release();
  await waitDelivered(deviceId, 3, "three events delivered");
  const rows = await rowsOf(deviceId);
  expect(seen(deviceId)).toEqual(
    [1, 2, 3].map((seq) => ({ orgId, deviceId, accountId: ownerId, seq, body: `e${seq}` })),
  );
  expect(rows.map((r) => [Number(r.seq), r.org_id, r.delivered_at !== null])).toEqual([
    [1, orgId, true],
    [2, orgId, true],
    [3, orgId, true],
  ]);
  await vi.waitFor(() => expect(stopListeners(ServiceEventProcessor)).toBe(listening));
});

it("a duplicate seq is stored once", async () => {
  const deviceId = await deviceWithHostService();
  holdDeliveries = true;
  expect(await report(deviceId, 1, "first")).toBe("stored");
  // the machine resends an event its provider did not ack in time: the same row (another body
  // under a stored seq breaks the seq contract: logged, the first kept)
  expect(await report(deviceId, 1, "again")).toBe("stored");
  expect(
    logLines.some(
      (l) =>
        l.includes("device service event seq stored before with another body") &&
        l.includes(deviceId),
    ),
  ).toBe(true);
  const rows = await rowsOf(deviceId);
  expect(rows).toHaveLength(1);
  expect(Buffer.from(rows[0]?.body ?? []).toString()).toBe("first");

  await release();
  await waitFor(async () => (await rowsOf(deviceId))[0]?.delivered_at != null, 30_000, "delivered");
  expect(seen(deviceId).map((e) => [e.seq, e.body])).toEqual([[1, "first"]]);
});

it("a failing handler is retried and later events wait", async () => {
  const deviceId = await deviceWithHostService();
  let failures = 0;
  // event 2 fails its first delivery only
  setFakeServiceEventFail((e) => e.deviceId === deviceId && e.seq === 2 && failures++ === 0);
  for (const seq of [1, 2, 3]) await report(deviceId, seq, `e${seq}`);
  await waitFor(
    async () => (await rowsOf(deviceId)).every((r) => r.delivered_at !== null),
    60_000,
    "every event delivered after the retry",
  );
  // 3 only once 2 went through: never past a failed event
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1, 2, 2, 3]);
  expect(failures).toBeGreaterThanOrEqual(2);
});

it("an event for a disabled extension is dropped with a log line", async () => {
  const deviceId = await deviceWithHostService();
  await withOrgScope(orgId, () =>
    sql`UPDATE capybara.component_org_switches SET enabled = false
      WHERE kind = 'extension' AND component_id = ${EXT} AND org_id = ${orgId}`.execute(raw),
  );
  try {
    expect(await report(deviceId, 1, "e1")).toBe("stored");
    await waitFor(
      async () => (await rowsOf(deviceId))[0]?.delivered_at != null,
      30_000,
      "dropped event marked delivered",
    );
    expect(seen(deviceId)).toEqual([]);
    expect(
      logLines.some(
        (l) =>
          l.includes("device service event dropped: the extension is not enabled in the org") &&
          l.includes(deviceId),
      ),
    ).toBe(true);
  } finally {
    await enableExtensions(raw, orgId, EXT);
  }
});

it("refuses an event from a provider that does not serve the device, and drops one of no host service", async () => {
  const deviceId = await deviceWithHostService();
  expect(await report(deviceId, 1, "e1", "another-provider")).toBe("not-served");
  // a service the kernel did not place on the device as a host service
  await db.deleteFrom("device_host_services").where("device_id", "=", deviceId).execute();
  expect(await report(deviceId, 2, "e2")).toBe("dropped");
  expect(await rowsOf(deviceId)).toEqual([]);
});

it("the sweep deletes delivered events past their 7 days and keeps the rest", async () => {
  const deviceId = await deviceWithHostService();
  const row = (seq: number, delivered: string | null) => ({
    org_id: orgId,
    device_id: deviceId,
    extension: EXT,
    service: SERVICE,
    seq,
    body: Buffer.from(`e${seq}`),
    delivered_at: delivered === null ? null : sql<Date>`now() - ${delivered}::interval`,
  });
  await db
    .insertInto("device_service_events")
    // biome-ignore lint/suspicious/noExplicitAny: a sql expression as a column value
    .values([row(1, "8 days"), row(2, "6 days"), row(3, null)] as any)
    .execute();
  expect((await k.app.get(ServiceEventSweepJob).runOnce()).deleted).toBeGreaterThanOrEqual(1);
  expect((await rowsOf(deviceId)).map((r) => Number(r.seq))).toEqual([2, 3]);
});

it("a later seq waits for a missing earlier seq", async () => {
  const deviceId = await deviceWithHostService();
  await report(deviceId, 1, "e1");
  await waitDelivered(deviceId, 1, "first event delivered");
  // 2 is not stored yet (the provider did not get it, or failed to store it): 3 waits
  await report(deviceId, 3, "e3");
  await waitFor(
    async () =>
      logLines.some(
        (l) => l.includes("device service events wait for a missing seq") && l.includes(deviceId),
      ),
    30_000,
    "the delivery stopped at the gap",
  );
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1]);
  // the device resends 2 (never acknowledged): 2 then 3
  await report(deviceId, 2, "e2");
  await waitDelivered(deviceId, 3, "the run delivered");
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1, 2, 3]);
});

it("an event whose delivery exhausted its retries is delivered by the sweep", async () => {
  const deviceId = await deviceWithHostService();
  holdDeliveries = true;
  await report(deviceId, 1, "e1");
  // its job is gone (retries ran out and the failed job was removed): nothing owes it any more
  await asPlatform("test: drop the owed delivery", () =>
    db.deleteFrom("outbox").where("job_id", "like", `dse-${deviceId}-%`).execute(),
  );
  holdDeliveries = false;
  await db
    .updateTable("device_service_events")
    .set({ created_at: sql<Date>`now() - interval '10 minutes'` as unknown as Date })
    .where("device_id", "=", deviceId)
    .execute();
  const stallLines = () =>
    logLines.filter(
      (l) =>
        l.includes("device service event delivery stalled; owed again") && l.includes(deviceId),
    ).length;
  const sweep = k.app.get(ServiceEventSweepJob);
  expect((await sweep.runOnce()).resumed).toBeGreaterThanOrEqual(1);
  expect(stallLines()).toBe(1);
  await drainOutbox(k.app, { queue: SERVICE_EVENTS_QUEUE });
  await waitDelivered(deviceId, 1, "delivered by the sweep's job");
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1]);
  expect((await rowsOf(deviceId))[0]?.delivered_at).not.toBeNull();
  // delivered: a later sweep neither owes it nor logs it again
  await sweep.runOnce();
  expect(stallLines()).toBe(1);
});

it("a gap is waited out one stall window, then skipped with a warning", async () => {
  const deviceId = await deviceWithHostService();
  await report(deviceId, 1, "e1");
  await waitDelivered(deviceId, 1, "first event delivered");
  // 2 never arrives (the device lost it); 3 waits behind the gap until its window passed
  await report(deviceId, 3, "e3");
  await waitFor(
    async () =>
      logLines.some(
        (l) => l.includes("device service events wait for a missing seq") && l.includes(deviceId),
      ),
    30_000,
    "held at the gap",
  );
  await db
    .updateTable("device_service_events")
    .set({ created_at: sql<Date>`now() - interval '10 minutes'` as unknown as Date })
    .where("device_id", "=", deviceId)
    .where("seq", "=", "3")
    .execute();
  await k.app.get(ServiceEventSweepJob).runOnce();
  await drainOutbox(k.app, { queue: SERVICE_EVENTS_QUEUE });
  await waitDelivered(deviceId, 2, "3 delivered past the gap");
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1, 3]);
  expect(
    logLines.some(
      (l) => l.includes("device service events skipped missing seqs 2..2") && l.includes(deviceId),
    ),
  ).toBe(true);
  // 2 arriving late is below the cursor: marked delivered, never handed on out of order
  await report(deviceId, 2, "e2");
  await waitDelivered(deviceId, 3, "late 2 settled");
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1, 3]);
  expect(
    logLines.some(
      (l) =>
        l.includes("device service event seq at or below the delivered cursor") &&
        l.includes(deviceId),
    ),
  ).toBe(true);
});

it("preserves retries at the backlog cap and rolls back excessive events", async () => {
  const deviceId = await deviceWithHostService();
  await expect(report(deviceId, 4097, "far")).rejects.toThrow(/delivery window/);
  await db
    .insertInto("device_service_events")
    .values(
      Array.from({ length: 1024 }, (_, i) => ({
        org_id: orgId,
        device_id: deviceId,
        extension: EXT,
        service: SERVICE,
        seq: i + 2,
        body: Buffer.from("copy"),
      })),
    )
    .execute();
  await expect(report(deviceId, 1026, "extra")).rejects.toThrow(/backlog/);
  expect(await rowsOf(deviceId)).toHaveLength(1024);
  expect(await report(deviceId, 2, "copy")).toBe("stored");
});

it("refuses a seq below 1", async () => {
  const deviceId = await deviceWithHostService();
  await expect(report(deviceId, 0, "e0")).rejects.toThrow(/positive safe integer/);
  expect(await rowsOf(deviceId)).toEqual([]);
});

it("keeps the events of a stopped service that delivered there, so its next start has no hole", async () => {
  const deviceId = await deviceWithHostService();
  await report(deviceId, 1, "e1");
  await waitDelivered(deviceId, 1, "first event delivered");
  // the service is stopped (its placement goes) while its event 2 is still in flight
  await db.deleteFrom("device_host_services").where("device_id", "=", deviceId).execute();
  expect(await report(deviceId, 2, "e2")).toBe("stored");
  // started again: its next event follows without waiting at a gap
  await db
    .insertInto("device_host_services")
    .values({ org_id: orgId, device_id: deviceId, extension: EXT, service: SERVICE })
    .execute();
  expect(await report(deviceId, 3, "e3")).toBe("stored");
  await waitDelivered(deviceId, 3, "all delivered");
  expect(seen(deviceId).map((e) => e.seq)).toEqual([1, 2, 3]);
});

it("a burst from one service does not delay another service's delivery", async () => {
  const busy = await deviceWithHostService();
  const other = await deviceWithHostService();
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  // the busy service's first event is held in its handler; its other events' jobs find the lock
  // taken and end at once instead of waiting in the worker's slots
  setFakeServiceEventGate((e) => (e.deviceId === busy && e.seq === 1 ? gate : undefined));
  try {
    for (let seq = 1; seq <= 12; seq++) await report(busy, seq, `b${seq}`);
    await waitFor(async () => seen(busy).length === 1, 30_000, "busy service held");
    await report(other, 1, "o1");
    await waitDelivered(other, 1, "the other service delivered", 5_000);
    expect(seen(busy).map((e) => e.seq)).toEqual([1]);
  } finally {
    open();
  }
  // the holder goes on through the burst once its handler resolves
  await waitDelivered(busy, 12, "burst delivered");
  expect(seen(busy).map((e) => e.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
});

it("deleting a device while delivery is marking an event delivered does not deadlock", async () => {
  const queue = k.app.get<Queue>(getQueueToken(SERVICE_EVENTS_QUEUE));
  // Exercises both the first-cursor insert path (seq 1) and the existing-cursor update path
  // (seq 2): releasing the handler gate immediately races markDelivered against DELETE FROM devices.
  for (const existingCursor of [false, true]) {
    const deviceId = await deviceWithHostService();
    const targetSeq = existingCursor ? 2 : 1;
    if (existingCursor) {
      await report(deviceId, 1, "e1");
      await waitDelivered(deviceId, 1, "cursor row created");
    }
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    setFakeServiceEventGate((e) =>
      e.deviceId === deviceId && e.seq === targetSeq ? gate : undefined,
    );
    try {
      await report(deviceId, targetSeq, `e${targetSeq}`);
      await waitFor(
        async () => seen(deviceId).length === targetSeq,
        30_000,
        `seq ${targetSeq} entered handler`,
      );
      open();
      await db.deleteFrom("devices").where("id", "=", deviceId).execute();
    } finally {
      open();
      setFakeServiceEventGate(undefined);
    }
    const jobId = serviceEventsJobId(
      { orgId, deviceId, extension: EXT, service: SERVICE },
      targetSeq,
    );
    await waitFor(
      async () => (await queue.getActiveCount()) === 0,
      30_000,
      `seq ${targetSeq} delivery job settled`,
    );
    expect(await queue.getJob(jobId)).toBeUndefined();
    expect(await rowsOf(deviceId)).toEqual([]);
    expect(
      logLines.some(
        (l) => l.includes("device service event delivery failed") && l.includes(deviceId),
      ),
    ).toBe(false);
  }
});
