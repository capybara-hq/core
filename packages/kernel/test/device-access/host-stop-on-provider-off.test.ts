import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DEVICE_CLOSE_PROVIDER_OFF } from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
  fakeHostServiceHandler,
  fakeHostServiceRunning,
  setFakeHostConsent,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import {
  DEVICE_PROVIDER_OFF_JOB,
  HOST_SERVICES_STOP_JOB,
} from "../../src/device-access/host-service-stop.js";
import { issuePersonHandle } from "../../src/device-access/person-handles.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInGateway, PING_INTERVAL_MS } from "../../src/dial-in/gateway.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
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
 * A device provider switched off (device model simplification design §5.2: the org's one control
 * over devices with an owner is the provider's switch; §6.2: host service stops are owed
 * transactionally on a plugin switch-off): the switch-off's transaction marks the host services on
 * the provider's devices owed and owes their delivery, and every gateway holding a machine of
 * such a device closes it with `DEVICE_CLOSE_PROVIDER_OFF` (4004), the terminal close on which
 * the program stops its host services. A machine that connects while the provider is off is closed
 * the same way; once the provider is on again, its next connect gets the owed stops.
 */

const EXT = "fake-device-access";
const PROVIDER = "fake-dial-in";
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const KEY = `${EXT}.echo-host`;
const CALLER: DeviceAccessCaller = {
  extension: EXT,
  services: ["echo", "echo-host"],
  hostServices: ["echo-host"],
  loopbackPorts: false,
};

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let ownerId: string;
let orgId: string;
let otherOrgId: string;
let wsUrl: string;
const open: FakeDialInMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [MODEL_FAKE, FAKE_DEVICE_ACCESS],
        devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  const req = await session(k, "owner");
  orgId = await createOrgWithProviders(k, req);
  otherOrgId = await createOrgWithProviders(k, req, "Beta");
  await enableExtensions(raw, orgId, PROVIDER, EXT);
  await enableExtensions(raw, otherOrgId, PROVIDER, EXT);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice(PROVIDER) ?? null);
  wsUrl = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  const gw = k.app.get(DialInGateway);
  gw.reauthEveryMs = 60_000;
  gw.pingIntervalMs = PING_INTERVAL_MS;
  for (const m of open.splice(0)) await m.close();
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

interface Device {
  orgId: string;
  deviceId: string;
  credential: string;
}

/** Connects a fake machine for the device (answering service ops like `capybara-device`). */
async function connect(device: Device): Promise<FakeDialInMachine> {
  const machine = await FakeDialInMachine.connect({
    url: wsUrl,
    credential: device.credential,
    hello: { revision: "r1", outsideSandbox: true },
  });
  open.push(machine);
  machine.onRequest(fakeHostServiceHandler(device.deviceId, EXT));
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(device.deviceId))) !== null,
    10_000,
    "lease held",
  );
  return machine;
}

/** A new member's device in `org`, its machine connected and the host service started on it. */
async function placed(org = orgId) {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (await accountsFor(db).createLocal({ login, password: PW, displayName: "Dev" }))
    .id;
  await testMembers(db).add(org, accountId, "member", ownerId);
  const device: Device = await withOrgScope(org, () =>
    k.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await k.app
        .get(DevicesService)
        .createDialIn(org, accountId, PROVIDER, `Box ${login}`);
      const issued = await k.app.get(DialInMachines).issue({
        orgId: org,
        deviceId,
        accountId,
        name: "box",
        os: "darwin",
        arch: "arm64",
        programVersion: "0.1.0",
      });
      return { orgId: org, deviceId, credential: issued.credential };
    }),
  );
  const machine = await connect(device);
  setFakeHostConsent(device.deviceId, KEY, true);
  const at = { person: issuePersonHandle(org, accountId), deviceId: device.deviceId };
  const ensure = () =>
    withOrgScope(org, () =>
      k.app.get(DeviceAccessService).ensureHostService(CALLER, at, echoHostServiceSpec()),
    );
  expect(await ensure()).toMatchObject({ state: "running" });
  expect(fakeHostServiceRunning(device.deviceId, KEY)).toBe(true);
  return { ...device, machine, ensure };
}

const placements = (deviceId: string) =>
  db
    .selectFrom("device_host_services")
    .select(["service", "stop_owed_at"])
    .where("device_id", "=", deviceId)
    .execute();

const owed = async (deviceId: string) =>
  (await placements(deviceId)).length > 0 &&
  (await placements(deviceId)).every((p) => p.stop_owed_at !== null);

const configs = () => k.app.get(OrgExtensionConfigs);

const switchProvider = (org: string, enabled: boolean) =>
  withOrgScope(org, () => configs().put(org, PROVIDER, { enabled }, ownerId));

/** The outbox jobs a write adds (spied on the kernel's one `OutboxService`). */
function spyOnOutbox(): { name: string; data: unknown }[] {
  const outbox = k.app.get(OutboxService);
  const seen: { name: string; data: unknown }[] = [];
  const add = outbox.add.bind(outbox);
  vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    seen.push({ name: job.name, data: job.data });
    return add(job);
  });
  return seen;
}

/** Waits until the machine received `service.stop` for the service and its row is gone. */
async function stopDelivered(deviceId: string, machine: FakeDialInMachine) {
  await waitFor(
    async () =>
      machine.requests.some(
        (r) =>
          (r as { op?: unknown }).op === "service.stop" && (r as { name?: unknown }).name === KEY,
      ),
    30_000,
    "the machine received service.stop",
  );
  await waitFor(async () => (await placements(deviceId)).length === 0, 10_000, "placement removed");
  expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
}

describe("a device provider switched off", () => {
  it("switching the device provider off in an org owes stops for its devices' host services and closes their machines with 4004", async () => {
    const m = await placed();
    const other = await placed(otherOrgId);
    const seen = spyOnOutbox();
    await switchProvider(orgId, false);
    try {
      // the switch-off's transaction marked the placement owed and owed its delivery and the close
      expect(await owed(m.deviceId)).toBe(true);
      expect(seen).toEqual(
        expect.arrayContaining([
          { name: HOST_SERVICES_STOP_JOB, data: { orgId, deviceId: m.deviceId } },
          { name: DEVICE_PROVIDER_OFF_JOB, data: { provider: PROVIDER, orgId } },
        ]),
      );
      expect((await m.machine.closed).code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
      // the delivery finds the provider off: the stop stays owed, no retry loop
      expect(await owed(m.deviceId)).toBe(true);
      // the other org keeps its provider on: its device is untouched and still serves
      expect(await placements(other.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: null }),
      ]);
      expect(await other.ensure()).toMatchObject({ state: "running" });
      // a machine that connects while the provider is off is closed the same way
      const refused = await FakeDialInMachine.connect({
        url: wsUrl,
        credential: m.credential,
        hello: { revision: "r1", outsideSandbox: true },
      }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(refused?.message).toContain(`closed before ready: ${DEVICE_CLOSE_PROVIDER_OFF}`);
    } finally {
      await switchProvider(orgId, true);
    }
    // on again: the machine's next connect gets the owed stop and confirms it
    const again = await connect(m);
    await stopDelivered(m.deviceId, again);
  });

  it("a switch-off whose transaction rolls back owes nothing and keeps the machine", async () => {
    const m = await placed();
    const seen = spyOnOutbox();
    const since = (await sql<{ t: Date }>`SELECT clock_timestamp() AS t`.execute(raw)).rows[0]?.t;
    const rolledBack = await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await configs().put(orgId, PROVIDER, { enabled: false }, ownerId);
        throw new Error("rolled back");
      }),
    ).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(rolledBack?.message).toBe("rolled back");
    expect(seen.map((j) => j.name)).toContain(DEVICE_PROVIDER_OFF_JOB);
    expect(await placements(m.deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
    const outboxRows = await sql<{ n: string }>`SELECT count(*) AS n FROM capybara.outbox
      WHERE job_name = ${DEVICE_PROVIDER_OFF_JOB} AND created_at >= ${since}`.execute(raw);
    expect(Number(outboxRows.rows[0]?.n)).toBe(0);
    // the machine still serves the device: the running service answers through it
    expect(await m.ensure()).toMatchObject({ state: "running" });
  });

  it("without the close notice, the machine's next event closes it with 4004 and owes its stops", async () => {
    const m = await placed();
    // switched off behind the kernel's back: no owed stop, no close notice
    await sql`UPDATE capybara.component_org_switches SET enabled = false
      WHERE kind = 'extension' AND component_id = ${PROVIDER} AND org_id = ${orgId}`.execute(raw);
    try {
      let closed: { code: number } | null = null;
      void m.machine.closed.then((c) => {
        closed = c;
      });
      await waitFor(
        async () => {
          if (closed !== null) return true;
          await m.machine.send({ type: "noop" }).catch(() => {});
          return false;
        },
        15_000,
        "closed on an event",
      );
      expect((closed as { code: number } | null)?.code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
      expect(await owed(m.deviceId)).toBe(true);
    } finally {
      await enableExtensions(raw, orgId, PROVIDER);
    }
  });

  it("without the close notice, the connection's periodic check closes it with 4004", async () => {
    const gw = k.app.get(DialInGateway);
    // pings (which run the periodic check) every half second on the connection made next
    gw.pingIntervalMs = 500;
    const m = await placed();
    await sql`UPDATE capybara.component_org_switches SET enabled = false
      WHERE kind = 'extension' AND component_id = ${PROVIDER} AND org_id = ${orgId}`.execute(raw);
    try {
      // the next ping re-checks the credential and the provider
      gw.reauthEveryMs = 0;
      expect((await m.machine.closed).code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
      await waitFor(() => owed(m.deviceId), 10_000, "stops owed");
    } finally {
      await enableExtensions(raw, orgId, PROVIDER);
    }
  });

  it("a device provider's revision grant revoked owes the stops of its devices' host services in every org", async () => {
    // a provider known only by its devices and its grant (no install record: it may be running)
    const plugin = `prov-${randomUUID().slice(0, 8)}`;
    const revision = {
      plugin,
      version: "1.0.0",
      sha512: createHash("sha512").update(plugin).digest("hex"),
    };
    await asPlatform("grant a test provider revision", () =>
      k.app.get(ExtensionRevisionGrants).record({
        revision,
        purposes: [{ key: "permissions.kv", zh: "缓存", en: "Caches" }],
        realms: {},
        reviewHash: `review-${plugin}`,
        approvalScope: { mode: "all" },
        source: "review",
        publisher: { evidence: "none" },
        approvedBy: ownerId,
      }),
    );
    const deviceIds: string[] = [];
    for (const org of [orgId, otherOrgId]) {
      const id = randomUUID();
      deviceIds.push(id);
      await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, name, provider)
        VALUES (${id}, ${org}, 'personal', ${ownerId}, ${`Box ${id.slice(0, 8)}`}, ${plugin})`.execute(
        raw,
      );
      await sql`INSERT INTO capybara.device_host_services (org_id, device_id, extension, service)
        VALUES (${org}, ${id}, ${EXT}, 'echo-host')`.execute(raw);
    }
    const seen = spyOnOutbox();
    await asPlatform("revoke the provider's grant", () =>
      k.app.get(ExtensionRevocations).revoke(revision, { accountId: ownerId }),
    );
    for (const id of deviceIds) expect(await owed(id)).toBe(true);
    expect(seen).toEqual(
      expect.arrayContaining([{ name: DEVICE_PROVIDER_OFF_JOB, data: { provider: plugin } }]),
    );
  });

  // last: the provider stays disabled on the deployment
  it("disabling the device provider on the deployment owes the stops in every org and closes every machine with 4004", async () => {
    const m = await placed();
    const other = await placed(otherOrgId);
    await asPlatform("the super admin disables the provider", () =>
      k.app.get(ExtensionAdminOps).disable(PROVIDER, null),
    );
    expect(await owed(m.deviceId)).toBe(true);
    expect(await owed(other.deviceId)).toBe(true);
    expect((await m.machine.closed).code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
    expect((await other.machine.closed).code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
  });
});
