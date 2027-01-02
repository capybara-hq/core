import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type ConversationTarget,
  DEVICE_CLOSE_PROVIDER_OFF,
  DEVICE_HOST_KEY_PREFIX,
  DeviceAccessError,
  DialInAnswerTimeoutError,
  type MachineConsent,
  parseServiceAdmission,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
  fakeHostServiceHandler,
  fakeHostServiceRunning,
  setFakeHostConsent,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { Job, type Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { conversationTopic, EventLog } from "../../src/conversations/event-log.js";
import {
  EXTERNAL_CALL_JOBS,
  externalCallJob,
} from "../../src/conversations/external/external-calls.js";
import { ExternalCallsProcessor } from "../../src/conversations/external/external-calls.processor.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { localStartReviews } from "../../src/conversations/external/local-start-reviews.js";
import { dropDeliveryTx } from "../../src/conversations/external/service/delivery.js";
import {
  classifyLocalMessageError,
  stoppedTurnFinished,
} from "../../src/conversations/external/service/delivery-local.js";
import {
  currentLocalReadBinding,
  revalidateLocalReadBinding,
} from "../../src/conversations/external/service/local-read-binding.js";
import { currentLocalReadTurn } from "../../src/conversations/external/service/local-read-turn.js";
import {
  callLocalReadProvider,
  prepareGatewayReadGuard,
  prepareServingLocalRead,
} from "../../src/conversations/external/service/local-reads.js";
import { openWindows } from "../../src/conversations/external/service/send-window.js";
import { deliveryLockKey } from "../../src/conversations/external/service/shared.js";
import { sendInTx, stopInTx } from "../../src/conversations/external/service/writes.js";
import { TITLE_QUEUE, type TitleJob } from "../../src/conversations/titles.js";
import { busChannel } from "../../src/ctx/bus.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import { HostServiceGate, lockHostDevice } from "../../src/device-access/host-gate.js";
import { HostIntents, hostPlan, unpack } from "../../src/device-access/host-intents.js";
import { HostPlacements } from "../../src/device-access/host-placements.js";
import { placementLockKey } from "../../src/device-access/host-services/errors.js";
import { HostServiceAccess } from "../../src/device-access/host-services.js";
import { endLocalTree, LocalAdmissions } from "../../src/device-access/local-admissions.js";
import { claimHeldSend, enrollmentKey } from "../../src/device-access/local-send-claim.js";
import { issuePersonHandle } from "../../src/device-access/person-handles.js";
import { readLockedRestartProjection } from "../../src/device-access/restart/locked.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { changeAuthority } from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { requireEnrollment, serverAllows, staleDecision } from "../../src/devices/owner-consent.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { deviceLeaseKey, deviceResKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import {
  OUTBOX_DISPATCH_FAILS,
  OutboxDispatcher,
} from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { publishConversationState } from "../../src/invalidation/audiences.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import type { KernelOverride } from "../../src/overrides.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { TitleProcessor } from "../../src/runtime/run-processors.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { installObservationProvider } from "../dial-in/observation-plugin.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { captureProviderRequests } from "../helpers/provider-capture.js";
import {
  createOrgWithProviders,
  enableExtensions,
  gate,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { approveFixture, hostCeiling, hostMachine } from "./host-fixture.js";

/**
 * Host service stops across replicas (device model simplification phase 1, review focus 5):
 * replica A runs only the api role; replica B runs the worker and gateway roles and holds the
 * machines' connections. A change on A (a grant revocation, an org switch-off) owes the stop in
 * its own transaction (an outbox row) and B's worker delivers it over B's socket; the machine
 * confirms it and the placement row goes. A consent report reaching B is read by an admission on
 * A from PG.
 */

const EXT = "fake-device-access";
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const KEY = `${EXT}.echo-host`;
const HOST_KEY = `${DEVICE_HOST_KEY_PREFIX}echo-host`;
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
let a: TestKernel;
let b: TestKernel;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let ownerId: string;
let orgId: string;
let holdTitles = true;
const open: FakeDialInMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  const config = (roles: string[]) =>
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles,
        extensions: [
          MODEL_FAKE,
          FAKE_DEVICE_ACCESS,
          fileURLToPath(
            new URL("../fixtures/extensions/fake-local-target/index.ts", import.meta.url),
          ),
        ],
        devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
      },
    );
  const overrides: KernelOverride[] = [
    { provide: OUTBOX_DISPATCH_FAILS, useValue: (queue) => holdTitles && queue === TITLE_QUEUE },
  ];
  const boot = {
    overrides,
    bootstrap: { dir: bootstrap.dir },
    bootstrapManifest: bootstrap.manifest,
  };
  b = await startKernel(config(["api", "worker", "gateway"]), boot);
  a = await startKernel(config(["api"]), boot);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(b, await session(b, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in", EXT, "local-agents");
  await waitFor(async () => b.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  await waitFor(async () => a.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
});

afterEach(async () => {
  holdTitles = true;
  for (const m of open.splice(0)) await m.close();
});

afterAll(async () => {
  await a?.close();
  await b?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/**
 * Connects a fake machine for the device to replica B (the gateway); `programRunId` names the run
 * of its program (a fresh one unless given).
 */
async function connectToB(
  device: { deviceId: string; machineId: string; credential: string },
  consent?: MachineConsent,
  programRunId?: string,
): Promise<FakeDialInMachine> {
  const machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${b.port}/device/connect`,
    credential: device.credential,
    ...(programRunId !== undefined && { programRunId }),
    hello: { consent: consent ?? hostCeiling },
  });
  open.push(machine);
  machine.onRequest(hostMachine(device.deviceId, device.machineId, EXT));
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(device.deviceId))) !== null,
    10_000,
    "lease held",
  );
  return machine;
}

/**
 * A new member's device with its machine connected to B, and the host service started through
 * `via` (B unless named).
 */
async function placed(
  opts: { via?: TestKernel; consent?: MachineConsent; programRunId?: string } = {},
) {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (await accountsFor(db).createLocal({ login, password: PW, displayName: "Dev" }))
    .id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const device = await withOrgScope(orgId, () =>
    b.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await b.app
        .get(DevicesService)
        .createDialIn(orgId, accountId, "fake-dial-in", `Box ${login}`);
      const issued = await b.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "darwin",
        arch: "arm64",
        programVersion: "0.1.0",
      });
      return { deviceId, credential: issued.credential, machineId: issued.machineId };
    }),
  );
  const machine = await connectToB(device, opts.consent, opts.programRunId);
  await approveFixture(db, orgId, device.deviceId, accountId, KEY, echoHostServiceSpec());
  setFakeHostConsent(device.deviceId, KEY, true);
  const at = {
    person: issuePersonHandle(
      orgId,
      accountId,
      undefined,
      undefined,
      accountAuthority({ accountId: accountId, conversationId: null }),
    ),
    deviceId: device.deviceId,
  };
  const ensure = (via: TestKernel, caller = CALLER) =>
    withOrgScope(orgId, () =>
      via.app.get(DeviceAccessService).ensureHostService(caller, at, echoHostServiceSpec()),
    );
  expect(await ensure(opts.via ?? b)).toMatchObject({ state: "running" });
  expect(fakeHostServiceRunning(device.deviceId, KEY)).toBe(true);
  return { ...device, machine, ensure, login, accountId };
}

/**
 * The installed revision: a live grant (recorded on A) of a revision of the extension that covers
 * its host service, made the install's approved revision (its package and install record), so the
 * plugin runs it as far as the kernel knows and a change of its grant owes the stops.
 */
async function granted(): Promise<RevisionIdentity> {
  const revision = {
    plugin: EXT,
    version: `9.${Math.floor(Math.random() * 1e6)}.0`,
    sha512: createHash("sha512").update(randomUUID()).digest("hex"),
  };
  const grant = await asPlatform("grant a test revision", () =>
    a.app.get(ExtensionRevisionGrants).record({
      revision,
      purposes: [
        { key: "permissions.kv", zh: "缓存", en: "Caches" },
        { key: HOST_KEY, zh: "在电脑上运行回显服务", en: "Runs the echo service on the computer" },
        { key: fullAccessKey("device"), zh: "设备", en: "Device access" },
        { key: fullAccessKey("browser"), zh: "浏览器", en: "Browser access" },
        { key: fullAccessKey("server"), zh: "服务器", en: "Server access" },
      ],
      realms: { device: [HOST_KEY], server: [HOST_KEY], browser: ["client"] },
      reviewHash: `review-${revision.version}`,
      approvalScope: { mode: "all" },
      source: "review",
      publisher: { evidence: "none" },
      approvedBy: ownerId,
    }),
  );
  const sha256 = createHash("sha256").update(revision.sha512).digest("hex");
  await sql`INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref, sha512)
    VALUES (${sha256}, ${EXT}, ${`@acme/${EXT}`}, ${revision.version}, 1, '{}', 'pg', 'file',
      'upload', ${revision.sha512})`.execute(raw);
  await sql`INSERT INTO capybara.extension_installs
      (name, sha256, version, source, desired_state, approved_version, approved_sha512,
       approved_generation)
    VALUES (${EXT}, ${sha256}, ${revision.version}, 'file', 'enabled', ${revision.version},
      ${revision.sha512}, ${grant.generation})
    ON CONFLICT (name) DO UPDATE SET sha256 = excluded.sha256, version = excluded.version,
      approved_version = excluded.approved_version, approved_sha512 = excluded.approved_sha512,
      approved_generation = excluded.approved_generation`.execute(raw);
  return revision;
}

const placements = (deviceId: string) =>
  db
    .selectFrom("device_host_services")
    .select(["service", "stop_owed_at"])
    .where("device_id", "=", deviceId)
    .execute();

/** Waits until the machine received `service.stop` for the service and its row is gone. */
async function stopDelivered(m: { deviceId: string; machine: FakeDialInMachine }) {
  await waitFor(
    async () =>
      m.machine.requests.some(
        (r) =>
          (r as { op?: unknown }).op === "service.stopHost" &&
          (r as { service?: unknown }).service === KEY,
      ),
    30_000,
    "the machine received service.stop",
  );
  await waitFor(
    async () => (await placements(m.deviceId)).length === 0,
    10_000,
    "placement removed",
  );
  expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
}

describe("host service stops across replicas", () => {
  it("revocation on replica A stops the host service placed through replica B", async () => {
    const m = await placed();
    const revision = await granted();
    await asPlatform("revoke on replica A", () =>
      a.app.get(ExtensionRevocations).revoke(revision, { accountId: ownerId }),
    );
    await stopDelivered(m);
  });

  it.each(["device", "server"] as const)(
    "losing %s full access stops the host service across replicas",
    async (realm) => {
      const m = await placed();
      const revision = await granted();
      await asPlatform("revoke full access", () =>
        a.app
          .get(ExtensionRevocations)
          .revokeKeys(revision, [fullAccessKey(realm)], { accountId: ownerId }),
      );
      await stopDelivered(m);
    },
  );

  it.each(["calling", "approved"] as const)(
    "refuses a restart when the %s revision loses device full access",
    async (which) => {
      const m = await placed();
      const revision = await granted();
      const approved = which === "approved" ? await granted() : revision;
      await asPlatform("revoke device full access", () =>
        a.app
          .get(ExtensionRevocations)
          .revokeKeys(approved, [fullAccessKey("device")], { accountId: ownerId }),
      );
      await stopDelivered(m);
      await expect(m.ensure(b, { ...CALLER, revision })).rejects.toMatchObject({
        code: "capability_missing",
      });
      expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(false);
      expect(await placements(m.deviceId)).toEqual([]);
    },
  );

  it("keeps the host service running when browser full access is revoked", async () => {
    const m = await placed();
    const revision = await granted();
    await asPlatform("revoke browser full access", () =>
      a.app
        .get(ExtensionRevocations)
        .revokeKeys(revision, [fullAccessKey("browser")], { accountId: ownerId }),
    );
    expect(await placements(m.deviceId)).toEqual([expect.objectContaining({ stop_owed_at: null })]);
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
  });

  it("retiring the last device forcing key stops the host service across replicas", async () => {
    const m = await placed();
    const revision = await granted();
    await asPlatform("retire device full access", () =>
      a.app.get(ExtensionRevisionGrants).retireForcing(revision, "device", HOST_KEY, ownerId),
    );
    await stopDelivered(m);
  });

  it("revoking the host key on replica A stops it on replica B's machine", async () => {
    const m = await placed();
    const revision = await granted();
    await asPlatform("revoke the host key on replica A", () =>
      a.app.get(ExtensionRevocations).revokeKeys(revision, [HOST_KEY], { accountId: ownerId }),
    );
    await stopDelivered(m);
  });

  it("a host service started through replica A is stopped by a revocation on replica A", async () => {
    // A runs no gateway: its start reaches the machine over B's socket, and so does the stop
    const m = await placed({ via: a });
    const revision = await granted();
    await asPlatform("revoke on replica A", () =>
      a.app.get(ExtensionRevocations).revoke(revision, { accountId: ownerId }),
    );
    await stopDelivered(m);
  });

  it("a stop owed while the machine is away reaches it when it connects to replica B again", async () => {
    const m = await placed();
    await m.machine.close();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      15_000,
      "machine released",
    );
    const revision = await granted();
    await asPlatform("revoke on replica A", () =>
      a.app.get(ExtensionRevocations).revoke(revision, { accountId: ownerId }),
    );
    // owed, kept while the machine is away
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({ stop_owed_at: expect.any(Date) }),
    ]);
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
    const again = await connectToB(m);
    await stopDelivered({ deviceId: m.deviceId, machine: again });
  });

  it("an org switch-off on replica A stops the host service on replica B's machine", async () => {
    const m = await placed();
    const configs = a.app.get(OrgExtensionConfigs);
    await withOrgScope(orgId, () => configs.put(orgId, EXT, { enabled: false }, ownerId));
    try {
      await stopDelivered(m);
    } finally {
      await withOrgScope(orgId, () => configs.put(orgId, EXT, { enabled: true }, ownerId));
    }
  });

  it("switching the device provider off on replica A closes the machine on replica B with 4004", async () => {
    const m = await placed();
    const configs = a.app.get(OrgExtensionConfigs);
    await withOrgScope(orgId, () =>
      configs.put(orgId, "fake-dial-in", { enabled: false }, ownerId),
    );
    try {
      // owed in A's transaction; B (the only gateway) closes its socket on the notice
      expect((await m.machine.closed).code).toBe(DEVICE_CLOSE_PROVIDER_OFF);
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: expect.any(Date) }),
      ]);
    } finally {
      // Socket closure can precede the last withdrawal page on B. Re-enable only
      // once the worker has retired the old authority, before stop delivery.
      await waitFor(
        async () =>
          (
            await db
              .selectFrom("device_withdrawals")
              .select("state")
              .where("org_id", "=", orgId)
              .where("scope", "=", "org-provider")
              .where("provider", "=", "fake-dial-in")
              .executeTakeFirstOrThrow()
          ).state === "complete",
        30_000,
        "replica B completed the provider withdrawal",
      );
      await withOrgScope(orgId, () =>
        configs.put(orgId, "fake-dial-in", { enabled: true }, ownerId),
      );
    }
    // on again: the machine's next connect to B gets the owed stop
    const again = await connectToB(m);
    await stopDelivered({ deviceId: m.deviceId, machine: again });
  });

  it("a consent report through replica B refuses the next start on replica A and stops the running one", async () => {
    const consent: MachineConsent = hostCeiling;
    const m = await placed({ consent });
    await m.machine.send({
      type: "consent",
      consent: { ...consent, revision: 2, hostServices: false },
    });
    await stopDelivered(m);
    const before = m.machine.requests.length;
    const refused = await m.ensure(a).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(DeviceAccessError);
    expect(refused).toMatchObject({
      code: "host_consent_missing",
    });
    // refused on A from the consent in PG: no service op reached the machine
    expect(
      m.machine.requests
        .slice(before)
        .filter((r) => String((r as { op?: unknown }).op).startsWith("service.")),
    ).toEqual([]);
  });
});

/** A new program run alone cannot settle an earlier placement. The original
 * enrollment must still acknowledge its exact retired placement before replacement.
 */
describe("host services across a program restart", () => {
  const started = (deviceId: string) =>
    db
      .selectFrom("device_host_services")
      .select(["started_at", "stop_owed_at"])
      .where("device_id", "=", deviceId)
      .execute();
  /** The machine goes away; `stopped`: its program ended and stopped its host services. */
  async function away(
    m: { deviceId: string; machineId: string; machine: FakeDialInMachine },
    stopped: boolean,
  ) {
    if (stopped) {
      const row = await db
        .selectFrom("device_host_services")
        .select("placement_id")
        .where("device_id", "=", m.deviceId)
        .executeTakeFirstOrThrow();
      await fakeHostServiceHandler(
        m.deviceId,
        EXT,
        undefined,
        m.machineId,
      )({
        op: "service.stopHost",
        machineId: m.machineId,
        placementId: row.placement_id,
        service: KEY,
      });
    }
    await m.machine.close();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      15_000,
      "machine released",
    );
  }

  it("keeps the old placement until an exact stop receipt after a program restart", async () => {
    const m = await placed({ via: a, programRunId: "run-1" });
    expect(await started(m.deviceId)).toEqual([
      { started_at: expect.any(Date), stop_owed_at: null },
    ]);
    await away(m, true);
    // nothing proved otherwise while the machine is away
    expect(await started(m.deviceId)).toHaveLength(1);
    // the kernel sends its ready only after it recorded the hello
    const again = await connectToB(m, undefined, "run-2");
    expect(await started(m.deviceId)).toHaveLength(1);
    await withOrgScope(orgId, () =>
      a.app.get(DeviceAccessService).stopHostService(
        CALLER,
        {
          person: issuePersonHandle(
            orgId,
            m.accountId,
            undefined,
            undefined,
            accountAuthority({ accountId: m.accountId, conversationId: null }),
          ),
          deviceId: m.deviceId,
        },
        "echo-host",
      ),
    );
    expect(again.requests).toContainEqual(
      expect.objectContaining({ op: "service.stopHost", machineId: m.machineId, service: KEY }),
    );
    expect(await started(m.deviceId)).toEqual([]);
    expect(await m.ensure(a)).toMatchObject({ state: "running" });
    expect(
      again.requests.some(
        (r) =>
          (r as { op?: unknown }).op === "service.ensure" &&
          (r as { host?: unknown }).host === true,
      ),
    ).toBe(true);
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
    expect(await started(m.deviceId)).toEqual([
      { started_at: expect.any(Date), stop_owed_at: null },
    ]);
  });

  it("a reconnect of the same program run keeps the placement", async () => {
    const m = await placed({ programRunId: "run-1" });
    // a network loss: the service keeps running on the machine
    await away(m, false);
    await connectToB(m, undefined, "run-1");
    expect(await started(m.deviceId)).toEqual([
      { started_at: expect.any(Date), stop_owed_at: null },
    ]);
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
  });
});

it("rejects an unconfirmed local project before target discovery and again at commit", async () => {
  const { deviceId, accountId, login } = await placed({ via: a });
  const project = "repo";
  const path = "/Users/owner/repo";
  await db
    .insertInto("device_projects")
    .values({ device_id: deviceId, created_by: accountId, name: project, path, confirmed_at: null })
    .execute();
  const projectBinding = createHash("sha256")
    .update(JSON.stringify([deviceId, project, path]))
    .digest("hex");
  const send = await session(a, login);
  const clientMessageId = randomUUID();
  const refuse = async (pinned = true) => {
    const response = await send({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        deviceId,
        project,
        ...(pinned && { projectBinding }),
        target: { extension: "local-agents", targetKey: "claude" },
        message: { text: "hello", clientMessageId },
      },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("conflict");
  };
  const provider = await withOrgScope(orgId, () =>
    a.app
      .get(ExtensionPointDefaults)
      .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
  );
  if (!provider) throw Error("missing local target");
  const list = provider.impl.targets.bind(provider.impl);
  const targets = vi.spyOn(provider.impl, "targets");
  const confirm = (confirmed_at: Date | null) =>
    db
      .updateTable("device_projects")
      .set({ confirmed_at })
      .where("device_id", "=", deviceId)
      .where("name", "=", project)
      .execute();
  try {
    await refuse();
    await refuse(false);
    expect(targets).not.toHaveBeenCalled();
    await confirm(new Date());
    targets.mockImplementationOnce(async (call) => {
      const offered = await list(call);
      await confirm(null);
      return offered;
    });
    await refuse();
    expect(targets).toHaveBeenCalledTimes(1);
    expect(
      await db
        .selectFrom("conversations")
        .select("id")
        .where("create_request_id", "=", clientMessageId)
        .execute(),
    ).toEqual([]);
  } finally {
    targets.mockRestore();
  }
});

async function beginLocalStart(
  reply: (admission: ServiceAdmission) => unknown = () => ({ ok: true }),
  beforeEnsure?: () => Promise<void>,
  choices: { model?: string; effort?: string } = {},
  prior?: "approved",
) {
  const programRunId = randomUUID();
  const m = await placed({ via: a, programRunId });
  const service = "local-agents.agents";
  const { deviceId, accountId, machineId } = m;
  setFakeHostConsent(deviceId, service, true);
  if (prior === "approved") await seedPredecessor(m, "ready", true);
  const handle = hostMachine(deviceId, machineId, EXT);
  const received: ServiceAdmission[] = [];
  const stopTimes: number[] = [];
  const respond = async (raw: unknown) => {
    const body = raw as { op: string; name: string; admission?: unknown };
    if (body.op === "service.ensure") await beforeEnsure?.();
    if (body.op === "service.request" && !body.admission && body.name === service) {
      const command = JSON.parse(Buffer.from((raw as { body: string }).body, "base64").toString());
      if (command.op === "stop") {
        stopTimes.push(performance.now());
        return { ok: true, result: { body: Buffer.from('{"ok":true}').toString("base64") } };
      }
    }
    const result = await handle(raw);
    if (body.op !== "service.request" || body.name !== service || !(result as { ok?: boolean }).ok)
      return result;
    const admission = parseServiceAdmission(body.admission);
    received.push(admission);
    return {
      ok: true,
      result: { body: Buffer.from(JSON.stringify(await reply(admission))).toString("base64") },
    };
  };
  m.machine.onRequest(respond);
  const reconnect = async () => {
    await m.machine.close();
    const machine = await connectToB(m, undefined, programRunId);
    machine.onRequest(respond);
    return machine;
  };
  const first = await session(a, m.login),
    second = await session(b, m.login);
  const url = `/api/v1/orgs/${orgId}/conversations`;
  const created = await first({
    method: "POST",
    url: `${url}/first-message`,
    payload: {
      deviceId,
      target: { extension: "local-agents", targetKey: "claude" },
      ...choices,
      message: { text: "hello", clientMessageId: randomUUID(), locale: "en" },
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const {
    conversation: { id: conversationId },
    event: {
      payload: { messageId },
    },
  } = created.json() as { conversation: { id: string }; event: { payload: { messageId: string } } };
  const delivered = async (seq: number) =>
    Number(
      (
        await db
          .selectFrom("conversations")
          .select("external_delivered_seq")
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow()
      ).external_delivered_seq,
    ) === seq;
  const decisions = `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`;
  const redeliver = (seq: number, last = false) =>
    withOrgScope(orgId, () =>
      a.app
        .get(ExternalConversationsService)
        .deliver(
          { orgId, conversationId, seq, call: seq === 1 ? "start" : "send" },
          last,
          AbortSignal.timeout(10000),
        ),
    );
  return {
    machine: m.machine,
    stopTimes,
    reconnect,
    machineId,
    deviceId,
    accountId,
    service,
    first,
    second,
    url,
    conversationId,
    messageId,
    decisions,
    received,
    delivered,
    redeliver,
  };
}

async function localStart(...args: Parameters<typeof beginLocalStart>) {
  const start = await beginLocalStart(...args);
  const { conversationId, messageId, received, delivered } = start;
  const pending = await waitFor(
    async () => {
      const row = await db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("turn_id", "=", messageId)
        .where("kind", "=", "start")
        .where("closed_at", "is", null)
        .executeTakeFirst();
      return row ?? null;
    },
    30000,
    "first launch awaiting service consent",
  );
  expect(received).toHaveLength(0);
  expect(await delivered(0)).toBe(true);
  return { ...start, pending };
}

it("rejects a late ensure after Stop before first review creation", async () => {
  const host = b.app.get(HostServiceAccess);
  const ensure = host.ensure.bind(host);
  const release = gate();
  const entered = gate();
  const append = vi.spyOn(b.app.get(ExternalConversationsService), "appendExternal");
  const spy = vi.spyOn(host, "ensure").mockImplementation(async (...args) => {
    if (args[0].extension !== "local-agents") return ensure(...args);
    entered.open();
    await release.promise;
    return ensure(...args);
  });
  onTestFinished(() => {
    release.open();
    append.mockRestore();
    spy.mockRestore();
  });
  const { first, url, conversationId, delivered, received, redeliver } = await beginLocalStart();
  await entered.promise;
  const abort = () => first({ method: "POST", url: `${url}/${conversationId}/abort` });
  expect((await abort()).statusCode).toBe(202);
  expect(await delivered(-1)).toBe(true);
  expect((await abort()).statusCode).toBe(202);
  release.open();
  await waitFor(
    async () =>
      append.mock.calls.some(
        ([, args], i) =>
          args.conversationId === conversationId &&
          append.mock.settledResults[i]?.type === "fulfilled",
      ),
    10000,
    "late target failure handled by the mirror",
  );
  expect(append).toHaveBeenCalledWith(
    "local-agents",
    {
      orgId,
      conversationId,
      events: [
        { type: "external_turn", payload: { state: "failed", code: "host_consent_missing" } },
      ],
    },
    expect.any(Function),
  );
  await redeliver(1, true);
  expect(
    await db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("kind", "=", "start")
      .execute(),
  ).toEqual([]);
  expect(received).toEqual([]);
  expect(await firstTurnEvidence(conversationId)).toEqual({
    claims: [],
    turns: [{ state: "failed", code: "start_failed" }],
  });
});

it("keeps an admitted first dispatch on the ordinary Stop path before receipt", async () => {
  const release = gate();
  onTestFinished(() => release.open());
  const { second, decisions, pending, received, delivered, conversationId } = await localStart(
    async () => {
      await release.promise;
      return { ok: true };
    },
  );
  const approved = await second({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(async () => received[0] ?? null, 30000, "first dispatch");
  await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(() => relayStop(a, conversationId)),
  );
  expect(await delivered(0)).toBe(true);
  release.open();
  await waitFor(() => delivered(1), 30000, "first dispatch receipt");
  expect(received).toHaveLength(1);
});

it("pins the configured local target to the approved placement on both replicas", async () => {
  const {
    first,
    decisions,
    pending,
    delivered,
    received,
    machine,
    deviceId,
    accountId,
    conversationId,
  } = await localStart();
  const worker = vi.spyOn(b.app.get(HostServiceAccess), "retryHostIntent");
  onTestFinished(() => {
    worker.mockRestore();
  });
  const approved = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "admitted start");
  expect(received).toHaveLength(1);
  const serviceWork = () =>
    machine.requests.filter((r) => (r as { op?: string }).op?.startsWith("service."));
  // Approval enqueues the conversation start and a separate host intent. Its ensure
  // can finish after delivery, so include both jobs in the service-work baseline.
  await waitFor(
    async () =>
      worker.mock.calls.some(
        ([job], i) =>
          job.intentId === pending.id && worker.mock.settledResults[i]?.type === "fulfilled",
      ),
    30000,
    "approved host intent completed",
  );
  const before = serviceWork();
  const extension = "local-agents";
  // The fixture uses fake-dial-in, so verify the stored caller directly. The gateway
  // placement reader requires device-local and is outside this serving test.
  const { caller } = await db
    .selectFrom("device_service_placements")
    .select(sql<DeviceAccessCaller>`spec->'caller'`.as("caller"))
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", deviceId)
    .where("extension", "=", extension)
    .where("service", "=", "agents")
    .where("status", "=", "ready")
    .executeTakeFirstOrThrow();
  const revision = await db
    .selectFrom("extension_revision_grants")
    .select(["generation", "version", "sha512"])
    .where("plugin", "=", extension)
    .where("state", "=", "approved")
    .executeTakeFirstOrThrow();
  expect(caller).toMatchObject({
    extension,
    revision: { version: revision.version, sha512: revision.sha512 },
    localReadGrant: { generation: revision.generation, realm: "in-process" },
  });
  if (!caller.localReadGrant) throw Error("Missing local grant");
  const grant = { ...revision, ...caller.localReadGrant, sha256: null };
  await withOrgScope(orgId, async () => {
    for (const via of [a, b]) {
      const points = via.app.get(ExtensionPointServing);
      for (const input of [
        {
          method: "readLocalCommands",
          observation: { state: "reported", source: "claude", commands: [{ name: "help" }] },
        },
        { method: "readLocalGoal", observation: { state: "absent" } },
      ] as const) {
        const signal = AbortSignal.timeout(10000);
        const stale = { ...grant, generation: grant.generation + 1 };
        expect(
          await prepareServingLocalRead(points, orgId, stale, input.method, signal),
        ).toBeUndefined();
        expect(
          await prepareGatewayReadGuard(points, orgId, stale, input.method, signal),
        ).toBeUndefined();
        const owner = new AbortController();
        const gate = await prepareGatewayReadGuard(
          points,
          orgId,
          grant,
          input.method,
          owner.signal,
        );
        expect(gate?.check()).toBe(true);
        expect(await gate?.confirm(signal)).toBe(true);
        owner.abort();
        expect(gate?.check()).toBe(false);
        expect(await gate?.confirm(signal)).toBe(false);
        const ticket = await prepareServingLocalRead(points, orgId, grant, input.method, signal);
        if (!ticket) throw Error(`Missing serving ticket for ${input.method}`);
        const check = vi.fn(() => !signal.aborted);
        const confirm = vi.fn(async (request: AbortSignal) => !request.aborted && !signal.aborted);
        const scope = {
          ...input,
          orgId,
          accountId,
          conversationId,
          deviceId,
          extension,
          signal,
          check,
          confirm,
        };
        await expect(callLocalReadProvider(ticket, scope, 5000)).resolves.toEqual(
          input.observation,
        );
        expect(check).toHaveBeenCalled();
        expect(confirm).toHaveBeenCalled();
      }
    }
  });
  expect(serviceWork()).toEqual(before);
  expect(received).toHaveLength(1);
});

it("holds the first start across a delayed placement_sealed rotation and binding repair", async () => {
  let refused = false;
  const {
    deviceId,
    conversationId,
    messageId,
    second,
    pending,
    decisions,
    received,
    delivered,
    redeliver,
  } = await localStart(() => {
    if (!refused) {
      refused = true;
      return { ok: false, code: "service_restarting", reason: "placement_sealed", error: "full" };
    }
    return { ok: true };
  });
  const key = { orgId, deviceId, extension: "local-agents", service: "agents" };
  const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
  try {
    const approved = await second({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    const old = await waitFor(
      async () =>
        await db
          .selectFrom("device_service_placements")
          .selectAll()
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("extension", "=", key.extension)
          .where("status", "=", "sealed")
          .executeTakeFirst(),
      30000,
      "sealed predecessor",
    );
    const grant = await db
      .selectFrom("extension_revision_grants")
      .select(["generation", "version", "sha512"])
      .where("plugin", "=", key.extension)
      .where("state", "=", "approved")
      .executeTakeFirstOrThrow();
    const caller = {
      revision: { version: grant.version, sha512: grant.sha512 },
      localReadGrant: { generation: grant.generation, realm: "in-process" },
    };
    expect(old.spec).toMatchObject({ caller });
    await waitFor(
      async () =>
        await db
          .selectFrom("device_work_bindings")
          .select("id")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("status", "=", "stopped")
          .executeTakeFirst(),
      30000,
      "exact stopped launch",
    );
    await db
      .updateTable("device_work_bindings")
      .set({ stopped_at: sql<Date>`clock_timestamp()-interval '1 hour'` })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .execute();
    await withOrgScope(orgId, () => b.app.get(GrantRepair).repair(orgId));
    await redeliver(1, true);
    expect(await delivered(0)).toBe(true);
    expect(received).toHaveLength(1);
    const target = { ...key, placementId: old.placement_id };
    const other = a.app.get(HostPlacements);
    expect(await withOrgScope(orgId, () => other.retire(target))).toBe(true);
    expect(await withOrgScope(orgId, () => other.replace(target))).toBe(true);
    await waitFor(
      async () => {
        await redeliver(1, true);
        return delivered(1);
      },
      30000,
      "approved first message after drain",
    );
    expect(received.at(-1)?.action).toMatchObject({ kind: "launch", messageId });
    expect(received.at(-1)?.placementId).not.toBe(old.placement_id);
    const replacement = await db
      .selectFrom("device_service_placements")
      .select(["spec", "placement_id"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", key.extension)
      .where("service", "=", key.service)
      .executeTakeFirstOrThrow();
    expect(replacement.placement_id).toBe(received.at(-1)?.placementId);
    expect(replacement.spec).toMatchObject({ caller });
    // Recovering the first message on a fresh placement must not transfer eligibility.
    expect(await titleCandidate(conversationId)).toBeNull();
    expect(received).toHaveLength(2);
  } finally {
    held.mockRestore();
  }
});

async function seedPredecessor(
  {
    deviceId,
    accountId,
    machineId,
  }: Pick<Awaited<ReturnType<typeof placed>>, "deviceId" | "accountId" | "machineId">,
  status: "installing" | "ready",
  approved = false,
) {
  const key = { orgId, deviceId, extension: "local-agents", service: "agents" };
  const predecessor = randomUUID();
  const spec = {
    ...echoHostServiceSpec(),
    name: "agents",
    files: { "main.js": Buffer.from("old") },
  };
  const old = hostPlan(
    { ...CALLER, extension: key.extension, services: ["agents"], hostServices: ["agents"] },
    spec,
  );
  if (approved) {
    // placed() already granted hostServices on this enrollment.
    await db
      .insertInto("device_owner_consents")
      .values({
        id: randomUUID(),
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        machine_id: machineId,
        epoch: hostCeiling.epoch,
        kind: "service",
        service: old.service,
        files_digest: old.digest,
        decision: JSON.stringify({ accountId, allow: true, digest: old.digest }),
      })
      .execute();
  }
  await db
    .insertInto("device_service_placements")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      machine_id: machineId,
      epoch: hostCeiling.epoch,
      extension: key.extension,
      service: key.service,
      placement_id: predecessor,
      generation: 1,
      digest: old.digest,
      spec: JSON.stringify(old),
      status,
      install_dispatched_at: status === "ready" ? new Date() : null,
    })
    .execute();
  if (status === "ready") {
    const machine = hostMachine(deviceId, machineId, key.extension);
    expect(
      await machine({
        op: "service.ensure",
        host: true,
        spec,
        filesDigest: old.digest,
        placement: { placementId: predecessor },
      }),
    ).toMatchObject({ ok: true });
  }
  return predecessor;
}

it("shows a replacement review when the previous digest was approved before first send", async () => {
  const { first, second, conversationId, url, pending, decisions, deviceId, received, delivered } =
    await localStart(undefined, undefined, {}, "approved");
  const review = await db
    .selectFrom("device_host_decisions as r")
    .innerJoin("device_owner_consents as o", "o.device_id", "r.device_id")
    .select(
      sql<boolean>`o.files_digest <> r.scope->>'digest' AND r.scope->'revisions'='[1,1]'::jsonb`.as(
        "replacement",
      ),
    )
    .where("r.org_id", "=", orgId)
    .where("o.org_id", "=", orgId)
    .where("r.id", "=", pending.id)
    .where("o.device_id", "=", deviceId)
    .where("o.service", "=", "local-agents.agents")
    .where("o.revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  expect(review.replacement).toBe(true);
  const detail = async (via: typeof first) => {
    const response = await via({ method: "GET", url: `${url}/${conversationId}` });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().conversation;
  };
  for (const via of [first, second]) {
    const row = await detail(via);
    expect(row.localStartReview.remainingMs).toBeGreaterThan(0);
    expect(row).not.toHaveProperty("localProcess");
  }
  expect(await delivered(0)).toBe(true);
  const denied = await second({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: false },
  });
  expect(denied.statusCode, denied.body).toBe(201);
  expect(await detail(first)).not.toHaveProperty("localStartReview");
  expect(received).toEqual([]);
});

it.each(["ready", "expired", "during ensure", "during claim"])(
  "holds an approved start before calling the target while the old digest rotates (%s)",
  async (outcome) => {
    const start = await localStart();
    const { deviceId, conversationId, messageId, second, pending, decisions, received, delivered } =
      start;
    const predecessor = await seedPredecessor(start, "ready");
    const detail = async () => {
      const read = await start.first({ method: "GET", url: `${start.url}/${conversationId}` });
      expect(read.statusCode, read.body).toBe(200);
      return read.json().conversation;
    };
    expect(await detail()).toHaveProperty("localStartReview.remainingMs");
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing local target");
    const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    const outbox = vi.spyOn(b.app.get(OutboxService), "add");
    // A target seeing a restarting device can return normally without ensuring the service.
    const target = vi.spyOn(provider.impl, "start").mockResolvedValue(undefined);
    try {
      const approved = await second({
        method: "POST",
        url: decisions,
        payload: { intentId: pending.id, allow: true },
      });
      expect(approved.statusCode, approved.body).toBe(201);
      expect(await detail()).not.toHaveProperty("localStartReview");
      await waitFor(
        async () =>
          target.mock.calls.length > 0 ||
          outbox.mock.calls.some(
            ([job]) =>
              job.jobId.startsWith(`ext-start-${conversationId}-1-rotation-`) &&
              job.runAt !== undefined,
          ),
        30000,
        "delayed first message",
      );
      expect(target).not.toHaveBeenCalled();
      expect(await delivered(0)).toBe(true);
      expect(received).toHaveLength(0);
      const delayed = outbox.mock.calls.find(([job]) =>
        job.jobId.startsWith(`ext-start-${conversationId}-1-rotation-`),
      )?.[0];
      const data = { orgId, conversationId, call: "start" as const, seq: 1 };
      expect(delayed?.data).toEqual(data);
      expect((delayed?.runAt?.getTime() ?? -1) % 5000).toBe(0);
      const expire = async () => {
        await db
          .updateTable("device_host_decisions")
          .set({ expires_at: sql<Date>`clock_timestamp() - interval '1 minute'` })
          .where("org_id", "=", orgId)
          .where("id", "=", pending.id)
          .execute();
      };
      if (outcome === "expired") {
        await expire();
        await waitFor(
          async () => {
            await withOrgScope(orgId, () =>
              b.app
                .get(ExternalConversationsService)
                .deliver(data, true, AbortSignal.timeout(10000)),
            );
            return delivered(-1);
          },
          30000,
          "expired approved start",
        );
        expect(target).not.toHaveBeenCalled();
        expect(received).toHaveLength(0);
        return;
      }
      // Either replica can win delivery as soon as replacement commits. Expire only
      // this message, never the independent installation that makes it deliverable.
      for (const kernel of [a, b]) {
        if (outcome === "during ensure") {
          const intents = kernel.app.get(HostIntents);
          const prepare = intents.prepare.bind(intents);
          const spy = vi.spyOn(intents, "prepare").mockImplementation(async (...args) => {
            if (args[4]?.messageId === messageId) await expire();
            return prepare(...args);
          });
          onTestFinished(() => {
            spy.mockRestore();
          });
        }
        if (outcome === "during claim") {
          const admissions = kernel.app.get(LocalAdmissions);
          const prepare = admissions.prepare.bind(admissions);
          const spy = vi.spyOn(admissions, "prepare").mockImplementation(async (...args) => {
            if (args[5]?.messageId === messageId) await expire();
            return prepare(...args);
          });
          onTestFinished(() => {
            spy.mockRestore();
          });
        }
      }
      target.mockRestore();
      const key = {
        orgId,
        deviceId,
        extension: "local-agents",
        service: "agents",
        placementId: predecessor,
      };
      const other = a.app.get(HostPlacements);
      expect(await withOrgScope(orgId, () => other.retire(key))).toBe(true);
      expect(await withOrgScope(orgId, () => other.replace(key))).toBe(true);
      await waitFor(
        async () => {
          await withOrgScope(orgId, () =>
            a.app.get(ExternalConversationsService).deliver(data, true, AbortSignal.timeout(10000)),
          );
          return delivered(outcome === "ready" ? 1 : -1);
        },
        30000,
        "first message settled after replacement",
      );
      if (outcome !== "ready") {
        expect(received).toHaveLength(0);
        expect(
          await db
            .selectFrom("device_host_decisions")
            .select("id")
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .where("kind", "=", "message")
            .execute(),
        ).toEqual([]);
        return;
      }
      expect(received).toHaveLength(1);
      expect(received[0]?.action).toMatchObject({ kind: "launch", messageId });
      expect(received[0]?.placementId).not.toBe(predecessor);
    } finally {
      target.mockRestore();
      held.mockRestore();
      outbox.mockRestore();
    }
  },
);

it.each(["ready", "expired"])("holds an independent fresh install until %s", async (outcome) => {
  const installing = gate();
  const release = gate();
  const start = await localStart(undefined, async () => {
    installing.open();
    await release.promise;
  });
  const {
    deviceId,
    accountId,
    messageId,
    second,
    pending,
    decisions,
    received,
    delivered,
    redeliver,
  } = start;
  const predecessor = await seedPredecessor(start, "installing");
  const rotations = vi.spyOn(a.app.get(HostPlacements), "replace");
  const intent = vi
    .spyOn(b.app.get(HostServiceAccess), "retryHostIntent")
    .mockResolvedValue(undefined);
  const targets = await Promise.all(
    [a, b].map(async (kernel) => {
      const provider = await withOrgScope(orgId, () =>
        kernel.app
          .get(ExtensionPointDefaults)
          .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
      );
      if (!provider) throw Error("Missing local target");
      const launch = provider.impl.start.bind(provider.impl);
      return vi.spyOn(provider.impl, "start").mockImplementation(async (call) => {
        const devices = await kernel.app.get(HostServiceAccess).personalDevices(
          {
            ...CALLER,
            extension: "local-agents",
            services: ["agents"],
            hostServices: ["agents"],
          },
          { orgId, accountId },
        );
        const device = devices.find((d) => d.deviceId === deviceId);
        if (
          device?.restartingHostServices?.includes("agents") ||
          device?.hostServiceStarts?.filter((s) => s.service === "agents" && s.state === "running")
            .length !== 1
        )
          return;
        await launch(call);
      });
    }),
  );
  try {
    const approved = await second({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    // never handed to the machine: an ordinary stop, not a seal its rotation would carry on
    const status = async () =>
      (
        await db
          .selectFrom("device_service_placements")
          .select("status")
          .where("org_id", "=", orgId)
          .where("placement_id", "=", predecessor)
          .executeTakeFirst()
      )?.status;
    expect(await status()).toBe("stopped");
    await redeliver(1, true);
    expect(await delivered(0)).toBe(true);
    const install = withOrgScope(orgId, () =>
      a.app.get(HostServiceAccess).retryHostIntent({ orgId, intentId: pending.id }),
    );
    await Promise.race([install, installing.promise]);
    await redeliver(1, true);
    expect(await delivered(0)).toBe(true);
    for (const target of targets) expect(target).not.toHaveBeenCalled();
    const current = await db
      .selectFrom("device_service_placements")
      .select(["status", "generation", "rotation_from"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", "local-agents")
      .executeTakeFirstOrThrow();
    expect(current).toEqual({ status: "installing", generation: 2, rotation_from: null });
    if (outcome === "expired") {
      await db
        .updateTable("device_host_decisions")
        .set({ expires_at: sql<Date>`clock_timestamp()-interval '1 minute'` })
        .where("org_id", "=", orgId)
        .where("id", "=", pending.id)
        .execute();
      await redeliver(1, true);
      release.open();
      await install;
      await waitFor(
        async () => {
          await redeliver(1, true);
          return delivered(-1);
        },
        30000,
        "expired independent installation",
      );
      expect(received).toEqual([]);
      for (const target of targets) expect(target).not.toHaveBeenCalled();
      return;
    }
    release.open();
    await install;
    await waitFor(
      async () => {
        await redeliver(1, true);
        return delivered(1);
      },
      30000,
      "approved first message on a fresh placement",
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.action).toMatchObject({ kind: "launch", messageId });
    expect(received[0]?.placementId).not.toBe(predecessor);
    expect(rotations).not.toHaveBeenCalled();
  } finally {
    release.open();
    intent.mockRestore();
    for (const target of targets) target.mockRestore();
    rotations.mockRestore();
  }
});

async function watchDroppedTurn(conversationId: string) {
  const sub = redis.duplicate();
  onTestFinished(() => sub.disconnect());
  const frames: { kind: string; what?: string; toSeq?: number }[] = [];
  sub.on("message", (_topic, body) => frames.push(JSON.parse(body)));
  await sub.subscribe(busChannel("kernel", conversationTopic(conversationId)));
  return async (state: "ended" | "idle") => {
    const final = await db
      .selectFrom("conversations")
      .select(["external_state", "last_seq"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow();
    expect(final.external_state).toBe(state);
    await waitFor(
      async () => {
        const event = frames.findIndex(
          (f) => f.kind === "events" && f.toSeq === Number(final.last_seq),
        );
        return (
          event >= 0 &&
          frames.slice(event + 1).some((f) => f.kind === "changed" && f.what === "external_state")
        );
      },
      5000,
      "external state notification after the dropped turn event",
    );
  };
}

type Start = Awaited<ReturnType<typeof localStart>>;

async function firstTurnEvidence(conversationId: string) {
  const claims = await db
    .selectFrom("device_host_decisions")
    .select("turn_id")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "message")
    .execute();
  const turns = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "external_turn")
    .execute();
  return { claims, turns: turns.map((r) => r.payload) };
}

// Hold the original invocation after the review commits but before the target can
// catch the error. A duplicate on A now contends with B's original delivery lock.
async function heldReview() {
  const host = b.app.get(HostServiceAccess);
  const ensure = host.ensure.bind(host);
  const release = gate();
  let waiting: DeviceAccessError | undefined;
  const spy = vi.spyOn(host, "ensure").mockImplementation(async (...args) => {
    try {
      return await ensure(...args);
    } catch (error) {
      if (
        args[0].extension === "local-agents" &&
        error instanceof DeviceAccessError &&
        error.code === "host_consent_missing"
      ) {
        waiting = error;
        await release.promise;
      }
      throw error;
    }
  });
  onTestFinished(() => {
    release.open();
    spy.mockRestore();
  });
  const start = await localStart();
  const refusal = await waitFor(
    async () => waiting ?? null,
    10000,
    "committed review awaiting the original return",
  );
  expect(refusal.startReviewRequested).toBe(true);
  const { conversationId, messageId, redeliver, delivered, received } = start;
  await redeliver(1, true);
  expect(await delivered(0)).toBe(true);
  expect(received).toEqual([]);
  expect(await firstTurnEvidence(conversationId)).toEqual({ claims: [], turns: [] });
  const candidate = await titleCandidate(conversationId);
  expect(candidate).toMatchObject({ turnId: messageId, rollout: "first_exchange" });
  expect(candidate?.binding).toBeUndefined();
  expect(await titleIntents(conversationId)).toEqual([]);
  return { start, release: release.open };
}

async function replayTitle({
  conversationId,
  accountId,
  messageId,
}: Pick<Start, "conversationId" | "accountId" | "messageId">) {
  const key = { orgId, accountId, conversationId, turnId: messageId };
  const queue = b.app.get<Queue>(getQueueToken(TITLE_QUEUE));
  await b.app
    .get(TitleProcessor)
    .process(
      new Job<TitleJob>(
        queue,
        "local-title",
        key,
        {},
        `local-title-${conversationId}-${messageId}`,
      ),
    );
}

it.each(["deny", "expire", "stop", "archive"])(
  "closes the first start without dispatch on %s",
  async (outcome) => {
    const capture = await captureTitles();
    const { start, release } = await heldReview();
    const {
      first,
      second,
      url,
      decisions,
      pending,
      received,
      delivered,
      redeliver,
      conversationId,
    } = start;
    await replayTitle(start);
    expect(capture.titles).toEqual([]);
    const checkState = await watchDroppedTurn(conversationId);
    if (outcome === "stop" || outcome === "archive") {
      const path = `${url}/${conversationId}`;
      const stopped =
        outcome === "stop"
          ? await first({ method: "POST", url: `${path}/abort` })
          : await first({ method: "PATCH", url: path, payload: { archived: true } });
      expect(stopped.statusCode, stopped.body).toBe(outcome === "stop" ? 202 : 200);
      if (outcome === "stop") expect(await delivered(-1)).toBe(true);
      const late = await second({
        method: "POST",
        url: decisions,
        payload: { intentId: pending.id, allow: true },
      });
      if (outcome === "stop") expect(late.statusCode, late.body).toBe(409);
      // An archived conversation's device decision may still be valid independently.
      if (late.statusCode === 409) expect(late.json().error.code).toBe("conflict");
      else expect(late.statusCode, late.body).toBe(201);
      if (outcome === "archive") {
        // Delivery skips archived conversations. Restore before replay to prove
        // that the original mode stays revoked even after that guard is gone.
        const restored = await first({ method: "PATCH", url: path, payload: { archived: false } });
        expect(restored.statusCode, restored.body).toBe(200);
      }
    } else if (outcome === "deny") {
      const denied = await second({
        method: "POST",
        url: decisions,
        payload: { intentId: pending.id, allow: false },
      });
      expect(denied.statusCode, denied.body).toBe(201);
    } else {
      await db
        .updateTable("device_host_decisions")
        .set({ expires_at: sql<Date>`clock_timestamp()-interval '1 minute'` })
        .where("org_id", "=", orgId)
        .where("id", "=", pending.id)
        .execute();
    }
    await redeliver(1, true);
    release();
    await waitFor(
      async () => {
        await redeliver(1);
        return (await delivered(-1)) || (await delivered(1));
      },
      30000,
      "first message closed",
    );
    await redeliver(1, true);
    expect(await delivered(-1)).toBe(true);
    expect(await firstTurnEvidence(conversationId)).toEqual({
      claims: [],
      turns: [{ state: "failed", code: "start_failed" }],
    });
    expect((await titleCandidate(conversationId))?.binding).toBeUndefined();
    expect(await titleIntents(conversationId)).toEqual([]);
    await replayTitle(start);
    expect(capture.titles).toEqual([]);
    const row = await db
      .selectFrom("device_host_decisions")
      .select("closed_at")
      .where("org_id", "=", orgId)
      .where("id", "=", pending.id)
      .executeTakeFirstOrThrow();
    expect(row.closed_at).toBeInstanceOf(Date);
    expect(received).toHaveLength(0);
    await checkState("ended");
  },
);

async function titleCandidate(conversationId: string) {
  const row = await db
    .selectFrom("conversations")
    .select("local_title_candidate")
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .executeTakeFirstOrThrow();
  return row.local_title_candidate;
}

function latestLaunch(conversationId: string) {
  return db
    .selectFrom("device_local_launches")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .executeTakeFirst();
}

function stateHints() {
  const spies = [a, b].map((k) => vi.spyOn(k.app.get(InvalidationHints), "publish"));
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return () =>
    spies.flatMap((spy) =>
      spy.mock.calls
        .filter(([, hint]) => hint.kind === "conversation-state")
        .map(([topics]) => topics),
    );
}

function reportDeath(
  { conversationId, service, placementId, treeId }: ServiceAdmission,
  resume?: unknown,
) {
  return withOrgScope(orgId, () =>
    a.app.get(ExternalConversationsService).appendExternal(
      "local-agents",
      {
        orgId,
        conversationId,
        events: [
          {
            type: "tree_ended",
            payload: {
              treeId,
              service,
              placementId,
              reason: "exited",
              ...(resume !== undefined && { resume }),
            },
          },
        ],
      },
      () => {},
    ),
  );
}

it("keeps death before acceptance and ignores a late death during a replacement launch", async () => {
  const gates = [gate(), gate()];
  let attempt = 0;
  const { first, second, decisions, pending, conversationId, received, url, delivered } =
    await localStart(async () => {
      await gates[attempt++]?.promise;
      return { ok: true };
    });
  const hints = stateHints();
  try {
    const approved = await second({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    const launch = await waitFor(async () => received[0] ?? null, 30000, "first dispatch");
    const decision = await db
      .selectFrom("device_host_decisions")
      .select(["id", "turn_id"])
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("kind", "=", "message")
      .executeTakeFirstOrThrow();
    const current = await latestLaunch(conversationId);
    expect(await titleCandidate(conversationId)).toEqual({
      rollout: "first_exchange",
      accountId: launch.accountId,
      deviceId: launch.deviceId,
      modeId: current?.mode_id,
      turnId: decision.turn_id,
      binding: {
        decisionId: decision.id,
        bindingId: current?.binding_id,
        treeId: launch.treeId,
        placementId: launch.placementId,
      },
    });
    // Approval already notified the owner. Early death reports must add nothing.
    const owner = [acctTopic(launch.accountId)];
    expect(hints()).toEqual([owner]);
    await reportDeath(launch);
    await reportDeath(launch, "attempt");
    expect(hints()).toEqual([owner]);
    expect(await latestLaunch(conversationId)).toMatchObject({
      tree_id: launch.treeId,
      outcome: null,
      resume: "unknown",
      death_reported: true,
    });
    gates[0]?.open();
    await waitFor(() => delivered(1), 30000, "first receipt");
    await waitFor(
      async () => (await latestLaunch(conversationId))?.stop_acknowledged,
      30000,
      "exact stop",
    );
    expect(await latestLaunch(conversationId)).toMatchObject({
      outcome: "accepted",
      death_reported: true,
    });
    expect(hints()).toEqual([owner, owner]);
    const sent = await first({
      method: "POST",
      url: `${url}/${conversationId}/messages`,
      payload: { text: "next", clientMessageId: randomUUID() },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const next = await waitFor(async () => received[1] ?? null, 30000, "replacement dispatch");
    expect(next.treeId).not.toBe(launch.treeId);
    expect(await titleCandidate(conversationId)).toBeNull();
    await reportDeath(launch);
    const pendingLaunch = {
      tree_id: next.treeId,
      resume: null,
      outcome: null,
      death_reported: false,
      stop_acknowledged: false,
    };
    expect(await latestLaunch(conversationId)).toMatchObject(pendingLaunch);
    gates[1]?.open();
    await Promise.all([
      reportDeath(launch),
      waitFor(() => delivered(2), 30000, "replacement receipt"),
    ]);
    expect(await latestLaunch(conversationId)).toMatchObject({
      ...pendingLaunch,
      outcome: "accepted",
    });
    expect(hints()).toEqual([owner, owner, owner]);
    await reportDeath(next, "attempt");
    await reportDeath(next, "new_conversation");
    expect(await latestLaunch(conversationId)).toMatchObject({
      resume: "attempt",
      death_reported: true,
    });
    expect(hints()).toEqual([owner, owner, owner, owner]);
  } finally {
    for (const g of gates) g.open();
  }
});

async function firstExchange(choices: { model?: string; effort?: string } = {}) {
  const start = await localStart(undefined, undefined, choices);
  return approveExchange(start);
}

async function approveExchange(start: Start, release?: () => void) {
  const { first, decisions, pending, delivered, conversationId, received, messageId } = start;
  const approved = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  if (release) {
    await start.redeliver(1, true);
    expect(await delivered(0)).toBe(true);
    release();
  }
  await waitFor(() => delivered(1), 30000, "first title admission");
  const launch = received[0];
  if (!launch) throw Error("No launch");
  const id = randomUUID();
  const message = (text: string) => ({
    type: "external_message",
    payload: { messageId: id, role: "assistant", text },
  });
  const terminal = {
    type: "external_turn",
    payload: {
      state: "ended",
      treeId: launch.treeId,
      turnId: messageId,
      completedReply: { messageIds: [id] },
    },
  };
  const append = (events: unknown[], via = a) =>
    withOrgScope(orgId, () =>
      via.app
        .get(ExternalConversationsService)
        .appendExternal("local-agents", { orgId, conversationId, events }, () => {}),
    );
  return {
    conversationId,
    launch,
    message,
    terminal,
    append,
    id,
    first,
    url: start.url,
    received,
    delivered,
  };
}

// The real launch ran through fake-dial-in. Stage the approved device-local provider only
// inside the reader's transaction so no worker or gateway ever observes the substitution.
async function checkLocalRead(
  via: TestKernel,
  launch: ServiceAdmission,
  check: (
    reader: KernelDb,
    read: () => ReturnType<typeof currentLocalReadBinding>,
  ) => Promise<void>,
) {
  const { orgId, accountId, deviceId, conversationId } = launch;
  const who = { orgId, accountId, deviceId, conversationId };
  const reader = via.app.get(KernelDb);
  const rollback = new Error("discard test provider");
  await withOrgScope(orgId, () =>
    via.app.get(TransactionHost).run(async () => {
      // The fixture swaps providers below. Take its device write lock up front:
      // upgrading after locking the conversation can deadlock a receipt that
      // already holds the device for share and is waiting for the conversation.
      await reader
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", deviceId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await lockHostDevice(reader.db, via.app.get(PermissionAuthorityLock), who);
      await reader
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const read = () => currentLocalReadBinding(reader, who);
      expect(await read()).toBeNull();
      await installObservationProvider(reader);
      await enableExtensions(reader.db, orgId, "device-local");
      await reader
        .updateTable("devices")
        .set({ provider: "device-local" })
        .where("org_id", "=", orgId)
        .where("id", "=", deviceId)
        .execute();
      await reader
        .updateTable("device_instances")
        .set({ provider: "device-local" })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
      expect(await currentLocalReadBinding(reader, { ...who, accountId: ownerId })).toBeNull();
      await check(reader, read);
      throw rollback;
    }),
  ).catch((error: unknown) => {
    if (error !== rollback) throw error;
  });
}

function stopIntents(source: KernelSchemaDb, conversationId: string) {
  return source
    .selectFrom("local_stop_intents")
    .select(["message_seq", "click_seq"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .orderBy("message_seq")
    .execute();
}

// Model the relay deleting the row before the worker acts. Do this in the
// writer's transaction to keep the real worker from racing the assertions.
async function relayStop(via: TestKernel, conversationId: string) {
  const reader = via.app.get(KernelDb);
  await stopInTx(reader, via.app.get(OutboxService), via.app.get(EventLog), orgId, conversationId);
  const { numDeletedRows } = await reader
    .deleteFrom("outbox")
    .where("org_id", "=", orgId)
    .where("job_name", "=", EXTERNAL_CALL_JOBS.stop)
    .where(sql<string>`data->>'conversationId'`, "=", conversationId)
    .executeTakeFirst();
  expect(numDeletedRows).toBe(1n);
}

it("pins the admitted authority and refuses stale or interrupted local reads", async () => {
  const choices = { model: "opus", effort: "high" };
  const { launch, conversationId, terminal, received } = await firstExchange(choices);
  const { placementId, treeId, root, cwd, mode, modeDigest, agent } = launch;
  const evidence = await latestLaunch(conversationId);
  if (!evidence) throw Error("Missing admitted launch");
  await withOrgScope(orgId, () =>
    b.app
      .get(ExternalConversationsService)
      .setExternalState("local-agents", { orgId, conversationId, state: "running" }, () => {}),
  );
  await checkLocalRead(a, launch, async (reader, read) => {
    const expected = await read();
    expect(expected).toMatchObject({
      ...choices,
      treeId,
      placementId,
      conversationId,
      agent,
      mode,
      modeDigest,
      root,
      cwd,
      turnId: terminal.payload.turnId,
      deliveredSeq: "1",
      ceilingRevision: hostCeiling.revision,
      bindingId: evidence.binding_id,
      bindingRevision: expect.any(Number),
      modeId: evidence.mode_id,
      modeRevision: evidence.mode_revision,
      hostConsentId: evidence.host_consent_id,
      hostConsentRevision: evidence.host_consent_revision,
      serviceConsentId: evidence.service_consent_id,
      serviceConsentRevision: evidence.service_consent_revision,
    });
    const conv = sql`org_id=${orgId} AND conversation_id=${conversationId}`;
    const message = sql`${conv} AND kind='message' AND closed_at IS NULL`;
    const question = {
      treeId,
      turnId: terminal.payload.turnId,
      requestId: randomUUID(),
      purpose: "question",
      title: "Continue?",
      options: [{ id: "yes", label: { en: "Yes", zh: "是" }, answer: { decision: "choice" } }],
    };
    const launchRow = sql`UPDATE capybara.device_local_launches`;
    const decision = sql`UPDATE capybara.device_host_decisions`;
    const conversation = sql`UPDATE capybara.conversations`;
    const id = sql`org_id=${orgId} AND id=${conversationId}`;
    for (const [label, statement] of [
      ["missing options", sql`${launchRow} SET launch_options=NULL WHERE ${conv}`],
      ["unconfirmed launch", sql`${launchRow} SET outcome=NULL WHERE ${conv}`],
      ["tree death", sql`${launchRow} SET death_reported=true WHERE ${conv}`],
      ["old placement", sql`${launchRow} SET placement_id=${randomUUID()} WHERE ${conv}`],
      [
        "sealed",
        sql`UPDATE capybara.device_service_placements SET status='sealed' WHERE org_id=${orgId} AND placement_id=${placementId}`,
      ],
      [
        "mode revision",
        sql`UPDATE capybara.device_person_modes SET revision=revision+1 WHERE org_id=${orgId} AND id=${evidence.mode_id}`,
      ],
      ...[evidence.host_consent_id, evidence.service_consent_id].map(
        (consentId) =>
          [
            "consent revision",
            sql`UPDATE capybara.device_owner_consents SET revision=revision+1 WHERE org_id=${orgId} AND id=${consentId}`,
          ] as const,
      ),
      [
        "project moved",
        sql`${conversation} SET project_path='/moved',project_name='moved' WHERE ${id}`,
      ],
      ["waiting", sql`${conversation} SET external_state='waiting' WHERE ${id}`],
      ["no dispatch", sql`${decision} SET dispatched_at=NULL WHERE ${message}`],
      ["uncertain", sql`${decision} SET decision=NULL WHERE ${message}`],
      ["wrong owner", sql`${decision} SET account_id=${ownerId} WHERE ${message}`],
      ["other tree", sql`${decision} SET tree_id=${randomUUID()} WHERE ${message}`],
      [
        "two open turns",
        sql`INSERT INTO capybara.device_host_decisions (id,org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,turn_id,scope,decision,dispatched_at)
 SELECT ${randomUUID()},org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,${randomUUID()},scope,decision,dispatched_at FROM capybara.device_host_decisions WHERE ${message}`,
      ],
      [
        "pending permission",
        sql`INSERT INTO capybara.device_host_decisions (id,org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,turn_id,request_id,scope,expires_at)
 SELECT ${randomUUID()},org_id,device_id,account_id,conversation_id,'request',placement_id,tree_id,turn_id,${randomUUID()},'[]',now()+interval '1 minute' FROM capybara.device_host_decisions WHERE ${message}`,
      ],
      [
        "unresolved question without a host permission",
        sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,idem_key,payload)
            SELECT ${orgId},${conversationId},max(seq)+1,'external_request',${`external-request:${question.requestId}`},${JSON.stringify(question)}::jsonb
            FROM capybara.conversation_events WHERE ${conv}`,
      ],
      [
        "queued interrupt",
        sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload)
 SELECT ${orgId},${conversationId},max(seq)+1,'external_user_message',${JSON.stringify({ messageId: randomUUID(), text: "stop", interrupt: true, deliverySeq: 2 })}::jsonb FROM capybara.conversation_events WHERE ${conv}`,
      ],
    ] as const) {
      await sql`SAVEPOINT before_change`.execute(reader.db);
      await statement.execute(reader.db);
      expect(await read(), label).toBeNull();
      await sql`ROLLBACK TO SAVEPOINT before_change`.execute(reader.db);
    }
    expect(await read()).toEqual(expected);
    await relayStop(a, conversationId);
    expect(await read(), "Stop after relay").toBeNull();
    await relayStop(a, conversationId);
    expect(await stopIntents(reader.db, conversationId)).toHaveLength(1);
    await sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload)
      SELECT org_id,id,last_seq+1,'external_turn','{"state":"failed","code":"target_unavailable"}'
      FROM capybara.conversations WHERE ${id}`.execute(reader.db);
    expect(await read(), "unattributed failure cannot settle Stop").toBeNull();

    await sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload)
      SELECT org_id,id,last_seq+2,'external_turn',${JSON.stringify({ ...terminal.payload, treeId: randomUUID() })}::jsonb
      FROM capybara.conversations WHERE ${id}`.execute(reader.db);
    expect(await read(), "a different tree cannot settle the claimed turn").toBeNull();

    // A repeated click cannot move the pending stop past a queued interrupt.
    const frozen = await stopIntents(reader.db, conversationId);
    await sql`${conversation} SET last_seq=last_seq+3 WHERE ${id}`.execute(reader.db);
    await sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload)
      SELECT org_id,id,last_seq,'external_user_message',${JSON.stringify({ messageId: randomUUID(), text: "next", interrupt: true, deliverySeq: 2 })}::jsonb
      FROM capybara.conversations WHERE ${id}`.execute(reader.db);
    await relayStop(a, conversationId);
    expect(await stopIntents(reader.db, conversationId)).toEqual(frozen);
  });
  expect(await stopIntents(db, conversationId), "rollback").toEqual([]);
  expect(await latestLaunch(conversationId)).toEqual(evidence);
  expect(received).toHaveLength(1);
});

it("reconciles an unsent receipt arriving after the timeout already advanced the cursor", async () => {
  const { launch, conversationId, terminal, append } = await firstExchange();
  const { accountId, deviceId, placementId, service } = launch;
  const evidence = await latestLaunch(conversationId);
  if (!evidence) throw Error("Missing launch");
  await append([terminal]);
  const reader = a.app.get(KernelDb);
  const eventLog = a.app.get(EventLog);
  const outbox = a.app.get(OutboxService);
  const input = { text: "delayed", interrupt: false };
  // Prepare wins the conversation lock. The timed-out worker sees the open
  // claim when it advances the cursor, before the host can persist its refusal.
  const { prepared, stop } = await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      await lockHostDevice(reader.db, a.app.get(PermissionAuthorityLock), launch);
      const { event } = await sendInTx(
        { db: reader, eventLog, outbox: { add: async () => true } },
        orgId,
        conversationId,
        accountId,
        input,
      );
      if (event.type !== "external_user_message") throw Error("Missing send");
      const { messageId } = event.payload;
      const prepared = await a.app
        .get(LocalAdmissions)
        .prepare(
          { orgId, accountId, deviceId, call: null },
          service,
          placementId,
          evidence.instance_id,
          Buffer.from(JSON.stringify({ op: "send", conversationId, messageId, ...input })),
          { conversationId, call: "send", messageId },
        );
      if (!prepared) throw Error("Missing claim");
      await relayStop(a, conversationId);
      const stop = { orgId, conversationId, call: "stop" as const, seq: event.seq };
      await dropDeliveryTx(
        reader,
        eventLog,
        outbox,
        { orgId, conversationId, call: "send", seq: 2 },
        2,
      );
      expect(await stoppedTurnFinished(reader, stop)).toBe(false);
      return { prepared, stop };
    }),
  );
  await withOrgScope(orgId, async () => {
    const other = b.app.get(KernelDb);
    expect(await stoppedTurnFinished(other, stop)).toBe(false);
    await b.app.get(LocalAdmissions).finish(prepared, undefined, true);
    expect(await stoppedTurnFinished(other, stop)).toBe(true);
  });
  await checkLocalRead(a, launch, async (_, read) => {
    expect(await read()).toMatchObject({ turnId: null });
  });
});

it("keeps Stop on the preceding turn across definitively dropped interrupts and fences late admission", async () => {
  const { launch, conversationId, terminal, append, first, url, received, delivered } =
    await firstExchange();
  const { accountId, deviceId, placementId, service } = launch;
  const evidence = await latestLaunch(conversationId);
  if (!evidence) throw Error("Missing launch");
  const reader = a.app.get(KernelDb);
  const eventLog = a.app.get(EventLog);
  const outbox = a.app.get(OutboxService);
  const input = { text: "interrupt", interrupt: true };
  const { messageId, seq } = await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      // Drive the send's drop ourselves, without racing a real send worker.
      const { event } = await sendInTx(
        { db: reader, eventLog, outbox: { add: async () => true } },
        orgId,
        conversationId,
        accountId,
        input,
      );
      if (event.type !== "external_user_message") throw Error("Missing send");
      await relayStop(a, conversationId);
      const stop = { orgId, conversationId, call: "stop" as const, seq: event.seq - 1 };
      expect(await stoppedTurnFinished(reader, stop)).toBe(false);
      await dropDeliveryTx(
        reader,
        eventLog,
        outbox,
        { orgId, conversationId, call: "send", seq: 2 },
        2,
      );
      expect(await stoppedTurnFinished(reader, stop)).toBe(false);
      expect(await stopIntents(reader.db, conversationId)).toEqual([
        { message_seq: "1", click_seq: String(stop.seq) },
        { message_seq: String(event.seq), click_seq: null },
      ]);
      // Drop another interrupt before the next click. Both clicks target
      // the original turn, even though the cursor has advanced twice.
      const second = await sendInTx(
        { db: reader, eventLog, outbox: { add: async () => true } },
        orgId,
        conversationId,
        accountId,
        input,
      );
      if (second.event.type !== "external_user_message") throw Error("Missing interrupt");
      const claim = {
        id: randomUUID(),
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        conversation_id: conversationId,
        kind: "message" as const,
        tree_id: launch.treeId,
        placement_id: placementId,
        turn_id: second.event.payload.messageId,
        scope: "{}",
        dispatched_at: new Date(),
      };
      const drop = () =>
        dropDeliveryTx(
          reader,
          eventLog,
          outbox,
          { orgId, conversationId, call: "send", seq: 3 },
          3,
        );
      for (const outcome of ["accepted", "already_handled", "uncertain", null, "unsent"]) {
        await sql`SAVEPOINT ambiguous_claim`.execute(reader.db);
        await reader
          .insertInto("device_host_decisions")
          .values({
            ...claim,
            decision: outcome && JSON.stringify({ outcome }),
            closed_at: outcome === "unsent" ? null : new Date(),
          })
          .execute();
        await drop();
        expect(await stopIntents(reader.db, conversationId)).toHaveLength(2);
        await sql`ROLLBACK TO SAVEPOINT ambiguous_claim`.execute(reader.db);
      }
      await reader
        .insertInto("device_host_decisions")
        .values({
          ...claim,
          decision: JSON.stringify({ outcome: "unsent" }),
          closed_at: new Date(),
        })
        .execute();
      const lateSeq = await drop();
      if (lateSeq === null) throw Error("Missing drop");
      await relayStop(a, conversationId);
      expect(await stopIntents(reader.db, conversationId)).toEqual([
        { message_seq: "1", click_seq: String(stop.seq) },
        { message_seq: String(event.seq), click_seq: null },
        { message_seq: String(second.event.seq), click_seq: null },
      ]);
      return { messageId: event.payload.messageId, seq: stop.seq };
    }),
  );
  await expect(
    withOrgScope(orgId, () =>
      b.app
        .get(LocalAdmissions)
        .prepare(
          { orgId, accountId, deviceId, call: null },
          service,
          placementId,
          evidence.instance_id,
          Buffer.from(JSON.stringify({ op: "send", conversationId, messageId, ...input })),
          { conversationId, call: "send", messageId },
        ),
    ),
  ).rejects.toMatchObject({ code: "invalid_request" });
  const provider = await withOrgScope(orgId, () =>
    a.app
      .get(ExtensionPointDefaults)
      .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
  );
  if (!provider) throw Error("Missing target");
  const target = vi.spyOn(provider.impl, "stop").mockResolvedValue(undefined);
  onTestFinished(() => {
    target.mockRestore();
  });
  const deliverStops = () =>
    withOrgScope(orgId, async () => {
      // Both clicks retain the same boundary, including after the drops.
      for (const click of [seq, seq])
        await a.app
          .get(ExternalConversationsService)
          .deliver(
            { orgId, conversationId, call: "stop", seq: click },
            false,
            new AbortController().signal,
          );
    });
  await deliverStops();
  expect(target).toHaveBeenCalledTimes(2);
  await checkLocalRead(b, launch, async (_, read) => {
    expect(await read()).toBeNull();
  });
  await append([terminal], b);
  const sent = await first({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "next", clientMessageId: randomUUID() },
  });
  expect(sent.statusCode, sent.body).toBe(202);
  await waitFor(() => delivered(4), 30000, "turn after dropped interrupt");
  await deliverStops();
  expect(target).toHaveBeenCalledTimes(2);
  const next = received[1];
  if (next?.action.kind !== "turn") throw Error("Missing next turn");
  const turnId = next.action.messageId;
  await withOrgScope(orgId, () =>
    b.app
      .get(ExternalConversationsService)
      .setExternalState("local-agents", { orgId, conversationId, state: "running" }, () => {}),
  );
  await checkLocalRead(b, launch, async (source, read) => {
    expect(await read()).toMatchObject({ turnId });
    await relayStop(b, conversationId);
    const marks = await stopIntents(source.db, conversationId);
    expect(marks.map((mark) => mark.click_seq)).toEqual([null, null, expect.any(String)]);
    expect(await stoppedTurnFinished(source, { orgId, conversationId, call: "stop", seq })).toBe(
      true,
    );
    expect(await read()).toBeNull();
  });
});

it("invalidates idle evidence after a ceiling change or a full turn on the same tree", async () => {
  const { launch, conversationId, terminal, append, first, url, received, delivered } =
    await firstExchange();
  await append([terminal], b);
  let idle: Awaited<ReturnType<typeof currentLocalReadBinding>> = null;
  await checkLocalRead(a, launch, async (reader, read) => {
    idle = await read();
    expect(idle).toMatchObject({
      turnId: null,
      deliveredSeq: "1",
      ceilingRevision: hostCeiling.revision,
    });
    if (!idle) throw Error("Missing idle binding");
    expect(Object.isFrozen(idle)).toBe(true);
    expect(Object.isFrozen(idle.grant)).toBe(true);
    expect(await revalidateLocalReadBinding(reader, launch, idle)).toBe(true);
    expect(
      await revalidateLocalReadBinding(reader, launch, {
        ...idle,
        grant: { ...idle.grant, generation: idle.grant.generation + 1 },
      }),
    ).toBe(false);
    const revision = hostCeiling.revision + 1;
    await reader
      .updateTable("device_machines")
      .set({ consent: JSON.stringify({ ...hostCeiling, revision }), consent_revision: revision })
      .where("org_id", "=", orgId)
      .where("id", "=", idle.machineId)
      .execute();
    expect(await read()).toEqual({ ...idle, ceilingRevision: revision });
    expect(await revalidateLocalReadBinding(reader, launch, idle)).toBe(false);
  });
  const sent = await first({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "next", clientMessageId: randomUUID() },
  });
  expect(sent.statusCode, sent.body).toBe(202);
  await waitFor(() => delivered(2), 30000, "next admitted turn");
  const next = received[1];
  if (next?.action.kind !== "turn") throw Error("Missing second turn");
  await append(
    [
      {
        type: "external_turn",
        payload: { state: "ended", treeId: launch.treeId, turnId: next.action.messageId },
      },
    ],
    a,
  );
  await checkLocalRead(b, launch, async (reader, read) => {
    if (!idle) throw Error("Missing prior binding");
    expect(await read()).toEqual({ ...idle, deliveredSeq: "2" });
    expect(await revalidateLocalReadBinding(reader, launch, idle)).toBe(false);
  });
});

it("reads verified idle and pins the next turn across replicas despite a late completion", async () => {
  const { launch, conversationId, terminal, append, first, url, received, delivered } =
    await firstExchange();
  const { treeId, placementId } = launch;
  const { last_seq } = await db
    .selectFrom("conversations")
    .select("last_seq")
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .executeTakeFirstOrThrow();
  const priorStop = externalCallJob({ orgId, conversationId, call: "stop", seq: Number(last_seq) });
  await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(() => relayStop(a, conversationId)),
  );
  expect(await stopIntents(db, conversationId)).toHaveLength(1);
  await append([terminal], b);
  const expected = { treeId, placementId, model: null, effort: null };
  await checkLocalRead(a, launch, async (reader, read) => {
    expect(await read()).toMatchObject({ ...expected, turnId: null });
    await relayStop(a, conversationId);
    expect(await stopIntents(reader.db, conversationId), "late click on a finished turn").toEqual(
      [],
    );
    expect(await read()).toMatchObject({ ...expected, turnId: null });
  });
  const sent = await first({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "next", clientMessageId: randomUUID() },
  });
  expect(sent.statusCode, sent.body).toBe(202);
  await waitFor(() => delivered(2), 30000, "next admitted turn");
  const next = received[1];
  if (next?.action.kind !== "turn") throw Error("Missing second turn");
  const turnId = next.action.messageId;
  expect(turnId).not.toBe(terminal.payload.turnId);
  await append([terminal], a);
  await withOrgScope(orgId, () =>
    a.app
      .get(ExternalConversationsService)
      .setExternalState("local-agents", { orgId, conversationId, state: "running" }, () => {}),
  );
  await checkLocalRead(b, launch, async (reader, read) => {
    expect(await read()).toMatchObject({ ...expected, turnId });
    await sql`SAVEPOINT before_legacy_stop`.execute(reader.db);
    expect(await b.app.get(OutboxService).add(priorStop)).toBe(true);
    expect(await read(), "Stop targets the completed turn").toMatchObject({ ...expected, turnId });
    await sql`ROLLBACK TO SAVEPOINT before_legacy_stop`.execute(reader.db);
    // The event display limit can hide the terminal, leaving only the closed admission.
    await reader
      .deleteFrom("conversation_events")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "external_turn")
      .execute();
    expect(await read(), "closed accepted turn without a terminal event").toMatchObject({
      ...expected,
      turnId,
    });
    await sql`SAVEPOINT before_new_stop`.execute(reader.db);
    await relayStop(b, conversationId);
    const pending = await stopIntents(reader.db, conversationId);
    expect(pending).toHaveLength(1);
    expect(Number(pending[0]?.message_seq)).toBeGreaterThan(Number(last_seq));
    expect(await read(), "only the new Stop remains").toBeNull();
    await sql`ROLLBACK TO SAVEPOINT before_new_stop`.execute(reader.db);
    await reader
      .updateTable("conversations")
      .set({ external_delivered_seq: 1 })
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .execute();
    expect(await read()).toBeNull();
  });
  expect(received).toHaveLength(2);
});

function titleIntents(conversationId: string, source = db) {
  return source
    .selectFrom("outbox")
    .select(["org_id", "queue", "job_name", "job_id", "data", "run_at"])
    .where("org_id", "=", orgId)
    .where("job_name", "=", "local-title")
    .where(sql<string>`data->>'conversationId'`, "=", conversationId)
    .execute();
}

it.each(["legacy candidate", "same-text rename", "spent attempt"])(
  "owes no title intent after %s",
  async (cause) => {
    const { conversationId, first, url, message, terminal, append } = await firstExchange();
    if (cause !== "same-text rename") {
      await db
        .updateTable("conversations")
        .set(
          cause === "legacy candidate"
            ? { local_title_candidate: sql<string>`local_title_candidate - 'rollout'` }
            : { title_attempts: 1 },
        )
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .execute();
    } else {
      const renamed = await first({
        method: "PATCH",
        url: `${url}/${conversationId}`,
        payload: { title: "hello" },
      });
      expect(renamed.statusCode, renamed.body).toBe(200);
      expect(await titleCandidate(conversationId)).toBeNull();
    }
    await append([message("answer"), terminal], b);
    expect(await titleIntents(conversationId)).toEqual([]);
  },
);

async function captureTitles() {
  await db
    .insertInto("model_purpose_mappings")
    .values({
      org_id: orgId,
      purpose: "title",
      provider: "model-fake",
      model: "fake-1",
      params: "{}",
    })
    .execute();
  onTestFinished(async () => {
    await db
      .deleteFrom("model_purpose_mappings")
      .where("org_id", "=", orgId)
      .where("purpose", "=", "title")
      .execute();
  });
  const capture = captureProviderRequests();
  capture.install();
  onTestFinished(() => capture.restore());
  return capture;
}

it("protects a manual title chosen while the first start awaits review", async () => {
  const capture = await captureTitles();
  const { start, release } = await heldReview();
  const { conversationId, second, url } = start;
  const renamed = await second({
    method: "PATCH",
    url: `${url}/${conversationId}`,
    payload: { title: "My choice" },
  });
  expect(renamed.statusCode, renamed.body).toBe(200);
  const { message, terminal, append } = await approveExchange(start, release);
  await append([message("answer"), terminal], b);
  await replayTitle(start);
  expect(capture.titles).toEqual([]);
  expect(await titleIntents(conversationId)).toEqual([]);
  expect(
    await db
      .selectFrom("conversations")
      .select(["title", "title_source", "local_title_candidate"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ title: "My choice", title_source: "manual", local_title_candidate: null });
});

it("dispatches one admitted exchange through the title worker despite replay on the other replica", async () => {
  const capture = await captureTitles();
  const { start, release } = await heldReview();
  const { conversationId, launch, message, terminal, append } = await approveExchange(
    start,
    release,
  );
  await start.redeliver(1, true);
  expect(start.received).toHaveLength(1);
  expect(await firstTurnEvidence(conversationId)).toEqual({
    claims: [{ turn_id: start.messageId }],
    turns: [],
  });
  const turnId = terminal.payload.turnId;
  const jobId = `local-title-${conversationId}-${turnId}`;
  const events = [message("answer"), terminal];
  await append(events, b);
  expect((await firstTurnEvidence(conversationId)).turns).toMatchObject([
    { state: "ended", turnId },
  ]);
  expect(await titleIntents(conversationId)).toHaveLength(1);
  const intent = await db
    .selectFrom("outbox")
    .select(["id", "data"])
    .where("org_id", "=", orgId)
    .where("job_id", "=", jobId)
    .executeTakeFirstOrThrow();
  expect(intent.data).toEqual({ orgId, accountId: launch.accountId, conversationId, turnId });
  expect(capture.titles).toHaveLength(0);
  // Completed local jobs are removed immediately. Observe the worker before releasing the row.
  const worker = b.app.get(TitleProcessor).worker;
  const completed: string[] = [];
  const record = (job: { id?: string | undefined; name: string }) => {
    if (job.id === jobId) completed.push(job.name);
  };
  worker.on("completed", record);
  onTestFinished(() => {
    worker.off("completed", record);
  });
  holdTitles = false;
  await b.app.get(OutboxDispatcher).dispatchOwn([intent.id]);
  await expect.poll(() => completed, { timeout: 15000 }).toEqual(["local-title"]);
  holdTitles = true;
  expect(await titleIntents(conversationId)).toEqual([]);
  await append(events, a);
  expect(await titleIntents(conversationId)).toEqual([]);
  expect(capture.titles).toMatchObject([
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "User message:\nhello\n\nAssistant reply:\nanswer" }],
        },
      ],
    },
  ]);
  expect(
    await db
      .selectFrom("conversations")
      .select(["title", "title_source", "title_attempts", "local_title_candidate"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({
    title: "You said: User message",
    title_source: "generated",
    title_attempts: 1,
    local_title_candidate: null,
  });
  expect(
    await db
      .selectFrom("conversation_events")
      .select(["idem_key", "run_id", "payload"])
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "usage")
      .execute(),
  ).toMatchObject([
    {
      idem_key: "usage_title:0",
      run_id: null,
      payload: {
        purpose: "title",
        provider: "model-fake",
        model: "fake-1",
        inputTokens: expect.any(Number),
        outputTokens: expect.any(Number),
      },
    },
  ]);
});

it("binds private title evidence before closing the claim and rolls it back with the batch", async () => {
  const { conversationId, message, terminal, append, id, first, url, received, delivered, launch } =
    await firstExchange();
  const before = await titleCandidate(conversationId);
  expect(before?.binding).toBeDefined();
  expect(before?.rollout).toBe("first_exchange");
  const turnId = terminal.payload.turnId;
  const intent = {
    org_id: orgId,
    queue: "cap-kernel-titles",
    job_name: "local-title",
    job_id: `local-title-${conversationId}-${turnId}`,
    data: { orgId, accountId: launch.accountId, conversationId, turnId },
    run_at: null,
  };
  expect(await titleIntents(conversationId)).toEqual([]);
  const events = [message("answer"), terminal];
  await expect(
    withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        await append(events);
        expect(await titleIntents(conversationId, a.app.get(KernelDb).db)).toEqual([intent]);
        throw Error("rollback title");
      }),
    ),
  ).rejects.toThrow("rollback title");
  expect(await titleCandidate(conversationId)).toEqual(before);
  expect(await titleIntents(conversationId)).toEqual([]);
  await append(events, b);
  expect(await titleIntents(conversationId)).toEqual([intent]);
  const rows = await db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "external_turn")
    .execute();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.payload).not.toHaveProperty("completedReply");
  const sealed = { ...before, completion: { terminalSeq: Number(rows[0]?.seq), messageIds: [id] } };
  expect(await titleCandidate(conversationId)).toEqual(sealed);
  // Model a delivered intent. A replay must not rely on pending-row uniqueness.
  await db
    .deleteFrom("outbox")
    .where("org_id", "=", orgId)
    .where("job_id", "=", intent.job_id)
    .execute();
  await append(events);
  expect(await titleIntents(conversationId)).toEqual([]);
  expect(await titleCandidate(conversationId)).toEqual(sealed);
  const sent = await first({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "follow-up", clientMessageId: randomUUID() },
  });
  expect(sent.statusCode, sent.body).toBe(202);
  await waitFor(() => delivered(2), 30000, "follow-up title admission");
  expect(received[1]?.treeId).toBe(launch.treeId);
  expect(await titleCandidate(conversationId)).toEqual(sealed);
});

it.each([
  "conflict",
  "budget",
  "death",
  "legacy",
  "same batch conflict",
  "same batch death",
  "wrong tree",
  "revoked mode",
  "late output limit",
  "late request",
])("permanently invalidates local title evidence on %s", async (cause) => {
  const capture = cause === "conflict" ? await captureTitles() : undefined;
  const { conversationId, message, terminal, append, launch } = await firstExchange();
  expect((await titleCandidate(conversationId))?.binding).toBeDefined();
  await append([message("first")]);
  await append([message("first")], b);
  expect((await titleCandidate(conversationId))?.binding).toBeDefined();
  if (cause === "conflict") await append([message("changed")]);
  if (cause === "budget") {
    await db
      .updateTable("conversations")
      .set({ external_event_count: 4000001, external_event_day: 2147483647 })
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .execute();
    await expect(append([terminal])).rejects.toThrow(/daily limit/i);
    await db
      .updateTable("conversations")
      .set({ external_event_count: 0, external_event_day: 0 })
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .execute();
  }
  if (cause === "death") await reportDeath(launch);
  if (cause === "same batch death") {
    const { service, placementId, treeId } = launch;
    await append([
      terminal,
      { type: "tree_ended", payload: { service, placementId, treeId, reason: "exited" } },
    ]);
  }
  if (cause === "revoked mode") {
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "archived" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .executeTakeFirstOrThrow();
    await append([terminal]);
    expect((await latestLaunch(conversationId))?.death_reported).toBe(false);
  }
  if (cause === "late request")
    await append([
      terminal,
      {
        type: "external_request",
        payload: {
          requestId: randomUUID(),
          treeId: launch.treeId,
          turnId: terminal.payload.turnId,
          title: "Continue?",
          options: [
            { id: "allow", answer: { decision: "allow" }, label: { en: "Allow", zh: "允许" } },
          ],
        },
      },
    ]);
  if (cause === "late output limit")
    await append([
      terminal,
      { type: "external_notice", payload: { noticeId: "limit", code: "output_limit" } },
    ]);
  if (cause === "wrong tree")
    await append([{ ...terminal, payload: { ...terminal.payload, treeId: randomUUID() } }]);
  if (cause === "legacy")
    await append([{ ...terminal, payload: { ...terminal.payload, completedReply: undefined } }]);
  if (cause === "same batch conflict") await append([terminal, message("changed")]);
  expect(await titleCandidate(conversationId)).toBeNull();
  await append([terminal], b);
  expect(await titleIntents(conversationId)).toEqual([]);
  expect(await titleCandidate(conversationId)).toBeNull();
  if (capture) {
    await replayTitle({
      conversationId,
      accountId: launch.accountId,
      messageId: terminal.payload.turnId,
    });
    expect(capture.titles).toEqual([]);
  }
});

async function acknowledgedLaunch() {
  const start = await localStart();
  const { first, decisions, pending, delivered, conversationId, received, accountId } = start;
  const approved = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "initial admission");
  const launch = received[0];
  if (!launch) throw Error("No launch");
  const hints = stateHints();
  await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      await endLocalTree(a.app.get(KernelDb).db, a.app.get(OutboxService), launch, launch);
    }),
  );
  await waitFor(
    async () => (await latestLaunch(conversationId))?.stop_acknowledged && hints().length > 0,
    30000,
    "exact stop hint",
  );
  expect(await latestLaunch(conversationId)).toMatchObject({ death_reported: false, resume: null });
  const owner = [acctTopic(accountId)];
  expect(hints()).toEqual([owner]);
  return { ...start, launch, hints, owner };
}

async function pruneStoppedBinding(treeId: string) {
  await db
    .updateTable("device_work_bindings")
    .set({ stopped_at: sql<Date>`clock_timestamp()-interval '1 hour'` })
    .where("org_id", "=", orgId)
    .where("tree_id", "=", treeId)
    .execute();
  await withOrgScope(orgId, () => b.app.get(GrantRepair).repair(orgId));
  expect(
    await db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", orgId)
      .where("tree_id", "=", treeId)
      .execute(),
  ).toHaveLength(0);
}

it("keeps the stop acknowledgement without a resume hint when the first death arrives after pruning", async () => {
  const { launch, conversationId, hints, owner } = await acknowledgedLaunch();
  await pruneStoppedBinding(launch.treeId);
  await reportDeath(launch, "attempt");
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: launch.treeId,
    outcome: "accepted",
    stop_acknowledged: true,
    death_reported: false,
    resume: null,
  });
  expect(hints()).toEqual([owner]);
});

it("publishes a late disposition after commit only and freezes the first matched report", async () => {
  const { launch, conversationId, hints, owner } = await acknowledgedLaunch();
  const queued = vi.spyOn(a.app.get(InvalidationHints), "publishAfterCommit");
  onTestFinished(() => {
    queued.mockRestore();
  });
  const report = (rollback: boolean) =>
    withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        queued.mockClear();
        await reportDeath(launch, "new_conversation");
        expect(queued).toHaveBeenCalledWith(owner, { kind: "conversation-state" });
        expect(hints()).toEqual([owner]);
        if (rollback) throw Error("rollback");
        publishConversationState(a.app.get(InvalidationHints), launch.accountId);
      }),
    );
  await expect(report(true)).rejects.toThrow("rollback");
  expect(await latestLaunch(conversationId)).toMatchObject({ death_reported: false, resume: null });
  expect(hints()).toEqual([owner]);
  await report(false);
  await reportDeath(launch, "attempt");
  expect(await latestLaunch(conversationId)).toMatchObject({
    death_reported: true,
    resume: "new_conversation",
  });
  expect(hints()).toEqual([owner, owner]);
});

it("freezes invalid resume evidence as unknown after acknowledgement without another hint", async () => {
  const { launch, conversationId, hints, owner } = await acknowledgedLaunch();
  await reportDeath({ ...launch, placementId: randomUUID() }, "attempt");
  expect(await latestLaunch(conversationId)).toMatchObject({ death_reported: false, resume: null });
  await reportDeath(launch, { resume: "attempt" });
  await reportDeath(launch, "attempt");
  expect(await latestLaunch(conversationId)).toMatchObject({
    death_reported: true,
    resume: "unknown",
    stop_acknowledged: true,
  });
  expect(hints()).toEqual([owner]);
});

it("serializes a first delayed death with a replacement on another replica", async () => {
  const { launch, conversationId, hints, owner, first, url, delivered, received } =
    await acknowledgedLaunch();
  const admissions = b.app.get(LocalAdmissions);
  const prepare = admissions.prepare.bind(admissions);
  const spy = vi.spyOn(admissions, "prepare");
  onTestFinished(() => {
    spy.mockRestore();
  });
  let holder: number | undefined;
  const release = gate();
  spy.mockImplementationOnce((...args) =>
    b.app.get(TransactionHost).run(async () => {
      const result = await prepare(...args);
      holder = (
        await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(b.app.get(KernelDb).db)
      ).rows[0]?.pid;
      await release.promise;
      return result;
    }),
  );
  try {
    const sent = await first({
      method: "POST",
      url: `${url}/${conversationId}/messages`,
      payload: { text: "next", clientMessageId: randomUUID() },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const pid = await waitFor(async () => holder, 30000, "replacement before commit");
    const death = reportDeath(launch, "attempt");
    await waitFor(
      async () =>
        (
          await sql`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%conversations%'`.execute(
            raw,
          )
        ).rows.length > 0,
      10000,
      "mirror blocked on reservation",
    );
    expect(hints()).toEqual([owner]);
    release.open();
    await Promise.all([death, waitFor(() => delivered(2), 30000, "replacement")]);
    expect(received[1]?.treeId).not.toBe(launch.treeId);
    expect(await latestLaunch(conversationId)).toMatchObject({
      tree_id: received[1]?.treeId,
      death_reported: false,
      resume: null,
      stop_acknowledged: false,
    });
    expect(hints()).toEqual([owner, owner]);
  } finally {
    release.open();
  }
});

it("checks both explicit launch options before claiming the message on either replica", async () => {
  const choices = { model: "opus", effort: "high" };
  const { first, decisions, pending, messageId, conversationId, received, delivered } =
    await localStart(undefined, undefined, choices);
  const admissions = b.app.get(LocalAdmissions);
  const prepare = admissions.prepare.bind(admissions);
  const release = gate();
  let held: Parameters<typeof prepare> | undefined;
  const spy = vi.spyOn(admissions, "prepare").mockImplementation(async (...args) => {
    if (args[5]?.messageId === messageId) {
      held = args;
      await release.promise;
    }
    return prepare(...args);
  });
  try {
    const approved = await first({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    const [owner, service, placement, instance, body, invocation] = await waitFor(
      async () => held,
      30000,
      "worker awaiting launch admission",
    );
    const start = JSON.parse(new TextDecoder().decode(body));
    expect(start).toMatchObject({ op: "start", ...choices });
    const before = await titleCandidate(conversationId);
    const attempt = (options: object) =>
      withOrgScope(orgId, () =>
        a.app
          .get(LocalAdmissions)
          .prepare(
            owner,
            service,
            placement,
            instance,
            Buffer.from(JSON.stringify({ ...start, ...options })),
            invocation,
          ),
      );
    for (const override of [
      { model: "other" },
      { model: undefined },
      { effort: "low" },
      { effort: undefined },
    ]) {
      await expect(attempt(override)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(
      withOrgScope(orgId, () =>
        a.app.get(TransactionHost).run(async () => {
          await attempt({});
          const reserved = await a.app
            .get(KernelDb)
            .db.selectFrom("device_local_launches")
            .selectAll()
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .executeTakeFirstOrThrow();
          expect(reserved).toMatchObject({ launch_options: choices });
          throw Error("rollback admitted launch");
        }),
      ),
    ).rejects.toThrow("rollback admitted launch");
    expect(await latestLaunch(conversationId)).toBeUndefined();
    expect(await titleCandidate(conversationId)).toEqual(before);
    expect(
      await db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("kind", "=", "message")
        .execute(),
    ).toEqual([]);
    expect(received).toHaveLength(0);
  } finally {
    release.open();
    spy.mockRestore();
  }
  await waitFor(() => delivered(1), 30000, "valid start after rollback");
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: received[0]?.treeId,
    launch_options: choices,
  });
  expect((await titleCandidate(conversationId))?.binding?.treeId).toBe(received[0]?.treeId);
});

it.each([
  {
    defaults: { model: "sonnet", effort: "medium" },
    expected: { model: "sonnet", effort: "medium" },
  },
  { defaults: { model: "sonnet" }, expected: { model: "sonnet", effort: null } },
  { defaults: { effort: "medium" }, expected: { model: null, effort: "medium" } },
])(
  "pins effective launch options $expected across preference changes and sends",
  async ({ defaults, expected }) => {
    const { first, second, decisions, pending, conversationId, url, delivered, received } =
      await localStart();
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing local target");
    let preferences = defaults;
    const start = provider.impl.start.bind(provider.impl);
    const spy = vi
      .spyOn(provider.impl, "start")
      .mockImplementation((args) => start({ ...preferences, ...args }));
    onTestFinished(() => {
      spy.mockRestore();
    });
    const approved = await first({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    await waitFor(() => delivered(1), 30000, "admitted defaults");
    const before = await latestLaunch(conversationId);
    expect(before).toMatchObject({ tree_id: received[0]?.treeId, launch_options: expected });
    preferences = { model: "opus", effort: "high" };
    const sent = await second({
      method: "POST",
      url: `${url}/${conversationId}/messages`,
      payload: { text: "next", clientMessageId: randomUUID() },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    await waitFor(() => delivered(2), 30000, "send on original launch");
    expect(received[1]?.action.kind).toBe("turn");
    expect(await latestLaunch(conversationId)).toEqual(before);
  },
);

it("clears stale launch evidence atomically when an older writer replaces a tree", async () => {
  const { first, decisions, pending, conversationId, delivered } = await localStart();
  const approved = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "admitted launch");
  const before = await latestLaunch(conversationId);
  if (!before) throw Error("Missing local launch");
  const replace = async (rollback: boolean) =>
    raw.transaction().execute(async (tx) => {
      const scoped = legacyDbFor(tx);
      const read = () =>
        scoped
          .selectFrom("device_local_launches")
          .selectAll()
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .executeTakeFirst();
      await scoped
        .updateTable("device_work_bindings")
        .set({ status: "stopped", stopped_at: new Date() })
        .where("org_id", "=", orgId)
        .where("id", "=", before.binding_id)
        .execute();
      expect(await read()).toEqual(before);
      const {
        org_id,
        device_id,
        account_id,
        instance_id,
        conversation_id,
        machine_id,
        epoch,
        placement_id,
        service,
      } = before;
      await scoped
        .insertInto("device_work_bindings")
        .values({
          org_id,
          device_id,
          account_id,
          instance_id,
          conversation_id,
          machine_id,
          epoch,
          placement_id,
          service,
          id: randomUUID(),
          tree_id: randomUUID(),
          required_scope: "{}",
          status: "dispatching",
        })
        .execute();
      expect(await read()).toBeUndefined();
      if (rollback) throw Error("abort reservation");
    });
  await expect(replace(true)).rejects.toThrow("abort reservation");
  expect(await latestLaunch(conversationId)).toEqual(before);
  await replace(false);
  expect(await latestLaunch(conversationId)).toBeUndefined();
});

it("allows one settled tree_gone relaunch and closes the second refusal", async () => {
  let attempts = 0;
  const { second, decisions, pending, received, delivered, redeliver, url, conversationId } =
    await localStart(async (admission) => {
      attempts++;
      if (attempts === 2) {
        // Click before either refusal has been recorded.
        await withOrgScope(orgId, () =>
          a.app.get(TransactionHost).run(() => relayStop(a, admission.conversationId)),
        );
      }
      if (attempts === 2 || attempts === 3) return { ok: false, code: "tree_gone", error: "gone" };
      return { ok: true };
    });
  const approved = await second({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "initial launch");
  expect(await latestLaunch(conversationId)).toMatchObject({
    launch_options: { model: null, effort: null },
  });
  const checkState = await watchDroppedTurn(conversationId);
  const sent = await second({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "next", clientMessageId: randomUUID() },
  });
  expect(sent.statusCode, sent.body).toBe(202);
  await waitFor(
    async () => {
      await redeliver(2);
      return delivered(2);
    },
    30000,
    "second rejection closed",
  );
  await checkState("idle");
  await redeliver(2);
  expect(received.map((a) => a.action.kind)).toEqual(["launch", "turn", "launch"]);
  expect(received[2]?.treeId).not.toBe(received[1]?.treeId);
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: received[2]?.treeId,
    outcome: "tree_gone",
    launch_options: null,
    death_reported: false,
  });
  const refused = received[1]?.action;
  if (refused?.kind !== "turn") throw Error("Missing refused turn");
  expect(received[2]?.action).toMatchObject({ messageId: refused.messageId });
  const [click] = await stopIntents(db, conversationId);
  if (!click?.click_seq) throw Error("Missing Stop click");
  const stop = { orgId, conversationId, call: "stop" as const, seq: Number(click.click_seq) };
  await waitFor(
    async () => (await latestLaunch(conversationId))?.stop_acknowledged,
    30000,
    "refused launch stopped",
  );
  const successor = await second({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "resume", clientMessageId: randomUUID() },
  });
  expect(successor.statusCode, successor.body).toBe(202);
  await waitFor(() => delivered(3), 30000, "successful successor after exhausted refusal");
  const next = received[3];
  if (next?.action.kind !== "launch") throw Error("Missing successor");
  const turnId = next.action.messageId;
  await withOrgScope(orgId, async () => {
    const service = b.app.get(ExternalConversationsService);
    await service.setExternalState(
      "local-agents",
      { orgId, conversationId, state: "running" },
      () => {},
    );
    expect(await stoppedTurnFinished(b.app.get(KernelDb), stop)).toBe(true);
    await service.deliver(stop, false, new AbortController().signal);
  });
  await checkLocalRead(a, next, async (reader, read) => {
    // A send-based relaunch lacks start options. Verify the turn independently
    // while full read admission still requires that separate provenance.
    expect(await read()).toBeNull();
    expect(await currentLocalReadTurn(reader, next, next.treeId, next.placementId)).toEqual({
      turnId,
      deliveredSeq: "3",
    });
  });
});

it("accepts a message during authorized dispatch and refuses it once the same tree is stopping", async () => {
  const { first, second, decisions, pending, deviceId, machineId, conversationId, service, url } =
    await localStart();
  const machine = open.at(-1);
  if (!machine) throw Error("Missing local agent machine");
  // Hold the daemon's response so the first launch remains dispatching across both API calls.
  const handle = hostMachine(deviceId, machineId, EXT);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let launch: ServiceAdmission | undefined;
  machine.onRequest(async (raw) => {
    const result = await handle(raw);
    const body = raw as { op: string; name: string; admission?: unknown };
    if (body.op !== "service.request" || body.name !== service) return result;
    launch = parseServiceAdmission(body.admission);
    await gate;
    return { ok: true, result: { body: Buffer.from('{"ok":true}').toString("base64") } };
  });
  const send = (text: string) =>
    first({
      method: "POST",
      url: `${url}/${conversationId}/messages`,
      payload: { text, clientMessageId: randomUUID() },
    });
  try {
    const approved = await second({
      method: "POST",
      url: decisions,
      payload: { intentId: pending.id, allow: true },
    });
    expect(approved.statusCode, approved.body).toBe(201);
    const { treeId } = await waitFor(async () => launch ?? null, 30000, "pending launch receipt");
    const accepted = await send("queued while dispatching");
    expect(accepted.statusCode, accepted.body).toBe(202);
    await db
      .updateTable("device_work_bindings")
      .set({ status: "stopping", stop_reason: "withdrawn" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("conversation_id", "=", conversationId)
      .where("tree_id", "=", treeId)
      .where("status", "=", "dispatching")
      .returning("id")
      .executeTakeFirstOrThrow();
    const refused = await send("too late");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "conversation.request_closed" } });
    const messages = await db
      .selectFrom("conversation_events")
      .select(sql<string>`payload->>'text'`.as("text"))
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "external_user_message")
      .orderBy("seq")
      .execute();
    expect(messages).toEqual([{ text: "hello" }, { text: "queued while dispatching" }]);
  } finally {
    release();
  }
});

it("retains the answer claim when exact cancellation arrives after the host has given up", async () => {
  const {
    first,
    second,
    decisions,
    pending,
    delivered,
    received,
    conversationId,
    url,
    deviceId,
    machineId,
    messageId,
  } = await localStart();
  const machine = open.at(-1);
  if (!machine) throw Error("Missing machine");
  const approved = await second({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode).toBe(201);
  await waitFor(() => delivered(1), 30000, "first launch");
  const treeId = received[0]?.treeId;
  if (!treeId) throw Error("Missing tree");
  const requestId = randomUUID();
  const mirror = a.app.get(ExternalConversationsService);
  await withOrgScope(orgId, () =>
    mirror.appendExternal(
      "local-agents",
      {
        orgId,
        conversationId,
        events: [
          {
            type: "external_request",
            payload: {
              treeId,
              turnId: messageId,
              requestId,
              title: "Continue?",
              options: [
                { id: "yes", label: { en: "Yes", zh: "是" }, answer: { decision: "allow" } },
              ],
            },
          },
        ],
      },
      () => {},
    ),
  );

  const host = new AbortController();
  const relay = b.app.get(DialInRelay);
  const request = relay.request.bind(relay);
  const dispatch = vi.spyOn(relay, "request").mockImplementation((id, body, opts) => {
    const a = (body as { admission?: ServiceAdmission })?.admission;
    if (id !== deviceId || a?.action.kind !== "answer") return request(id, body, opts);
    return request(id, body, {
      ...opts,
      signal: AbortSignal.any([host.signal, ...(opts.signal ? [opts.signal] : [])]),
    });
  });
  const finish = vi.spyOn(b.app.get(LocalAdmissions), "finish");
  const handle = hostMachine(deviceId, machineId, EXT);
  let attempts = 0;
  const before = machine.cancels.length;
  machine.onRequest(async (raw) => {
    const a = (raw as { admission?: ServiceAdmission })?.admission;
    if (a?.action.kind !== "answer") return handle(raw);
    attempts++;
    // Expire the host wait only once the machine has actually taken the request.
    host.abort(new DialInAnswerTimeoutError(10000));
    await waitFor(async () => machine.cancels.length > before, 10000, "host cancelled its wait");
    return {
      ok: false,
      error: { kind: "answer_not_sent", message: "The answer was cancelled before dispatch." },
    };
  });
  try {
    const r = await first({
      method: "POST",
      url: `${url}/${conversationId}/external-requests/${requestId}`,
      payload: { optionId: "yes" },
    });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json()).toMatchObject({ held: false });
    const index = await waitFor(
      async () => {
        const n = finish.mock.calls.findIndex(
          ([p]) => p.admission.action.kind === "answer" && p.admission.treeId === treeId,
        );
        return n < 0 ? null : n;
      },
      10000,
      "answer settlement",
    );
    await finish.mock.results[index]?.value;
    expect(finish.mock.calls[index]?.[2]).toBe(false);
    const stored = await waitFor(
      async () => {
        const id = machine.cancels[before];
        return id ? redis.get(deviceResKey(id)) : null;
      },
      10000,
      "gateway received the late cancellation",
    );
    expect(JSON.parse(stored).body).toEqual({
      ok: false,
      error: { kind: "answer_not_sent", message: "The answer was cancelled before dispatch." },
    });
    const row = await db
      .selectFrom("device_host_decisions")
      .select(["id", "dispatched_at"])
      .where("org_id", "=", orgId)
      .where("request_id", "=", requestId)
      .executeTakeFirstOrThrow();
    expect(row.dispatched_at).toBeInstanceOf(Date);
    await withOrgScope(orgId, () =>
      mirror.deliver(
        { orgId, conversationId, call: "answer", requestId, optionId: "yes", decisionId: row.id },
        true,
        AbortSignal.timeout(10000),
      ),
    );
    expect(attempts).toBe(1);
  } finally {
    dispatch.mockRestore();
    finish.mockRestore();
  }
});

it("delivers the owner's exact local launch and answer across replicas and fences stale mode confirmations", async () => {
  const {
    reconnect,
    deviceId,
    accountId,
    service,
    first,
    second,
    url,
    conversationId,
    messageId,
    decisions,
    pending,
    received,
    delivered,
  } = await localStart();
  const approved = await second({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "admitted start");
  const state = await first({ method: "GET", url: `${url}/${conversationId}` });
  expect(state.json()).toMatchObject({
    conversation: { external: { modeRevision: 1, mode: "manual" } },
  });
  const launch = received[0];
  if (!launch) throw Error("The start did not reach the machine");
  expect(launch).toMatchObject({
    accountId,
    deviceId,
    conversationId,
    mode: "manual",
    initiator: "person",
    action: { kind: "launch", messageId },
  });
  // An unmatched placement may neither stop the live tree nor mint a closure marker.
  const wrongPlacement = randomUUID();
  await withOrgScope(orgId, () =>
    a.app.get(ExternalConversationsService).appendExternal(
      "local-agents",
      {
        orgId,
        conversationId,
        events: [
          {
            type: "tree_ended",
            payload: {
              treeId: launch.treeId,
              service,
              placementId: wrongPlacement,
              reason: "exited",
            },
          },
        ],
      },
      () => {},
    ),
  );
  expect(
    await db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("placement_id", "=", wrongPlacement)
      .execute(),
  ).toEqual([]);
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: launch.treeId,
    death_reported: false,
    stop_acknowledged: false,
  });
  const send = await second({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "next", clientMessageId: randomUUID() },
  });
  expect(send.statusCode, send.body).toBe(202);
  await waitFor(() => delivered(2), 30000, "accepted reply overrides forged target refusal");
  const turn = received[1];
  if (turn?.action.kind !== "turn") throw Error("Missing admitted turn");
  // Model lost cursor state after the provider's recent-receipt window has elapsed.
  await db
    .insertInto("device_host_decisions")
    .values(
      Array.from({ length: 101 }, () => ({
        id: randomUUID(),
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        conversation_id: conversationId,
        kind: "message" as const,
        scope: "{}",
        turn_id: randomUUID(),
        tree_id: launch.treeId,
        placement_id: launch.placementId,
        dispatched_at: new Date(),
        closed_at: new Date(),
      })),
    )
    .execute();
  await db
    .updateTable("conversations")
    .set({ external_delivered_seq: 1 })
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .execute();
  await Promise.all(
    [a, b].map((via) =>
      withOrgScope(orgId, () =>
        via.app
          .get(ExternalConversationsService)
          .deliver(
            { call: "send", seq: 2, conversationId, orgId },
            false,
            AbortSignal.timeout(10000),
          ),
      ),
    ),
  );
  await waitFor(() => delivered(2), 30000, "cursor restored from the durable receipt");
  expect(received).toHaveLength(2);
  const unverified = await first({
    method: "POST",
    url: `${url}/${conversationId}/messages`,
    payload: { text: "unverified restart", clientMessageId: randomUUID() },
  });
  expect(unverified.statusCode, unverified.body).toBe(202);
  await waitFor(() => delivered(3), 30000, "target-only restart has no rotation evidence");
  expect(received).toHaveLength(2);
  const requestId = randomUUID();
  const mirror = a.app.get(ExternalConversationsService);
  const treeId = launch.treeId;
  await withOrgScope(orgId, () =>
    mirror.appendExternal(
      "local-agents",
      {
        orgId,
        conversationId,
        events: [
          { type: "external_turn", payload: { treeId, turnId: messageId, state: "ended" } },
          {
            type: "external_request",
            payload: {
              treeId,
              turnId: turn.action.kind === "turn" ? turn.action.messageId : "",
              requestId,
              title: "Continue?",
              options: [
                { id: "allow", label: { en: "Allow", zh: "允许" }, answer: { decision: "allow" } },
              ],
            },
          },
        ],
      },
      () => {},
    ),
  );
  await db
    .updateTable("device_service_placements")
    .set({ status: "sealed", reservations: 4096 })
    .where("org_id", "=", orgId)
    .where("placement_id", "=", launch.placementId)
    .execute();
  const answer = (via: typeof first) =>
    via({
      method: "POST",
      url: `${url}/${conversationId}/external-requests/${requestId}`,
      payload: { optionId: "allow" },
    });
  const debt = randomUUID();
  await sql`insert into capybara.device_work_bindings
    (id,org_id,device_id,account_id,instance_id,machine_id,epoch,tag,required_scope,status)
    select ${debt},org_id,device_id,account_id,'test-instance',id,'test-epoch','pending-tag','{}','stopping'
    from capybara.device_machines where org_id=${orgId} and device_id=${deviceId} and revoked_at is null`.execute(
    raw,
  );
  await reconnect();
  const results = await Promise.all([answer(first), answer(second)]);
  expect(results.find((r) => r.statusCode === 202)?.json()).toMatchObject({ held: true });
  expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
  await waitFor(
    async () =>
      db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", orgId)
        .where("job_id", "like", `ext-answer-${conversationId}-${requestId}-held-%`)
        .executeTakeFirst(),
    10000,
    "answer held during the reconnect drain",
  );
  expect(received).toHaveLength(2);
  const decision = await db
    .selectFrom("device_host_decisions")
    .select(["id", "dispatched_at"])
    .where("org_id", "=", orgId)
    .where("request_id", "=", requestId)
    .executeTakeFirstOrThrow();
  expect(decision.dispatched_at).toBeNull();
  await sql`update capybara.device_work_bindings set status='stopped',stopped_at=now()
    where org_id=${orgId} and id=${debt}`.execute(raw);
  await waitFor(async () => received.length === 3, 30000, "one sealed-tree answer");
  expect(received[2]).toMatchObject({
    treeId,
    action: { kind: "answer", requestId, decision: "allow", turnId: turn.action.messageId },
  });
  await withOrgScope(orgId, () =>
    mirror.deliver(
      {
        orgId,
        conversationId,
        call: "answer",
        requestId,
        optionId: "allow",
        decisionId: decision.id,
      },
      true,
      AbortSignal.timeout(10000),
    ),
  );
  expect(received).toHaveLength(3);
  const change = (via: typeof first, expectedRevision = 1) =>
    via({
      method: "POST",
      url: `${url}/${conversationId}/local-mode`,
      payload: {
        deviceId,
        agent: "claude",
        mode: "manual",
        root: `~/.capybara/workspace/${deviceId}`,
        expectedRevision,
      },
    });
  const changes = await Promise.all([change(first), change(second)]);
  expect(changes.map((r) => r.statusCode)).toEqual([409, 409]);
  const latest = await db
    .selectFrom("device_person_modes")
    .select(["revision", "revoked_at"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .orderBy("revision", "desc")
    .executeTakeFirstOrThrow();
  expect(latest).toMatchObject({ revision: 2, revoked_at: expect.any(Date) });
  const afterConflict = await second({ method: "GET", url: `${url}/${conversationId}` });
  expect(afterConflict.json().conversation.external).toMatchObject({
    modeRevision: 2,
    unconfirmedMode: "manual",
  });
  expect(afterConflict.json().conversation.external).not.toHaveProperty("mode");
  const staleId = randomUUID();
  const turnId = turn.action.messageId;
  const otherId = randomUUID();
  for (let delivery = 0; delivery < 2; delivery++) {
    if (delivery === 1) {
      await waitFor(
        async () =>
          await db
            .selectFrom("device_work_bindings")
            .select("id")
            .where("org_id", "=", orgId)
            .where("tree_id", "=", treeId)
            .where("status", "=", "stopped")
            .executeTakeFirst(),
        30000,
        "terminal tree settlement",
      );
      await pruneStoppedBinding(treeId);
    }
    await withOrgScope(orgId, () =>
      mirror.appendExternal(
        "local-agents",
        {
          orgId,
          conversationId,
          events: [
            {
              type: "external_request",
              payload: {
                treeId,
                turnId,
                requestId: staleId,
                title: "Too late",
                options: [
                  { id: "deny", label: { en: "Deny", zh: "拒绝" }, answer: { decision: "deny" } },
                ],
              },
            },
            {
              type: "tree_ended",
              payload: { treeId, service, placementId: launch.placementId, reason: "exited" },
            },
            ...(delivery === 1
              ? [
                  {
                    type: "external_message" as const,
                    payload: {
                      messageId: otherId,
                      role: "assistant" as const,
                      text: "Independent update",
                    },
                  },
                ]
              : []),
          ],
        },
        () => {},
      ),
    );
  }
  expect(
    await db
      .selectFrom("conversation_events")
      .select("seq")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where(sql<string>`payload->>'messageId'`, "=", otherId)
      .execute(),
  ).toHaveLength(1);
  expect(
    await db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("request_id", "=", staleId)
      .execute(),
  ).toEqual([]);
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: treeId,
    outcome: "accepted",
    death_reported: true,
    stop_acknowledged: true,
  });
  // Once the old tree has stopped, only a new explicit decision restores authority.
  // Archiving a waiting_for_stop marker must not promote the rejected choice.
  for (const archived of [true, false]) {
    const r = await first({
      method: "PATCH",
      url: `${url}/${conversationId}`,
      payload: { archived },
    });
    expect(r.statusCode, r.body).toBe(200);
  }
  const restored = await second({ method: "GET", url: `${url}/${conversationId}` });
  expect(restored.json().conversation.external).toMatchObject({
    modeRevision: 3,
    unconfirmedMode: "manual",
  });
  expect(restored.json().conversation.external).not.toHaveProperty("archivedMode");
  const explicit = await change(second, 3);
  expect(explicit.statusCode, explicit.body).toBe(201);
  const active = await first({ method: "GET", url: `${url}/${conversationId}` });
  expect(active.json().conversation.external).toMatchObject({ modeRevision: 4, mode: "manual" });
  expect(active.json().conversation.external).not.toHaveProperty("unconfirmedMode");
});

it("retains only the archived personal choice and pins the next message to its fresh confirmation", async () => {
  const {
    first,
    second,
    deviceId,
    url,
    conversationId,
    decisions,
    pending,
    delivered,
    service,
    received,
  } = await localStart();
  const approved = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: true },
  });
  expect(approved.statusCode, approved.body).toBe(201);
  await waitFor(() => delivered(1), 30000, "admitted start");
  const path = `${url}/${conversationId}`;
  const detail = async () =>
    (await second({ method: "GET", url: path })).json().conversation.external;
  const archive = async (archived: boolean) => {
    const r = await first({ method: "PATCH", url: path, payload: { archived } });
    expect(r.statusCode, r.body).toBe(200);
  };
  const clientMessageId = randomUUID();
  const send = (expectedLocalModeRevision: number) =>
    second({
      method: "POST",
      url: `${path}/messages`,
      payload: { text: "resume", clientMessageId, expectedLocalModeRevision },
    });
  await archive(true);
  expect(await detail()).not.toHaveProperty("archivedMode");
  expect((await send(1)).statusCode).toBe(404);
  await archive(false);
  await waitFor(
    async () =>
      !(await db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("service", "=", service)
        .where("status", "!=", "stopped")
        .executeTakeFirst()),
    30000,
    "archived tree settlement",
  );
  expect(await latestLaunch(conversationId)).toMatchObject({
    mode_revision: 1,
    outcome: "accepted",
    death_reported: false,
    stop_acknowledged: true,
  });
  const restored = await detail();
  expect(restored).toMatchObject({
    modeRevision: 2,
    unconfirmedMode: "manual",
    archivedMode: "manual",
  });
  expect(restored).not.toHaveProperty("mode");
  expect((await send(2)).statusCode).toBe(409);
  const confirm = (expectedRevision: number) =>
    first({
      method: "POST",
      url: `${path}/local-mode`,
      payload: {
        deviceId,
        agent: "claude",
        mode: "manual",
        root: `~/.capybara/workspace/${deviceId}`,
        expectedRevision,
      },
    });
  expect((await confirm(2)).statusCode).toBe(201);
  expect(await detail()).not.toHaveProperty("archivedMode");
  expect((await confirm(3)).statusCode).toBe(201);
  expect((await send(0)).statusCode).toBe(400);
  expect((await send(3)).statusCode).toBe(409);
  const accepted = await send(4);
  expect(accepted.statusCode, accepted.body).toBe(202);
  expect((await send(4)).json().event.seq).toBe(accepted.json().event.seq);
  const events = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "external_user_message")
    .execute();
  expect(events).toHaveLength(2);
  await waitFor(() => delivered(2), 30000, "authorized replacement");
  const previous = received[0];
  if (!previous) throw Error("Missing archived tree");
  // Its first death notice arrives after a different tree has taken over.
  await reportDeath(previous);
  expect(await latestLaunch(conversationId)).toMatchObject({
    tree_id: received[1]?.treeId,
    mode_revision: 4,
    outcome: "accepted",
    death_reported: false,
    stop_acknowledged: false,
  });
});

it("does not offer a retained mode when archive dropped the initial launch", async () => {
  const { first, second, url, conversationId, redeliver, delivered } = await localStart();
  const path = `${url}/${conversationId}`;
  for (const archived of [true, false]) {
    const r = await first({ method: "PATCH", url: path, payload: { archived } });
    expect(r.statusCode, r.body).toBe(200);
  }
  await redeliver(1);
  await waitFor(() => delivered(-1), 30000, "dropped start");
  expect(await latestLaunch(conversationId)).toBeUndefined();
  const detail = await second({ method: "GET", url: path });
  expect(detail.json().conversation.external).toMatchObject({
    modeRevision: 2,
    unconfirmedMode: "manual",
  });
  expect(detail.json().conversation.external).not.toHaveProperty("archivedMode");
  const refused = await second({
    method: "POST",
    url: `${path}/messages`,
    payload: { text: "resume", expectedLocalModeRevision: 2 },
  });
  expect(refused.json()).toMatchObject({ error: { code: "conversation.external_ended" } });
});

it("projects local start reviews to the owner including the earliest unloaded review", async () => {
  const { first, second, url, conversationId, pending, deviceId, decisions, accountId } =
    await localStart();
  const read = async () =>
    (await second({ method: "GET", url: `${url}/${conversationId}` })).json().conversation;
  const detail = await read();
  expect(detail.localStartReview).toStrictEqual({ remainingMs: expect.any(Number) });
  expect(detail.localStartReview.remainingMs).toBeGreaterThan(0);
  expect(detail.localStartReview.remainingMs).toBeLessThanOrEqual(30000);
  const viewer = await session(a, "owner");
  expect((await viewer({ method: "GET", url: `${url}/${conversationId}` })).statusCode).toBe(404);
  const { token } = await apiTokensFor(db).createPersonal(accountId, { name: "cli" });
  const tokenRead = await a.http.inject({
    method: "GET",
    url: `${url}/${conversationId}`,
    headers: { authorization: `Bearer ${token}` },
  });
  expect(tokenRead.statusCode, tokenRead.body).toBe(200);
  expect.soft(tokenRead.json().conversation).not.toHaveProperty("localStartReview");
  const op = a.app.get(PlatformOperations).get("conversations.get");
  if (!op) throw new Error("Expected conversations.get");
  const result = await withOrgScope(orgId, () =>
    op.run(op.input.parse({ conversationId }), {
      orgId,
      actorAccountId: accountId,
      agentId: randomUUID(),
      conversationId: randomUUID(),
      runId: randomUUID(),
      signal: new AbortController().signal,
    }),
  );
  expect(result).toMatchObject({ conversation: { id: conversationId } });
  expect(result).not.toHaveProperty("conversation.localStartReview");
  await db
    .updateTable("device_host_decisions")
    .set({ expires_at: sql<Date>`clock_timestamp()+interval '20 seconds'` })
    .where("id", "=", pending.id)
    .execute();
  const created = await first({
    method: "POST",
    url: `${url}/first-message`,
    payload: {
      deviceId,
      target: { extension: "local-agents", targetKey: "claude" },
      message: { text: "second conversation", clientMessageId: randomUUID(), locale: "en" },
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const nextId = created.json().conversation.id as string;
  await waitFor(
    async () =>
      (await db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("conversation_id", "=", nextId)
        .where("kind", "=", "start")
        .executeTakeFirst()) ?? null,
  );
  const groups = async () =>
    (await second({ method: "GET", url: `${url}/groups?perGroup=1` })).json().groups[0];
  await withOrgScope(orgId, async () => {
    let queries = 0;
    const observed = a.app.get(KernelDb).db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        queries++;
        return result;
      },
    });
    const candidates = sql`select id, id as display_id, '' as group_key from capybara.conversations
      where org_id=${orgId} and account_id=${accountId}`;
    const hints = await localStartReviews(observed, orgId, accountId, candidates);
    expect(queries).toBe(1);
    expect(hints.byId.size).toBe(2);
  });
  const group = await groups();
  expect(group.more).toBe(true);
  expect(group.localStartReview.remainingMs).toBeLessThanOrEqual(20000);
  const [row] = group.conversations;
  expect(row.id).toBe(nextId);
  expect(row.localStartReview.remainingMs).toBeGreaterThan(20000);
  for (const item of [row, group]) {
    expect(item).not.toHaveProperty("pendingActions");
    expect(item).not.toHaveProperty("localProcess");
  }
  const overflow = await first({
    method: "GET",
    url: `${url}?locationKey=${group.key}&after=${group.next}`,
  });
  expect(overflow.json().conversations).toMatchObject([
    { id: conversationId, localStartReview: { remainingMs: expect.any(Number) } },
  ]);
  const answer = await first({
    method: "POST",
    url: decisions,
    payload: { intentId: pending.id, allow: false },
  });
  expect(answer.statusCode, answer.body).toBeLessThan(300);
  expect(await read()).not.toHaveProperty("localStartReview");
  expect((await groups()).localStartReview.remainingMs).toBeGreaterThan(20000);
});

it("withdraws local start reviews when the first input or its authority changes", async () => {
  const { accountId, conversationId, pending, machineId } = await localStart();
  const reader = a.app.get(KernelDb);
  await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      const read = async () =>
        (
          await localStartReviews(
            reader.db,
            orgId,
            accountId,
            sql`
      SELECT ${conversationId}::text AS id,${conversationId}::text AS display_id,''::text AS group_key`,
          )
        ).byId.get(conversationId);
      expect(await read()).toBeGreaterThan(0);
      const start = sql`UPDATE capybara.device_host_decisions`;
      const review = sql`org_id=${orgId} AND id=${pending.id}`;
      const c = sql`UPDATE capybara.conversations`;
      const id = sql`org_id=${orgId} AND id=${conversationId}`;
      const duplicate = sql`INSERT INTO capybara.device_host_decisions
      (id,org_id,device_id,account_id,conversation_id,turn_id,kind,scope,expires_at)
      SELECT ${randomUUID()},org_id,device_id,account_id,conversation_id,turn_id`;
      for (const [label, change] of [
        ["setup", sql`${start} SET conversation_id=NULL,turn_id=NULL WHERE ${review}`],
        ["different owner", sql`${start} SET account_id=${ownerId} WHERE ${review}`],
        ["different message", sql`${start} SET turn_id=${randomUUID()} WHERE ${review}`],
        ["decided", sql`${start} SET decision='{"allow":true}' WHERE ${review}`],
        ["closed", sql`${start} SET closed_at=now() WHERE ${review}`],
        ["expired", sql`${start} SET expires_at=now() WHERE ${review}`],
        [
          "ambiguous",
          sql`${duplicate},kind,scope,expires_at FROM capybara.device_host_decisions WHERE ${review}`,
        ],
        [
          "claimed",
          sql`${duplicate},'message','{}',NULL FROM capybara.device_host_decisions WHERE ${review}`,
        ],
        ["archived", sql`${c} SET archived_at=now() WHERE ${id}`],
        ["dropped", sql`${c} SET external_delivered_seq=-1 WHERE ${id}`],
        ["delivered", sql`${c} SET external_delivered_seq=1 WHERE ${id}`],
        [
          "terminal",
          sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload)
        VALUES(${orgId},${conversationId},2,'external_turn','{"state":"failed"}')`,
        ],
        [
          "mode",
          sql`UPDATE capybara.device_person_modes SET revision=revision+1 WHERE org_id=${orgId} AND conversation_id=${conversationId}`,
        ],
        [
          "ceiling",
          sql`UPDATE capybara.device_machines SET consent_revision=consent_revision+1 WHERE org_id=${orgId} AND id=${machineId}`,
        ],
        [
          "withdrawal",
          sql`INSERT INTO capybara.device_withdrawals(org_id,id,scope) VALUES(${orgId},${randomUUID()},'org')`,
        ],
        ["epoch", sql`${start} SET scope=jsonb_set(scope,'{epoch}','"stale"') WHERE ${review}`],
        ["service", sql`${start} SET scope=jsonb_set(scope,'{service}','"other"') WHERE ${review}`],
        [
          "consents",
          sql`${start} SET scope=jsonb_set(scope,'{revisions}','[0,0]') WHERE ${review}`,
        ],
        [
          "grant",
          sql`${start} SET scope=jsonb_set(scope,'{caller,localReadGrant,generation}','999') WHERE ${review}`,
        ],
        [
          "package",
          sql`${start} SET scope=jsonb_set(scope,'{caller,revision,sha512}','"other"') WHERE ${review}`,
        ],
      ] as const) {
        await sql`SAVEPOINT change`.execute(reader.db);
        await change.execute(reader.db);
        expect(await read(), label).toBeUndefined();
        await sql`ROLLBACK TO SAVEPOINT change`.execute(reader.db);
      }
      expect(await read()).toBeGreaterThan(0);
    }),
  );
});

it("matches an admitted local launch after a replacement seals it", async () => {
  const { launch, conversationId, append, message, terminal } = await firstExchange();
  await append([message("done"), terminal]);
  const { deviceId, accountId, placementId, treeId } = launch;
  const who = { orgId, deviceId, accountId };
  const intents = a.app.get(HostIntents);
  const { caller } = await db
    .selectFrom("device_service_placements")
    .select(sql<DeviceAccessCaller>`spec->'caller'`.as("caller"))
    .where("org_id", "=", orgId)
    .where("placement_id", "=", placementId)
    .executeTakeFirstOrThrow();
  const next = hostPlan(caller, {
    ...echoHostServiceSpec(),
    name: "agents",
    files: { "echo.mjs": Buffer.from("// replacement") },
  });
  const request = await withOrgScope(orgId, () => intents.prepare(who, next, true));
  if (typeof request !== "object" || !("intentId" in request))
    throw new Error("Missing replacement");
  const rollback = new Error("discard test approval");
  await expect(
    withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        // Use the actual approval path, but never let workers deliver these stop jobs.
        await intents.decide(who, request.intentId, true);
        const reader = a.app.get(KernelDb).db;
        const row = await reader
          .selectFrom("device_service_placements")
          .select(["machine_id", "epoch", "digest", "status"])
          .where("org_id", "=", orgId)
          .where("placement_id", "=", placementId)
          .executeTakeFirstOrThrow();
        expect(row.status).toBe("sealed");
        // Only substitute fake-dial-in metadata inside this rolled-back transaction.
        await reader
          .updateTable("devices")
          .set({ provider: "device-local" })
          .where("org_id", "=", orgId)
          .where("id", "=", deviceId)
          .execute();
        await reader
          .updateTable("device_instances")
          .set({ provider: "device-local" })
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .execute();
        await reader
          .updateTable("device_machines")
          .set({
            os: "darwin",
            boot_id: randomUUID(),
            debt_commitment: "a".repeat(64),
            debt_key_unavailable: false,
          })
          .where("org_id", "=", orgId)
          .where("id", "=", row.machine_id)
          .execute();
        await reader
          .insertInto("device_restart_cursors")
          .values({
            org_id: orgId,
            device_id: deviceId,
            account_id: accountId,
            machine_id: row.machine_id,
            service: "local-agents.agents",
          })
          .execute();
        const project = () =>
          readLockedRestartProjection(
            {
              db: a.app.get(KernelDb),
              orgs: a.app.get(OrgLock),
              owners: a.app.get(OwnerLock),
              epochs: a.app.get(PermissionAuthorityEpochStore),
              publication: a.app.get(PermissionConfigPublication),
            },
            who,
          );
        expect(await project()).toMatchObject({
          enrollment: { placementId, digest: row.digest, nextDigest: next.digest },
          work: [{ treeId, conversationId }],
        });
        await reader
          .deleteFrom("device_host_decisions")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("tree_id", "=", treeId)
          .where("kind", "=", "message")
          .execute();
        expect(await project()).toBeUndefined();
        throw rollback;
      }),
    ),
  ).rejects.toBe(rollback);
});

async function sendSession() {
  const s = await localStart();
  const firstTurn = await approveExchange(s);
  const path = `${s.url}/${s.conversationId}`;
  const send = async (text: string, clientMessageId = randomUUID()) => {
    const r = await s.first({
      method: "POST",
      url: `${path}/messages`,
      payload: { text, clientMessageId, interrupt: true },
    });
    expect(r.statusCode, r.body).toBe(202);
    return r.json().event.payload.messageId as string;
  };
  const detail = async () => (await s.second({ method: "GET", url: path })).json().conversation;
  const cancel = async (id: string) => {
    const r = await s.first({ method: "POST", url: `${path}/local-sends/${id}/cancel` });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().result;
  };
  const offline = async () => {
    await s.machine.close();
    await waitFor(async () => !(await b.app.get(DialInRelay).online(s.deviceId)));
  };
  const waiting = async (count = 1) =>
    waitFor(async () => {
      const rows = (await detail()).localSendWaits;
      return rows?.length === count
        ? (rows as { messageId: string; remainingMs: number | null }[])
        : null;
    });
  const results = async () =>
    (
      await db
        .selectFrom("conversation_events")
        .select("payload")
        .where("conversation_id", "=", s.conversationId)
        .where("type", "=", "external_send_result")
        .orderBy("seq")
        .execute()
    ).map((r) => r.payload);
  const windows = () =>
    db
      .selectFrom("local_send_windows")
      .selectAll()
      .where("conversation_id", "=", s.conversationId)
      .execute();
  const remaining = async (ms: number) => {
    await sql`UPDATE capybara.local_send_windows SET deadline_active=true,expires_at=clock_timestamp()+make_interval(secs=>${ms / 1000})
    WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
  };
  const wake = async (reason: "expiry" | "check") =>
    withOrgScope(orgId, () =>
      a.app.get(ExternalConversationsService).wakeSend({
        orgId,
        deviceId: s.deviceId,
        conversationId: s.conversationId,
        seq: 2,
        reason,
      }),
    );
  return {
    ...s,
    firstTurn,
    path,
    send,
    detail,
    cancel,
    offline,
    waiting,
    results,
    windows,
    remaining,
    wake,
  };
}

describe("offline follow-ups", () => {
  it("settles a late lease rejection after a successful timeout fallback", async () => {
    const s = await sendSession();
    let fail!: (reason: Error) => void;
    const late = new Promise<boolean>((_, reject) => {
      fail = reject;
    });
    const spy = vi.spyOn(b.app.get(DialInRelay), "online").mockReturnValueOnce(late);
    const error = new Error("late lease failure");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await s.send("normal");
      await waitFor(() => s.delivered(2));
      expect(spy).toHaveBeenCalledWith(s.deviceId);
      fail(error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled.mock.calls.some(([reason]) => reason === error)).toBe(false);
      expect(s.received).toHaveLength(2);
      expect(await s.windows()).toEqual([]);
    } finally {
      process.off("unhandledRejection", unhandled);
      spy.mockRestore();
    }
  });

  it("delivers a waiting suffix behind a head without an enrollment marker", async () => {
    const s = await sendSession();
    await pauseCalls();
    const first = await s.send("hold");
    const old = await s.send("old worker");
    const tail = await s.send("later");
    await sql`UPDATE capybara.conversation_events SET payload=payload-'localEnrollment'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId} AND type='external_user_message'
      AND payload->>'messageId'=${old}`.execute(db);
    await s.offline();
    await resumeCalls();
    expect((await s.waiting(2)).map((w) => w.messageId)).toEqual([first, tail]);
    await pauseCalls();
    expect(await s.cancel(first)).toBe("cancelled");
    expect(await s.delivered(2)).toBe(true);
    await s.reconnect();
    await resumeCalls();
    await waitFor(() => s.delivered(4));
    expect(s.received.slice(1).map((r) => "messageId" in r.action && r.action.messageId)).toEqual([
      old,
      tail,
    ]);
    expect(await s.windows()).toEqual([]);
  });

  it.each(["archived", "other target"])("hides cancellation on %s conversations", async (kind) => {
    const s = await sendSession();
    await s.offline();
    const id = await s.send("private");
    await s.waiting();
    if (kind === "archived") {
      const response = await s.first({ method: "PATCH", url: s.path, payload: { archived: true } });
      expect(response.statusCode).toBe(200);
    } else {
      await sql`UPDATE capybara.conversations SET external=jsonb_set(external,'{extension}','"other"')
        WHERE org_id=${orgId} AND id=${s.conversationId}`.execute(db);
    }
    const r = await s.first({ method: "POST", url: `${s.path}/local-sends/${id}/cancel` });
    expect(r.statusCode).toBe(404);
  });

  async function returnAfterRefusal() {
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing local target");
    const send = provider.impl.send.bind(provider.impl);
    const target = vi.spyOn(provider.impl, "send").mockImplementation(async (call) => {
      try {
        await send(call);
      } catch {
        /* The target can present the refusal and return normally. */
      }
    });
    onTestFinished(() => {
      target.mockRestore();
    });
  }
  it.each(["online", "resumed", "returned"])(
    "backs off repeated unsent receipts (%s)",
    async (mode) => {
      const s = await sendSession();
      if (mode === "resumed") await s.offline();
      if (mode === "returned") await returnAfterRefusal();
      const admissions = b.app.get(LocalAdmissions);
      const prepare = admissions.prepare.bind(admissions);
      let refused = 0;
      const spy = vi.spyOn(admissions, "prepare").mockImplementation(async (...args) => {
        const result = await prepare(...args);
        if (
          !result ||
          result.admission.conversationId !== s.conversationId ||
          args[5]?.messageId !== id
        )
          return result;
        await admissions.finish(result, undefined, true);
        refused++;
        throw new Error("definitely not sent");
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      await pauseCalls();
      const id = await s.send("retry");
      const queue = b.app.get<Queue>(getQueueToken("cap-external-calls"));
      const key = `ext-send-${s.conversationId}-2${mode === "resumed" ? "-resume" : ""}`;
      await resumeCalls();
      if (mode === "resumed") {
        await s.waiting();
        await s.reconnect();
      }
      for (let attempt = 1; attempt < 10; attempt++) {
        const job = await waitFor(async () => {
          const j = await queue.getJob(key);
          if (refused > attempt) throw new Error("retried before promotion");
          return j?.attemptsMade === attempt && (await j.isDelayed()) ? j : undefined;
        });
        expect(job.delay).toBe(2000 * 2 ** (attempt - 1));
        expect(refused).toBe(attempt);
        expect(await s.delivered(1)).toBe(true);
        expect(await queue.getJob(`ext-send-${s.conversationId}-2-tail`)).toBeUndefined();
        if (mode === "resumed") {
          expect((await s.windows())[0]?.deadline_active).toBe(false);
          await s.remaining(-1);
          await s.wake("expiry");
          await job.promote();
          await waitFor(async () => !(await queue.getJob(key)));
          await s.wake("expiry");
          expect(await s.results()).toEqual([{ messageId: id, outcome: "expired" }]);
          expect(s.received).toHaveLength(1);
          expect(refused).toBe(1);
          return;
        }
        if (attempt === 1) {
          // A due retry can lose the delivery lock to an out-of-order job.
          // It must survive without spending a dispatch attempt.
          const lock = await a.app
            .get(LockService)
            .acquire(deliveryLockKey(s.conversationId), { ttlMs: 10000 });
          if (!lock) throw Error("missing delivery lock");
          try {
            await job.promote();
            const blocked = await waitFor(async () => {
              const current = await queue.getJob(key);
              if (!current) throw Error("lost retry on contention");
              return current.attemptsStarted > job.attemptsStarted && (await current.isDelayed())
                ? current
                : undefined;
            });
            expect(blocked.attemptsMade).toBe(attempt);
            expect(refused).toBe(attempt);
          } finally {
            await lock.release();
          }
          await pauseCalls();
          await s.send("later");
          const added = vi.spyOn(a.app.get(OutboxService), "add");
          try {
            await backdate(s.conversationId, 700);
            await a.app.get(ExternalConversationsService).resumeStalled();
            expect(added.mock.calls.some(([j]) => j.jobId.startsWith(`${key}-stall`))).toBe(false);
            await s.redeliver(3);
            expect(added.mock.calls.some(([j]) => j.jobId === `${key}-tail`)).toBe(false);
          } finally {
            added.mockRestore();
            await resumeCalls();
          }
        }
        // Inspect real BullMQ delays, then advance each job without sleeping for 17 minutes.
        await job.promote();
      }
      await waitFor(() => s.delivered(3));
      expect(refused).toBe(10);
      expect(s.received).toHaveLength(2);
      expect((await firstTurnEvidence(s.conversationId)).turns).toHaveLength(1);
    },
  );

  it("never reclaims an open refusal", async () => {
    const s = await sendSession();
    const admissions = b.app.get(LocalAdmissions);
    const prepare = admissions.prepare.bind(admissions);
    const spy = vi.spyOn(admissions, "prepare").mockImplementationOnce(async (...args) => {
      const result = await prepare(...args);
      if (!result) throw Error("missing admission");
      await sql`UPDATE capybara.device_host_decisions SET decision='{"outcome":"unsent"}'
       WHERE org_id=${orgId} AND id=${result.id} AND closed_at IS NULL`.execute(db);
      throw Error("unconfirmed");
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    await s.send("open");
    await waitFor(() => s.delivered(2));
    expect(s.received).toHaveLength(1);
  });

  it("measures online send costs", async () => {
    const s = await sendSession();
    const hints = stateHints();
    const probe = new AsyncLocalStorage<boolean>();
    const relay = b.app.get(DialInRelay);
    const online = relay.online.bind(relay);
    const spy = vi
      .spyOn(relay, "online")
      .mockImplementation((id) => probe.run(id === s.deviceId, () => online(id)));
    const queries = vi.spyOn(pg.Client.prototype, "query");
    // Background workers also read these keys. Count only the added lease probe.
    const reads: string[] = [];
    const send = Redis.prototype.sendCommand;
    const commands = vi.spyOn(Redis.prototype, "sendCommand").mockImplementation(function (
      this: Redis,
      cmd,
      stream,
    ) {
      if (probe.getStore()) reads.push(cmd.name);
      return send.call(this, cmd, stream);
    });
    onTestFinished(() => {
      queries.mockRestore();
      commands.mockRestore();
      spy.mockRestore();
    });
    await s.send("online");
    await waitFor(() => s.delivered(2));
    const writes = queries.mock.calls.flatMap(([q]) => {
      const statement = typeof q === "string" ? q : ((q as { text?: string }).text ?? "");
      const table = statement
        .replaceAll('"', "")
        .match(/^\s*(?:insert into|update|delete from) (?:capybara\.)?(\w+)/i)?.[1];
      return table ? [table] : [];
    });
    expect(
      writes.filter((t) =>
        [
          "conversation_events",
          "conversations",
          "device_host_decisions",
          "local_send_windows",
        ].includes(t),
      ),
    ).toEqual([
      "conversations",
      "conversation_events",
      "device_host_decisions",
      "conversations",
      "device_host_decisions",
      "conversations",
    ]);
    expect(spy.mock.calls.filter(([device]) => device === s.deviceId)).toHaveLength(1);
    expect(reads).toEqual(["get", "exists", "get"]);
    expect(hints()).toHaveLength(0);
    expect(s.received).toHaveLength(2);
  });
  it("waits for reconnect, skips a cancelled middle message and advances in order", async () => {
    const s = await sendSession();
    await s.offline();
    const one = await s.send("one");
    await s.waiting();
    const two = await s.send("two"),
      three = await s.send("three");
    expect((await s.waiting(3)).map((w) => w.messageId)).toEqual([one, two, three]);
    expect(await s.cancel(two)).toBe("cancelled");
    await s.reconnect();
    await waitFor(() => s.delivered(4));
    expect(s.received.map((r) => "messageId" in r.action && r.action.messageId)).toEqual([
      s.messageId,
      one,
      three,
    ]);
  });
  it.each(["error", "timeout"])("uses ordinary delivery on a lease %s", async (mode) => {
    const s = await sendSession();
    const spy = vi.spyOn(b.app.get(DialInRelay), "online");
    onTestFinished(() => {
      spy.mockRestore();
    });
    if (mode === "error") spy.mockRejectedValueOnce(new Error("lease unavailable"));
    else spy.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    await s.send("normal");
    await waitFor(() => s.delivered(2));
    expect(spy).toHaveBeenCalledWith(s.deviceId);
    expect(s.received).toHaveLength(2);
    expect(await s.windows()).toEqual([]);
  });

  it("recovers when the ready lease overtakes the first offline snapshot", async () => {
    const s = await sendSession();
    // The reconnect transactions saw no rows yet. Only the first snapshot is stale.
    const spy = vi.spyOn(b.app.get(DialInRelay), "online").mockResolvedValueOnce(false);
    onTestFinished(() => {
      spy.mockRestore();
    });
    const id = await s.send("raced");
    await s.waiting();
    await waitFor(() => s.delivered(2));
    expect(s.received[1]?.action).toMatchObject({ messageId: id });
    expect(await s.windows()).toEqual([]);
  });

  it("keeps the original retry when a plugin update temporarily removes the target", async () => {
    const s = await sendSession();
    await pauseCalls();
    await replaceFiles(s.deviceId, "replaced");
    const id = await s.send("during update");
    const registry = a.app.get(ExtensionRegistry);
    const plugin = registry.deactivate("local-agents");
    if (!plugin) throw new Error("missing local target");
    try {
      await expect(s.redeliver(2)).rejects.toThrow("does not serve");
      expect(await s.delivered(1)).toBe(true);
      expect(await s.windows()).toEqual([]);
      expect(await s.results()).toEqual([]);
    } finally {
      registry.activate(plugin);
    }
    await resumeCalls();
    await waitFor(() => s.delivered(2));
    expect(s.received[1]?.action).toMatchObject({ messageId: id });
  });

  it("settles the final failed target attempt even if both lease reads fail", async () => {
    const s = await sendSession();
    await pauseCalls();
    await s.send("last");
    const lease = vi
      .spyOn(a.app.get(DialInRelay), "online")
      .mockRejectedValue(new Error("lease failure"));
    const registry = a.app.get(ExtensionRegistry);
    const plugin = registry.deactivate("local-agents");
    if (!plugin) throw new Error("missing local target");
    try {
      await s.redeliver(2, true);
      expect(await s.delivered(2)).toBe(true);
      expect(await s.windows()).toEqual([]);
      expect(await s.results()).toEqual([]);
      expect((await s.detail()).external.state).toBe("idle");
    } finally {
      registry.activate(plugin);
      lease.mockRestore();
    }
  });

  it("keeps a slow online send alive across file reapproval and a late retry", async () => {
    const s = await sendSession();
    await pauseCalls();
    const id = await s.send("online and delayed");
    await backdate(s.conversationId, 700);
    await replaceFiles(s.deviceId, "replaced");
    expect(await s.windows()).toEqual([]);
    await resumeCalls();
    await waitFor(() => s.delivered(2));
    expect(s.received[1]?.action).toMatchObject({ messageId: id });
    expect(await s.results()).toEqual([]);
  });

  it("holds the entire undelivered suffix and resumes after nine minutes without renewal", async () => {
    const s = await sendSession();
    await pauseCalls();
    const key = randomUUID();
    const one = await s.send("head", key),
      two = await s.send("tail");
    await backdate(s.conversationId, 565);
    await s.offline();
    await resumeCalls();
    const rows = await s.waiting(2);
    expect(rows.map((w) => w.messageId)).toEqual([one, two]);
    expect(rows[0]?.remainingMs).toBeGreaterThan(590000);
    await s.remaining(35000);
    const before = (await s.waiting(2))[0]?.remainingMs;
    expect(before).toBeLessThanOrEqual(35000);
    expect(await s.send("head", key)).toBe(one);
    expect((await s.waiting(2))[0]?.remainingMs).toBeLessThanOrEqual(before ?? 0);
    await replaceFiles(s.deviceId, "replaced");
    expect(await s.cancel(two)).toBe("cancelled");
    await s.reconnect();
    await waitFor(() => s.delivered(3));
    expect(s.received[1]?.action).toMatchObject({ messageId: one });
    expect(await s.results()).toEqual([{ messageId: two, outcome: "cancelled" }]);
  });

  it("keeps a batch of offline expirations off the interactive queue", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("expired");
    await s.waiting();
    await s.send("also expired");
    const outbox = vi.spyOn(a.app.get(OutboxService), "add");
    try {
      await s.remaining(-1);
      await s.wake("expiry");
      expect(await s.delivered(3)).toBe(true);
      expect(await s.results()).toHaveLength(2);
      expect(
        outbox.mock.calls.some(
          ([job]) => job.name === "external-send" && job.jobId.includes(s.conversationId),
        ),
      ).toBe(false);
    } finally {
      outbox.mockRestore();
    }
  });

  it("requeues a premature expiry using the remaining database time", async () => {
    const s = await sendSession();
    await s.offline();
    const id = await s.send("expires");
    await s.waiting();
    await s.remaining(1500);
    await s.wake("expiry");
    expect(await s.results()).toEqual([]);
    await waitFor(() => s.delivered(2));
    expect(await s.cancel(id)).toBe("expired");
    await s.redeliver(2, true);
    expect(await s.results()).toEqual([{ messageId: id, outcome: "expired" }]);
    expect(s.received).toHaveLength(1);
  });

  it("keeps the click boundary on the admitted turn when a later input waits", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("do not stop");
    await s.waiting();
    const response = await s.first({ method: "POST", url: `${s.path}/abort` });
    expect(response.statusCode).toBeLessThan(300);
    const [click] = await stopIntents(db, s.conversationId);
    expect(Number(click?.message_seq)).toBe(1);
    await s.firstTurn.append([s.firstTurn.message("done"), s.firstTurn.terminal]);
    await s.reconnect();
    await waitFor(() => s.delivered(2));
    expect(
      await withOrgScope(orgId, () =>
        stoppedTurnFinished(b.app.get(KernelDb), {
          orgId,
          conversationId: s.conversationId,
          call: "stop",
          seq: Number(click?.click_seq),
        }),
      ),
    ).toBe(true);
  });

  it("rejects cancellation by another member, another org and a personal token", async () => {
    const s = await sendSession();
    await s.offline();
    const id = await s.send("owner only");
    await s.waiting();
    const url = `${s.path}/local-sends/${id}/cancel`;
    const viewer = await session(a, "owner");
    expect((await viewer({ method: "POST", url })).statusCode).toBe(404);
    const other = await createOrgWithProviders(a, viewer, "Other");
    expect((await viewer({ method: "POST", url: url.replace(orgId, other) })).statusCode).toBe(404);
    const { token } = await apiTokensFor(db).createPersonal(s.accountId, { name: "cli" });
    const response = await a.http.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(403);
    expect(await s.cancel(id)).toBe("cancelled");
  });

  it.each(["mode", "consent", "logout", "replace", "archive", "delete"] as const)(
    "closes waiting messages on %s",
    async (action) => {
      const s = await sendSession();
      const { conversationId, deviceId, accountId, machineId } = s;
      await s.offline();
      const id = await s.send(action);
      await s.waiting();
      if (action === "mode")
        await sql`UPDATE capybara.device_person_modes SET revoked_at=clock_timestamp(),revoked_reason='mode_change' WHERE org_id=${orgId} AND conversation_id=${conversationId}`.execute(
          db,
        );
      if (action === "consent") await replaceFiles(deviceId, "owner");
      if (action === "logout")
        await withOrgScope(orgId, () =>
          a.app.get(DialInMachines).logOut({ orgId, machineId, accountId, deviceId }),
        );
      if (action === "replace") await newMachine(s);
      if (action === "archive") {
        const r = await s.first({ method: "PATCH", url: s.path, payload: { archived: true } });
        expect(r.statusCode, r.body).toBe(200);
      }
      if (action === "delete") {
        const r = await s.first({ method: "DELETE", url: s.path });
        expect(r.statusCode).toBeLessThan(300);
      } else expect((await s.detail()).localSendWaits).toBeUndefined();
      await s.wake("check");
      expect(await s.windows()).toEqual([]);
      expect(s.received).toHaveLength(1);
      if (action !== "delete") {
        const outcome = {
          mode: "unavailable",
          consent: "unavailable",
          logout: "signed_out",
          replace: "unavailable",
          archive: "archived",
        }[action];
        expect(await s.results()).toEqual([{ messageId: id, outcome }]);
      }
    },
  );

  it("rejects a stale enrollment at online admission without a wait", async () => {
    const s = await sendSession();
    await pauseCalls();
    const id = await s.send("old enrollment");
    // Model an earlier enrollment while keeping the current placement and mode valid.
    const stale = createHash("sha256").update(`${s.machineId}/old-epoch`).digest("hex");
    await sql`UPDATE capybara.conversation_events SET payload=jsonb_set(payload,'{localEnrollment}',to_jsonb(${stale}::text),false)
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId} AND type='external_user_message'
      AND payload->>'messageId'=${id}`.execute(db);
    expect(await s.windows()).toEqual([]);
    const next = await s.send("current enrollment");
    await s.redeliver(2, false);
    expect(s.received).toHaveLength(1);
    expect(await s.delivered(2)).toBe(true);
    await resumeCalls();
    await waitFor(() => s.delivered(3));
    expect(s.received[1]?.action).toMatchObject({ messageId: next });
    expect(s.received).toHaveLength(2);
  });

  it("waits when the target returns offline before admission", async () => {
    const s = await sendSession();
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing local target");
    const target = vi.spyOn(provider.impl, "send").mockImplementationOnce(async () => {
      await s.offline();
    });
    onTestFinished(() => {
      target.mockRestore();
    });
    const id = await s.send("not admitted");
    await waitFor(async () => (await s.delivered(2)) || (await s.windows()).length > 0);
    expect(await s.delivered(1)).toBe(true);
    expect(await s.cancel(id)).toBe("cancelled");
    expect(s.received).toHaveLength(1);
  });

  it("detects a real change of enrollment before the first offline check", async () => {
    const s = await sendSession();
    await pauseCalls();
    const id = await s.send("stale");
    await s.offline();
    await newMachine(s);
    await resumeCalls();
    await waitFor(() => s.delivered(2));
    expect(await s.results()).toEqual([{ messageId: id, outcome: "unavailable" }]);
  });

  it.each(["cancel", "claim", "revoke"] as const)(
    "serializes delivery on B against %s on A",
    async (winner) => {
      const s = await sendSession();
      await s.offline();
      const id = await s.send("race");
      await s.waiting();
      const entered = gate(),
        release = gate();
      const admissions = b.app.get(LocalAdmissions);
      const prepare = admissions.prepare.bind(admissions);
      const spy = vi.spyOn(admissions, "prepare").mockImplementationOnce(async (...args) => {
        const result = winner === "claim" ? await prepare(...args) : undefined;
        entered.open();
        await release.promise;
        return result ?? prepare(...args);
      });
      try {
        await s.reconnect();
        await entered.promise;
        if (winner === "revoke") await replaceFiles(s.deviceId, "owner");
        else expect(await s.cancel(id)).toBe(winner === "claim" ? "started" : "cancelled");
        release.open();
        await waitFor(() => s.delivered(2));
        expect(s.received).toHaveLength(winner === "claim" ? 2 : 1);
        expect(await s.results()).toEqual(
          winner === "claim"
            ? []
            : [{ messageId: id, outcome: winner === "cancel" ? "cancelled" : "unavailable" }],
        );
      } finally {
        release.open();
        spy.mockRestore();
      }
    },
  );

  it.each(["thrown", "returned"])(
    "returns a proven unsent claim to a cancellable wait on disconnect (%s)",
    async (mode) => {
      const s = await sendSession();
      if (mode === "returned") await returnAfterRefusal();
      const admissions = b.app.get(LocalAdmissions);
      const prepare = admissions.prepare.bind(admissions);
      const spy = vi.spyOn(admissions, "prepare").mockImplementationOnce(async (...args) => {
        const result = await prepare(...args);
        if (!result) throw Error("admission missing");
        await s.offline();
        await admissions.finish(result, undefined, true);
        throw Error("not sent");
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const id = await s.send("missed");
      const queue = b.app.get<Queue>(getQueueToken("cap-external-calls"));
      await waitFor(async () => {
        const job = await queue.getJob(`ext-send-${s.conversationId}-2`);
        if (job && (await job.isDelayed()))
          throw Error("Sent to backoff despite confirmed disconnect");
        return (await s.windows()).length === 1;
      });
      await s.waiting();
      const [w] = await s.windows();
      expect(w?.wake_at).not.toBeNull();
      expect(await s.cancel(id)).toBe("cancelled");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(s.received).toHaveLength(1);
    },
  );

  it.each(["unsent", "tree_gone", "placement_sealed", "reconciliation_pending"] as const)(
    "settles %s once at expiry without failing the active turn",
    async (outcome) => {
      const s = await sendSession();
      await s.offline();
      await db
        .updateTable("conversations")
        .set({ external_state: "running" })
        .where("id", "=", s.conversationId)
        .execute();
      const id = await s.send("refused");
      await s.waiting();
      const admissions = b.app.get(LocalAdmissions);
      const prepare = admissions.prepare.bind(admissions);
      const release = gate();
      const spy = vi.spyOn(admissions, "prepare").mockImplementation(async (...args) => {
        const result = await prepare(...args);
        if (!result || result.admission.conversationId !== s.conversationId) return result;
        const reply =
          outcome === "tree_gone"
            ? { ok: false, code: outcome, error: "gone" }
            : { ok: false, code: "service_restarting", reason: outcome, error: "busy" };
        await admissions.finish(result, Buffer.from(JSON.stringify(reply)), outcome === "unsent");
        await release.promise;
        throw Error("refused");
      });
      try {
        await s.reconnect();
        await waitFor(() =>
          db
            .selectFrom("device_host_decisions")
            .select("id")
            .where("conversation_id", "=", s.conversationId)
            .where("turn_id", "=", id)
            .where("closed_at", "is not", null)
            .where(sql<boolean>`decision->>'outcome'=${outcome}`)
            .executeTakeFirst(),
        );
        // Advance both clocks in the fixture: changing the PG deadline alone
        // does not move the delayed job already in Redis.
        await s.remaining(-1);
        await s.wake("expiry");
        expect(await s.delivered(2)).toBe(true);
      } finally {
        release.open();
        spy.mockRestore();
      }
      await s.wake("expiry");
      expect(await s.results()).toEqual([{ messageId: id, outcome: "expired" }]);
      expect((await s.detail()).external.state).toBe("running");
      expect(
        await db
          .selectFrom("conversation_events")
          .select("seq")
          .where("conversation_id", "=", s.conversationId)
          .where("type", "=", "external_turn")
          .execute(),
      ).toEqual([]);
    },
  );

  it("rechecks after unlocking when the next job already lost the lock", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("expire first");
    await s.waiting();
    await s.send("still live");
    await pauseCalls();
    await db
      .updateTable("local_send_windows")
      .set({ expires_at: new Date(0) })
      .where("conversation_id", "=", s.conversationId)
      .where("delivery_seq", "=", "2")
      .execute();
    const locks = a.app.get(LockService);
    const acquire = locks.acquire.bind(locks);
    let blocked = false;
    const spy = vi.spyOn(locks, "acquire").mockImplementationOnce(async (...args) => {
      const handle = await acquire(...args);
      if (!handle) throw Error("missing delivery lock");
      return {
        lost: handle.lost,
        release: async () => {
          await withOrgScope(orgId, () =>
            b.app
              .get(ExternalConversationsService)
              .deliver(
                { orgId, conversationId: s.conversationId, seq: 3, call: "send" },
                false,
                AbortSignal.timeout(5000),
              ),
          );
          blocked = await s.delivered(2);
          await handle.release();
        },
      };
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    await s.redeliver(2);
    expect(blocked).toBe(true);
    const queue = b.app.get<Queue>(getQueueToken("cap-external-calls"));
    await waitFor(() => queue.getJob(`ext-send-${s.conversationId}-3-tail`));
    await resumeCalls();
    await s.reconnect();
    await waitFor(() => s.delivered(3));
    expect(s.received).toHaveLength(2);
  });

  it("cleans a wait already delivered by an older worker", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("old worker");
    await s.waiting();
    await db
      .updateTable("conversations")
      .set({ external_delivered_seq: 2 })
      .where("id", "=", s.conversationId)
      .execute();
    expect((await s.detail()).localSendWaits).toBeUndefined();
    await s.wake("expiry");
    expect(await s.windows()).toEqual([]);
    expect(await s.results()).toEqual([]);
  });

  it("archives a claimed head and its waiting tail without reviving either", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("in flight");
    await s.waiting();
    const tail = await s.send("later");
    const entered = gate(),
      release = gate();
    const admissions = b.app.get(LocalAdmissions);
    const prepare = admissions.prepare.bind(admissions);
    const spy = vi.spyOn(admissions, "prepare").mockImplementationOnce(async (...args) => {
      const claim = await prepare(...args);
      entered.open();
      await release.promise;
      return claim;
    });
    try {
      await s.reconnect();
      await entered.promise;
      const r = await s.first({ method: "PATCH", url: s.path, payload: { archived: true } });
      expect(r.statusCode, r.body).toBe(200);
      expect(await s.windows()).toEqual([]);
      expect(await s.results()).toEqual([{ messageId: tail, outcome: "archived" }]);
      await backdate(s.conversationId, 700);
      const outbox = vi.spyOn(a.app.get(OutboxService), "add");
      try {
        await a.app.get(ExternalConversationsService).resumeStalled();
        expect(outbox.mock.calls.some(([job]) => job.jobId.includes(s.conversationId))).toBe(false);
      } finally {
        outbox.mockRestore();
      }
    } finally {
      release.open();
      spy.mockRestore();
    }
  });
  it("never retries a lost acknowledgement even across the deadline", async () => {
    const s = await sendSession();
    await s.offline();
    const id = await s.send("lost");
    await s.waiting();
    const finish = vi.spyOn(b.app.get(LocalAdmissions), "finish").mockResolvedValueOnce(undefined);
    onTestFinished(() => {
      finish.mockRestore();
    });
    await s.reconnect();
    await waitFor(async () => finish.mock.calls.length > 0);
    await s.remaining(-1);
    await s.wake("expiry");
    expect(await s.cancel(id)).toBe("started");
    expect(await s.delivered(1)).toBe(true);
    await sql`UPDATE capybara.device_host_decisions SET dispatched_at=clock_timestamp()-interval '20 minutes'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId} AND turn_id=${id}`.execute(db);
    await waitFor(async () => {
      await s.redeliver(2, true);
      return s.delivered(2);
    });
    expect(s.received).toHaveLength(2);
    expect(await s.results()).toEqual([{ messageId: id, outcome: "uncertain" }]);
  });
});

async function pauseCalls() {
  const queue = b.app.get<Queue>(getQueueToken("cap-external-calls"));
  await queue.pause();
  onTestFinished(async () => {
    await queue.resume();
  });
}
async function resumeCalls() {
  await b.app.get<Queue>(getQueueToken("cap-external-calls")).resume();
}
async function newMachine(s: Awaited<ReturnType<typeof sendSession>>) {
  await withOrgScope(orgId, () =>
    a.app.get(DialInMachines).issue({
      orgId,
      accountId: s.accountId,
      deviceId: s.deviceId,
      name: "new",
      os: "darwin",
      arch: "arm64",
      programVersion: "0.1.0",
    }),
  );
}
async function backdate(conversationId: string, seconds: number) {
  await sql`UPDATE capybara.conversation_events SET created_at=clock_timestamp()-make_interval(secs=>${seconds})
 WHERE org_id=${orgId} AND conversation_id=${conversationId} AND type='external_user_message'
 AND (payload->>'deliverySeq')::int>1`.execute(db);
}
async function replaceFiles(deviceId: string, reason: "owner" | "replaced") {
  await sql`WITH previous AS (
            UPDATE capybara.device_owner_consents SET revoked_at=clock_timestamp(), revoked_reason=${reason}
            WHERE org_id=${orgId} AND device_id=${deviceId} AND service='local-agents.agents' AND revoked_at IS NULL
            RETURNING *)
            INSERT INTO capybara.device_owner_consents
              (id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
            SELECT ${randomUUID()},org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision
            FROM previous`.execute(db);
}

async function seedOfflineWait(s: { conversationId: string; deviceId: string }) {
  await withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(() =>
      openWindows(
        {
          db: a.app.get(KernelDb),
          eventLog: a.app.get(EventLog),
          outbox: a.app.get(OutboxService),
        },
        { orgId, conversationId: s.conversationId, deviceId: s.deviceId },
        1,
      ),
    ),
  );
}

async function stopSession() {
  const s = await sendSession();
  const { conversationId } = s;
  await withOrgScope(orgId, () =>
    b.app
      .get(ExternalConversationsService)
      .setExternalState("local-agents", { orgId, conversationId, state: "running" }, () => {}),
  );
  await s.firstTurn.append([s.firstTurn.message("working")]);
  const click = async (via = s.first) => {
    const r = await via({ method: "POST", url: `${s.path}/abort` });
    expect(r.statusCode, r.body).toBe(202);
  };
  const provider = await withOrgScope(orgId, () =>
    b.app
      .get(ExtensionPointDefaults)
      .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
  );
  if (!provider) throw Error("No target");
  const original = provider.impl.stop.bind(provider.impl);
  const stop = vi.spyOn(provider.impl, "stop");
  onTestFinished(() => {
    stop.mockRestore();
  });
  const retry = (via = a, last = true) =>
    withOrgScope(orgId, () =>
      via.app
        .get(ExternalConversationsService)
        .deliver({ orgId, conversationId, call: "stop", seq: 2 }, last, AbortSignal.timeout(10000)),
    );
  const stopState = async () => (await s.detail()).localStop;
  const queue = b.app.get<Queue>(getQueueToken("cap-external-calls"));
  const primaryStop = async () =>
    (await queue.getJobs(["waiting", "active", "delayed"])).find(
      (job) =>
        job.name === "external-stop" &&
        job.data.conversationId === conversationId &&
        !job.data.stopRecovery,
    );
  const finished = async () => waitFor(async () => !(await primaryStop()));
  const call = async () => waitFor(async () => stop.mock.calls.length > 0);
  return { ...s, stop, original, click, retry, stopState, queue, finished, call, primaryStop };
}

describe("pending local stops", () => {
  async function pendingStop() {
    const s = await stopSession();
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.finished();
    return s;
  }

  async function monitoredStop() {
    const s = await pendingStop();
    const messageId = await s.send("waiting for stop");
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const check = await waitFor(async () =>
      (await queue.getDelayed()).find(
        (j) =>
          j.name === "local-send-wake" &&
          j.data.reason === "check" &&
          j.data.conversationId === s.conversationId,
      ),
    );
    return { ...s, messageId, queue, check };
  }

  it("notifies the open conversation on claim before the device replies", async () => {
    const s = await monitoredStop();
    const admissions = b.app.get(LocalAdmissions);
    const prepare = admissions.prepare.bind(admissions);
    const entered = gate(),
      release = gate();
    const hints = vi.spyOn(b.app.get(InvalidationHints), "publish");
    const changes = vi.spyOn(b.app.get(EventLog), "publishChanged");
    const spy = vi.spyOn(admissions, "prepare").mockImplementationOnce(async (...args) => {
      changes.mockClear();
      hints.mockClear();
      const claim = await prepare(...args);
      entered.open();
      await release.promise;
      return claim;
    });
    try {
      await s.firstTurn.append([s.firstTurn.terminal]);
      await entered.promise;
      expect((await s.detail()).localSendWaits).toBeUndefined();
      expect(s.received).toHaveLength(1);
      expect(changes.mock.calls).toEqual([[s.conversationId, "external_state"]]);
      expect(hints.mock.calls.filter(([, hint]) => hint.kind === "conversation-state")).toEqual([
        [[acctTopic(s.accountId)], { kind: "conversation-state" }],
      ]);
    } finally {
      release.open();
      spy.mockRestore();
      changes.mockRestore();
      hints.mockRestore();
    }
    await waitFor(() => s.delivered(2));
  });

  it("rearms a check 150 ms early against the database deadline", async () => {
    const s = await monitoredStop();
    await s.check.remove();
    const add = vi.spyOn(a.app.get(OutboxService), "add");
    onTestFinished(() => {
      add.mockRestore();
    });
    await sql`UPDATE capybara.local_send_windows SET wake_at=clock_timestamp()+interval '150 milliseconds'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
    await s.wake("check");
    const job = add.mock.calls.find(
      ([j]) =>
        j.name === "local-send-wake" && j.jobId.startsWith(`wake-${s.conversationId}-2-check-`),
    )?.[0];
    expect(job?.runAt).toBeDefined();
    expect(job?.jobId).not.toBe(s.check.id);
    expect((job?.runAt?.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(151);
    expect(await s.cancel(s.messageId)).toBe("cancelled");
  });

  it("recovers a lost check through the stall sweep", async () => {
    const s = await monitoredStop();
    await s.check.remove();
    await backdate(s.conversationId, 700);
    await sql`UPDATE capybara.local_send_windows SET wake_at=clock_timestamp()-interval '6 minutes'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
    const add = vi.spyOn(a.app.get(OutboxService), "add");
    onTestFinished(() => {
      add.mockRestore();
    });
    await a.app.get(ExternalConversationsService).resumeStalled();
    expect(
      add.mock.calls.some(([j]) => j.jobId.startsWith(`ext-send-${s.conversationId}-2-stall`)),
    ).toBe(true);
    await waitFor(async () =>
      (await s.queue.getDelayed()).some(
        (j) =>
          j.name === "local-send-wake" &&
          j.data.conversationId === s.conversationId &&
          j.data.reason === "check",
      ),
    );
    expect(await s.cancel(s.messageId)).toBe("cancelled");
  });

  it("slows checks after the tenth recovery and wakes immediately on reconnect", async () => {
    const s = await monitoredStop();
    const key = `stop-check-${s.conversationId}-2`;
    const timer = await waitFor(() => s.queue.getJob(key));
    await timer.updateData({ ...timer.data, attempt: 9 });
    await timer.promote();
    const last = await waitFor(async () => {
      const j = await s.queue.getJob(`${key}-last`);
      return j && (await j.isDelayed()) ? j : null;
    });
    await last.promote();
    await waitFor(
      async () => s.stop.mock.calls.length === 3 && !(await s.queue.getJob(`${key}-last`)),
    );
    await sql`UPDATE capybara.local_send_windows SET wake_at=clock_timestamp()
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
    await s.check.promote();
    const next = await waitFor(async () =>
      (await s.queue.getDelayed()).find(
        (j) =>
          j.name === "local-send-wake" &&
          j.data.reason === "check" &&
          j.data.conversationId === s.conversationId &&
          j.id !== s.check.id,
      ),
    );
    expect(next.delay).toBeGreaterThanOrEqual(270000);
    expect(next.delay).toBeLessThanOrEqual(330000);
    s.stop.mockImplementation(s.original);
    await s.reconnect();
    await waitFor(() => s.delivered(2));
    expect(s.received[1]?.action).toMatchObject({ messageId: s.messageId });
    expect(s.received).toHaveLength(2);
  });

  it("does not show resuming on an inconclusive lease", async () => {
    const s = await sendSession();
    await s.offline();
    await s.send("pending");
    await s.waiting();
    const probe = vi
      .spyOn(b.app.get(DialInRelay), "online")
      .mockRejectedValue(new Error("unknown"));
    try {
      expect((await s.detail()).localSendResuming).toBeUndefined();
    } finally {
      probe.mockRestore();
    }
  });

  it("drops an untimed wait as unavailable after its compatibility timestamp", async () => {
    const s = await monitoredStop();
    await sql`UPDATE capybara.local_send_windows SET expires_at=clock_timestamp()-interval '1 minute'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId} AND NOT deadline_active`.execute(
      db,
    );
    await withOrgScope(orgId, () =>
      a.app
        .get(TransactionHost)
        .run(() =>
          dropDeliveryTx(
            a.app.get(KernelDb),
            a.app.get(EventLog),
            a.app.get(OutboxService),
            { orgId, conversationId: s.conversationId, call: "send", seq: 2 },
            2,
          ),
        ),
    );
    expect(await s.results()).toEqual([{ messageId: s.messageId, outcome: "unavailable" }]);
    expect(s.received).toHaveLength(1);
  });

  async function placementFor(deviceId: string) {
    return db
      .selectFrom("device_service_placements")
      .select(["machine_id", "epoch"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", "local-agents")
      .executeTakeFirstOrThrow();
  }

  it("fences a held claim by event time even after the deadline moved", async () => {
    const s = await monitoredStop();
    const placement = await placementFor(s.deviceId);
    await replaceFiles(s.deviceId, "owner");
    await sql`UPDATE capybara.local_send_windows SET expires_at=clock_timestamp()+interval '11 minutes'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
    const denied = Error("withdrawn");
    await expect(
      claimHeldSend(
        db,
        { orgId, conversationId: s.conversationId, deviceId: s.deviceId },
        placement,
        s.messageId,
        () => denied,
      ),
    ).rejects.toBe(denied);
    expect((await s.windows())[0]?.state).toBe("waiting");
  });

  // Frozen claim SQL from 7ad0e8c44, including its legacy withdrawal boundary.
  async function legacyClaim(s: Awaited<ReturnType<typeof stopSession>>, messageId: string) {
    const { deviceId, conversationId } = s;
    const placement = await placementFor(deviceId);
    const withdrawn = sql<boolean>`EXISTS (
 SELECT 1 FROM capybara.device_owner_consents grant_row
 WHERE grant_row.org_id=w.org_id AND grant_row.device_id=w.device_id
   AND (grant_row.kind='hostServices' OR
    (grant_row.kind='service' AND grant_row.service=${"local-agents.agents"}))
   AND grant_row.revoked_reason IN ('owner','ceiling')
   AND grant_row.revoked_at>=w.expires_at-interval '10 minutes')`;
    const result = await sql`
  UPDATE capybara.local_send_windows w SET state='claimed'
  WHERE w.org_id=${orgId} AND w.conversation_id=${conversationId}
    AND w.device_id=${deviceId} AND w.message_id=${messageId}
    AND w.enrollment=${enrollmentKey(placement.machine_id, placement.epoch)}
    AND w.expires_at>clock_timestamp() AND NOT ${withdrawn}
    AND EXISTS (SELECT 1 FROM capybara.conversations c WHERE c.org_id=${orgId}
      AND c.id=${conversationId} AND c.external_delivered_seq+1=w.delivery_seq)
  RETURNING w.message_id`.execute(db);
    return result.rows;
  }

  it.each([
    ["before", "stop"],
    ["after", "stop"],
    ["valid", "stop"],
    ["before", "offline"],
    ["after", "offline"],
    ["valid", "offline"],
  ])("guards the legacy claim around window creation (%s, %s)", async (when, mode) => {
    const s = await stopSession();
    await pauseCalls();
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    await queue.pause();
    onTestFinished(async () => {
      await queue.resume();
    });
    const id = await s.send("mixed versions");
    if (when === "before") await replaceFiles(s.deviceId, "owner");
    if (mode === "offline") await seedOfflineWait(s);
    else await s.click();
    if (when === "valid") {
      expect(await legacyClaim(s, id)).toEqual([{ message_id: id }]);
      return;
    }
    if (when === "after") {
      expect(await s.windows()).toHaveLength(1);
      await replaceFiles(s.deviceId, "owner");
    }
    expect(await legacyClaim(s, id)).toEqual([]);
    if (when === "after") await s.wake("check");
    expect(await s.results()).toEqual([{ messageId: id, outcome: "unavailable" }]);
    expect(await s.windows()).toEqual([]);
    expect(await s.delivered(2)).toBe(true);
    expect(s.received).toHaveLength(1);
  });

  it("releases an old online stop wait in order without expiring it", async () => {
    const s = await pendingStop();
    const first = await s.send("one");
    const next = await s.send("two");
    await backdate(s.conversationId, 700);
    await sql`UPDATE capybara.local_send_windows SET expires_at=clock_timestamp()-interval '1 minute'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId}`.execute(db);
    await s.wake("expiry");
    expect(await s.waiting(2)).toEqual(
      [first, next].map((messageId) => ({ messageId, remainingMs: null })),
    );
    expect(s.received).toHaveLength(1);
    await s.firstTurn.append([s.firstTurn.terminal]);
    await waitFor(() => s.delivered(3));
    expect(s.received.slice(1).map((r) => "messageId" in r.action && r.action.messageId)).toEqual([
      first,
      next,
    ]);
    expect(await s.results()).toEqual([]);
  });

  it("preserves owner withdrawal before an offline deadline starts", async () => {
    const s = await pendingStop();
    await pauseCalls();
    const id = await s.send("old grant");
    await replaceFiles(s.deviceId, "owner");
    await s.offline();
    await s.wake("check");
    expect(await s.results()).toEqual([{ messageId: id, outcome: "unavailable" }]);
    expect(s.received).toHaveLength(1);
  });

  it("starts a fresh offline interval after a long online stop", async () => {
    const s = await pendingStop();
    await pauseCalls();
    const id = await s.send("behind stop");
    await backdate(s.conversationId, 700);
    await s.offline();
    await s.redeliver(2);
    expect(await s.results()).toEqual([]);
    expect((await s.waiting())[0]?.remainingMs).toBeGreaterThan(590000);
    await s.remaining(30000);
    await s.wake("check");
    const lease = vi
      .spyOn(a.app.get(DialInRelay), "online")
      .mockRejectedValueOnce(new Error("probe unavailable"));
    try {
      await s.wake("check");
      expect((await s.waiting())[0]?.remainingMs).toBeLessThanOrEqual(30000);
    } finally {
      lease.mockRestore();
    }
    const connected = await s.reconnect();
    await s.wake("check");
    expect((await s.detail()).localSendWaits).toEqual([{ messageId: id, remainingMs: null }]);
    await s.wake("expiry");
    expect(await s.results()).toEqual([]);
    await connected.close();
    await s.offline();
    await s.wake("check");
    expect((await s.waiting())[0]?.remainingMs).toBeGreaterThan(590000);
    expect(await s.cancel(id)).toBe("cancelled");
  });

  it("keeps stop waits cancellable and off the stall sweep", async () => {
    const s = await pendingStop();
    const id = await s.send("online behind a stop");
    await backdate(s.conversationId, 700);
    await s.redeliver(2);
    await sql`UPDATE capybara.local_send_windows SET expires_at=clock_timestamp()-interval '1 minute'
      WHERE org_id=${orgId} AND conversation_id=${s.conversationId} AND NOT deadline_active`.execute(
      db,
    );
    const added = vi.spyOn(a.app.get(OutboxService), "add");
    onTestFinished(() => {
      added.mockRestore();
    });
    await a.app.get(ExternalConversationsService).resumeStalled();
    expect(
      added.mock.calls.some(([j]) => j.jobId.startsWith(`ext-send-${s.conversationId}-2-stall`)),
    ).toBe(false);
    expect((await s.detail()).localSendWaits).toEqual([{ messageId: id, remainingMs: null }]);
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const check = await waitFor(async () =>
      (await queue.getDelayed()).find(
        (j) =>
          j.data.conversationId === s.conversationId &&
          j.name === "local-send-wake" &&
          j.data.reason === "check" &&
          j.delay >= 49000,
      ),
    );
    expect(check.delay).toBeLessThanOrEqual(70001);
    await s.offline();
    await check.promote();
    await waitFor(async () => (await s.detail()).localSendWaits?.[0]?.remainingMs > 590000);
    expect(await s.cancel(id)).toBe("cancelled");
    expect(s.received).toHaveLength(1);
  });

  it("cancels and archives untimed stop waits immediately", async () => {
    const s = await pendingStop();
    await pauseCalls();
    const first = await s.send("cancel");
    const next = await s.send("archive");
    expect((await s.detail()).localSendWaits).toEqual(
      [first, next].map((messageId) => ({ messageId, remainingMs: null })),
    );
    expect(await s.cancel(first)).toBe("cancelled");
    expect(
      (await s.first({ method: "PATCH", url: s.path, payload: { archived: true } })).statusCode,
    ).toBeLessThan(300);
    expect(await s.results()).toEqual([
      { messageId: first, outcome: "cancelled" },
      { messageId: next, outcome: "archived" },
    ]);
    expect(s.received).toHaveLength(1);
  });

  it("keeps the second stop settlement when the previous wake is still active", async () => {
    const s = await stopSession();
    const oldWake = gate(),
      finishOld = gate(),
      checkOld = gate(),
      checked = gate();
    const firstReply = gate(),
      secondReply = gate();
    const service = b.app.get(ExternalConversationsService);
    const original = service.deliver.bind(service);
    let intercepted = false;
    const spy = vi.spyOn(service, "deliver").mockImplementation(async (job, last, signal) => {
      if (job.conversationId !== s.conversationId || !job.afterStopAt || intercepted)
        return original(job, last, signal);
      intercepted = true;
      oldWake.open();
      await checkOld.promise;
      const result = await original(job, last, signal);
      checked.open();
      await finishOld.promise;
      return result;
    });
    onTestFinished(() => {
      for (const g of [finishOld, checkOld, firstReply, secondReply]) g.open();
      spy.mockRestore();
    });
    for (const response of [firstReply, secondReply])
      s.stop.mockImplementationOnce(async (args) => {
        await response.promise;
        await s.original(args);
      });
    await s.click();
    await s.call();
    const id = await s.send("two stops");
    await waitFor(async () => !(await s.queue.getJob(`ext-send-${s.conversationId}-2`)));
    firstReply.open();
    await oldWake.promise;
    await s.finished();
    await s.click();
    await waitFor(async () => s.stop.mock.calls.length === 2);
    checkOld.open();
    await checked.promise;
    expect(s.received).toHaveLength(1);
    secondReply.open();
    await s.finished();
    await waitFor(() => s.delivered(2));
    finishOld.open();
    expect(s.stopTimes).toHaveLength(2);
    expect(s.received[1]?.action).toMatchObject({ messageId: id });
    expect(s.received).toHaveLength(2);
  });
  it("holds an immediate online send through the device reply without a terminal", async () => {
    const s = await stopSession();
    const release = gate();
    onTestFinished(() => release.open());
    s.stop.mockImplementation(async (args) => {
      await release.promise;
      await s.original(args);
    });
    await s.click();
    await s.call();
    const messageId = await s.send("after click");
    const { accountId, deviceId, conversationId, service } = s;
    const { placementId } = s.firstTurn.launch;
    const launch = await latestLaunch(conversationId);
    if (!launch) throw Error("No launch evidence");
    await expect(
      withOrgScope(orgId, () =>
        a.app.get(LocalAdmissions).prepare(
          { orgId, accountId, deviceId, call: null },
          service,
          placementId,
          launch.instance_id,
          Buffer.from(
            JSON.stringify({
              op: "send",
              conversationId,
              messageId,
              text: "after click",
              interrupt: true,
            }),
          ),
          { conversationId, call: "send", messageId },
        ),
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(await s.stopState()).toBe("online");
    expect(await s.waiting()).toEqual([{ messageId, remainingMs: null }]);
    expect(s.received).toHaveLength(1);
    const wake = {
      orgId,
      conversationId: s.conversationId,
      deviceId: s.deviceId,
      seq: 2,
      reason: "ready" as const,
      attempt: 0,
    };
    await withOrgScope(orgId, () =>
      Promise.all(
        [a, b].map((via) => via.app.get(ExternalConversationsService).wakeStop(wake)),
      ).then((results) => expect(results).toEqual([true, true])),
    );
    await Promise.all([s.retry(), s.retry(b), s.click(s.second)]);
    expect(s.stop).toHaveBeenCalledTimes(1);
    expect((await stopIntents(db, s.conversationId))[0]?.click_seq).toBe("2");
    release.open();
    await waitFor(() => s.delivered(2));
    expect(s.stopTimes).toHaveLength(1);
    expect(await s.stopState()).toBeUndefined();
    await s.retry();
    expect(s.stopTimes).toHaveLength(1);
    expect((await s.detail()).external.state).toBe("running");
  });
  it.each(["accepted", "already_handled", "uncertain", null])(
    "releases a confirmed tree stop without a terminal for %s",
    async (outcome) => {
      const s = await stopSession();
      s.stop.mockResolvedValue(undefined);
      await s.click();
      await s.call();
      await s.finished();
      const { launch } = s.firstTurn;
      await db
        .updateTable("device_host_decisions")
        .set({ decision: outcome && JSON.stringify({ outcome }) })
        .where("conversation_id", "=", s.conversationId)
        .where("kind", "=", "message")
        .execute();
      await withOrgScope(orgId, () =>
        a.app
          .get(TransactionHost)
          .run(() =>
            endLocalTree(a.app.get(KernelDb).db, a.app.get(OutboxService), launch, launch),
          ),
      );
      await waitFor(
        async () => (await latestLaunch(s.conversationId))?.stop_acknowledged,
        30000,
        "tree receipt",
      );
      expect(await s.stopState()).toBeUndefined();
      expect((await firstTurnEvidence(s.conversationId)).turns).toEqual([]);
    },
  );
  async function queuedAfterStop() {
    const s = await stopSession();
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.finished();
    const id = await s.send("next");
    expect(await s.waiting()).toEqual([{ messageId: id, remainingMs: null }]);
    const key = `ext-send-${s.conversationId}-2-after-stop-`;
    const delayed = (starts = 1) =>
      waitFor(async () => {
        const job = (await s.queue.getDelayed()).find((j) => j.id?.startsWith(key));
        if (!job && (await s.delivered(2))) throw Error("Dispatched before tree cleanup");
        return job && job.attemptsStarted >= starts && (await job.isDelayed()) ? job : null;
      });
    const finish = () => s.firstTurn.append([s.firstTurn.terminal]);
    return { ...s, id, key, delayed, finish };
  }

  async function closingTree(s: Awaited<ReturnType<typeof queuedAfterStop>>) {
    const { launch } = s.firstTurn;
    const release = gate();
    const grants = b.app.get(GrantWorker);
    const process = grants.process.bind(grants);
    const spy = vi.spyOn(grants, "process").mockImplementation(async (job) => {
      if (job.kind === "stop" && job.deviceId === s.deviceId) await release.promise;
      return process(job);
    });
    onTestFinished(() => {
      release.open();
      spy.mockRestore();
    });
    await withOrgScope(orgId, () =>
      a.app
        .get(TransactionHost)
        .run(() => endLocalTree(a.app.get(KernelDb).db, a.app.get(OutboxService), launch, launch)),
    );
    return release.open;
  }

  it.each(["fast", "still closing", "live"])(
    "defers the first post-stop probe without spending an attempt (%s)",
    async (mode) => {
      const s = await queuedAfterStop();
      const release = mode === "live" ? undefined : await closingTree(s);
      const worker = b.app.get(ExternalCallsProcessor).worker;
      let completed: Job | undefined;
      const record = (job?: Job) => {
        if (job?.id?.startsWith(s.key)) completed = job;
      };
      worker.on("completed", record);
      onTestFinished(() => {
        worker.off("completed", record);
      });
      const start = Date.now();
      await s.finish();
      if (mode === "still closing") {
        const job = await s.delayed(2);
        expect(job.attemptsMade).toBe(0);
        expect(job.delay).toBeLessThanOrEqual(100);
        expect(s.received).toHaveLength(1);
      }
      release?.();
      const done = await waitFor(async () => completed);
      expect(done.attemptsMade).toBe(1);
      expect(Date.now() - start).toBeGreaterThanOrEqual(300);
      await waitFor(() => s.delivered(2));
      expect(s.received).toHaveLength(2);
      await s.retry();
      expect(s.stop).toHaveBeenCalledTimes(1);
      expect(await s.stopState()).toBeUndefined();
    },
  );

  it("returns a persistent tree barrier to the normal retry budget", async () => {
    const s = await queuedAfterStop();
    const release = await closingTree(s);
    const start = Date.now();
    await s.finish();
    const job = await waitFor(async () => {
      const j = await s.delayed();
      return j.attemptsMade > 0 ? j : null;
    });
    expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
    expect(job.attemptsMade).toBe(1);
    expect(job.delay).toBe(2000);
    expect(s.received).toHaveLength(1);
    release();
    await waitFor(async () => (await latestLaunch(s.conversationId))?.stop_acknowledged);
    await job.promote();
    await waitFor(() => s.delivered(2));
    expect(s.received).toHaveLength(2);
  });

  it.each(["cancel", "expire", "stop again"])(
    "rechecks the delayed input on %s",
    async (action) => {
      const s = await queuedAfterStop();
      const release = await closingTree(s);
      await s.finish();
      const job = await s.delayed();
      expect(job.attemptsMade).toBe(0);
      if (action === "cancel") expect(await s.cancel(s.id)).toBe("cancelled");
      if (action === "expire") {
        await s.remaining(0);
        await s.wake("expiry");
      }
      if (action === "stop again") await s.click(s.second);
      release();
      await waitFor(async () => !(await s.queue.getJob(String(job.id))));
      await waitFor(() => s.delivered(2));
      expect(s.received).toHaveLength(action === "stop again" ? 2 : 1);
      expect(s.stop).toHaveBeenCalledTimes(1);
    },
  );

  it("resumes a delayed send once across worker replacement and duplicate wakes", async () => {
    const s = await queuedAfterStop();
    const release = await closingTree(s);
    await s.finish();
    const job = await s.delayed();
    expect(job.attemptsMade).toBe(0);
    const original = b.app.get(ExternalCallsProcessor);
    await original.worker.pause();
    try {
      const duplicate = await s.queue.add(job.name, job.data, { jobId: `${s.key}-duplicate` });
      release();
      await waitFor(async () => (await latestLaunch(s.conversationId))?.stop_acknowledged);
      const processor = new ExternalCallsProcessor(b.app.get(ExternalConversationsService), {
        warn: vi.fn(),
        error: vi.fn(),
      });
      const replacement = new Worker(s.queue.name, (j, token) => processor.process(j, token), {
        connection: s.queue.opts.connection,
        ...(s.queue.opts.prefix && { prefix: s.queue.opts.prefix }),
        concurrency: 2,
      });
      try {
        await waitFor(() => s.delivered(2));
        await waitFor(
          async () => !(await s.queue.getJob(String(job.id))) && (await duplicate.isCompleted()),
        );
        expect(s.received).toHaveLength(2);
      } finally {
        await replacement.close();
      }
    } finally {
      original.worker.resume();
    }
  });
  it.each(["archive", "delete"])("retires the pending click on %s", async (kind) => {
    const s = await stopSession();
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.finished();
    const r = await s.first(
      kind === "archive"
        ? { method: "PATCH", url: s.path, payload: { archived: true } }
        : { method: "DELETE", url: s.path },
    );
    expect(r.statusCode).toBeLessThan(300);
    expect(
      await db
        .selectFrom("local_stop_intents")
        .select("click_seq")
        .where("conversation_id", "=", s.conversationId)
        .where("pending_enrollment", "is not", null)
        .execute(),
    ).toEqual([]);
  });
  it("bounds a single recovery timer and restarts it on new input", async () => {
    const s = await stopSession();
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const id = `stop-check-${s.conversationId}-2`;
    const timer = (n: number) =>
      waitFor(async () => {
        const j = await queue.getJob(n === 10 ? `${id}-last` : id);
        return j?.data.attempt === n && (await j.isDelayed()) ? j : null;
      });
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.finished();
    for (let n = 1; n <= 10; n++) {
      await (await timer(n)).promote();
      await waitFor(async () => s.stop.mock.calls.length === n + 1);
    }
    await waitFor(async () => !(await queue.getJob(id)));
    expect(s.stop).toHaveBeenCalledTimes(11);
    expect(await s.stopState()).toBe("online");
    s.stop.mockImplementation(s.original);
    await s.send("fresh");
    await (await timer(1)).promote();
    await waitFor(() => s.delivered(2));
    expect(s.stopTimes).toHaveLength(1);
  });
  it("recovers when another worker consumes the initial stop without clearing the marker", async () => {
    const s = await stopSession();
    await pauseCalls();
    await s.click();
    const primary = await waitFor(() => s.primaryStop());
    await primary.remove();
    await resumeCalls();
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const timer = await waitFor(() => queue.getJob(`stop-check-${s.conversationId}-2`));
    await timer.promote();
    await waitFor(async () => !(await s.stopState()));
    expect(s.stopTimes).toHaveLength(1);
  });
  it("accepts an actual stopped service status without sending a stop frame", async () => {
    const s = await stopSession();
    const responder = hostMachine(s.deviceId, s.machineId, EXT);
    s.machine.onRequest(async (raw) => {
      const req = raw as { op: string; name: string };
      if (req.op === "service.status")
        return {
          ok: true,
          result: { name: req.name, state: "stopped", startedAt: null, stateDir: "/fake" },
        };
      return responder(raw);
    });
    await s.click();
    await s.call();
    await waitFor(async () => !(await s.stopState()));
    expect((await s.detail()).external.state).toBe("running");
    expect((await firstTurnEvidence(s.conversationId)).turns).toEqual([]);
  });
  it("does not hold sends after an idle click", async () => {
    const s = await sendSession();
    await s.firstTurn.append([s.firstTurn.terminal]);
    await s.first({ method: "POST", url: `${s.path}/abort` });
    await s.send("next");
    await waitFor(() => s.delivered(2));
    expect((await s.detail()).localStop).toBeUndefined();
    expect(s.stopTimes).toHaveLength(0);
  });
  it.each(
    (["silent", "exhausted", "backoff"] as const).flatMap((mode) =>
      (["empty", "waiting", "late"] as const).map((queue) => ({ mode, queue })),
    ),
  )(
    "rechecks $mode with a $queue queue without treating target return as proof",
    async ({ mode, queue }) => {
      const s = await stopSession();
      if (queue === "waiting") {
        await pauseCalls();
        await s.send("before stop");
        await seedOfflineWait(s);
        await s.waiting();
      }
      s.stop.mockImplementation(async () => {
        if (mode !== "silent") throw Error("target error");
      });
      await s.click();
      if (queue === "waiting") await resumeCalls();
      await s.call();
      if (queue === "late") await s.send("after click");
      if (mode !== "silent") {
        for (let i = 1; i <= 9; i++) {
          const job = await waitFor(async () => {
            const j = await s.primaryStop();
            return j?.attemptsMade === i && (await j.isDelayed()) ? j : null;
          });
          if (mode === "backoff") break;
          await job.promote();
        }
      }
      if (mode !== "backoff") await s.finished();
      expect(await s.stopState()).toBe("online");
      expect((await s.detail()).external.state).toBe("running");
      expect((await firstTurnEvidence(s.conversationId)).turns).toEqual([]);
      await s.offline();
      s.stop.mockImplementation(s.original);
      await s.reconnect();
      await waitFor(async () => !(await s.stopState()));
      expect(s.stopTimes).toHaveLength(1);
      if (queue !== "empty") await waitFor(() => s.delivered(2));
      const delayed = await s.primaryStop();
      if (delayed) {
        await delayed.promote();
        await s.finished();
      }
      expect(s.stopTimes).toHaveLength(1);
    },
  );
  it.each(["waiting", "empty", "late"] as const)(
    "skips offline dispatch and recovers a %s queue",
    async (mode) => {
      const s = await stopSession();
      await s.offline();
      if (mode === "waiting") {
        await s.send("queued");
        await s.waiting();
      }
      await s.click();
      if (mode === "late") await s.send("after stop");
      expect(await s.stopState()).toBe("offline");
      await s.finished();
      expect(s.stop).not.toHaveBeenCalled();
      await s.reconnect();
      await waitFor(async () => !(await s.stopState()));
      if (mode !== "empty") await waitFor(() => s.delivered(2));
      expect(s.stopTimes).toHaveLength(1);
    },
  );
  it.each(["revoke", "replace", "logout", "claimed"] as const)(
    "retires an unsafe stop after %s",
    async (mode) => {
      const s = await stopSession();
      s.stop.mockResolvedValue(undefined);
      await s.click();
      await s.call();
      await s.finished();
      expect(await s.stopState()).toBe("online");
      if (mode === "revoke") await replaceFiles(s.deviceId, "owner");
      if (mode === "replace") await newMachine(s);
      if (mode === "logout") {
        const { machineId, accountId, deviceId } = s;
        await withOrgScope(orgId, () =>
          a.app.get(DialInMachines).logOut({ orgId, machineId, accountId, deviceId }),
        );
      }
      if (mode === "claimed") {
        const id = await s.send("old worker");
        const launch = s.firstTurn.launch;
        await db
          .insertInto("device_host_decisions")
          .values({
            id: randomUUID(),
            org_id: orgId,
            device_id: s.deviceId,
            account_id: s.accountId,
            kind: "message",
            conversation_id: s.conversationId,
            placement_id: launch.placementId,
            tree_id: launch.treeId,
            turn_id: id,
            scope: "{}",
            dispatched_at: new Date(),
          })
          .execute();
      }
      await s.retry();
      expect(s.stop).toHaveBeenCalledTimes(1);
      expect(await s.stopState()).toBeUndefined();
    },
  );
  it("allows cancellation and independent expiry before stop confirmation", async () => {
    const s = await stopSession();
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.offline();
    const first = await s.send("cancel");
    const next = await s.send("expire");
    await s.waiting(2);
    expect(await s.cancel(first)).toBe("cancelled");
    await s.remaining(-1);
    await s.wake("expiry");
    expect(await s.results()).toEqual([
      { messageId: first, outcome: "cancelled" },
      { messageId: next, outcome: "expired" },
    ]);
    expect(await s.stopState()).toBe("offline");
    await s.reconnect();
    await s.firstTurn.append([s.firstTurn.terminal]);
    expect(await s.stopState()).toBeUndefined();
    expect(s.received).toHaveLength(1);
  });
  it("defers a stop that loses the connection during the target call", async () => {
    const s = await stopSession();
    const responder = hostMachine(s.deviceId, s.machineId, EXT);
    let received = false;
    s.machine.onRequest(async (raw) => {
      if ((raw as { op: string }).op !== "service.request") return responder(raw);
      received = true;
      await s.machine.close();
      return { ok: false };
    });
    await s.click();
    await waitFor(async () => received && (await s.stopState()) === "offline");
    expect(await s.stopState()).toBe("offline");
    await s.reconnect();
    // The original request can hold the lock up to the fixture's ten-second
    // RPC timeout. Ready must retry after that call unwinds.
    await waitFor(async () => !(await s.stopState()), 30000, "ready after the lost reply");
    expect(s.stopTimes).toHaveLength(1);
  });
});

it("a fenced tree without a stop receipt is not a finished turn", async () => {
  const { stopTreeBinding } = await import("../../src/devices/grant-lifecycle.js");
  const { launch, conversationId } = await firstExchange();
  await checkLocalRead(a, launch, async (reader) => {
    await relayStop(a, conversationId);
    const [intent] = await stopIntents(reader.db, conversationId);
    if (!intent) throw Error("Missing stop intent");
    const d = { orgId, conversationId, call: "stop" as const, seq: Number(intent.click_seq) };
    expect(await stoppedTurnFinished(reader, d)).toBe(false);
    await stopTreeBinding(reader.db, a.app.get(OutboxService), launch, "owner_revoked");
    const tree = await reader
      .selectFrom("device_work_bindings")
      .select(["status", "stopped_at"])
      .where("org_id", "=", orgId)
      .where("tree_id", "=", launch.treeId)
      .executeTakeFirstOrThrow();
    const claim = await reader
      .selectFrom("device_host_decisions")
      .select(["decision", "closed_at"])
      .where("org_id", "=", orgId)
      .where("tree_id", "=", launch.treeId)
      .where("kind", "=", "message")
      .executeTakeFirstOrThrow();
    const finished = await stoppedTurnFinished(reader, d);
    expect(tree).toEqual({ status: "stopping", stopped_at: null });
    expect(claim.decision).toMatchObject({ outcome: "accepted" });
    expect(claim.closed_at).not.toBeNull();
    expect(
      await reader
        .selectFrom("conversation_events")
        .select("seq")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("type", "=", "external_turn")
        .execute(),
    ).toEqual([]);
    expect(finished).toBe(false);
  });
});

describe("pending stop lifecycle", () => {
  it.each(["service", "replacement"] as const)(
    "settles the original tree on %s cleanup",
    async (kind) => {
      const s = await stopSession();
      const { deviceId, accountId } = s;
      const { placementId, treeId } = s.firstTurn.launch;
      const who = { orgId, accountId, deviceId };
      const { caller } = await db
        .selectFrom("device_service_placements")
        .select(sql<DeviceAccessCaller>`spec->'caller'`.as("caller"))
        .where("org_id", "=", orgId)
        .where("placement_id", "=", placementId)
        .executeTakeFirstOrThrow();
      const binding = () =>
        db
          .selectFrom("device_work_bindings")
          .select(["status", "stopped_at"])
          .where("org_id", "=", orgId)
          .where("tree_id", "=", treeId)
          .executeTakeFirstOrThrow();
      const stopService = async () => {
        try {
          await withOrgScope(orgId, () =>
            a.app.get(DeviceAccessService).stopHostService(
              caller,
              {
                person: issuePersonHandle(
                  orgId,
                  accountId,
                  undefined,
                  undefined,
                  accountAuthority({ accountId, conversationId: null }),
                ),
                deviceId,
              },
              "agents",
            ),
          );
        } catch (err) {
          // An ordinary host stop waits for the exact tree receipt before draining.
          expect(err).toMatchObject({ code: "host_service_restarting" });
        }
      };

      await s.offline();
      await s.click();
      await s.finished();
      expect(await s.stopState()).toBe("offline");
      if (kind === "service") await stopService();
      else {
        const intents = a.app.get(HostIntents);
        const next = hostPlan(caller, {
          ...echoHostServiceSpec(),
          name: "agents",
          files: { "echo.mjs": Buffer.from("// replacement") },
        });
        const request = await withOrgScope(orgId, () => intents.prepare(who, next, true));
        if (typeof request !== "object" || !("intentId" in request))
          throw Error("Missing replacement");
        await withOrgScope(orgId, () => intents.decide(who, request.intentId, true));
      }

      await s.reconnect();
      await waitFor(async () => (await binding()).status === "stopped", 15000, "tree receipt");
      expect((await binding()).stopped_at).not.toBeNull();
      expect(await s.stopState()).toBeUndefined();
      expect(s.stopTimes).toHaveLength(0);
      const target = { orgId, deviceId, extension: "local-agents", service: "agents", placementId };
      if (kind === "replacement") {
        const host = a.app.get(HostPlacements);
        await withOrgScope(orgId, async () => {
          await host.retire(target);
          await host.replace(target);
        });
      } else await stopService();
      await waitFor(
        async () => {
          const current = await db
            .selectFrom("device_service_placements")
            .select(["placement_id", "status"])
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("extension", "=", "local-agents")
            .executeTakeFirst();
          return kind === "service"
            ? current?.status === "stopped"
            : current?.placement_id !== placementId && current?.status === "ready";
        },
        15000,
        "service stopped or replaced",
      );
    },
  );

  it("recovers a destroyed instance through an independent new conversation", async () => {
    const worker = vi.spyOn(b.app.get(HostServiceAccess), "retryHostIntent");
    onTestFinished(() => {
      worker.mockRestore();
    });
    const s = await stopSession();
    // Delivery can win the race with the separate approved host ensure. A late
    // ensure would recreate the instance before the new conversation starts.
    await waitFor(
      async () =>
        worker.mock.calls.some(
          ([job], i) =>
            job.intentId === s.pending.id && worker.mock.settledResults[i]?.type === "fulfilled",
        ),
      30000,
      "approved host intent completed before inactivity",
    );
    const { deviceId } = s;
    const { treeId } = s.firstTurn.launch;
    const binding = () =>
      db
        .selectFrom("device_work_bindings")
        .select(["status", "stopped_at"])
        .where("org_id", "=", orgId)
        .where("tree_id", "=", treeId)
        .executeTakeFirstOrThrow();
    const { SandboxService } = await import("../../src/sandbox/sandbox.service.js");
    const sandbox = a.app.get(SandboxService);
    // A shared lease can defer a sweep and refresh last_used_at on release.
    const { SandboxLeases } = await import("../../src/sandbox/leases.js");
    const leases = a.app.get(SandboxLeases);
    await expect
      .poll(
        async () => {
          await db
            .updateTable("device_instances")
            .set({ last_used_at: sql<Date>`now()-interval '8 days'` })
            .where("device_id", "=", deviceId)
            .execute();
          const swept = await sandbox.destroyInactive(new Date());
          const instance = await db
            .selectFrom("device_instances")
            .select(["status", "last_used_at", "sweep_failed_at"])
            .where("device_id", "=", deviceId)
            .executeTakeFirstOrThrow();
          if (instance.status === "destroyed") return instance.status;
          return { ...instance, swept, shared: await leases.sharedCount(deviceId) };
        },
        { timeout: 10000, message: "inactive test instance destruction" },
      )
      .toBe("destroyed");
    expect(await withOrgScope(orgId, () => sandbox.currentInstance(deviceId))).toBeNull();
    expect((await binding()).status).toBe("running");
    await s.offline();
    await s.click();
    await s.finished();
    expect(await s.stopState()).toBe("offline");
    await s.reconnect();
    await s.call();
    await s.retry();
    expect(await s.stopState()).toBe("online");
    expect(s.stopTimes).toHaveLength(0);
    const created = await s.first({
      method: "POST",
      url: `${s.url}/first-message`,
      payload: {
        deviceId,
        target: { extension: "local-agents", targetKey: "claude" },
        message: { text: "another session", clientMessageId: randomUUID(), locale: "en" },
      },
    });
    expect(created.statusCode).toBe(201);
    const next = created.json().conversation.id;
    const newSession = async () =>
      (await s.second({ method: "GET", url: `${s.url}/${next}` })).json().conversation;
    await waitFor(
      async () => s.received.some((r) => r.conversationId === next),
      15000,
      "independent launch",
    );
    expect((await newSession()).localStop).toBeUndefined();
    expect(await withOrgScope(orgId, () => sandbox.currentInstance(deviceId))).not.toBeNull();
    await s.click(s.second);
    await waitFor(async () => !(await s.stopState()), 15000, "old stop on restored instance");
    expect(s.stopTimes).toHaveLength(1);
    expect((await newSession()).localStop).toBeUndefined();
    const sent = await s.second({
      method: "POST",
      url: `${s.url}/${next}/messages`,
      payload: { text: "new turn", interrupt: true, clientMessageId: randomUUID() },
    });
    expect(sent.statusCode).toBe(202);
    await waitFor(async () => s.received.filter((r) => r.conversationId === next).length === 2);
  });
});
describe("busy stop delivery", () => {
  it("delivers the newer of two queued pre-upgrade clicks despite contention", async () => {
    const s = await stopSession();
    const { conversationId, queue } = s;
    const reader = a.app.get(KernelDb);
    const run = (work: () => Promise<void>) =>
      withOrgScope(orgId, () => a.app.get(TransactionHost).run(work));
    await pauseCalls();
    // Before 0327 a second click on the same message replaced the position
    // but left both ordinary jobs in the queue, without recovery timers.
    const oldClick = async (seq: number) => {
      const job = externalCallJob({ orgId, conversationId, call: "stop", seq });
      await run(async () => {
        await sql`INSERT INTO capybara.local_stop_intents(org_id,conversation_id,message_seq,click_seq)
          VALUES (${orgId},${conversationId},1,${seq})
          ON CONFLICT (org_id,conversation_id,message_seq) DO UPDATE SET click_seq=excluded.click_seq`.execute(
          reader.db,
        );
        await a.app
          .get(OutboxService)
          .add(seq === 2 ? job : { ...job, runAt: new Date(Date.now() + 60000) });
      });
      return waitFor(() => queue.getJob(job.jobId));
    };
    const first = await oldClick(2);
    await s.firstTurn.append([
      {
        type: "external_message",
        payload: { messageId: randomUUID(), role: "assistant", text: "still working" },
      },
    ]);
    const second = await oldClick(3);
    // The first worker owns the stop lock but cannot yet inspect the old click.
    await run(async () => {
      await reader
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", conversationId)
        .where("org_id", "=", orgId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await resumeCalls();
      await waitFor(
        async () =>
          (
            await sql`SELECT 1 FROM pg_stat_activity
        WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(reader.db)
          ).rows.length > 0,
      );
      expect(await first.isActive()).toBe(true);
      await second.promote();
      await waitFor(async () => {
        const j = await queue.getJob(`ext-stop-${conversationId}-3`);
        if (!j) throw Error("Lost the current click to a stale stop");
        return j.attemptsStarted > 0 && (await j.isDelayed());
      });
    });
    await s.finished();
    expect(s.stopTimes).toHaveLength(1);
  });

  it("rechecks both ordinary clicks on a newly queued turn", async () => {
    const s = await stopSession();
    await s.firstTurn.append([s.firstTurn.terminal]);
    await pauseCalls();
    const id = await s.send("new turn");
    await s.click();
    await s.firstTurn.append([
      {
        type: "external_message",
        payload: { messageId: randomUUID(), role: "assistant", text: "late output" },
      },
    ]);
    await s.click(s.second);
    expect(await s.stopState()).toBeUndefined();
    const lock = await a.app
      .get(LockService)
      .acquire(`external-stop-${s.conversationId}`, { ttlMs: 10000 });
    if (!lock) throw Error("Missing stop lock");
    try {
      await resumeCalls();
      await waitFor(() => s.delivered(2));
      expect(s.received[1]?.action).toMatchObject({ messageId: id });
      await waitFor(
        async () =>
          (await s.queue.getDelayed()).filter(
            (j) =>
              j.name === "external-stop" &&
              j.data.conversationId === s.conversationId &&
              !j.data.stopDeviceId,
          ).length === 2,
      );
    } finally {
      await lock.release();
    }
    await s.finished();
    expect(s.stopTimes).toHaveLength(1);
  });

  it("retains a second primary click while the first call is in flight", async () => {
    const s = await stopSession();
    const held = gate();
    onTestFinished(() => held.open());
    s.stop.mockImplementationOnce(async () => held.promise);
    await s.click();
    await s.call();
    await s.click(s.second);
    const job = await waitFor(async () =>
      (await s.queue.getDelayed()).find(
        (j) =>
          j.data.conversationId === s.conversationId &&
          j.data.call === "stop" &&
          !j.data.stopRecovery,
      ),
    );
    expect(job.attemptsMade).toBe(0);
    held.open();
    await s.finished();
    expect(s.stopTimes).toHaveLength(1);
    expect(await s.stopState()).toBeUndefined();
  });

  it("preserves the last attempt across an abandoned stop lock", async () => {
    const s = await stopSession();
    s.stop.mockRejectedValue(Error("transient"));
    await s.click();
    for (let i = 1; i <= 9; i++) {
      const job = await waitFor(async () => {
        const j = await s.primaryStop();
        return j?.attemptsMade === i && (await j.isDelayed()) ? j : null;
      });
      if (i === 9) {
        s.stop.mockImplementation(s.original);
        const lease = await a.app
          .get(LockService)
          .hold(`lock:external-stop-${s.conversationId}`, randomUUID(), 1200);
        if (!lease) throw Error("Missing stop lease");
        try {
          await job.promote();
          const delayed = await waitFor(async () => {
            const j = await s.primaryStop();
            if (!j) throw Error("Lost the last stop attempt");
            return j.attemptsStarted > job.attemptsStarted && (await j.isDelayed()) ? j : null;
          });
          expect(delayed.attemptsMade).toBe(9);
        } finally {
          lease.abandon();
        }
      } else await job.promote();
    }
    await s.finished();
    expect(s.stopTimes).toHaveLength(1);
    expect(s.stop).toHaveBeenCalledTimes(10);
  });

  it("rechecks the original turn after a lock delay", async () => {
    const s = await stopSession();
    const lock = await a.app
      .get(LockService)
      .acquire(`external-stop-${s.conversationId}`, { ttlMs: 10000 });
    if (!lock) throw Error("Missing stop lock");
    try {
      await s.click();
      await waitFor(async () => (await s.primaryStop())?.isDelayed());
      await s.firstTurn.append([s.firstTurn.terminal]);
      await s.send("next turn");
      await waitFor(() => s.delivered(2));
    } finally {
      await lock.release();
    }
    await s.finished();
    expect(s.stopTimes).toHaveLength(0);
    expect(s.stop).not.toHaveBeenCalled();
  });
});

describe("stop recovery regression", () => {
  it.each(["terminal before click", "second click", "mixed inputs"])(
    "keeps waiting inputs outside an idle stop after reconnect (%s)",
    async (scenario) => {
      const s = await stopSession();
      await s.offline();
      const id = await s.send("waiting");
      await s.waiting();
      if (scenario === "second click") {
        await s.click();
        expect(await s.stopState()).toBe("offline");
        expect((await stopIntents(db, s.conversationId))[0]?.click_seq).toBe("2");
      }
      await s.firstTurn.append([s.firstTurn.terminal]);
      expect(await s.stopState()).toBeUndefined();
      if (scenario === "mixed inputs") {
        // Non-interactive sends have no window even behind a waiting web input.
        await withOrgScope(orgId, () =>
          a.app.get(ExternalConversationsService).send(orgId, s.conversationId, s.accountId, {
            text: "unwindowed",
            interrupt: true,
          }),
        );
        expect(await s.windows()).toHaveLength(1);
      }

      // Observe the real worker before clicking: a no-op is removed immediately.
      const worker = b.app.get(ExternalCallsProcessor).worker;
      const attempts: Job[] = [];
      const record = (job?: Job) => {
        if (
          job?.data.call === "stop" &&
          job.data.conversationId === s.conversationId &&
          !job.data.stopDeviceId
        )
          attempts.push(job);
      };
      worker.on("completed", record).on("failed", record);
      onTestFinished(() => {
        worker.off("completed", record).off("failed", record);
      });
      await s.click(s.second);
      const job = await waitFor(async () => attempts[0]);
      expect.soft(job.id).toBe(`ext-stop-${s.conversationId}-2`);
      expect.soft(await stopIntents(db, s.conversationId)).toEqual([]);
      const delayed = await job.isDelayed();
      if (delayed) await job.changeDelay(30000);
      await s.reconnect();
      const count = scenario === "mixed inputs" ? 3 : 2;
      await waitFor(() => s.delivered(count));
      expect(s.received).toHaveLength(count);
      expect(s.received[1]?.action).toMatchObject({ messageId: id });
      if (delayed) await job.promote();
      await s.finished();
      expect(s.stopTimes).toHaveLength(0);
    },
  );
  it.each([true, false])(
    "creates stop waits for unclaimed inputs (offline %s)",
    async (offline) => {
      const s = await stopSession();
      if (offline) await s.offline();
      await pauseCalls();
      const first = await s.send("queued");
      const second = await s.send("also queued");
      expect(await s.windows()).toEqual([]);
      await s.click();
      expect(await s.stopState()).toBe(offline ? "offline" : "online");
      expect((await stopIntents(db, s.conversationId))[0]?.click_seq).toBe("2");
      expect(await s.windows()).toHaveLength(2);
      await s.redeliver(2);
      expect(s.received).toHaveLength(1);
      if (offline) {
        expect((await s.waiting(2)).map((w) => w.messageId)).toEqual([first, second]);
        expect(await s.cancel(second)).toBe("cancelled");
      } else
        expect(await s.waiting(2)).toEqual(
          [first, second].map((messageId) => ({ messageId, remainingMs: null })),
        );
      await resumeCalls();
      if (offline) await s.reconnect();
      await waitFor(() => s.delivered(3));
      expect(s.stopTimes).toHaveLength(1);
      expect(s.received[1]?.action).toMatchObject({ messageId: first });
    },
  );
  it.each([true, false])(
    "keeps an idle conversation's unsent second input inside the click (offline %s)",
    async (offline) => {
      const s = await stopSession();
      await s.firstTurn.append([s.firstTurn.terminal]);
      if (offline) await s.offline();
      await pauseCalls();
      const id = await s.send("new round");
      expect(await s.windows()).toEqual([]);
      await withOrgScope(orgId, () =>
        a.app.get(TransactionHost).run(() => relayStop(a, s.conversationId)),
      );
      const [intent] = await stopIntents(db, s.conversationId);
      const input = await db
        .selectFrom("conversation_events")
        .select("seq")
        .where("conversation_id", "=", s.conversationId)
        .where(sql<string>`payload->>'messageId'`, "=", id)
        .executeTakeFirstOrThrow();
      expect(intent?.click_seq).toBe(input.seq);
      expect(await s.stopState()).toBeUndefined();
      // Deliver Stop before the queued send to isolate the pre-claim behavior.
      await withOrgScope(orgId, () =>
        b.app.get(ExternalConversationsService).deliver(
          {
            orgId,
            conversationId: s.conversationId,
            call: "stop",
            seq: Number(input.seq),
          },
          true,
          AbortSignal.timeout(10000),
        ),
      );
      expect(s.stopTimes).toHaveLength(offline ? 0 : 1);
      if (offline) await s.reconnect();
      await resumeCalls();
      await waitFor(() => s.delivered(2));
      expect(s.received[1]?.action).toMatchObject({ messageId: id });
      expect(s.stopTimes).toHaveLength(offline ? 0 : 1);
    },
  );
  it.each(["offline", "online", "no stop"])(
    "settles queued inputs once when a claimed start fails (%s)",
    async (mode) => {
      const offline = mode === "offline";
      const reply = gate();
      onTestFinished(() => reply.open());
      const s = await localStart(async () => {
        await reply.promise;
        return { invalid: true };
      });
      await s.first({
        method: "POST",
        url: s.decisions,
        payload: { intentId: s.pending.id, allow: true },
      });
      await waitFor(async () => s.received.length === 1);
      await pauseCalls();
      const path = `${s.url}/${s.conversationId}`;
      const detail = async () => (await s.second({ method: "GET", url: path })).json().conversation;
      if (mode !== "no stop")
        expect((await s.second({ method: "POST", url: `${path}/abort` })).statusCode).toBe(202);
      const ids: string[] = [];
      for (const text of ["a", "b"]) {
        const sent = await s.first({
          method: "POST",
          url: `${path}/messages`,
          payload: { text, clientMessageId: randomUUID(), interrupt: true },
        });
        expect(sent.statusCode).toBe(202);
        ids.push(sent.json().event.payload.messageId);
      }
      if (offline) {
        // Keep the in-flight launch connected while the send worker sees an offline lease.
        const probe = vi.spyOn(a.app.get(DialInRelay), "online").mockResolvedValueOnce(false);
        try {
          await withOrgScope(orgId, () =>
            a.app.get(ExternalConversationsService).wakeSend({
              orgId,
              conversationId: s.conversationId,
              deviceId: s.deviceId,
              seq: 2,
              reason: "check",
            }),
          );
        } finally {
          probe.mockRestore();
        }
      }
      expect((await detail()).localSendWaits ?? []).toHaveLength(mode === "no stop" ? 0 : 2);
      const windows = () =>
        db
          .selectFrom("local_send_windows")
          .selectAll()
          .where("conversation_id", "=", s.conversationId)
          .execute();
      const prior = await windows();
      const marker = await db
        .selectFrom("local_stop_intents")
        .select("pending_enrollment")
        .where("conversation_id", "=", s.conversationId)
        .executeTakeFirst();
      if (mode !== "no stop") expect(marker?.pending_enrollment).toBeTruthy();
      reply.open();
      await waitFor(() => s.delivered(-1));
      await s.redeliver(1, true);
      const ended = await detail();
      expect(ended.external.state).toBe("ended");
      expect(ended.localStop).toBeUndefined();
      expect(ended.localSendWaits ?? []).toEqual([]);
      expect(await windows()).toEqual([]);
      const results = () =>
        db
          .selectFrom("conversation_events")
          .select("payload")
          .where("conversation_id", "=", s.conversationId)
          .where("type", "=", "external_send_result")
          .orderBy("seq")
          .execute();
      expect(await results()).toEqual(
        ids.map((messageId) => ({ payload: { messageId, outcome: "unavailable" } })),
      );
      if (!marker) {
        expect(s.received).toHaveLength(1);
        return;
      }
      // An older replica may already have dropped a start without cleaning up.
      if (prior.length) await db.insertInto("local_send_windows").values(prior).execute();
      await db
        .updateTable("local_stop_intents")
        .set(marker)
        .where("conversation_id", "=", s.conversationId)
        .where("click_seq", "is not", null)
        .execute();
      const stale = await detail();
      expect(stale.localStop).toBeUndefined();
      expect(stale.localSendWaits ?? []).toEqual([]);
      await withOrgScope(orgId, () =>
        a.app.get(ExternalConversationsService).wakeSend({
          orgId,
          conversationId: s.conversationId,
          deviceId: s.deviceId,
          seq: 2,
          reason: "check",
        }),
      );
      expect(await windows()).toEqual([]);
      expect(await results()).toHaveLength(2);
      expect(s.received).toHaveLength(1);
      await resumeCalls();
    },
  );
  it("rechecks later admissions before an ordinary stop leaves the gate", async () => {
    const s = await stopSession();
    await s.firstTurn.append([s.firstTurn.terminal]);
    await pauseCalls();
    await s.send("queued before click");
    await s.click();
    expect(await s.stopState()).toBeUndefined();
    const release = gate();
    onTestFinished(() => release.open());
    s.stop.mockImplementation(async (args) => {
      await release.promise;
      await s.original(args);
    });
    const seq = Number((await stopIntents(db, s.conversationId))[0]?.click_seq);
    const stop = withOrgScope(orgId, () =>
      b.app
        .get(ExternalConversationsService)
        .deliver(
          { orgId, conversationId: s.conversationId, seq, call: "stop" },
          true,
          AbortSignal.timeout(10000),
        ),
    );
    await s.call();
    await s.redeliver(2);
    await s.send("new round");
    await s.redeliver(3);
    expect(await s.delivered(3)).toBe(true);
    release.open();
    await stop;
    expect(s.stopTimes).toHaveLength(0);
    await resumeCalls();
  });
  it("marks an accepted launch while the external state still says idle", async () => {
    const s = await sendSession();
    expect((await s.detail()).external.state).toBe("idle");
    await s.offline();
    await s.send("queued");
    await s.waiting();
    expect((await s.first({ method: "POST", url: `${s.path}/abort` })).statusCode).toBe(202);
    expect((await s.detail()).localStop).toBe("offline");
    await s.reconnect();
    await waitFor(() => s.delivered(2));
    expect(s.stopTimes).toHaveLength(1);
  });
  it("binds follow-ups during a claimed launch before its delivery cursor advances", async () => {
    const reply = gate();
    onTestFinished(() => reply.open());
    const s = await localStart(async () => {
      await reply.promise;
      return { ok: true };
    });
    await s.first({
      method: "POST",
      url: s.decisions,
      payload: { intentId: s.pending.id, allow: true },
    });
    await waitFor(async () => s.received.length === 1);
    expect(await s.delivered(0)).toBe(true);
    const path = `${s.url}/${s.conversationId}`;
    await pauseCalls();
    const sent = await s.first({
      method: "POST",
      url: `${path}/messages`,
      payload: { text: "queued", clientMessageId: randomUUID(), interrupt: true },
    });
    expect(sent.statusCode).toBe(202);
    const id = sent.json().event.payload.messageId;
    const row = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", s.conversationId)
      .where(sql<string>`payload->>'messageId'`, "=", id)
      .executeTakeFirstOrThrow();
    expect(row.payload).toHaveProperty("localEnrollment", expect.any(String));
    expect((await s.second({ method: "POST", url: `${path}/abort` })).statusCode).toBe(202);
    expect((await s.first({ method: "GET", url: path })).json().conversation.localStop).toBe(
      "online",
    );
    reply.open();
    await waitFor(() => s.delivered(1));
    await s.machine.close();
    await waitFor(async () => !(await b.app.get(DialInRelay).online(s.deviceId)));
    await s.redeliver(2);
    const detail = (await s.first({ method: "GET", url: path })).json().conversation;
    expect(detail.localSendWaits[0].remainingMs).toBeGreaterThan(590000);
    expect(
      (await s.first({ method: "POST", url: `${path}/local-sends/${id}/cancel` })).json().result,
    ).toBe("cancelled");
  });
  it.each(["unsent", "uncertain"] as const)(
    "places the click relative to a claimed %s follow-up",
    async (outcome) => {
      const s = await stopSession();
      await s.offline();
      const id = await s.send("interrupt");
      await s.waiting();
      const { deviceId, conversationId, accountId } = s;
      const { placementId, treeId } = s.firstTurn.launch;
      await db
        .updateTable("local_send_windows")
        .set({ state: "claimed" })
        .where("message_id", "=", id)
        .execute();
      await db
        .insertInto("device_host_decisions")
        .values({
          id: randomUUID(),
          org_id: orgId,
          device_id: deviceId,
          account_id: accountId,
          kind: "message",
          conversation_id: conversationId,
          placement_id: placementId,
          tree_id: treeId,
          turn_id: id,
          scope: "{}",
          dispatched_at: new Date(),
          decision: JSON.stringify({ outcome }),
          closed_at: new Date(),
        })
        .execute();
      await s.click();
      expect((await stopIntents(db, conversationId))[0]?.click_seq).toBe(
        outcome === "unsent" ? "2" : "3",
      );
      expect(await s.stopState()).toBe("offline");
      if (outcome === "uncertain") return;
      const held = gate();
      onTestFinished(() => held.open());
      s.stop.mockImplementation(async (args) => {
        await held.promise;
        await s.original(args);
      });
      await s.reconnect();
      await s.call();
      await s.redeliver(2);
      expect(s.received).toHaveLength(1);
      held.open();
      await waitFor(() => s.delivered(2));
      expect(s.stopTimes).toHaveLength(1);
    },
  );
  it("reissues a click independently of the delayed primary", async () => {
    const s = await stopSession();
    s.stop.mockRejectedValueOnce(Error("transient"));
    await s.click();
    const job = await waitFor(async () => {
      const j = await s.primaryStop();
      return j && (await j.isDelayed()) ? j : null;
    });
    await job.changeDelay(30000);
    await s.click(s.second);
    await waitFor(async () => !(await s.stopState()), 2500, "new click before stale retry");
    expect(await job.isDelayed()).toBe(true);
    await s.click();
    await waitFor(
      async () => s.stopTimes.length === 2 && !(await s.stopState()),
      3000,
      "fresh click after settlement",
    );
    expect(await job.isDelayed()).toBe(true);
    await job.promote();
    await s.finished();
    expect(s.stopTimes).toHaveLength(2);
  });
  it("does not lose a fresh check while the tenth stop is active", async () => {
    const s = await stopSession();
    s.stop.mockResolvedValue(undefined);
    await s.click();
    await s.call();
    await s.finished();
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const id = `stop-check-${s.conversationId}-2`;
    const timer = await waitFor(() => queue.getJob(id));
    await timer.updateData({ ...timer.data, attempt: 9 });
    await timer.promote();
    await waitFor(async () => s.stop.mock.calls.length === 2);
    const tenth = await waitFor(async () => {
      const current = (await queue.getJob(`${id}-last`)) ?? (await queue.getJob(id));
      return current?.data.attempt === 10 && (await current.isDelayed()) ? current : null;
    });
    const held = gate();
    onTestFinished(() => held.open());
    s.stop.mockImplementation(async () => held.promise);
    await tenth.promote();
    await waitFor(async () => s.stop.mock.calls.length === 3);
    const messageId = await s.send("next");
    expect(await s.waiting()).toEqual([{ messageId, remainingMs: null }]);
    await waitFor(
      async () => {
        const j = await queue.getJob(id);
        return j?.data.attempt === 1 && (await j.isDelayed());
      },
      3000,
      "next timer",
    );
    held.open();
  });
  it("expires unrelated messages during two slow recovery calls", async () => {
    const first = await stopSession(),
      second = await stopSession(),
      overflow = await stopSession(),
      third = await sendSession();
    await third.offline();
    const messageId = await third.send("expire me");
    await third.waiting();
    first.stop.mockResolvedValue(undefined);
    await first.click();
    await second.click();
    await overflow.click();
    await waitFor(async () => first.stop.mock.calls.length === 3);
    await Promise.all([first.finished(), second.finished(), overflow.finished()]);
    const queue = b.app.get<Queue>(getQueueToken("cap-local-send-wakes"));
    const held = gate();
    onTestFinished(() => held.open());
    first.stop.mockImplementation(async () => held.promise);
    for (const s of [first, second])
      await (await waitFor(() => queue.getJob(`stop-check-${s.conversationId}-2`))).promote();
    await waitFor(async () => first.stop.mock.calls.length === 5);
    await (await waitFor(() => queue.getJob(`stop-check-${overflow.conversationId}-2`))).promote();
    await waitFor(
      async () =>
        (await overflow.queue.getDelayed()).some(
          (job) =>
            job.data.conversationId === overflow.conversationId &&
            job.data.stopRecovery !== undefined,
        ),
      5000,
      "overflow recovery returned to the queue",
    );
    expect(first.stop).toHaveBeenCalledTimes(5);
    await third.remaining(-1);
    await queue.add(
      "local-send-wake",
      {
        orgId,
        conversationId: third.conversationId,
        deviceId: third.deviceId,
        seq: 2,
        reason: "expiry",
      },
      { jobId: `deadline-${third.conversationId}`, removeOnComplete: true },
    );
    await waitFor(
      async () => (await third.results()).length === 1,
      3000,
      "expiry while both RPCs are pending",
    );
    expect(await third.results()).toEqual([{ messageId, outcome: "expired" }]);
    held.open();
    await waitFor(async () => first.stop.mock.calls.length === 6);
  });
});

it.each(["dispatch", "receipt"])(
  "orders the conversation before device rows during %s",
  async (mode) => {
    const s = await stopSession();
    s.stop.mockResolvedValueOnce(undefined);
    await s.click();
    await s.call();
    await s.finished();
    const { conversationId, accountId, deviceId, service } = s;
    const { launch } = s.firstTurn;
    const { treeId, placementId } = launch;
    const instance = (await latestLaunch(conversationId))?.instance_id;
    if (!instance) throw Error("Missing launch");
    const reader = a.app.get(KernelDb);
    const hold = gate();
    onTestFinished(() => hold.open());
    let entered = false,
      sent = false;
    const handle = hostMachine(deviceId, s.machineId, EXT);
    s.machine.onRequest(async (raw) => {
      const req = raw as { op: string; admission?: unknown };
      if (req.op === (mode === "receipt" ? "stopTree" : "service.status")) {
        entered = true;
        await hold.promise;
      }
      if (req.op === "service.request" && !req.admission) {
        sent = true;
        return { ok: true, result: { body: Buffer.from('{"ok":true}').toString("base64") } };
      }
      return handle(raw);
    });
    const messageId = mode === "dispatch" ? await s.send("held") : "";
    const stop =
      mode === "dispatch"
        ? s.retry(b, false).catch((e) => e)
        : await withOrgScope(orgId, () =>
            b.app
              .get(TransactionHost)
              .run(() =>
                endLocalTree(b.app.get(KernelDb).db, b.app.get(OutboxService), launch, launch),
              ),
          );
    await waitFor(async () => entered, 5000, "device request");
    const { lockLiveConversation } = await import(
      "../../src/conversations/external/service/shared.js"
    );
    await withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        await lockLiveConversation(reader, orgId, conversationId);
        const {
          rows: [me],
        } = await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(reader.db);
        hold.open();
        // Drive the competing real entry point once the other transaction is
        // blocked here, or the read-only dispatch check has already let it out.
        const waiter = await waitFor(
          async () =>
            sent ||
            (
              await sql<{ inverted: boolean }>`
      SELECT EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.granted AND
        l.relation='capybara.device_work_bindings'::regclass AND l.mode='RowExclusiveLock') inverted
      FROM pg_stat_activity a WHERE ${me?.pid}::int=ANY(pg_blocking_pids(a.pid))
        AND a.query ILIKE '%conversations%'`.execute(raw)
            ).rows[0],
          5000,
          "dispatch or receipt",
        );
        if (mode === "receipt") {
          await s.firstTurn.append([
            { type: "tree_ended", payload: { service, placementId, treeId, reason: "exited" } },
          ]);
          expect(waiter).toEqual({ inverted: false });
        } else {
          await expect(
            a.app.get(LocalAdmissions).prepare(
              { orgId, accountId, deviceId, call: null },
              service,
              placementId,
              instance,
              Buffer.from(
                JSON.stringify({
                  op: "send",
                  conversationId,
                  messageId,
                  text: "held",
                  interrupt: true,
                }),
              ),
              { conversationId, call: "send", messageId },
            ),
          ).rejects.toMatchObject({ code: "invalid_request" });
          expect(sent).toBe(true);
        }
      }),
    );
    await stop;
    await waitFor(async () => !(await s.stopState()));
  },
);

async function recoverLocalSession() {
  const s = await sendSession();
  const { deviceId, machineId, accountId, first, second, service } = s;
  const placement = () =>
    db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", "local-agents")
      .executeTakeFirstOrThrow();
  const caller = ((await placement()).spec as { caller: DeviceAccessCaller }).caller;
  const at = {
    deviceId,
    person: issuePersonHandle(
      orgId,
      accountId,
      undefined,
      undefined,
      accountAuthority({ accountId, conversationId: null }),
    ),
  };
  const change = async (expectedRevision: number, enabled: boolean) => {
    const r = await first({
      method: enabled ? "POST" : "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${deviceId}/machine-consents`,
      payload: {
        machineId,
        epoch: hostCeiling.epoch,
        ceilingRevision: 1,
        kind: "hostServices",
        expectedRevision,
      },
    });
    expect(r.statusCode, r.body).toBe(enabled ? 201 : 204);
  };
  const target = async () => {
    const r = await second({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().targets[0].target.devices[0];
  };
  const view = async () =>
    (
      await withOrgScope(orgId, () =>
        b.app.get(HostServiceAccess).personalDevices(caller, { orgId, accountId }),
      )
    )[0];
  const ensure = (via: TestKernel, spec = echoHostServiceSpec()) =>
    withOrgScope(orgId, () =>
      via.app.get(HostServiceAccess).ensure(caller, at, { ...spec, name: "agents" }),
    );
  const fresh = (clientMessageId = randomUUID()) =>
    second({
      method: "POST",
      url: `${s.url}/first-message`,
      payload: {
        deviceId,
        target: { extension: "local-agents", targetKey: "claude" },
        message: { text: "new", clientMessageId, locale: "en" },
      },
    });
  const confirm = () =>
    first({
      method: "POST",
      url: `${s.path}/local-mode`,
      payload: {
        deviceId,
        agent: "claude",
        mode: "manual",
        root: `~/.capybara/workspace/${deviceId}`,
        expectedRevision: 1,
      },
    });
  await s.offline();
  const dropped = await s.send("do not replay");
  await s.waiting();
  await change(1, false);
  const stopping = await target();
  const connected = await s.reconnect();
  await waitFor(
    async () =>
      !(await db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("status", "!=", "stopped")
        .executeTakeFirst()),
    30000,
    "tree stop receipt",
  );
  await withOrgScope(orgId, () =>
    a.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId }),
  );
  await waitFor(
    async () =>
      (await placement()).status === "stopped" && (await placements(deviceId)).length === 0,
    30000,
    "ordinary service stop",
  );
  expect(await target()).toMatchObject({
    serviceState: "unauthorized",
    modes: [{ policy: { canSwitch: false } }],
  });
  await change(2, true);
  const installs = () =>
    connected.requests.filter((raw) => {
      const req = raw as { op: string; spec?: { name: string }; ifRunning?: boolean };
      return req.op === "service.ensure" && req.spec?.name === service && !req.ifRunning;
    });
  return {
    ...s,
    change,
    placement,
    ensure,
    connected,
    caller,
    click: (via: TestKernel, spec = echoHostServiceSpec()) =>
      withOrgScope(orgId, () =>
        via.app.get(HostServiceAccess).ensure(
          caller,
          {
            deviceId,
            person: issuePersonHandle(
              orgId,
              accountId,
              undefined,
              undefined,
              accountAuthority({ accountId, conversationId: null }),
              { extension: "local-agents", deviceId, attempts: 0 },
            ),
          },
          { ...spec, name: "agents" },
        ),
      ),
    view,
    target,
    confirm,
    fresh,
    stopping,
    dropped,
    installs,
  };
}

describe("local service reauthorization", () => {
  it.each(["probe refusal", "probe timeout", "final gate"])(
    "retries one installation across replicas after %s",
    async (failure) => {
      const s = await recoverLocalSession();
      const guard = a.app.get(HostServiceGate);
      const admit = guard.admit.bind(guard);
      let attempts = 0;
      const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
        if (++attempts === (failure === "final gate" ? 2 : 1)) {
          if (failure === "probe timeout")
            throw new DOMException("/private/test-key", "TimeoutError");
          throw new DeviceAccessError("provider_unavailable", "/private/test-key");
        }
        return admit(...args);
      });
      try {
        await expect(s.ensure(a)).rejects.toThrow("/private/test-key");
      } finally {
        spy.mockRestore();
      }
      const plan = await s.placement();
      expect(plan).toMatchObject({
        status: "installing",
        generation: 2,
        rotation_from: null,
        install_dispatched_at: null,
      });
      expect(await s.view()).toMatchObject({ restartingHostServices: [], hostServiceStarts: [] });
      expect(await s.target()).toMatchObject({
        ready: false,
        restarting: false,
        serviceState: "not_started",
        modes: [{ policy: { canSwitch: true } }],
      });
      if (failure === "probe refusal") {
        await expect(
          s.ensure(a, { ...echoHostServiceSpec(), files: { "echo.mjs": Buffer.from("changed") } }),
        ).rejects.toMatchObject({ code: "host_consent_missing" });
        expect(s.installs()).toHaveLength(0);
      }
      const replies = await Promise.all([s.ensure(a), s.ensure(b), s.ensure(a)]);
      expect(replies.map((r) => r.state)).toEqual(["running", "running", "running"]);
      expect(await s.placement()).toMatchObject({
        status: "ready",
        placement_id: plan.placement_id,
      });
      expect(s.installs()).toHaveLength(1);
    },
  );
  it("rejects a cold first send before creation and delivers only fresh inputs after confirmation", async () => {
    const s = await recoverLocalSession();
    const id = randomUUID();
    const cold = await s.fresh(id);
    expect(cold.statusCode, cold.body).toBe(409);
    expect(cold.json().error.code).toBe("conversation.local_service_not_started");
    expect(
      await db
        .selectFrom("conversations")
        .select("id")
        .where("create_request_id", "=", id)
        .execute(),
    ).toEqual([]);
    expect(s.stopping).toMatchObject({
      serviceState: "stopping",
      modes: [{ policy: { canSwitch: false } }],
    });
    expect(await s.ensure(a)).toMatchObject({ state: "running" });
    expect((await s.detail()).external).toMatchObject({
      unconfirmedMode: "manual",
      modeRevision: 1,
    });
    expect(
      (
        await s.first({
          method: "POST",
          url: `${s.path}/messages`,
          payload: { text: "too early", clientMessageId: randomUUID() },
        })
      ).statusCode,
    ).toBe(409);
    const confirmed = await s.confirm();
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    const message = await s.send("after confirmation");
    await waitFor(() => s.delivered(3), 30000, "new follow-up");
    const fresh = await s.fresh(id);
    expect(fresh.statusCode, fresh.body).toBe(201);
    await waitFor(async () => s.received.length >= 3, 30000, "new first message");
    await s.redeliver(2, true);
    await s.redeliver(3, true);
    expect(s.received.map((r) => r.action)).toMatchObject([
      { messageId: s.messageId },
      { messageId: message },
      { messageId: fresh.json().event.payload.messageId },
    ]);
    expect(JSON.stringify(s.received)).not.toContain(s.dropped);
  });
  it("distinguishes service stop debt and a real installing rotation from an ordinary retry", async () => {
    const s = await recoverLocalSession();
    await s.ensure(a);
    const current = await s.placement();
    const key = current.placement_id;
    await db
      .updateTable("device_host_services")
      .set({ stop_owed_at: new Date() })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", key)
      .executeTakeFirstOrThrow();
    expect(await s.target()).toMatchObject({ serviceState: "service_stopping", restarting: false });
    expect((await s.fresh()).json().error.code).toBe("conversation.local_service_stopping");
    await expect(s.ensure(b)).rejects.toMatchObject({ code: "provider_unavailable" });
    await db
      .updateTable("device_service_placements")
      .set({ status: "installing", rotation_from: s.firstTurn.launch.placementId })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", key)
      .executeTakeFirstOrThrow();
    expect((await s.view())?.restartingHostServices).toEqual(["agents"]);
    expect(await s.target()).toMatchObject({ serviceState: "restarting", restarting: true });
    expect((await s.fresh()).json().error.code).toBe("conversation.local_service_restarting");
    await expect(s.ensure(a)).rejects.toMatchObject({ code: "host_service_restarting" });
    expect(s.installs()).toHaveLength(1);
  });

  it("fences unknown dispatch and a second withdrawal", async () => {
    const s = await recoverLocalSession();
    const guard = a.app.get(HostServiceGate);
    const admit = guard.admit.bind(guard);
    let checks = 0;
    const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
      const result = await admit(...args);
      if (++checks === 2) throw Error("lost install reply");
      return result;
    });
    try {
      await expect(s.ensure(a)).rejects.toThrow("lost install reply");
    } finally {
      spy.mockRestore();
    }
    expect((await s.placement()).install_dispatched_at).toBeInstanceOf(Date);
    expect(await s.target()).toMatchObject({ serviceState: "pending", restarting: false });
    await expect(s.ensure(b)).rejects.toThrow();
    expect((await s.fresh()).statusCode).toBe(409);
    await s.change(3, false);
    expect((await s.confirm()).statusCode).toBe(409);
    await expect(s.ensure(b)).rejects.toThrow();
    expect(s.installs()).toHaveLength(1);
  });
});

type Recovery = Awaited<ReturnType<typeof recoverLocalSession>>;

async function loseInstallReply(s: Recovery, ran: boolean) {
  const guard = a.app.get(HostServiceGate);
  const admit = guard.admit.bind(guard);
  let checks = 0;
  let originalStart: string | undefined;
  const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
    if (++checks !== 2) return admit(...args);
    if (ran) {
      const result = (await admit(...args)) as { startedAt: string };
      originalStart = result.startedAt;
      expect(originalStart).toEqual(expect.any(String));
    } else {
      s.connected.onRequest(async () => ({
        ok: false,
        error: { kind: "error", message: "connection lost" },
      }));
      try {
        await expect(admit(...args)).rejects.toThrow();
      } finally {
        s.connected.onRequest(hostMachine(s.deviceId, s.machineId, EXT));
      }
    }
    throw new DeviceAccessError("provider_unavailable", "lost install result");
  });
  try {
    await expect(s.click(a)).rejects.toThrow("lost install result");
  } finally {
    spy.mockRestore();
  }
  expect(await s.target()).toMatchObject({ serviceState: "pending", ready: false });
  const current = await s.placement();
  expect(current.install_dispatched_at).not.toBeNull();
  expect(fakeHostServiceRunning(s.deviceId, s.service)).toBe(ran);
  return { placement: current, originalStart };
}

function pausedInstall(kernel: TestKernel) {
  const guard = kernel.app.get(HostServiceGate);
  const admit = guard.admit.bind(guard);
  const sent = gate();
  const release = gate();
  let checks = 0;
  const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
    if (++checks !== 2) return admit(...args);
    try {
      return await admit(...args);
    } finally {
      sent.open();
      await release.promise;
    }
  });
  return { sent: sent.promise, release: release.open, restore: () => spy.mockRestore() };
}

describe("explicit recovery of an unconfirmed local installation", () => {
  it.each([true, false])(
    "recovers on another replica after the dispatcher exits (running %s)",
    async (ran) => {
      const s = await recoverLocalSession();
      const { placement: p, originalStart } = await loseInstallReply(s, ran);
      const before = s.installs().length;
      await expect(s.ensure(b)).rejects.toThrow();
      await expect(
        s.ensure(b, { ...echoHostServiceSpec(), args: ["different"] }),
      ).rejects.toThrow();
      expect(s.installs()).toHaveLength(before);
      const [first, second] = await Promise.all([s.click(a), s.click(b)]);
      expect(first.state).toBe("running");
      expect(second.startedAt).toEqual(first.startedAt);
      if (ran) expect(first.startedAt).toBe(originalStart);
      expect(s.installs()).toHaveLength(before + 1);
      expect(s.installs().at(-1)).toMatchObject({
        filesDigest: p.digest,
        placement: { placementId: p.placement_id, generation: p.generation },
      });
      expect(await s.placement()).toMatchObject({
        status: "ready",
        placement_id: p.placement_id,
        generation: p.generation,
      });
      expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "running" }]);
    },
  );

  it("keeps the original placement retryable across a failed probe and reconnect", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    const spy = vi
      .spyOn(b.app.get(HostServiceGate), "admit")
      .mockRejectedValueOnce(new DeviceAccessError("provider_unavailable", "probe failed"));
    try {
      await expect(s.click(b)).rejects.toThrow("probe failed");
    } finally {
      spy.mockRestore();
    }
    expect(s.installs()).toHaveLength(1);
    expect(await s.placement()).toEqual(p);
    await s.connected.close();
    const machine = await s.reconnect();
    expect((await s.click(b)).state).toBe("running");
    expect(machine.requests).toContainEqual(
      expect.objectContaining({
        op: "service.ensure",
        placement: { placementId: p.placement_id, generation: p.generation },
      }),
    );
    expect((await s.placement()).status).toBe("ready");
  });

  it("keeps one owner review across repeated clicks and replicas", async () => {
    const s = await recoverLocalSession();
    const changed = {
      ...echoHostServiceSpec(),
      files: { "echo.mjs": Buffer.from("another version") },
    };
    const reviews = () =>
      db
        .selectFrom("device_host_decisions")
        .select(["id", "expires_at", "closed_at"])
        .where("device_id", "=", s.deviceId)
        .where("org_id", "=", orgId)
        .where("conversation_id", "is", null)
        .where("kind", "=", "start")
        .execute();
    await expect(s.click(a, changed)).rejects.toMatchObject({ code: "host_consent_missing" });
    const original = await reviews();
    expect(original).toHaveLength(1);
    await expect(s.click(b, changed)).rejects.toMatchObject({ code: "host_consent_missing" });
    expect(await reviews()).toEqual(original);
    expect(s.installs()).toHaveLength(0);
  });

  it.each(["success", "denial", "unsent"])(
    "discards a superseded %s one microsecond later",
    async (outcome) => {
      const s = await recoverLocalSession();
      const guard = a.app.get(HostServiceGate);
      const admit = guard.admit.bind(guard);
      let checks = 0;
      const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
        if (++checks !== 2) return admit(...args);
        const result = outcome === "unsent" ? undefined : await admit(...args);
        await db
          .updateTable("device_service_placements")
          .set({
            install_dispatched_at: sql<Date>`install_dispatched_at + interval '1 microsecond'`,
          })
          .where("org_id", "=", orgId)
          .where("device_id", "=", s.deviceId)
          .where("extension", "=", "local-agents")
          .execute();
        if (outcome !== "success")
          throw new DeviceAccessError("host_consent_missing", "old request");
        return result;
      });
      try {
        await expect(s.click(a)).rejects.toThrow(/superseded/);
      } finally {
        spy.mockRestore();
      }
      expect((await s.placement()).install_dispatched_at).not.toBeNull();
      expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "waiting" }]);
      expect(await placements(s.deviceId)).toHaveLength(1);
    },
  );

  it("retires a changed service list even with identical files and arguments", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    await db
      .updateTable("device_service_placements")
      .set({ spec: sql`jsonb_set(spec,'{caller,services}', '["agents","other"]'::jsonb)` })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", p.placement_id)
      .execute();
    await expect(s.click(b)).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
    await waitFor(
      async () => (await s.placement()).status === "ready",
      30000,
      "worker replacement",
    );
    expect(s.installs()).toHaveLength(2);
    expect((await s.placement()).generation).toBe(p.generation + 1);
  });

  it("keeps an unconfirmed placement when a rebooted supervisor refuses it", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    const handle = hostMachine(s.deviceId, s.machineId, EXT);
    s.connected.onRequest(async (raw) => {
      const req = raw as { op?: string; ifRunning?: boolean };
      if (req.op === "service.ensure" && !req.ifRunning)
        return {
          ok: false,
          error: { kind: "error", message: "Stale or unsettled service placement" },
        };
      return handle(raw);
    });
    await expect(s.click(b)).rejects.toThrow();
    expect(await s.placement()).toMatchObject({
      status: "installing",
      placement_id: p.placement_id,
      generation: p.generation,
    });
    expect(await s.target()).toMatchObject({ serviceState: "pending", restarting: false });
    expect(await placements(s.deviceId)).toHaveLength(1);
    expect(s.installs()).toHaveLength(2);

    // The ordinary withdrawal path may retire it only with an exact stop receipt.
    s.connected.onRequest(handle);
    await s.change(3, false);
    await withOrgScope(orgId, () =>
      a.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: s.deviceId }),
    );
    await waitFor(async () => (await s.placement()).status === "stopped", 30000, "verified stop");
    expect(fakeHostServiceRunning(s.deviceId, s.service)).toBe(false);
    await s.change(4, true);
    expect((await s.click(b)).state).toBe("running");
    const next = await s.placement();
    expect(next.generation).toBe(p.generation + 1);
    expect(next.placement_id).not.toBe(p.placement_id);
  });

  it("does not send after another attempt takes over before final admission", async () => {
    const s = await recoverLocalSession();
    const guard = a.app.get(HostServiceGate);
    const admit = guard.admit.bind(guard);
    let checks = 0;
    const spy = vi.spyOn(guard, "admit").mockImplementation(async (...args) => {
      if (++checks === 2)
        await db
          .updateTable("device_service_placements")
          .set({
            install_dispatched_at: sql<Date>`install_dispatched_at + interval '1 microsecond'`,
          })
          .where("org_id", "=", orgId)
          .where("device_id", "=", s.deviceId)
          .where("extension", "=", "local-agents")
          .execute();
      return admit(...args);
    });
    try {
      await expect(s.click(a)).rejects.toThrow(/superseded/);
    } finally {
      spy.mockRestore();
    }
    expect(s.installs()).toHaveLength(0);
    expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "waiting" }]);
  });

  it("retains the previous stop intent on refusal before retry dispatch", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, false);
    const host = b.app.get(HostServiceAccess) as unknown as {
      startRefusal: () => Promise<DeviceAccessError | null>;
    };
    const spy = vi
      .spyOn(host, "startRefusal")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new DeviceAccessError("capability_missing", "refused after probe"));
    try {
      await expect(s.click(b)).rejects.toThrow("refused after probe");
    } finally {
      spy.mockRestore();
    }
    expect(await placements(s.deviceId)).toHaveLength(1);
    expect(await s.placement()).toEqual(p);
  });

  for (const older of ["running", "denied"])
    for (const newer of ["running", "denied"]) {
      it.each(["old", "new"])(
        `fences old ${older} against new ${newer} with %s result first`,
        async (first) => {
          const s = await recoverLocalSession();
          const locks = a.app.get(LockService);
          const acquire = locks.acquire.bind(locks);
          let unlock: (() => Promise<void>) | undefined;
          const lockSpy = vi.spyOn(locks, "acquire").mockImplementation(async (key, opts) => {
            const handle = await acquire(key, opts);
            if (handle && key === placementLockKey(s.deviceId, "local-agents", "agents"))
              unlock = () => handle.release();
            return handle;
          });
          const old = pausedInstall(a);
          const next = pausedInstall(b);
          const receive = async (kernel: TestKernel) =>
            s.click(kernel).then(
              (r) => r.state,
              (e: unknown) => e,
            );
          setFakeHostConsent(s.deviceId, s.service, older === "running");
          const prior = receive(a);
          let latest: ReturnType<typeof receive> | undefined;
          try {
            await Promise.race([old.sent, prior]);
            expect(unlock).toBeDefined();
            await unlock?.();
            setFakeHostConsent(s.deviceId, s.service, newer === "running");
            latest = receive(b);
            await Promise.race([next.sent, latest]);
            expect(s.installs()).toHaveLength(2);
            const snapshot = async () => ({
              placement: await s.placement(),
              service: await db
                .selectFrom("device_host_services")
                .selectAll()
                .where("device_id", "=", s.deviceId)
                .where("org_id", "=", orgId)
                .where("extension", "=", "local-agents")
                .execute(),
              starts: (await s.view())?.hostServiceStarts,
            });
            const stale = async () => {
              const before = await snapshot();
              old.release();
              expect(await prior).toMatchObject({ message: expect.stringContaining("superseded") });
              expect(await snapshot()).toEqual(before);
            };
            if (first === "old") await stale();
            next.release();
            if (newer === "running") expect(await latest).toBe("running");
            else expect(await latest).toMatchObject({ code: "host_consent_missing" });
            if (first === "new") await stale();
            const final = await snapshot();
            expect(final.service).toHaveLength(1);
            expect(final.placement.status).toBe(newer === "running" ? "ready" : "installing");
            expect(final.starts).toMatchObject([
              { state: newer === "running" ? "running" : "denied" },
            ]);
            if (newer === "denied" && older === "running") {
              await s.connected.close();
              await s.change(3, false);
              expect((await placements(s.deviceId))[0]?.stop_owed_at).toBeInstanceOf(Date);
            }
          } finally {
            old.release();
            next.release();
            await Promise.all([prior, latest]);
            old.restore();
            next.restore();
            lockSpy.mockRestore();
          }
        },
      );
    }
});

describe("local installation plan changes", () => {
  async function changePlan(s: Recovery, field = "sha256") {
    await sql`UPDATE capybara.device_service_placements SET spec=
      CASE WHEN ${field}='generation' THEN jsonb_set(spec,'{caller,localReadGrant,generation}', '0')
      ELSE jsonb_set(spec,'{caller,sha256}', '"previous"') END
      WHERE org_id=${orgId} AND device_id=${s.deviceId} AND extension='local-agents'`.execute(db);
  }
  async function denied(s: Recovery) {
    setFakeHostConsent(s.deviceId, s.service, false);
    try {
      await expect(s.click(b)).rejects.toMatchObject({ code: "host_consent_missing" });
    } finally {
      setFakeHostConsent(s.deviceId, s.service, true);
    }
  }
  async function legacy(s: Recovery) {
    await denied(s);
    await sql`UPDATE capybara.device_service_placements SET install_dispatched_at=clock_timestamp()
      WHERE org_id=${orgId} AND device_id=${s.deviceId} AND extension='local-agents'`.execute(db);
  }

  it("isolates a new device ID for the same owner from ambiguous old work", async () => {
    const s = await recoverLocalSession();
    await legacy(s);
    await changePlan(s);
    const old = await s.placement();
    const { accountId, service } = s;
    const device = await withOrgScope(orgId, () =>
      b.app.get(TransactionHost).run(async () => {
        const { id: deviceId } = await b.app
          .get(DevicesService)
          .createDialIn(orgId, accountId, "fake-dial-in", "New computer");
        const issued = await b.app.get(DialInMachines).issue({
          orgId,
          deviceId,
          accountId,
          name: "new",
          os: "darwin",
          arch: "arm64",
          programVersion: "0.1.0",
        });
        return { deviceId, credential: issued.credential, machineId: issued.machineId };
      }),
    );
    expect(device.deviceId).not.toBe(s.deviceId);
    await connectToB(device);
    await approveFixture(db, orgId, device.deviceId, accountId, service, echoHostServiceSpec());
    setFakeHostConsent(device.deviceId, service, true);
    await withOrgScope(orgId, async () => {
      const result = await a.app.get(HostServiceAccess).ensure(
        s.caller,
        {
          deviceId: device.deviceId,
          person: issuePersonHandle(
            orgId,
            accountId,
            undefined,
            undefined,
            accountAuthority({ accountId, conversationId: null }),
            { extension: "local-agents", deviceId: device.deviceId, attempts: 0 },
          ),
        },
        { ...echoHostServiceSpec(), name: "agents" },
      );
      expect(result.state).toBe("running");
    });
    expect(await s.placement()).toEqual(old);
    expect((await s.detail()).deviceId).toBe(s.deviceId);
    expect(s.received).toHaveLength(1);
  });

  it.each(["sha256", "generation"])(
    "replaces a proven first denial on a changed %s across replicas",
    async (field) => {
      const s = await recoverLocalSession();
      await denied(s);
      const old = await s.placement();
      expect(old.install_dispatched_at).toBeNull();
      expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "denied" }]);
      expect(await placements(s.deviceId)).toHaveLength(0);
      await changePlan(s, field);
      await expect(s.ensure(a)).rejects.toThrow();
      expect(await s.placement()).toMatchObject({
        placement_id: old.placement_id,
        status: "installing",
      });
      await Promise.all([s.click(a), s.click(b)]);
      expect(await s.placement()).toMatchObject({
        status: "ready",
        generation: old.generation + 1,
        placement_id: expect.not.stringMatching(old.placement_id),
      });
      expect(s.installs()).toHaveLength(2);
    },
  );

  it("requires another click even after a proven refusal cleared the send marker", async () => {
    const s = await recoverLocalSession();
    await denied(s);
    await expect(s.ensure(a)).rejects.toThrow();
    expect(s.installs()).toHaveLength(1);
    expect(await placements(s.deviceId)).toHaveLength(0);
    expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "denied" }]);
    await expect(s.click(a)).resolves.toMatchObject({ state: "running" });
  });

  it("blocks a changed legacy plan but still permits a same-plan retry", async () => {
    const s = await recoverLocalSession();
    await legacy(s);
    const old = await s.placement();
    await expect(
      s.click(a, { ...echoHostServiceSpec(), args: ["different"] }),
    ).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
    expect(await s.placement()).toEqual(old);
    expect(await s.target()).toMatchObject({ serviceState: "stop_unconfirmed" });
    expect((await s.fresh()).json().error.code).toBe("conversation.local_service_stop_unconfirmed");
    await expect(s.click(b)).resolves.toMatchObject({ state: "running" });
    expect((await s.placement()).placement_id).toBe(old.placement_id);
  });

  it("keeps an unknown attempt after retry denial and requires an exact stop", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, false);
    await denied(s);
    expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "denied" }]);
    expect((await s.placement()).install_dispatched_at).not.toBeNull();
    expect(await placements(s.deviceId)).toHaveLength(1);
    expect(await s.target()).toMatchObject({ serviceState: "pending" });
    await changePlan(s);
    const normal = hostMachine(s.deviceId, s.machineId, EXT);
    s.connected.onRequest(async (raw) => {
      if ((raw as { op: string }).op === "service.stopHost")
        return { ok: false, error: { kind: "error", message: "Unverified host placement" } };
      return normal(raw);
    });
    await expect(s.click(b)).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
    await waitFor(async () => (await s.placement()).status === "retiring", 30000, "retirement");
    expect(await s.target()).toMatchObject({ serviceState: "retiring" });
    expect((await s.placement()).placement_id).toBe(p.placement_id);
    await s.connected.close();
    await waitFor(async () => !(await b.app.get(DialInRelay).online(s.deviceId)));
    expect(await s.target()).toMatchObject({ serviceState: "retiring_offline" });
    expect(s.installs()).toHaveLength(2);
  });

  it("does not start a digest review over ambiguous history", async () => {
    const s = await recoverLocalSession();
    await legacy(s);
    const old = await s.placement();
    await expect(
      s.click(a, { ...echoHostServiceSpec(), files: { "echo.mjs": Buffer.from("new") } }),
    ).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
    expect(await s.placement()).toEqual(old);
  });

  it("requires the owner's file review and a receipt before installing a changed digest", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    const spec = { ...echoHostServiceSpec(), files: { "echo.mjs": Buffer.from("new") } };
    await expect(s.click(b, spec)).rejects.toMatchObject({ code: "host_consent_missing" });
    const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    try {
      const pending = await db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", s.deviceId)
        .where("kind", "=", "start")
        .where("closed_at", "is", null)
        .executeTakeFirstOrThrow();
      const r = await s.second({
        method: "POST",
        url: s.decisions,
        payload: { intentId: pending.id, allow: true },
      });
      expect(r.statusCode, r.body).toBe(201);
      expect(await s.target()).toMatchObject({ serviceState: "retiring" });
      const key = {
        orgId,
        deviceId: s.deviceId,
        placementId: p.placement_id,
        extension: "local-agents",
        service: "agents",
      };
      expect(s.installs()).toHaveLength(1);
      const host = a.app.get(HostPlacements);
      expect(await withOrgScope(orgId, () => host.retire(key))).toBe(true);
      expect(await withOrgScope(orgId, () => host.replace(key))).toBe(true);
      expect((await s.placement()).digest).not.toBe(p.digest);
      expect(s.installs()).toHaveLength(2);
    } finally {
      held.mockRestore();
    }
  });

  it("retains the exact stop and grant checks across a new review after retirement", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    try {
      await changePlan(s);
      await expect(s.click(b)).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
      const key = {
        orgId,
        deviceId: s.deviceId,
        placementId: p.placement_id,
        extension: "local-agents",
        service: "agents",
      };
      const host = a.app.get(HostPlacements);
      expect(await withOrgScope(orgId, () => host.retire(key))).toBe(true);
      const spec = { ...echoHostServiceSpec(), files: { "echo.mjs": Buffer.from("new") } };
      await expect(s.click(b, spec)).rejects.toMatchObject({ code: "host_consent_missing" });
      const pending = await db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", s.deviceId)
        .where("kind", "=", "start")
        .where("closed_at", "is", null)
        .executeTakeFirstOrThrow();
      const r = await s.second({
        method: "POST",
        url: s.decisions,
        payload: { intentId: pending.id, allow: true },
      });
      expect(r.statusCode, r.body).toBe(201);
      expect((await s.placement()).next_spec).toMatchObject({
        recovery: { stoppedPlacement: p.placement_id },
      });
      expect(await withOrgScope(orgId, () => host.replace(key))).toBe(true);
      expect(s.installs()).toHaveLength(2);
    } finally {
      held.mockRestore();
    }
  });

  it("keeps withdrawal ahead of a pending retirement until the old computer acknowledges", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    await changePlan(s);
    const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    try {
      await expect(s.click(a)).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
      await s.connected.close();
      await s.change(3, false);
      await s.change(4, true);
      expect((await placements(s.deviceId))[0]?.stop_owed_at).not.toBeNull();
      expect((await s.placement()).placement_id).toBe(p.placement_id);
      const machine = await s.reconnect();
      await waitFor(
        async () => (await s.placement()).status === "stopped",
        30000,
        "withdrawal stop",
      );
      const key = {
        orgId,
        deviceId: s.deviceId,
        placementId: p.placement_id,
        extension: "local-agents",
        service: "agents",
      };
      expect(await withOrgScope(orgId, () => a.app.get(HostPlacements).replace(key))).toBe(false);
      expect(machine.requests).not.toContainEqual(
        expect.objectContaining({ op: "service.ensure" }),
      );
      expect((await s.click(b)).state).toBe("running");
    } finally {
      held.mockRestore();
    }
  });

  it.each(["replace", "withdraw", "ceiling", "epoch", "machine", "grant", "archive"])(
    "reevaluates the latest click during retirement (%s)",
    async (action) => {
      const s = await recoverLocalSession();
      const { placement: p } = await loseInstallReply(s, true);
      await changePlan(s);
      const held = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
      const key = {
        orgId,
        deviceId: s.deviceId,
        placementId: p.placement_id,
        extension: "local-agents",
        service: "agents",
      };
      try {
        await expect(s.ensure(a)).rejects.toThrow();
        expect(await s.placement()).toMatchObject({ status: "installing", next_spec: null });
        const clicks = await Promise.allSettled([s.click(a), s.click(b)]);
        for (const click of clicks)
          expect(click).toMatchObject({
            status: "rejected",
            reason: { code: "host_service_stop_unconfirmed" },
          });
        expect(await s.placement()).toMatchObject({
          status: "sealed",
          next_spec: { ceilingRevision: 1, caller: s.caller },
        });
        const spec = { ...echoHostServiceSpec(), args: ["second"] };
        await expect(s.click(b, spec)).rejects.toMatchObject({
          code: "host_service_stop_unconfirmed",
        });
        await expect(s.ensure(a)).rejects.toThrow();
        expect((await s.placement()).next_spec).toMatchObject({ spec: { args: ["second"] } });
        expect(s.installs()).toHaveLength(1);
        const host = a.app.get(HostPlacements);
        if (action === "archive") {
          // An owner can archive uncertain work without any device receipt.
          await sql`UPDATE capybara.device_service_placements SET status='retired' WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
            db,
          );
          await sql`DELETE FROM capybara.device_host_services WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
            db,
          );
          await expect(withOrgScope(orgId, () => host.replace(key))).rejects.toMatchObject({
            code: "host_service_stop_unconfirmed",
          });
          await expect(s.click(b, spec)).rejects.toMatchObject({
            code: "host_service_stop_unconfirmed",
          });
          expect(await s.target()).toMatchObject({ serviceState: "stop_unconfirmed" });
          expect(s.installs()).toHaveLength(1);
          return;
        }
        if (action === "machine") {
          await sql`UPDATE capybara.device_service_placements SET machine_id=${randomUUID()} WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
            db,
          );
          await expect(withOrgScope(orgId, () => host.retire(key))).rejects.toThrow();
          expect((await s.placement()).status).toBe("retiring");
          return;
        }
        if (action === "epoch") {
          await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{epoch}','"new"') WHERE org_id=${orgId} AND id=${s.machineId}`.execute(
            db,
          );
          await expect(withOrgScope(orgId, () => host.retire(key))).rejects.toThrow();
          expect((await s.placement()).status).toBe("retiring");
          return;
        }
        expect(await withOrgScope(orgId, () => host.retire(key))).toBe(true);
        if (action === "withdraw") {
          await s.change(3, false);
          await s.change(4, true);
        }
        if (action === "ceiling")
          await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{revision}','2'), consent_revision=2 WHERE org_id=${orgId} AND id=${s.machineId}`.execute(
            db,
          );
        if (action === "grant")
          await sql`WITH writer AS MATERIALIZED (SELECT set_config('capybara.recovery_placement',${p.placement_id},true)) UPDATE capybara.device_service_placements SET next_spec=jsonb_set(next_spec,'{caller,localReadGrant,generation}','0') FROM writer WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
            db,
          );
        const replacement = withOrgScope(orgId, () => host.replace(key));
        if (action === "replace") expect(await replacement).toBe(true);
        else await expect(replacement).rejects.toMatchObject({ code: "host_consent_missing" });
        if (action === "replace") {
          expect(await s.placement()).toMatchObject({
            status: "ready",
            generation: p.generation + 1,
            spec: { spec: { args: ["second"] } },
          });
          expect(s.installs()).toHaveLength(2);
        } else {
          expect(s.installs()).toHaveLength(1);
          if (action === "withdraw")
            await expect(s.click(b, spec)).resolves.toMatchObject({ state: "running" });
        }
      } finally {
        held.mockRestore();
      }
    },
  );

  it("never reinstalls a ready service after a passive probe misses it", async () => {
    const s = await recoverLocalSession();
    await s.click(a);
    const probe = vi
      .spyOn(b.app.get(HostServiceGate), "admit")
      .mockResolvedValueOnce({ state: "stopped" });
    try {
      await expect(s.ensure(b)).rejects.toThrow();
      expect(s.installs()).toHaveLength(1);
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["installing", "ready"])(
    "checks for another dispatch under the transaction lock after a passive probe (%s)",
    async (status) => {
      const s = await recoverLocalSession();
      const guard = a.app.get(HostServiceGate);
      const admit = guard.admit.bind(guard);
      const spy = vi.spyOn(guard, "admit").mockImplementationOnce(async (...args) => {
        const result = await admit(...args);
        await sql`UPDATE capybara.device_service_placements SET install_dispatched_at=clock_timestamp(),status=${status} WHERE org_id=${orgId} AND device_id=${s.deviceId} AND extension='local-agents'`.execute(
          db,
        );
        return result;
      });
      try {
        await expect(s.ensure(a)).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(s.installs()).toHaveLength(0);
    },
  );

  it("distinguishes missing host access and a tool that is not ready", async () => {
    const s = await recoverLocalSession();
    await s.change(3, false);
    expect((await s.fresh()).json().error.code).toBe("conversation.local_service_unauthorized");
    await s.change(4, true);
    await s.click(a);
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing provider");
    const list = provider.impl.targets.bind(provider.impl);
    const spy = vi.spyOn(provider.impl, "targets").mockImplementationOnce(async (call) =>
      (await list(call)).map((t) => ({
        ...t,
        devices: t.devices.map((d) => ({ ...d, ready: false })),
      })),
    );
    try {
      expect((await s.fresh()).json().error.code).toBe("conversation.local_target_not_ready");
    } finally {
      spy.mockRestore();
    }
  });
});

// Pin the pre-recovery GrantRepair predicate from d6afb8583. Old replicas execute this
// independently of the queue producer and fall back to the original digest on NULL.
const oldDuePlacement = sql<boolean>`updated_at<=now()-interval '1 minute'
  AND NOT EXISTS (SELECT FROM capybara.device_work_bindings b
    WHERE b.org_id=device_service_placements.org_id AND b.device_id=device_service_placements.device_id
      AND b.placement_id=device_service_placements.placement_id AND b.status<>'stopped')
  AND (status IN ('sealed','retiring') OR (
    (status='retired' OR (status='installing' AND rotation_from IS NOT NULL))
    AND EXISTS (SELECT FROM capybara.device_owner_consents c
      JOIN capybara.device_machines m ON m.org_id=c.org_id AND m.device_id=c.device_id AND m.id=c.machine_id
      JOIN capybara.device_owner_consents enabled ON enabled.org_id=c.org_id AND enabled.device_id=c.device_id
        AND enabled.machine_id=c.machine_id AND enabled.epoch=c.epoch AND enabled.kind='hostServices'
        AND enabled.revoked_at IS NULL
      WHERE c.org_id=device_service_placements.org_id AND c.device_id=device_service_placements.device_id
        AND m.revoked_at IS NULL AND m.consent->>'epoch'=c.epoch AND m.consent->>'hostServices'='true'
        AND c.revoked_at IS NULL AND c.kind='service'
        AND c.service=device_service_placements.extension||'.'||device_service_placements.service
        AND c.files_digest=coalesce(device_service_placements.next_spec->>'digest',device_service_placements.digest))))`;

describe("rolling recovery", () => {
  const upgrade = { ...echoHostServiceSpec(), args: ["new"] };
  const changed = { ...echoHostServiceSpec(), files: { "echo.mjs": Buffer.from("v3") } };
  function key(s: Recovery, id: string) {
    return {
      orgId,
      deviceId: s.deviceId,
      extension: "local-agents",
      service: "agents",
      placementId: id,
    };
  }
  async function sealed() {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, true);
    const hold = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    onTestFinished(() => {
      hold.mockRestore();
    });
    await expect(s.click(a, upgrade)).rejects.toMatchObject({
      code: "host_service_stop_unconfirmed",
    });
    return { s, p, k: key(s, p.placement_id), hold };
  }
  async function retireWithoutEvidence(s: Recovery) {
    await sql`UPDATE capybara.device_service_placements SET status='retired',updated_at=now()-interval '2 minutes' WHERE org_id=${orgId} AND device_id=${s.deviceId}`.execute(
      db,
    );
    await sql`DELETE FROM capybara.device_host_services WHERE org_id=${orgId} AND device_id=${s.deviceId}`.execute(
      db,
    );
  }
  async function archivedCheck(offline = false) {
    const { s, k, hold } = await sealed();
    // Deliver this placement's jobs explicitly, including the original queued
    // rotation, so the test controls exactly when the network recovers.
    const worker = b.app.get(GrantWorker);
    const process = worker.process.bind(worker);
    const paused = vi.spyOn(worker, "process").mockImplementation(async (job) => {
      if (job.kind !== "rotate" || job.placementId !== k.placementId) return process(job);
    });
    onTestFinished(() => {
      paused.mockRestore();
    });
    if (offline) {
      await s.connected.close();
      await waitFor(async () => !(await b.app.get(DialInRelay).online(s.deviceId)));
      await s.change(3, false);
      await s.change(4, true);
      const url = `/api/v1/orgs/${orgId}/devices/${s.deviceId}`;
      const payload = (await s.first({ method: "GET", url: `${url}/machine-consents` })).json()
        .retirement;
      expect(payload).toMatchObject({ machineId: s.machineId });
      const archive = await s.first({ method: "POST", url: `${url}/retire-old-work`, payload });
      expect(archive.statusCode, archive.body).toBe(201);
      expect((await s.placement()).status).toBe("retired");
      expect((await s.placement()).next_spec).not.toHaveProperty("recovery.stoppedPlacement");
    } else await retireWithoutEvidence(s);
    hold.mockRestore();
    const placements = b.app.get(HostPlacements);
    const run = () => withOrgScope(orgId, () => process({ ...k, kind: "rotate" }));
    return { s, k, placements, run };
  }
  async function scanTwice(placementId: string) {
    const repair = b.app.get(GrantRepair);
    const other = new GrantRepair(
      repair.config,
      repair.lockService,
      repair.log,
      a.app.get(KernelDb),
      a.app.get(TransactionHost),
      a.app.get(OutboxService),
      a.app.get(PermissionCeilingWrites),
    );
    const spies = [a, b].map((kernel) => vi.spyOn(kernel.app.get(OutboxService), "add"));
    try {
      await sql`UPDATE capybara.device_service_placements SET updated_at=now()-interval '2 minutes' WHERE org_id=${orgId} AND placement_id=${placementId}`.execute(
        db,
      );
      await Promise.all([repair, other].map((r) => withOrgScope(orgId, () => r.repair(orgId))));
      return spies
        .flatMap((spy) => spy.mock.calls)
        .filter(([j]) => j.jobId === `device-grant-rotate-${placementId}`).length;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }
  it.each(["offline", "timeout", "lock", "redis"])(
    "retries a transient stop check after %s",
    async (mode) => {
      const { s, k, placements, run } = await archivedCheck(mode === "offline");
      if (mode !== "offline") {
        const errors: Record<string, Error> = {
          timeout: new DOMException("timeout", "TimeoutError"),
          lock: Error("Lock wait expired"),
          redis: Error("Connection is closed."),
        };
        const failed = vi.spyOn(placements, "retire").mockRejectedValueOnce(errors[mode]);
        onTestFinished(() => {
          failed.mockRestore();
        });
      }
      await expect(run()).rejects.toMatchObject({ name: "ApiError" });
      expect((await s.placement()).next_spec).not.toHaveProperty("recovery.parked", true);
      expect(await scanTwice(k.placementId)).toBe(1);
      const online = mode === "offline" ? await s.reconnect() : s.connected;
      const since = online.requests.length;
      const installs = () =>
        online.requests.slice(since).filter((raw) => {
          const r = raw as { op: string; spec?: { name: string }; ifRunning?: boolean };
          return r.op === "service.ensure" && r.spec?.name === s.service && !r.ifRunning;
        });
      await run();
      expect((await s.placement()).next_spec).toHaveProperty(
        "recovery.stoppedPlacement",
        k.placementId,
      );
      expect(await scanTwice(k.placementId)).toBe(0);
      expect(installs()).toHaveLength(0);
      expect((await s.target()).serviceState).toBe("not_started");
      const clicks = await Promise.allSettled([s.click(a, upgrade), s.click(b, upgrade)]);
      expect(clicks).toContainEqual(expect.objectContaining({ status: "fulfilled" }));
      expect(installs()).toHaveLength(1);
    },
  );
  it.each(["Unverified host placement", "Wrong host enrollment"])(
    "reopens a parked stop check only on click (%s)",
    async (message) => {
      const { s, k, run } = await archivedCheck();
      s.connected.onRequest(async () => ({ ok: false, error: { kind: "error", message } }));
      await run();
      expect((await s.placement()).next_spec).toHaveProperty("recovery.parked", true);
      expect(await scanTwice(k.placementId)).toBe(0);
      s.connected.onRequest(hostMachine(s.deviceId, s.machineId, EXT));
      await expect(s.ensure(a, upgrade)).rejects.toThrow();
      expect((await s.placement()).next_spec).toHaveProperty("recovery.parked", true);
      const out = vi.spyOn(a.app.get(OutboxService), "add");
      try {
        await expect(s.click(a, upgrade)).rejects.toMatchObject({
          code: "host_service_stop_unconfirmed",
        });
        expect(out.mock.calls.map(([j]) => j.jobId)).toContain(
          `device-grant-rotate-${k.placementId}`,
        );
      } finally {
        out.mockRestore();
      }
      expect((await s.placement()).next_spec).not.toHaveProperty("recovery.parked", true);
      await run();
      expect((await s.placement()).next_spec).toHaveProperty(
        "recovery.stoppedPlacement",
        k.placementId,
      );
      expect(s.installs()).toHaveLength(1);
      expect((await s.click(a, upgrade)).state).toBe("running");
      expect(s.installs()).toHaveLength(2);
    },
  );
  it.each(["revoke", "logout", "device"])(
    "never installs across %s during a stop check",
    async (mode) => {
      const { s, k, placements, run } = await archivedCheck();
      const retire = placements.retire.bind(placements);
      const paused = vi.spyOn(placements, "retire").mockImplementationOnce(async (key) => {
        const done = await retire(key);
        if (mode === "revoke") await s.change(3, false);
        if (mode === "logout")
          await a.app.get(DialInMachines).logOut({
            orgId,
            deviceId: s.deviceId,
            accountId: s.accountId,
            machineId: s.machineId,
          });
        if (mode === "device")
          await a.app.get(DevicesService).remove(orgId, s.accountId, s.deviceId);
        return done;
      });
      onTestFinished(() => {
        paused.mockRestore();
      });
      await run();
      expect(placements.retire).toHaveBeenCalledOnce();
      expect(await scanTwice(k.placementId)).toBe(0);
      expect(s.installs()).toHaveLength(1);
    },
  );
  it.each([
    "confirmed",
    "unsent",
    "fresh review",
    "unknown",
    "other account",
    "inconsistent intent",
  ])("checks recovery at re-login (%s)", async (mode) => {
    const { s, k } = await sealed();
    if (mode === "unknown") await retireWithoutEvidence(s);
    else {
      expect(await withOrgScope(orgId, () => a.app.get(HostPlacements).retire(k))).toBe(true);
      if (mode === "unsent" || mode === "inconsistent intent") {
        await withOrgScope(orgId, () =>
          a.app.get(TransactionHost).run(async () => {
            const conn = a.app.get(KernelDb).db;
            await sql`SELECT set_config('capybara.recovery_placement',${k.placementId},true)`.execute(
              conn,
            );
            await sql`UPDATE capybara.device_service_placements SET install_dispatched_at=NULL,next_spec=next_spec #- '{recovery,stoppedPlacement}' WHERE org_id=${orgId} AND placement_id=${k.placementId}`.execute(
              conn,
            );
          }),
        );
      }
    }
    const who = { orgId, deviceId: s.deviceId, accountId: s.accountId };
    const dial = a.app.get(DialInMachines);
    await s.connected.close();
    expect(await withOrgScope(orgId, () => dial.logOut({ ...who, machineId: s.machineId }))).toBe(
      true,
    );
    const fresh = await withOrgScope(orgId, () =>
      dial.issue({ ...who, name: "box", os: "darwin", arch: "arm64", programVersion: "0.1.0" }),
    );
    const epoch = randomUUID();
    const machine = await connectToB(
      { ...fresh, deviceId: s.deviceId },
      { ...hostCeiling, epoch, revision: 3 },
    );
    if (mode === "other account")
      await sql`UPDATE capybara.device_service_placements SET account_id=${ownerId} WHERE org_id=${orgId} AND placement_id=${k.placementId}`.execute(
        db,
      );
    if (mode === "inconsistent intent")
      await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,started_at) VALUES (${orgId},${s.deviceId},'local-agents','agents',${k.placementId},now())`.execute(
        db,
      );
    const canStart = mode === "confirmed" || mode === "unsent" || mode === "fresh review";
    if (mode === "fresh review") {
      const request = await review(s);
      expect(request.scope).toMatchObject({
        machineId: fresh.machineId,
        epoch,
        ceilingRevision: 3,
        revisions: [0, 0],
      });
      expect(machine.requests.some((raw) => (raw as { op: string }).op === "service.ensure")).toBe(
        false,
      );
      const response = await approve(s, request.id);
      expect(response.statusCode, response.body).toBe(201);
      await waitFor(async () => (await s.placement()).status === "ready");
    } else {
      await approveFixture(db, orgId, s.deviceId, s.accountId, s.service, upgrade);
      expect((await s.target()).serviceState).toBe(canStart ? "not_started" : "stop_unconfirmed");
      if (canStart) expect((await s.click(a, upgrade)).state).toBe("running");
      else
        await expect(s.click(a, upgrade)).rejects.toMatchObject({
          code: "host_service_stop_unconfirmed",
        });
    }
    if (canStart) {
      expect(await s.placement()).toMatchObject({
        machine_id: fresh.machineId,
        epoch,
        status: "ready",
        next_spec: null,
      });
    }
    expect(
      machine.requests.filter((raw) => {
        const r = raw as { op: string; spec?: { name: string }; ifRunning?: boolean };
        return r.op === "service.ensure" && r.spec?.name === s.service && !r.ifRunning;
      }),
    ).toHaveLength(canStart ? 1 : 0);
  });
  async function review(s: Recovery) {
    await expect(s.click(a, changed)).rejects.toMatchObject({ code: "host_consent_missing" });
    return db
      .selectFrom("device_host_decisions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", s.deviceId)
      .where("kind", "=", "start")
      .where("closed_at", "is", null)
      .executeTakeFirstOrThrow();
  }
  async function restoreLegacyDigest(placementId: string) {
    await withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        const conn = a.app.get(KernelDb).db;
        await sql`SELECT set_config('capybara.recovery_placement',${placementId},true)`.execute(
          conn,
        );
        await sql`UPDATE capybara.device_service_placements SET next_spec=jsonb_set(next_spec #- '{recovery,digest}','{digest}',next_spec #> '{recovery,digest}') WHERE org_id=${orgId} AND placement_id=${placementId}`.execute(
          conn,
        );
      }),
    );
  }
  function approve(s: Recovery, intentId: string) {
    return s.second({ method: "POST", url: s.decisions, payload: { intentId, allow: true } });
  }
  it("recovery migration rejects the old approval overwrite and rolls back the transaction", async () => {
    const { s, p } = await sealed();
    const r = await review(s);
    await retireWithoutEvidence(s);
    const before = await s.placement();
    const intentId = r.id,
      allow = true;
    const w = { orgId, deviceId: s.deviceId, accountId: s.accountId };
    // Legacy HostIntents.decide and applyAllowedDecision, including the grant and outbox
    // writes that must not survive a rejected overwrite.
    const legacy = withOrgScope(orgId, () =>
      a.app.get(TransactionHost).run(async () => {
        const conn = a.app.get(KernelDb).db;
        await a.app.get(OwnerLock).lock(w);
        const r = await conn
          .updateTable("device_host_decisions")
          .set({
            closed_at: sql<Date>`clock_timestamp()`,
            decision: JSON.stringify({ actor: w.accountId, allow }),
          })
          .where("org_id", "=", w.orgId)
          .where("device_id", "=", w.deviceId)
          .where("account_id", "=", w.accountId)
          .where("kind", "=", "start")
          .where("id", "=", intentId)
          .where("closed_at", "is", null)
          .where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .returning(["scope", "conversation_id", "turn_id"])
          .executeTakeFirst();
        if (!r) throw staleDecision();
        const scope = r.scope as ReturnType<typeof hostPlan> & {
          machineId: string;
          epoch: string;
          ceilingRevision: number;
          revisions: number[];
        };
        unpack(scope);
        const { machineId, epoch, service, digest } = scope;
        const current = await requireEnrollment(conn, w, scope, allow ? "grant" : "reduce");
        if (allow && !current.ceiling.hostServices) throw staleDecision();
        const evidence = {
          intentId,
          service,
          digest,
          allow,
          accountId: w.accountId,
          machineId,
          epoch,
        };
        const rows = await conn
          .selectFrom("device_owner_consents")
          .selectAll()
          .where("org_id", "=", w.orgId)
          .where("device_id", "=", w.deviceId)
          .where("account_id", "=", w.accountId)
          .where("machine_id", "=", machineId)
          .where("epoch", "=", epoch)
          .orderBy("revision", "desc")
          .execute();
        const prior = [
          rows.find((r) => r.kind === "hostServices"),
          rows.find((r) => r.kind === "service" && r.service === service),
        ];

        for (const [index, kind] of (["hostServices", "service"] as const).entries()) {
          const prev = prior[index];
          if ((prev?.revision ?? 0) !== scope.revisions[index]) throw staleDecision();
          if (prev && !prev.revoked_at) {
            if (index === 0) continue;
            await conn
              .updateTable("device_owner_consents")
              .set({ revoked_at: sql<Date>`clock_timestamp()`, revoked_reason: "replaced" })
              .where("org_id", "=", w.orgId)
              .where("id", "=", prev.id)
              .execute();
            await changeAuthority(
              conn,
              a.app.get(OutboxService),
              w.orgId,
              "service-consent",
              prev.id,
              "consent_superseded",
            );
          }
          await conn
            .insertInto("device_owner_consents")
            .values({
              id: randomUUID(),
              org_id: w.orgId,
              account_id: w.accountId,
              device_id: w.deviceId,
              kind,
              machine_id: machineId,
              epoch,
              revision: (prev?.revision ?? 0) + 1,
              decision: JSON.stringify(evidence),
              ...(index === 1 && { service, files_digest: digest }),
            })
            .execute();
        }
        // Rotation must remain owed even if the one-shot start job never reaches prepare.
        const extension = scope.caller.extension;
        const old = await conn
          .selectFrom("device_service_placements")
          .selectAll()
          .where("org_id", "=", w.orgId)
          .where("device_id", "=", w.deviceId)
          .where("extension", "=", extension)
          .where("service", "=", scope.spec.name)
          .forUpdate()
          .executeTakeFirst();
        if (
          old &&
          old.status !== "stopped" &&
          (old.digest !== digest || old.machine_id !== machineId || old.epoch !== epoch)
        ) {
          await conn
            .updateTable("device_service_placements")
            .set({ next_spec: JSON.stringify(scope) })
            .where("org_id", "=", w.orgId)
            .where("placement_id", "=", old.placement_id)
            .execute();
        }
      }),
    );
    await expect(legacy).rejects.toThrow(/recovery/);
    expect(await s.placement()).toEqual(before);
    expect(
      await db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", orgId)
        .where("job_id", "=", `device-host-intent-${intentId}`)
        .execute(),
    ).toEqual([]);
    expect(
      await withOrgScope(orgId, () =>
        serverAllows(a.app.get(KernelDb).db, w, "service", s.service, p.digest),
      ),
    ).toBe(true);
    expect(
      (
        await db
          .selectFrom("device_host_decisions")
          .select("closed_at")
          .where("org_id", "=", orgId)
          .where("id", "=", r.id)
          .executeTakeFirstOrThrow()
      ).closed_at,
    ).toBeNull();
    const response = await approve(s, r.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("conversation.local_service_stop_unconfirmed");
    expect(
      (
        await db
          .selectFrom("device_host_decisions")
          .select("closed_at")
          .where("org_id", "=", orgId)
          .where("id", "=", r.id)
          .executeTakeFirstOrThrow()
      ).closed_at,
    ).not.toBeNull();
    expect(s.installs()).toHaveLength(1);
  });
  it.each(["missing", "withdrawn", "unsent-mark"])(
    "recovery migration fences an old worker before dispatch (%s)",
    async (mode) => {
      const { s, p, k } = await sealed();
      if (mode === "withdrawn") {
        expect(await withOrgScope(orgId, () => a.app.get(HostPlacements).retire(k))).toBe(true);
        await s.change(3, false);
        await s.change(4, true);
      } else await retireWithoutEvidence(s);
      await restoreLegacyDigest(k.placementId);
      const old = await s.placement();
      // Replay the legacy prepare write even if a queued worker already read a usable plan.
      const legacy = withOrgScope(orgId, () =>
        a.app.get(TransactionHost).run(async () => {
          const conn = a.app.get(KernelDb).db;
          if (mode === "unsent-mark")
            await sql`SELECT set_config('capybara.recovery_placement',${old.placement_id},true)`.execute(
              conn,
            );
          // Feed the pre-fence format to the original GrantWorker.rotation predicate.
          const plan = hostPlan(s.caller, { ...upgrade, name: "agents" });
          const p = old;
          const rotation = k.placementId,
            w = { accountId: s.accountId, orgId },
            machineId = p.machine_id,
            epoch = p.epoch;
          if (p.status !== "retired" || p.install_dispatched_at === null) return;
          const next = p.next_spec as { digest?: unknown } | null;
          const digest = next === null ? p.digest : next.digest;
          const who = { orgId: k.orgId, deviceId: k.deviceId, accountId: p.account_id };
          if (
            typeof digest !== "string" ||
            !(await serverAllows(conn, who, "service", `${k.extension}.${k.service}`, digest))
          )
            return;
          if (rotation && old?.placement_id !== rotation) throw staleDecision();
          const placementId = randomUUID(),
            generation = (old?.generation ?? 0) + 1;
          const values = {
            account_id: w.accountId,
            machine_id: machineId,
            epoch,
            digest,
            placement_id: placementId,
            generation,
            rotation_from: rotation ?? null,
            next_spec: null,
            spec: JSON.stringify(plan),
            install_dispatched_at: null,
            status: "installing" as const,
            reservations: 0,
            updated_at: sql<Date>`clock_timestamp()`,
          };
          if (old)
            await conn
              .updateTable("device_service_placements")
              .set(values)
              .where("org_id", "=", w.orgId)
              .where("placement_id", "=", old.placement_id)
              .execute();
        }),
      );
      await expect(legacy).rejects.toThrow(/recovery/);
      expect((await s.placement()).placement_id).toBe(p.placement_id);
      expect(s.installs()).toHaveLength(1);
    },
  );
  it("keeps an archived recovery out of legacy repair and the replacement worker", async () => {
    const { s, p } = await sealed();
    await retireWithoutEvidence(s);
    const due = await db
      .selectFrom("device_service_placements")
      .select(oldDuePlacement.as("due"))
      .where("org_id", "=", orgId)
      .where("placement_id", "=", p.placement_id)
      .executeTakeFirstOrThrow();
    const next = (await s.placement()).next_spec as { digest?: unknown };
    expect(due.due).toBe(false);
    expect(
      typeof next.digest === "string" &&
        (await withOrgScope(orgId, () =>
          serverAllows(
            a.app.get(KernelDb).db,
            { orgId, deviceId: s.deviceId, accountId: s.accountId },
            "service",
            s.service,
            next.digest as string,
          ),
        )),
    ).toBe(false);
    expect(s.installs()).toHaveLength(1);
  });
  it.each(["account", "machine", "epoch", "owed", "archived"])(
    "recovery review refuses %s before creating a decision",
    async (mode) => {
      const { s, p } = await sealed();
      if (mode === "archived") await retireWithoutEvidence(s);
      else if (mode === "owed")
        await sql`UPDATE capybara.device_host_services SET stop_owed_at=now() WHERE org_id=${orgId} AND device_id=${s.deviceId}`.execute(
          db,
        );
      else
        await db
          .updateTable("device_service_placements")
          .set({
            [mode === "machine" ? "machine_id" : mode === "account" ? "account_id" : "epoch"]:
              randomUUID(),
          })
          .where("org_id", "=", orgId)
          .where("placement_id", "=", p.placement_id)
          .execute();
      await expect(s.click(a, changed)).rejects.toMatchObject({
        code: "host_service_stop_unconfirmed",
      });
      expect(
        await db
          .selectFrom("device_host_decisions")
          .select("id")
          .where("org_id", "=", orgId)
          .where("device_id", "=", s.deviceId)
          .where("kind", "=", "start")
          .where("closed_at", "is", null)
          .execute(),
      ).toEqual([]);
    },
  );
  it("recovery review closes a raced approval with a visible conflict", async () => {
    const { s } = await sealed();
    const r = await review(s);
    await retireWithoutEvidence(s);
    const result = await approve(s, r.id);
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json().error.code).toBe("conversation.local_service_stop_unconfirmed");
    const event = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("org_id", "=", orgId)
      .where("action", "=", "device.host_service.decision")
      .where("target", "=", s.deviceId)
      .where(sql<boolean>`detail->>'intentId'=${r.id}`)
      .executeTakeFirstOrThrow();
    expect(event.detail).toMatchObject({
      allow: false,
      reason: "conversation.local_service_stop_unconfirmed",
    });
    const pending = await s.second({ method: "GET", url: s.decisions });
    expect(pending.json().pending).toHaveLength(0);
    expect(s.installs()).toHaveLength(1);
  });
  it("closes a recovery review when the ceiling changed before approval", async () => {
    const { s } = await sealed();
    const r = await review(s);
    await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{revision}','2'), consent_revision=2 WHERE org_id=${orgId} AND id=${s.machineId}`.execute(
      db,
    );
    const reply = await approve(s, r.id);
    expect(reply.statusCode, reply.body).toBe(409);
    expect(
      (
        await db
          .selectFrom("device_host_decisions")
          .select("closed_at")
          .where("org_id", "=", orgId)
          .where("id", "=", r.id)
          .executeTakeFirstOrThrow()
      ).closed_at,
    ).not.toBeNull();
    expect(s.installs()).toHaveLength(1);
  });
  it("recovery refusal survives a second unsent final gate", async () => {
    const s = await recoverLocalSession();
    setFakeHostConsent(s.deviceId, s.service, false);
    await expect(s.click(b)).rejects.toMatchObject({ code: "host_consent_missing" });
    setFakeHostConsent(s.deviceId, s.service, true);
    const guard = a.app.get(HostServiceGate);
    const admit = guard.admit.bind(guard);
    const spy = vi
      .spyOn(guard, "admit")
      .mockImplementationOnce(admit)
      .mockRejectedValueOnce(new DeviceAccessError("provider_unavailable", "final gate"));
    try {
      await expect(s.click(a)).rejects.toThrow("final gate");
    } finally {
      spy.mockRestore();
    }
    expect((await s.view())?.hostServiceStarts).toMatchObject([{ state: "denied" }]);
    await expect(s.ensure(b)).rejects.toThrow();
    expect(s.installs()).toHaveLength(1);
  });
  it("recovery review discards an unsent predecessor without leaving next_spec", async () => {
    const s = await recoverLocalSession();
    const failed = vi
      .spyOn(a.app.get(HostServiceGate), "admit")
      .mockRejectedValueOnce(Error("probe"));
    try {
      await expect(s.click(a)).rejects.toThrow();
    } finally {
      failed.mockRestore();
    }
    const r = await review(s);
    const hold = vi
      .spyOn(b.app.get(HostServiceAccess), "retryHostIntent")
      .mockResolvedValue(undefined);
    try {
      expect((await approve(s, r.id)).statusCode).toBe(201);
      expect((await s.placement()).next_spec).toBeNull();
    } finally {
      hold.mockRestore();
    }
  });
  it("recovers a first send skipped after approval sealed the placement", async () => {
    const s = await recoverLocalSession();
    const guard = a.app.get(HostServiceGate);
    const admit = guard.admit.bind(guard);
    const hold = vi.spyOn(b.app.get(HostPlacements), "retire").mockResolvedValue(false);
    const spy = vi
      .spyOn(guard, "admit")
      .mockImplementationOnce(admit)
      .mockImplementationOnce(async () => {
        const intents = b.app.get(HostIntents);
        const who = { orgId, deviceId: s.deviceId, accountId: s.accountId };
        const request = await withOrgScope(orgId, () =>
          intents.prepare(who, hostPlan(s.caller, { ...changed, name: "agents" }), true),
        );
        if (typeof request !== "object" || !("intentId" in request)) throw Error("missing review");
        expect((await approve(s, request.intentId)).statusCode).toBe(201);
        expect((await s.placement()).status).toBe("sealed");
        throw new DeviceAccessError("provider_unavailable", "final gate");
      });
    try {
      await expect(s.click(a)).rejects.toThrow("final gate");
      const old = await s.placement();
      expect(old.install_dispatched_at).toBeNull();
      expect(
        await withOrgScope(orgId, () => a.app.get(HostPlacements).retire(key(s, old.placement_id))),
      ).toBe(true);
      expect((await s.target())?.serviceState).toBe("not_started");
      expect((await s.placement()).next_spec).not.toHaveProperty("recovery.stoppedPlacement");
      await expect(s.click(a, changed)).resolves.toMatchObject({ state: "running" });
      expect(s.installs()).toHaveLength(1);
    } finally {
      spy.mockRestore();
      hold.mockRestore();
    }
  });

  it.each(["withdraw", "ceiling", "grant", "unverified", "legacy receipt"])(
    "parks a deterministic refusal or verifies a legacy receipt (%s)",
    async (mode) => {
      const { s, p, k, hold } = await sealed();
      const host = a.app.get(HostPlacements);
      const worker = b.app.get(GrantWorker);
      const job = { ...k, kind: "rotate" as const };
      if (mode === "unverified") {
        await retireWithoutEvidence(s);
        s.connected.onRequest(async () => ({
          ok: false,
          error: { kind: "error", message: "Unverified host placement" },
        }));
      } else {
        expect(await withOrgScope(orgId, () => host.retire(k))).toBe(true);
        if (mode === "withdraw") {
          await s.change(3, false);
          await s.change(4, true);
        }
        if (mode === "ceiling")
          await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{revision}','2'), consent_revision=2 WHERE org_id=${orgId} AND id=${s.machineId}`.execute(
            db,
          );
        if (mode === "grant" || mode === "legacy receipt") {
          await withOrgScope(orgId, () =>
            a.app.get(TransactionHost).run(async () => {
              const conn = a.app.get(KernelDb).db;
              await sql`SELECT set_config('capybara.recovery_placement',${k.placementId},true)`.execute(
                conn,
              );
              const mutation =
                mode === "grant"
                  ? sql`jsonb_set(next_spec,'{caller,localReadGrant,generation}','0')`
                  : sql`next_spec #- '{recovery,stoppedPlacement}'`;
              await sql`UPDATE capybara.device_service_placements SET next_spec=${mutation} WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
                conn,
              );
            }),
          );
        }
      }
      hold.mockRestore();
      const n = s.connected.requests.length;
      await withOrgScope(orgId, () => worker.process(job));
      if (mode === "legacy receipt") {
        expect(s.connected.requests.slice(n)).toContainEqual(
          expect.objectContaining({ op: "service.stopHost" }),
        );
        expect(s.installs()).toHaveLength(2);
        return;
      }
      expect(s.installs()).toHaveLength(1);
      expect(await s.target()).toMatchObject({
        serviceState: mode === "unverified" ? "stop_unconfirmed" : "not_started",
      });
      await sql`UPDATE capybara.device_service_placements SET updated_at=now()-interval '2 minutes' WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
        db,
      );
      const out = vi.spyOn(b.app.get(OutboxService), "add");
      try {
        await withOrgScope(orgId, () => b.app.get(GrantRepair).repair(orgId));
        expect(out.mock.calls.map(([v]) => v.data)).not.toContainEqual(
          expect.objectContaining({ placementId: k.placementId }),
        );
      } finally {
        out.mockRestore();
      }
      if (mode !== "unverified") expect((await s.click(a, upgrade)).state).toBe("running");
    },
  );
  it.each(["revoke", "logout", "device", "account", "org", "stop"])(
    "permits legacy permission reduction for %s",
    async (mode) => {
      const { s, k } = await sealed();
      const devices = a.app.get(DevicesService);
      const machine = a.app.get(DialInMachines);
      if (mode === "revoke") {
        await s.change(3, false);
        expect(
          await withOrgScope(orgId, () =>
            serverAllows(
              a.app.get(KernelDb).db,
              { orgId, deviceId: s.deviceId, accountId: s.accountId },
              "hostServices",
            ),
          ),
        ).toBe(false);
      } else if (mode === "stop") {
        // The old stop transaction consumes a receipt without updating next_spec.
        await withOrgScope(orgId, () => a.app.get(HostPlacements).retire(k));
        expect(fakeHostServiceRunning(s.deviceId, s.service)).toBe(false);
      } else {
        const discard = new Error("rollback temporary deletion");
        await expect(
          withOrgScope(orgId, () =>
            a.app.get(TransactionHost).run(async () => {
              const conn = a.app.get(KernelDb).db;
              if (mode === "logout")
                expect(
                  await machine.logOut({
                    orgId,
                    accountId: s.accountId,
                    deviceId: s.deviceId,
                    machineId: s.machineId,
                  }),
                ).toBe(true);
              if (mode === "device") await devices.remove(orgId, s.accountId, s.deviceId);
              if (mode === "account") {
                await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${s.accountId}`.execute(
                  conn,
                );
                await devices.retireForErasure(orgId, s.accountId, s.deviceId);
              }
              if (mode === "org") {
                await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${orgId}`.execute(
                  conn,
                );
                // Isolate this machine for the org erasure batch.
                await sql`UPDATE capybara.device_machines SET revoked_at=now() WHERE org_id=${orgId} AND id<>${s.machineId} AND revoked_at IS NULL`.execute(
                  conn,
                );
                expect(await devices.revokeOrgMachine(orgId)).toBe(true);
              }
              const row = await conn
                .selectFrom("device_service_placements")
                .selectAll()
                .where("org_id", "=", orgId)
                .where("placement_id", "=", k.placementId)
                .executeTakeFirstOrThrow();
              expect(row.status).toBe("stopped");
              expect(row.next_spec).toHaveProperty("recovery");
              if (mode === "account" || mode === "org")
                await conn
                  .deleteFrom("device_service_placements")
                  .where("org_id", "=", orgId)
                  .where("device_id", "=", s.deviceId)
                  .executeTakeFirstOrThrow();
              throw discard;
            }),
          ),
        ).rejects.toBe(discard);
      }
      expect(s.installs()).toHaveLength(1);
    },
  );
  it("rechecks an ordinary legacy stop without automatically restarting it", async () => {
    const { s, p, k, hold } = await sealed();
    const out = vi.spyOn(b.app.get(OutboxService), "add");
    try {
      // The sweep uses SKIP LOCKED. Keep the legacy write and the scan in
      // the same transaction so a queued rotate cannot claim this row first.
      await withOrgScope(orgId, () =>
        b.app.get(TransactionHost).run(async () => {
          const conn = b.app.get(KernelDb).db;
          await conn
            .updateTable("device_service_placements")
            .set({ status: "stopped", updated_at: sql`now()-interval '2 minutes'` })
            .where("org_id", "=", orgId)
            .where("placement_id", "=", p.placement_id)
            .execute();
          await conn
            .deleteFrom("device_host_services")
            .where("org_id", "=", orgId)
            .where("placement_id", "=", p.placement_id)
            .execute();
          await b.app.get(GrantRepair).repair(orgId);
          expect(out.mock.calls.map(([j]) => j.data)).toContainEqual(
            expect.objectContaining({ placementId: p.placement_id }),
          );
        }),
      );
    } finally {
      out.mockRestore();
      hold.mockRestore();
    }
    await withOrgScope(orgId, () => b.app.get(GrantWorker).process({ ...k, kind: "rotate" }));
    expect((await s.placement()).next_spec).toMatchObject({
      recovery: { stoppedPlacement: p.placement_id },
    });
    expect(s.installs()).toHaveLength(1);
    expect((await s.target()).serviceState).toBe("not_started");
  });
  it("keeps a parked pre-upgrade archive out of both repair scans", async () => {
    const { s, p, k, hold } = await sealed();
    await retireWithoutEvidence(s);
    await restoreLegacyDigest(k.placementId);
    s.connected.onRequest(async () => ({
      ok: false,
      error: { kind: "error", message: "Unverified host placement" },
    }));
    hold.mockRestore();
    await withOrgScope(orgId, () => b.app.get(GrantWorker).process({ ...k, kind: "rotate" }));
    const due = await db
      .selectFrom("device_service_placements")
      .select(oldDuePlacement.as("due"))
      .where("org_id", "=", orgId)
      .where("placement_id", "=", p.placement_id)
      .executeTakeFirstOrThrow();
    expect(due.due).toBe(false);
    expect((await s.placement()).next_spec).toMatchObject({ recovery: { parked: true } });
    expect(s.installs()).toHaveLength(1);
  });
  it("recovery state retains the device on Redis failure", async () => {
    const { s } = await sealed();
    const spy = vi.spyOn(b.app.get(DialInRelay), "online").mockRejectedValue(Error("unavailable"));
    try {
      expect(await s.target()).toMatchObject({ serviceState: "retiring" });
    } finally {
      spy.mockRestore();
    }
  });
  it("recovery state reports mismatched intent and preserves uncertainty over missing access", async () => {
    const s = await recoverLocalSession();
    const { placement: p } = await loseInstallReply(s, false);
    await sql`UPDATE capybara.device_host_services SET placement_id=${randomUUID()} WHERE org_id=${orgId} AND placement_id=${p.placement_id}`.execute(
      db,
    );
    expect(await s.target()).toMatchObject({ serviceState: "stop_unconfirmed" });
    await expect(s.click(a)).rejects.toMatchObject({ code: "host_service_stop_unconfirmed" });
    await sql`UPDATE capybara.device_owner_consents SET revoked_at=now(),revoked_reason='owner' WHERE org_id=${orgId} AND device_id=${s.deviceId} AND kind='hostServices' AND revoked_at IS NULL`.execute(
      db,
    );
    expect(await s.target()).toMatchObject({ serviceState: "stop_unconfirmed" });
    expect((await s.fresh()).json().error.code).toBe("conversation.local_service_stop_unconfirmed");
  });
  it("recovery state does not suggest granting access to a signed-out machine", async () => {
    const s = await recoverLocalSession();
    await sql`UPDATE capybara.devices SET logged_out_at=now() WHERE org_id=${orgId} AND id=${s.deviceId}`.execute(
      db,
    );
    expect((await s.target())?.serviceState).not.toBe("unauthorized");
  });
  it("recovery delivery records a visible failure on the first blocked send", async () => {
    const s = await sendSession();
    const provider = await withOrgScope(orgId, () =>
      b.app
        .get(ExtensionPointDefaults)
        .providerOf<ConversationTarget>(orgId, "conversation-target", "local-agents"),
    );
    if (!provider) throw Error("missing local target");
    const send = vi
      .spyOn(provider.impl, "send")
      .mockRejectedValue(new DeviceAccessError("host_service_stop_unconfirmed", "blocked"));
    try {
      const messageId = await s.send("cannot start");
      await waitFor(() => s.delivered(2));
      expect(send).toHaveBeenCalledTimes(1);
      expect(await s.results()).toEqual([
        { messageId, outcome: "unavailable", stopUnconfirmed: true },
      ]);
      expect(s.received).toHaveLength(1);
    } finally {
      send.mockRestore();
    }
  });
  it("recovery delivery drops only a proven unsent message", async () => {
    const s = await recoverLocalSession();
    const action = await withOrgScope(orgId, () =>
      classifyLocalMessageError(
        a.app.get(KernelDb),
        { orgId, conversationId: s.conversationId, call: "send", seq: 3 },
        { account_id: s.accountId, device_id: s.deviceId } as never,
        randomUUID(),
        false,
        undefined,
        new DeviceAccessError("host_service_stop_unconfirmed", "blocked"),
      ),
    );
    expect(action).toBe("drop");
  });
});
