import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DEVICE_HOST_KEY_PREFIX,
  DeviceAccessError,
  type DevicePersonScope,
  deviceServiceFilesDigest,
  type MachineConsent,
} from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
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
import { HostServiceAccess } from "../../src/device-access/host-services.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import {
  type ApprovalScope,
  ExtensionRevisionGrants,
  fullAccessKey,
  grantCoversHostServiceLocked,
  purposesDigest,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { type GrantSurface, leaseStateOf } from "../../src/extensions/revocation-leases.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  createOrgWithProviders,
  enableExtensions,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { approveFixture, hostCeiling, hostMachine } from "./host-fixture.js";

/**
 * The machine's consent as the kernel records it, and the host service stops it owes (device
 * model simplification design §6.2, §6.9; phase 1 plan, task 12): a consent report in the hello or
 * in a mid-connection `consent` event is stored when its revision is higher, audited, and owes the
 * stop of every host service it withdraws; `hostServices:false` refuses the next start without
 * reaching the machine. Revoking an extension's revision grant, or its
 * `permissions.deviceaccess.host:*` key, owes the stop of the host services it covered, in the
 * revoking transaction.
 */

const EXT = "fake-device-access";
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const KEY = `${EXT}.echo-host`;
const HOST_KEY = `${DEVICE_HOST_KEY_PREFIX}echo-host`;
const _DIGEST = deviceServiceFilesDigest(echoHostServiceSpec().files);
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
let ownerId: string;
let orgId: string;
let wsUrl: string;
let access: DeviceAccessService;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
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
  const service = k.app.get(DeviceAccessService);
  access = new Proxy(service, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      return typeof value === "function"
        ? (...args: unknown[]) => withOrgScope(orgId, () => value.apply(target, args))
        : value;
    },
  });
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in", EXT);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  wsUrl = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterEach(async () => {
  for (const m of open.splice(0)) await m.close();
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const consentOf = (over: Partial<MachineConsent> = {}): MachineConsent => ({
  ...hostCeiling,
  ...over,
});

interface Member {
  accountId: string;
  login: string;
  req: Req;
}

const newMember = async (): Promise<Member> => {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  return { accountId, login, req: await session(k, login) };
};

/** Signs a machine in to the device (a new credential replaces the device's previous machine). */
const signIn = (accountId: string, deviceId: string) =>
  withOrgScope(orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const issued = await k.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "darwin",
        arch: "arm64",
        programVersion: "0.1.0",
      });
      return issued;
    }),
  );

/**
 * Connects a fake machine with `credential`; its hello reports `consent`. `before` runs ahead of
 * the machine's answer to each request (a test holding a start). The ops it was asked, in order.
 */
async function connectMachine(
  deviceId: string,
  credential: { credential: string; machineId: string },
  consent: MachineConsent | undefined,
  before?: (body: unknown) => Promise<void>,
) {
  const requests: string[] = [];
  const machine = await FakeDialInMachine.connect({
    url: wsUrl,
    credential: credential.credential,
    hello: { ...(consent !== undefined && { consent }) },
  });
  open.push(machine);
  const handler = hostMachine(deviceId, credential.machineId, EXT);
  machine.onRequest(async (body) => {
    const op = (body as { op?: unknown }).op;
    if (typeof op === "string") requests.push(op);
    await before?.(body);
    return handler(body);
  });
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(deviceId))) !== null,
    10_000,
    "lease held",
  );
  return { machine, requests };
}

/** A connected fake machine of a new member's device, whose hello reports `consent`. */
async function machineWith(
  consent: MachineConsent | undefined,
  before?: (body: unknown) => Promise<void>,
) {
  const me = await newMember();
  const deviceId = await withOrgScope(orgId, () =>
    k.app
      .get(TransactionHost)
      .run(
        async () =>
          (
            await k.app
              .get(DevicesService)
              .createDialIn(orgId, me.accountId, "fake-dial-in", `Box ${randomUUID().slice(0, 6)}`)
          ).id,
      ),
  );
  const credential = await signIn(me.accountId, deviceId);
  const { machine, requests } = await connectMachine(deviceId, credential, consent, before);
  const at: DevicePersonScope = {
    person: issuePersonHandle(
      orgId,
      me.accountId,
      undefined,
      undefined,
      accountAuthority({ accountId: me.accountId, conversationId: null }),
    ),
    deviceId,
  };
  return { me, deviceId, credential, machine, requests, at };
}

/** Starts the host service on the machine (its consent set on the fake machine). */
async function started(consent: MachineConsent | undefined = consentOf()) {
  const m = await machineWith(consent);
  await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
  setFakeHostConsent(m.deviceId, KEY, true);
  expect(await access.ensureHostService(CALLER, m.at, echoHostServiceSpec())).toMatchObject({
    state: "running",
  });
  expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
  return m;
}

const placements = (deviceId: string) =>
  db
    .selectFrom("device_host_services")
    .select(["extension", "service", "stop_owed_at"])
    .where("device_id", "=", deviceId)
    .execute();

const stored = (deviceId: string) =>
  db
    .selectFrom("device_machines")
    .select(["consent", "consent_revision"])
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();

const consentAudits = (deviceId: string) =>
  db
    .selectFrom("audit_events")
    .select(["actor_account_id", "detail"])
    .where("action", "=", "device.consent_reported")
    .where("target", "=", deviceId)
    .orderBy("at")
    .execute();

/** Waits until the machine stopped the host service and its placement row is gone. */
async function stoppedOn(deviceId: string): Promise<void> {
  await waitFor(async () => !fakeHostServiceRunning(deviceId, KEY), 30_000, "host service stopped");
  await waitFor(async () => (await placements(deviceId)).length === 0, 10_000, "placement removed");
}

/** Sends a consent event and waits until the kernel stored its revision. */
async function report(m: { machine: FakeDialInMachine; deviceId: string }, c: MachineConsent) {
  await m.machine.send({ type: "consent", consent: c });
  await waitFor(
    async () => (await stored(m.deviceId)).consent_revision === c.revision,
    10_000,
    "consent recorded",
  );
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DeviceAccessError);
    return { code: (e as DeviceAccessError).code, message: (e as DeviceAccessError).message };
  }
  throw new Error("expected a DeviceAccessError");
};

describe("machine consent reports", () => {
  it("records the hello's consent and audits it", async () => {
    const { me, deviceId } = await machineWith(consentOf({ revision: 3 }));
    await waitFor(async () => (await stored(deviceId)).consent_revision === 3, 10_000, "stored");
    expect((await stored(deviceId)).consent).toEqual(consentOf({ revision: 3 }));
    const audits = await consentAudits(deviceId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_account_id: me.accountId,
      detail: { deviceId, revision: 3, hostServices: true },
    });
  });

  it("a device report cannot grant consent for a service", async () => {
    const m = await machineWith(consentOf());
    setFakeHostConsent(m.deviceId, KEY, true);
    await report(m, consentOf({ revision: 2 }));
    await expect(
      access.ensureHostService(CALLER, m.at, echoHostServiceSpec()),
    ).rejects.toMatchObject({ code: "host_consent_missing" });
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
  });
  it("a consent event setting hostServices to never stops the running service and refuses the next start", async () => {
    const m = await started();
    await report(m, consentOf({ revision: 2, hostServices: false }));
    // (2) the running host service is owed a stop, delivered to the machine
    await stoppedOn(m.deviceId);
    // (1) the next start is refused by the kernel, without asking the machine anything
    const before = m.requests.length;
    expect(
      await refusal(access.ensureHostService(CALLER, m.at, echoHostServiceSpec())),
    ).toMatchObject({
      code: "host_consent_missing",
    });
    expect(m.requests.slice(before)).toEqual([]);
    expect(await placements(m.deviceId)).toEqual([]);
    // a stop still reaches the machine (no gate on stops)
    await access.stopHostService(CALLER, m.at, "echo-host");
  });

  it("ignores a stale or replayed revision", async () => {
    const m = await started(consentOf({ revision: 5 }));
    // an older report (a late frame of an earlier state) changes nothing
    await m.machine.send({
      type: "consent",
      consent: consentOf({ revision: 4, hostServices: false }),
    });
    // the same revision again (a reconnect's hello) is no change either; a newer one marks the
    // point the kernel reached
    await m.machine.send({ type: "consent", consent: consentOf({ revision: 5 }) });
    await report(m, consentOf({ revision: 6 }));
    expect((await stored(m.deviceId)).consent).toEqual(consentOf({ revision: 6 }));
    expect(
      (await consentAudits(m.deviceId)).map((a) => (a.detail as { revision: number }).revision),
    ).toEqual([5, 6]);
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({ service: "echo-host", stop_owed_at: null }),
    ]);
  });

  it("closes the connection on an invalid consent event, recording nothing", async () => {
    const m = await machineWith(consentOf());
    await waitFor(async () => (await stored(m.deviceId)).consent_revision === 1, 10_000, "stored");
    await m.machine.send({ type: "consent", consent: { revision: 2, hostServices: "maybe" } });
    expect((await m.machine.closed).code).toBe(4400);
    expect((await stored(m.deviceId)).consent_revision).toBe(1);
  });

  it("an event cannot replace the epoch bound to this enrollment", async () => {
    const m = await started(consentOf({ revision: 7 }));
    await m.machine.send({
      type: "consent",
      consent: consentOf({ epoch: "epoch-2", revision: 1, hostServices: false }),
    });
    // The next report on the same socket is a barrier for the refused epoch.
    await report(m, consentOf({ revision: 8, hostServices: false }));
    expect((await stored(m.deviceId)).consent).toEqual(
      consentOf({ revision: 8, hostServices: false }),
    );
    expect(
      (await consentAudits(m.deviceId)).map((a) => (a.detail as { revision: number }).revision),
    ).toEqual([7, 8]);
    await stoppedOn(m.deviceId);
  });

  it("a reconnect cannot replace the enrolled epoch or claim its service stopped", async () => {
    const m = await started(consentOf({ revision: 4 }));
    const closed = consentOf({ epoch: "closed-epoch", revision: 1, hostServices: false });
    await expect(connectMachine(m.deviceId, m.credential, closed)).rejects.toThrow(
      "closed before ready",
    );
    expect((await stored(m.deviceId)).consent).toEqual(consentOf({ revision: 4 }));
    expect(await placements(m.deviceId)).toHaveLength(1);
    const again = await connectMachine(
      m.deviceId,
      m.credential,
      consentOf({ revision: 5, hostServices: false }),
    );
    await stoppedOn(m.deviceId);
    expect(again.requests).toContain("service.stopHost");
  });

  it("a new enrollment cannot acknowledge an old enrollment stop", async () => {
    const m = await started();
    // the machine signs in again (a new credential and machine row, no consent stored yet) and
    // reports a consent that no longer lists the service
    const credential = await signIn(m.me.accountId, m.deviceId);
    const again = await connectMachine(m.deviceId, credential, consentOf());
    expect(await placements(m.deviceId)).toEqual([]);
    expect(
      await db
        .selectFrom("device_enrollment_debts")
        .select(["machine_id", "service"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", m.deviceId)
        .execute(),
    ).toEqual([{ machine_id: m.credential.machineId, service: KEY }]);
    expect(again.requests).not.toContain("service.stopHost");
  });

  it("personalDevices shows a stored consent it cannot read as unknown", async () => {
    const m = await machineWith(consentOf());
    await waitFor(async () => (await stored(m.deviceId)).consent_revision === 1, 10_000, "stored");
    await db
      .updateTable("device_machines")
      .set({ consent: JSON.stringify({ revision: 1 }) })
      .where("device_id", "=", m.deviceId)
      .where("revoked_at", "is", null)
      .execute();
    const mine = await access.personalDevices(CALLER, { orgId, accountId: m.me.accountId });
    expect(mine).toEqual([expect.objectContaining({ deviceId: m.deviceId, hostServices: null })]);
    // an admission fails closed on it
    await expect(access.ensureHostService(CALLER, m.at, echoHostServiceSpec())).rejects.toThrow();
    expect(await placements(m.deviceId)).toEqual([]);
  });

  it("a hello's consent waits for a device writer's authority lock without a deadlock", async () => {
    const m = await machineWith(consentOf());
    await waitFor(async () => (await stored(m.deviceId)).consent_revision === 1, 10_000, "stored");
    const machineId = (
      await db
        .selectFrom("device_machines")
        .select("id")
        .where("device_id", "=", m.deviceId)
        .where("revoked_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;
    // a device writer (as revokeActive): the device's authority lock, then the machine's row
    let commit: () => void = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let locked: () => void = () => {};
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    const writer = withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app.get(PermissionCeilingWrites).lock({ orgId, deviceId: m.deviceId }, "device");
        locked();
        await committing;
        await k.app
          .get(KernelDb)
          .db.updateTable("device_machines")
          .set({ last_seen_at: new Date() })
          .where("id", "=", machineId)
          .execute();
      }),
    );
    try {
      await holding;
      // the hello's record (program facts and a newer consent) meanwhile
      const hello = withOrgScope(orgId, () =>
        k.app
          .get(DialInMachines)
          .recordConnect(
            machineId,
            { version: "0.1.0", os: "darwin", arch: "arm64" },
            consentOf({ revision: 2 }),
          ),
      );
      await waitFor(
        async () =>
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`.execute(raw)
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the hello waits for the authority lock",
      );
      commit();
      // neither is aborted as a deadlock: the hello took no row lock before the authority lock
      await writer;
      await hello;
      expect((await stored(m.deviceId)).consent_revision).toBe(2);
    } finally {
      commit();
      await writer.catch(() => {});
    }
  });

  it("a person-scoped start goes on after its page action returned and its handle was revoked", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    const m = await machineWith(consentOf(), async (body) => {
      const b = body as { op?: string; host?: boolean };
      if (b.op === "service.ensure" && b.host === true) {
        entered();
        await held;
      }
    });
    await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
    setFakeHostConsent(m.deviceId, KEY, true);
    const start = access.ensureHostService(CALLER, m.at, echoHostServiceSpec());
    try {
      await reached;
      // the action handler settled: the kernel revoked its handle
      revokePersonHandle(m.at.person);
      release();
      expect(await start).toMatchObject({ state: "running" });
    } finally {
      release();
    }
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({ service: "echo-host", stop_owed_at: null }),
    ]);
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.host_service.started")
        .where("target", "=", m.deviceId)
        .execute(),
    ).toHaveLength(1);
    // a new call through the revoked handle is refused (the kept-handle case of
    // host-services.test.ts covers a handle kept past its page action too)
    expect(
      (await refusal(access.ensureHostService(CALLER, m.at, echoHostServiceSpec()))).code,
    ).toBe("invalid_request");
  });
});

describe("consent reports across connections", () => {
  it("an old connection's consent write ends before a newer connection takes the lease", async () => {
    const m = await machineWith(consentOf());
    await waitFor(async () => (await stored(m.deviceId)).consent_revision === 1, 10_000, "stored");
    const oldToken = await redis.get(deviceLeaseKey(m.deviceId));
    // a device writer holds the device's authority lock: the old socket's consent write waits
    let commit: () => void = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let locked: () => void = () => {};
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    const writer = withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app.get(PermissionCeilingWrites).lock({ orgId, deviceId: m.deviceId }, "device");
        locked();
        await committing;
      }),
    );
    let newer: Promise<unknown> | undefined;
    try {
      await holding;
      await m.machine.send({ type: "consent", consent: consentOf({ revision: 2 }) });
      await waitFor(
        async () =>
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`.execute(raw)
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the old socket's consent write waits",
      );
      // the same machine connects again (a takeover) with a newer revision
      newer = connectMachine(m.deviceId, m.credential, consentOf({ revision: 3 })).catch(
        (e: unknown) => e,
      );
      expect((await m.machine.closed).code).toBe(4002);
      // the old connection still holds the lease while its consent write runs
      expect(await redis.get(deviceLeaseKey(m.deviceId))).toBe(oldToken);
      commit();
      await writer;
      expect(await newer).not.toBeInstanceOf(Error);
      await waitFor(
        async () => (await stored(m.deviceId)).consent_revision === 3,
        10_000,
        "the new connection's consent recorded",
      );
      expect((await stored(m.deviceId)).consent).toMatchObject({ revision: 3 });
    } finally {
      commit();
      await writer.catch(() => {});
      await newer;
    }
  });
});

describe("host service stops on grant revocation", () => {
  const kv = { key: "permissions.kv", zh: "缓存", en: "Caches" };
  const host = {
    key: HOST_KEY,
    zh: "在电脑上运行回显服务",
    en: "Runs the echo service on the computer",
  };
  const purposes = [
    kv,
    host,
    { key: fullAccessKey("device"), zh: "设备", en: "Device access" },
    { key: fullAccessKey("server"), zh: "服务器", en: "Server access" },
  ];
  const realms = { device: [HOST_KEY], server: [HOST_KEY] };

  async function granted(
    surface: { purposes: typeof purposes; realms: Partial<typeof realms> } = { purposes, realms },
  ): Promise<RevisionIdentity> {
    const revision = {
      plugin: EXT,
      version: `9.${Math.floor(Math.random() * 1e6)}.0`,
      sha512: createHash("sha512").update(randomUUID()).digest("hex"),
    };
    await asPlatform("grant a test revision", () =>
      k.app.get(ExtensionRevisionGrants).record({
        revision,
        ...surface,
        reviewHash: `review-${revision.version}`,
        approvalScope: { mode: "all" },
        source: "review",
        publisher: { evidence: "none" },
        approvedBy: ownerId,
      }),
    );
    return revision;
  }

  /** Recreate a persisted pre-upgrade grant. The grant store now rejects this shape. */
  async function historicalHostGrant() {
    const revision = await granted({ purposes: [kv], realms: {} });
    const rows = [host, kv];
    await sql`UPDATE capybara.extension_revision_grants
      SET keys = ${JSON.stringify(rows.map((row) => row.key))}::jsonb,
          purposes = ${JSON.stringify(rows)}::jsonb, purposes_digest = ${purposesDigest(rows)}
      WHERE plugin = ${revision.plugin} AND version = ${revision.version}
        AND sha512 = ${revision.sha512} AND generation = 1`.execute(raw);
    return revision;
  }

  it("revokeKeys of host key owes stops", async () => {
    const m = await started();
    const revision = await granted();
    // another key alone owes nothing
    await asPlatform("revoke a key", () =>
      k.app.get(ExtensionRevocations).revokeKeys(revision, ["permissions.kv"], { accountId: null }),
    );
    expect(await placements(m.deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
    // the host key: owed in the revoking transaction (rolled back, nothing is owed)
    const rolledBack = new Error("roll back");
    await expect(
      asPlatform("revoke the host key, then roll back", () =>
        k.app.get(TransactionHost).run(async () => {
          await k.app
            .get(ExtensionRevocations)
            .revokeKeys(revision, [HOST_KEY], { accountId: null });
          const owed = await withOrgScope(orgId, () =>
            k.app
              .get(KernelDb)
              .db.selectFrom("device_host_services")
              .select("stop_owed_at")
              .where("device_id", "=", m.deviceId)
              .executeTakeFirstOrThrow(),
          );
          expect(owed.stop_owed_at).not.toBeNull();
          throw rolledBack;
        }),
      ),
    ).rejects.toBe(rolledBack);
    expect(await placements(m.deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
    // committed: delivered to the machine
    await asPlatform("revoke the host key", () =>
      k.app.get(ExtensionRevocations).revokeKeys(revision, [HOST_KEY], { accountId: null }),
    );
    await stoppedOn(m.deviceId);
  });

  /**
   * Runs `test` with the device access seam on the two singletons that decide host services from a
   * grant (the grant store's owed stops and the start check). A unit of grant logic: review,
   * placement and the extension host stay unseamed, so this is not the seam end to end (PR 5's
   * container evidence is).
   */
  async function underSeam(test: () => Promise<void>): Promise<void> {
    const seam = {
      [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [EXT]: { deviceAccessFixture: true } } },
    };
    const seamed = [
      k.app.get(ExtensionRevisionGrants),
      k.app.get(HostServiceAccess),
    ] as unknown as {
      appOptions?: unknown;
    }[];
    const before = seamed.map((service) => service.appOptions);
    for (const service of seamed) service.appOptions = seam;
    try {
      await test();
    } finally {
      seamed.forEach((service, i) => {
        service.appOptions = before[i];
      });
    }
  }

  /** The isolated server's grant: under the seam the host key forces only the device realm. */
  const deviceOnly = {
    purposes: [kv, host, { key: fullAccessKey("device"), zh: "设备", en: "Device access" }],
    realms: { device: [HOST_KEY] },
  };

  /** Asserts the device realm's revocation owes the stop in its own transaction (rolled back). */
  async function deviceRealmRevocationOwes(revision: RevisionIdentity, deviceId: string) {
    const rolledBack = new Error("roll back");
    await expect(
      asPlatform("revoke the device realm, then roll back", () =>
        k.app.get(TransactionHost).run(async () => {
          await k.app
            .get(ExtensionRevocations)
            .revokeKeys(revision, [fullAccessKey("device")], { accountId: null });
          const owed = await withOrgScope(orgId, () =>
            k.app
              .get(KernelDb)
              .db.selectFrom("device_host_services")
              .select("stop_owed_at")
              .where("device_id", "=", deviceId)
              .executeTakeFirstOrThrow(),
          );
          expect(owed.stop_owed_at).not.toBeNull();
          throw rolledBack;
        }),
      ),
    ).rejects.toBe(rolledBack);
    expect(await placements(deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
  }

  it("under the seam, a device-only grant keeps host services until its device realm is revoked (5.1e PR 4)", () =>
    underSeam(async () => {
      const m = await started();
      const revision = await granted(deviceOnly);
      // the host service is covered by the device realm alone: an unrelated revocation owes nothing
      await asPlatform("revoke a key", () =>
        k.app
          .get(ExtensionRevocations)
          .revokeKeys(revision, ["permissions.kv"], { accountId: null }),
      );
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: null }),
      ]);
      expect(
        await asPlatform("read the grant", () =>
          k.app.get(TransactionHost).run(() =>
            grantCoversHostServiceLocked(k.app.get(KernelDb).db, revision, "echo-host", {
              isolatedDeviceAccess: true,
            }),
          ),
        ),
      ).toBe(true);
      // revoking only the device realm withdraws the host key from the lease and owes the stop,
      // in the revoking transaction
      await deviceRealmRevocationOwes(revision, m.deviceId);
      await asPlatform("revoke the device realm", () =>
        k.app
          .get(ExtensionRevocations)
          .revokeKeys(revision, [fullAccessKey("device")], { accountId: null }),
      );
      const live = await asPlatform("read the grant", () =>
        k.app.get(ExtensionRevisionGrants).get(revision),
      );
      expect(leaseStateOf(live as GrantSurface).refused.has(HOST_KEY)).toBe(true);
      expect(
        await asPlatform("read the grant", () =>
          k.app.get(TransactionHost).run(() =>
            grantCoversHostServiceLocked(k.app.get(KernelDb).db, revision, "echo-host", {
              isolatedDeviceAccess: true,
            }),
          ),
        ),
      ).toBe(false);
      await stoppedOn(m.deviceId);
    }));

  it("under the seam, revoking a server realm the grant recorded stops the host services (#2278 L2)", () =>
    underSeam(async () => {
      const m = await started();
      // the review recorded the server realm: without it the server may not place isolated
      const revision = await granted();
      await asPlatform("revoke the server realm", () =>
        k.app
          .get(ExtensionRevocations)
          .revokeKeys(revision, [fullAccessKey("server")], { accountId: null }),
      );
      await stoppedOn(m.deviceId);
    }));

  it("revoking a host key recorded without realms still stops an existing placement", async () => {
    const m = await started();
    const revision = await historicalHostGrant();
    await asPlatform("revoke a host key without recorded realms", () =>
      k.app.get(ExtensionRevocations).revokeKeys(revision, [HOST_KEY], { accountId: null }),
    );
    await stoppedOn(m.deviceId);
  });

  it("whole revoke owes stops", async () => {
    const m = await started();
    const revision = await granted();
    await asPlatform("revoke the grant", () =>
      k.app.get(ExtensionRevocations).revoke(revision, { accountId: null }),
    );
    await stoppedOn(m.deviceId);
  });

  it("org-level revoke owes stops (the super admin permissions route)", async () => {
    const m = await started();
    const revision = await granted();
    const login = `sa-${randomUUID().slice(0, 8)}`;
    await accountsFor(db).createLocal({
      login,
      password: PW,
      displayName: "Platform admin",
      superAdmin: true,
    });
    const res = await (await session(k, login))({
      method: "POST",
      url: `/api/v1/admin/extension-permissions/${EXT}/revoke`,
      payload: { revision: { version: revision.version, sha512: revision.sha512 } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ grant: { state: "revoked" } });
    await stoppedOn(m.deviceId);
  });

  it("a scope replacement owes stops only in the orgs it leaves out", async () => {
    const m = await started();
    const revision = await granted();
    const otherOrg = await createOrg(
      await session(k, "owner"),
      `Other ${randomUUID().slice(0, 6)}`,
    );
    const grants = k.app.get(ExtensionRevisionGrants);
    const replace = (approvalScope: ApprovalScope, reviewHash: string) =>
      asPlatform("replace the approval scope", () =>
        k.app.get(TransactionHost).run(async () => {
          const live = await grants.live(revision);
          if (live === undefined) throw new Error("no live grant");
          return grants.replaceApprovalScope(
            {
              revision,
              purposes,
              realms,
              reviewHash,
              approvalScope,
              source: "review",
              publisher: { evidence: "none" },
              approvedBy: ownerId,
            },
            live,
          );
        }),
      );
    // the next generation keeps the host key and the org: the running service is not stopped
    await replace({ mode: "optional" }, `${revision.version}-optional`);
    expect(await placements(m.deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
    // narrowed to another org: this org's host service stops
    await replace({ mode: "named", orgs: [otherOrg] }, `${revision.version}-named`);
    await stoppedOn(m.deviceId);
  });

  it("a revoke held open across a start refuses it", async () => {
    const revision = await granted();
    // the instance runs this revision (config-declared: its grant is keyed by it)
    const caller: DeviceAccessCaller = {
      ...CALLER,
      revision: { version: revision.version, sha512: revision.sha512 },
    };
    const m = await machineWith(consentOf());
    await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
    setFakeHostConsent(m.deviceId, KEY, true);
    // the revocation's transaction holds the grant row, revokes the host key and owes the stops
    // of the placed services (none yet), then stays open
    let commit: () => void = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let written: () => void = () => {};
    const revoked = new Promise<void>((r) => {
      written = r;
    });
    const revoking = asPlatform("revoke the host key, held open", () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app.get(ExtensionRevocations).revokeKeys(revision, [HOST_KEY], { accountId: null });
        written();
        await committing;
      }),
    );
    try {
      await revoked;
      const start = access.ensureHostService(caller, m.at, echoHostServiceSpec()).then(
        (st) => ({ ok: true as const, st }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      let settled = false;
      void start.then(() => {
        settled = true;
      });
      // the start's grant read waits for the open revocation (the grant row)
      await waitFor(
        async () =>
          settled ||
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`.execute(
                raw,
              )
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the start waits for the revocation",
      );
      expect(settled).toBe(false);
      commit();
      await revoking;
      const outcome = await start;
      expect(outcome.ok).toBe(false);
      expect((outcome as { e: DeviceAccessError }).e).toMatchObject({
        code: "capability_missing",
      });
      expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
      expect(await placements(m.deviceId)).toEqual([]);
    } finally {
      commit();
      await revoking.catch(() => {});
    }
  });

  describe("with the plugin's install record", () => {
    /** Records an install of the plugin whose approved revision is `revision`. */
    async function install(revision: RevisionIdentity, generation = 1) {
      const sha256 = createHash("sha256").update(revision.sha512).digest("hex");
      await sql`INSERT INTO capybara.extension_packages
          (sha256, name, package_name, version, size, section, blob_store, source, source_ref,
           sha512)
        VALUES (${sha256}, ${EXT}, ${`@acme/${EXT}`}, ${revision.version}, 1, '{}', 'pg', 'file',
          'upload', ${revision.sha512})
        ON CONFLICT DO NOTHING`.execute(raw);
      await sql`INSERT INTO capybara.extension_installs
          (name, sha256, version, source, desired_state, approved_version, approved_sha512,
           approved_generation)
        VALUES (${EXT}, ${sha256}, ${revision.version}, 'file', 'enabled', ${revision.version},
          ${revision.sha512}, ${generation})
        ON CONFLICT (name) DO UPDATE SET sha256 = excluded.sha256, version = excluded.version,
          approved_version = excluded.approved_version,
          approved_sha512 = excluded.approved_sha512,
          approved_generation = excluded.approved_generation`.execute(raw);
    }

    afterEach(async () => {
      await sql`DELETE FROM capybara.extension_installs WHERE name = ${EXT}`.execute(raw);
    });

    it.each([false, true])(
      "reconciles a pending provider once under the live grant (reapproved: %s)",
      async (reapproved) => {
        const m = await started();
        const revision = await granted();
        await install(revision);
        await sql`UPDATE capybara.extension_revision_grants
        SET realms = jsonb_set(realms, '{server}', '["execution.provider.unsupported:device-provider@2"]')
        WHERE plugin = ${EXT} AND sha512 = ${revision.sha512}`.execute(raw);
        // Simulate a fresh review committed after the host observed pending placement.
        if (reapproved)
          await sql`UPDATE capybara.extension_revision_grants
        SET realms = ${JSON.stringify(realms)}::jsonb
        WHERE plugin = ${EXT} AND sha512 = ${revision.sha512}`.execute(raw);
        const added = vi.spyOn(k.app.get(OutboxService), "add");
        const reconcile = () =>
          k.app.get(ExtensionRevisionGrants).owePendingProviderStops(revision, 1);
        try {
          await asPlatform("reconcile pending device provider", async () => {
            await k.app.get(TransactionHost).run(async () => {
              await reconcile();
              await reconcile();
            });
            await reconcile();
          });
          const jobs = added.mock.calls.filter(([job]) =>
            job.jobId?.startsWith(`dhs-stop-all-${EXT}-any-`),
          );
          expect(jobs).toHaveLength(reapproved ? 0 : 1);
          if (reapproved) {
            expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
            expect(await placements(m.deviceId)).toEqual([
              expect.objectContaining({ stop_owed_at: null }),
            ]);
          } else await stoppedOn(m.deviceId);
        } finally {
          added.mockRestore();
        }
      },
    );

    it("revoking a grant of a revision the plugin does not run owes nothing", async () => {
      const m = await started();
      const installed = await granted();
      await install(installed);
      const other = await granted();
      await asPlatform("revoke another revision", () =>
        k.app.get(ExtensionRevocations).revoke(other, { accountId: null }),
      );
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: null }),
      ]);
      // the installed revision's grant: its host services stop
      await asPlatform("revoke the installed revision", () =>
        k.app.get(ExtensionRevocations).revoke(installed, { accountId: null }),
      );
      await stoppedOn(m.deviceId);
    });

    it.each([
      { lost: "the host key", nextGrant: () => granted({ purposes: [kv], realms: {} }) },
      { lost: "the realms but keeps the host key", nextGrant: historicalHostGrant },
    ])("a promotion to a revision whose grant drops $lost owes the stop", async ({ nextGrant }) => {
      const m = await started();
      const before = await granted();
      await install(before);
      const next = await nextGrant();
      await asPlatform("promote", () => k.app.get(ExtensionRevisionGrants).promote(next));
      await stoppedOn(m.deviceId);
    });

    /** The caller of an instance running `revision` (config-declared: its grant is keyed by it). */
    const runningAs = (revision: RevisionIdentity): DeviceAccessCaller => ({
      ...CALLER,
      revision: { version: revision.version, sha512: revision.sha512 },
    });

    /** A machine of the owner with the echo host service approved and consented. */
    async function consented() {
      const m = await machineWith(consentOf());
      await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
      setFakeHostConsent(m.deviceId, KEY, true);
      return m;
    }

    it("under the seam, an upgrade starts on device-only grants until the approved one's realm goes (#2278 M1)", () =>
      underSeam(async () => {
        const own = await granted(deviceOnly);
        const caller = runningAs(own);
        // the approved revision differs (an upgrade in progress) and is device-only too: both
        // start checks take the seam's isolated server, as the owed stops do
        const approved = await granted(deviceOnly);
        await install(approved);
        const m = await consented();
        expect(await access.ensureHostService(caller, m.at, echoHostServiceSpec())).toMatchObject({
          state: "running",
        });
        expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
        expect(await placements(m.deviceId)).toEqual([
          expect.objectContaining({ stop_owed_at: null }),
        ]);
        // the approved revision's device realm: owed in the revoking transaction, then refused
        await deviceRealmRevocationOwes(approved, m.deviceId);
        await asPlatform("revoke the device realm", () =>
          k.app
            .get(ExtensionRevocations)
            .revokeKeys(approved, [fullAccessKey("device")], { accountId: null }),
        );
        await stoppedOn(m.deviceId);
        const refused = await refusal(
          access.ensureHostService(caller, m.at, echoHostServiceSpec()),
        );
        expect(refused).toMatchObject({ code: "capability_missing", message: /approved revision/ });
        expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
      }));

    it("under the seam, the running revision's device-only grant decides its start (#2278 M1)", () =>
      underSeam(async () => {
        const own = await granted(deviceOnly);
        const caller = runningAs(own);
        const m = await consented();
        expect(await access.ensureHostService(caller, m.at, echoHostServiceSpec())).toMatchObject({
          state: "running",
        });
        await asPlatform("revoke the device realm", () =>
          k.app
            .get(ExtensionRevocations)
            .revokeKeys(own, [fullAccessKey("device")], { accountId: null }),
        );
        await stoppedOn(m.deviceId);
        const refused = await refusal(
          access.ensureHostService(caller, m.at, echoHostServiceSpec()),
        );
        expect(refused).toMatchObject({ code: "capability_missing", message: /revoked/ });
        expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
      }));

    /** Runs `write` in a transaction held open until the returned `commit` is called. */
    async function heldOpen(write: () => Promise<unknown>) {
      let commit: () => void = () => {};
      const committing = new Promise<void>((r) => {
        commit = r;
      });
      let written: () => void = () => {};
      const ready = new Promise<void>((r) => {
        written = r;
      });
      const done = asPlatform("a write held open", () =>
        k.app.get(TransactionHost).run(async () => {
          await write();
          written();
          await committing;
        }),
      );
      // a write that fails rejects here instead of leaving the test waiting
      await Promise.race([ready, done.then(() => Promise.reject(new Error("committed early")))]);
      return { commit, done };
    }

    /** A start that waits for a row lock another transaction holds, until that one commits. */
    async function startBlocked(caller: DeviceAccessCaller, at: DevicePersonScope) {
      const start = access.ensureHostService(caller, at, echoHostServiceSpec()).then(
        (st) => ({ ok: true as const, st }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      let settled = false;
      void start.then(() => {
        settled = true;
      });
      await waitFor(
        async () =>
          settled ||
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`.execute(
                raw,
              )
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the start waits for the open write",
      );
      expect(settled).toBe(false);
      // wrapped: an async function returning the promise itself would wait for it
      return { start };
    }

    it("a promotion held open across an old revision's start refuses it", async () => {
      const before = await granted();
      await install(before);
      const next = await granted({ purposes: [kv], realms: {} });
      const m = await machineWith(consentOf());
      await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
      setFakeHostConsent(m.deviceId, KEY, true);
      // the promotion to a revision without the host service holds the install row, then stays open
      const promotion = await heldOpen(() => k.app.get(ExtensionRevisionGrants).promote(next));
      try {
        // a draining instance of the old revision starts the service meanwhile
        const { start } = await startBlocked(runningAs(before), m.at);
        promotion.commit();
        await promotion.done;
        const outcome = await start;
        expect(outcome.ok).toBe(false);
        expect((outcome as { e: DeviceAccessError }).e).toMatchObject({
          code: "capability_missing",
        });
        expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
        expect(await placements(m.deviceId)).toEqual([]);
      } finally {
        promotion.commit();
        await promotion.done.catch(() => {});
      }
    });

    it("a scope replacement held open across a start lets it through on the new generation", async () => {
      // no install record (a config-declared revision): the start waits on the grant row itself
      const revision = await granted();
      const m = await machineWith(consentOf());
      await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
      setFakeHostConsent(m.deviceId, KEY, true);
      const grants = k.app.get(ExtensionRevisionGrants);
      // the replacement retires the live generation and records the next one, then stays open
      const replacement = await heldOpen(async () => {
        const live = await grants.live(revision);
        if (live === undefined) throw new Error("no live grant");
        await grants.replaceApprovalScope(
          {
            revision,
            purposes,
            realms,
            reviewHash: `${revision.version}-optional`,
            approvalScope: { mode: "optional" },
            source: "review",
            publisher: { evidence: "none" },
            approvedBy: ownerId,
          },
          live,
        );
      });
      try {
        const { start } = await startBlocked(runningAs(revision), m.at);
        replacement.commit();
        await replacement.done;
        // the wait ended on the retired generation; the read again sees its live successor
        expect(await start).toMatchObject({ ok: true, st: { state: "running" } });
      } finally {
        replacement.commit();
        await replacement.done.catch(() => {});
      }
    });

    it("a refused start of other files owes the stop of the service running on the old ones", async () => {
      const installed = await granted();
      await install(installed);
      // an instance of a revision that is not the installed one, still serving
      const draining = await granted();
      const caller = runningAs(draining);
      const m = await machineWith(consentOf());
      await approveFixture(db, orgId, m.deviceId, m.me.accountId, KEY, echoHostServiceSpec());
      setFakeHostConsent(m.deviceId, KEY, true);
      expect(await access.ensureHostService(caller, m.at, echoHostServiceSpec())).toMatchObject({
        state: "running",
      });
      // its grant is revoked: not the installed revision, so the revocation owes nothing itself
      await asPlatform("revoke the draining revision", () =>
        k.app.get(ExtensionRevocations).revoke(draining, { accountId: null }),
      );
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: null }),
      ]);
      // a start of other files by that instance is refused, and the old process's stop is owed
      const v2 = {
        ...echoHostServiceSpec(),
        files: { "echo.mjs": new TextEncoder().encode("// v2\n") },
      };
      // A different digest needs its own decision before checking the revoked capability.
      expect((await refusal(access.ensureHostService(caller, m.at, v2))).code).toBe(
        "host_consent_missing",
      );
      await db
        .updateTable("device_owner_consents")
        .set({ files_digest: deviceServiceFilesDigest(v2.files) })
        .where("org_id", "=", orgId)
        .where("device_id", "=", m.deviceId)
        .where("kind", "=", "service")
        .executeTakeFirstOrThrow();
      expect((await refusal(access.ensureHostService(caller, m.at, v2))).code).toBe(
        "host_service_restarting",
      );
      await stoppedOn(m.deviceId);
    });
  });
});
