import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceAccessError, DeviceServiceSpec } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { MachineConsents } from "../../src/dial-in/machine-consent.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { oweLoopbackRefreshes } from "../../src/sandbox/loopback-grant-records.js";
import {
  LOOPBACK_REFRESH_JOB,
  type LoopbackGrantKey,
  LoopbackGrants,
  LoopbackLimitError,
  loopbackRefreshJobId,
} from "../../src/sandbox/loopback-grants.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { BROWSER_SERVICE } from "../../src/sandbox/service-networks.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import { readFakeSandboxOps } from "../fixtures/plugins/device-fake/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor, kernelTransaction } from "../helpers/identity.js";
import { seedOutsideConsent } from "../helpers/installed-evidence.js";
import { LOOPBACK_PROVIDER, registerLoopbackProvider } from "../helpers/loopback-provider.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * Loopback port grants (browser loopback port grants design §4, §6): the grant records, their
 * 24-hour expiry, the per-service port cap, revocation with a deleted conversation and with an
 * outside-sandbox ceiling switched off, each owing a `device-loopback-refresh` that sends the
 * service baseline to the device. Private ports travel only in scoped snapshots.
 */

const SERVICE = "fake-ext.echo";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let sandboxRoot: string;
let ownerId: string;
let orgId: string;
let grants: LoopbackGrants;
/** While true, every kernel add to the maintenance queue fails (the fast path delivers nothing). */
let failing = false;

let echo: Uint8Array;
const spec = (): DeviceServiceSpec => ({
  name: SERVICE,
  runtime: "node",
  entry: "echo.mjs",
  args: [],
  files: { "echo.mjs": echo },
});

beforeAll(async () => {
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-loopback-grants-"));
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  echo = new Uint8Array(
    await readFile(
      fileURLToPath(new URL("../fixtures/services/echo-service.mjs", import.meta.url)),
    ),
  );
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        devices: { network: { mode: "open" } },
        extensions: [
          MODEL_FAKE,
          fileURLToPath(new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url)),
        ],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
      },
    ),
    {
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => failing && queue === MAINTENANCE_QUEUE_NAME,
        },
      ],
    },
  );
  grants = k.app.get(LoopbackGrants);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  registerLoopbackProvider(k.app.get(DeviceProviders), sandboxRoot);
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

interface Setup {
  enrollment: Awaited<ReturnType<typeof seedOutsideConsent>>;
  accountId: string;
  req: Req;
  deviceId: string;
  conversationId: string;
}
let s: Setup;

/** A member with a `device-fake` device of their own and a conversation bound to it. */
beforeEach(async () => {
  failing = false;
  await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id = ${orgId}`.execute(raw);
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const req = await session(k, login);
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: "Box",
      provider: LOOPBACK_PROVIDER,
    })
    .execute();
  const enrollment = await seedOutsideConsent(db, { orgId, deviceId, accountId });
  const agentId = await createAgent(req, orgId);
  const conversationId = await createConv(req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_id: deviceId })
    .where("id", "=", conversationId)
    .execute();
  s = { accountId, req, deviceId, conversationId, enrollment };
});

const use = (): SandboxUseContext => ({
  orgId,
  deviceId: s.deviceId,
  holderConversationId: s.conversationId,
  actor: { accountId: s.accountId, conversationId: s.conversationId },
});

const inOrg = <T>(call: () => Promise<T>) => withOrgScope(orgId, call);

afterEach(async () => {
  vi.restoreAllMocks();
  await db.deleteFrom("outbox").where("job_name", "=", LOOPBACK_REFRESH_JOB).execute();
  failing = false;
  await inOrg(() => k.app.get(DeviceServices).stop(use(), SERVICE, AbortSignal.timeout(30_000)));
});

const key = (port: number): LoopbackGrantKey => ({
  orgId,
  deviceId: s.deviceId,
  serviceId: SERVICE,
  rootConversationId: s.conversationId,
  port,
});

const grant = (port: number, serviceId = SERVICE) =>
  inOrg(() =>
    kernelTransaction(k, () =>
      grants.grantIn(
        { ...key(port), serviceId },
        { source: "owner-panel", actorAccountId: s.accountId },
      ),
    ),
  );

const refresh = (data: Parameters<LoopbackGrants["refresh"]>[0]) =>
  withOrgScope(data.orgId, () => grants.refresh(data, AbortSignal.timeout(30_000)));

const rows = () =>
  db
    .selectFrom("device_loopback_grants")
    .selectAll()
    .where("device_id", "=", s.deviceId)
    .orderBy("port")
    .execute();

const audits = (action: string) =>
  db
    .selectFrom("audit_events")
    .selectAll()
    .where("action", "=", action)
    .where("target", "=", s.deviceId)
    .execute();

const owed = (jobId: string) =>
  db
    .selectFrom("outbox")
    .selectAll()
    .where("queue", "=", MAINTENANCE_QUEUE_NAME)
    .where("job_id", "=", jobId)
    .execute();

/** Makes the device's owed refreshes due and delivers them. */
const drainRefreshes = async () => {
  failing = false;
  await db
    .updateTable("outbox")
    .set({ next_attempt_at: sql<Date>`now()` })
    .where("job_name", "=", LOOPBACK_REFRESH_JOB)
    .execute();
  await drainOutbox(k.app, { jobName: LOOPBACK_REFRESH_JOB });
};

/** A baseline refresh carries no conversation-wide union. Check the live records separately. */
const waitForRefresh = async (want: number[], minimum: number) => {
  await waitFor(
    async () => {
      const ops = await readFakeSandboxOps(sandboxRoot);
      const instances = new Set(
        ops
          .filter((l) => l[0] === "create" && l[2] === `cap-device-${s.deviceId}`)
          .map((l) => l[1]),
      );
      return (
        ops.filter((l) => l[0] === "service-if-running" && instances.has(l[1])).length >= minimum
      );
    },
    20_000,
    "the baseline refresh reached the running instance",
  );
  expect(await inOrg(() => grants.livePorts(orgId, s.deviceId, SERVICE))).toEqual(want);
};

describe("loopback port grants", () => {
  it("grants once per key and returns the live row on a repeat", async () => {
    const first = await grant(3999);
    const second = await grant(3999);
    expect(second.id).toBe(first.id);
    expect(first).toMatchObject({ port: 3999, source: "owner-panel", runId: null });
    const expiresIn = Date.parse(first.expiresAt) - Date.now();
    expect(expiresIn).toBeGreaterThan(23 * 3_600_000);
    expect(expiresIn).toBeLessThanOrEqual(24 * 3_600_000);
    expect(await audits("device.loopback_granted")).toHaveLength(1);
    expect(await inOrg(() => grants.livePorts(orgId, s.deviceId, SERVICE))).toEqual([3999]);
    expect(
      (await inOrg(() => grants.liveForRoot(orgId, s.deviceId, SERVICE, s.conversationId))).map(
        (r) => r.id,
      ),
    ).toEqual([first.id]);
    expect(await grant(5432)).toMatchObject({ port: 5432 });
    const db5432 = (await audits("device.loopback_granted")).find(
      (a) => (a.detail as { port?: number }).port === 5432,
    );
    expect(db5432?.detail).toMatchObject({ port: 5432, database: true });
    // a grant of a call names it; the rerun finds it
    const call = { runId: randomUUID(), callId: "c1", attempt: 1 };
    const byCall = await inOrg(() =>
      kernelTransaction(k, () =>
        grants.grantIn(key(4000), { source: "full-access", actorAccountId: null, call }),
      ),
    );
    expect(await inOrg(() => grants.forCall(call.runId, call.callId))).toEqual(byCall);
    expect(await inOrg(() => grants.revoke(key(4000), s.accountId))).toBe(true);
    expect(await inOrg(() => grants.revoke(key(4000), s.accountId))).toBe(false);
    expect(await inOrg(() => grants.forCall(call.runId, call.callId))).toBeNull();
  });

  it("expires after 24 hours: the expiry pass revokes and owes a refresh", async () => {
    const g = await grant(3999);
    failing = true;
    await sql`UPDATE capybara.device_loopback_grants SET expires_at = now() - interval '1 second'
      WHERE id = ${g.id}`.execute(raw);
    expect(await inOrg(() => grants.livePorts(orgId, s.deviceId, SERVICE))).toEqual([]);
    // the worker's own expiry tick may sweep it first: assert the outcome, not who swept it
    expect(await grants.expireDue()).toBeLessThanOrEqual(1);
    const [row] = await rows();
    expect(row?.revoke_reason).toBe("expired");
    expect(row?.revoked_at).not.toBeNull();
    const [job] = await owed(loopbackRefreshJobId(s.deviceId, SERVICE, `r${g.id}`));
    expect(job).toMatchObject({
      job_name: LOOPBACK_REFRESH_JOB,
      org_id: orgId,
      data: { orgId, deviceId: s.deviceId, serviceId: SERVICE },
    });
    // a grant of the same key after the expiry is a new one
    failing = false;
    expect((await grant(3999)).id).not.toBe(g.id);
  });

  it("the expiry pass deletes grant rows that ended more than 30 days ago", async () => {
    const old = await grant(3999);
    const recent = await grant(4000);
    const live = await grant(4001);
    failing = true;
    await sql`UPDATE capybara.device_loopback_grants
      SET revoked_at = now() - interval '31 days', revoke_reason = 'revoked'
      WHERE id = ${old.id}`.execute(raw);
    await sql`UPDATE capybara.device_loopback_grants
      SET revoked_at = now() - interval '29 days', revoke_reason = 'expired'
      WHERE id = ${recent.id}`.execute(raw);
    // the worker's own tick may purge it first: assert the outcome, not who purged it
    await grants.expireDue();
    expect((await rows()).map((r) => r.id)).toEqual([recent.id, live.id]);
    // the audit log keeps the purged grant
    expect(
      (await audits("device.loopback_granted")).some(
        (a) => (a.detail as { grantId?: string }).grantId === old.id,
      ),
    ).toBe(true);
  });

  it("refuses a 33rd live port with loopback_limit", async () => {
    for (let p = 1; p <= 32; p++) await grant(10_000 + p);
    const err = await grant(20_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoopbackLimitError);
    expect((err as DeviceAccessError).code).toBe("loopback_limit");
    expect((err as Error).message).toMatch(/revoke one/);
    // a repeat of a live grant adds nothing to the set
    expect(await grant(10_001)).toMatchObject({ port: 10_001 });
    expect(await inOrg(() => grants.livePorts(orgId, s.deviceId, SERVICE))).toHaveLength(32);
  });

  it("revokes a deleted conversation's grants in the deleting transaction", async () => {
    await withOrgScope(orgId, () =>
      k.app.get(DeviceServices).ensure(use(), spec(), AbortSignal.timeout(30_000)),
    );
    const g = await grant(3999);
    await drainRefreshes();
    await waitForRefresh([3999], 1);
    failing = true;
    const res = await s.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/conversations/${s.conversationId}`,
    });
    expect(res.statusCode, res.body).toBe(204);
    const [row] = await rows();
    expect(row?.revoke_reason).toBe("conversation-deleted");
    expect(await owed(loopbackRefreshJobId(s.deviceId, SERVICE, `r${g.id}`))).toHaveLength(1);
    expect(await audits("device.loopback_revoked")).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ reason: "conversation-deleted" }),
      }),
    ]);
    await drainRefreshes();
    await waitForRefresh([], 2);
  });

  it("queues the existing refresh job for reviewed starts without loopback grants", async () => {
    await withOrgScope(orgId, () =>
      k.app.get(DeviceServices).ensure(use(), spec(), AbortSignal.timeout(30_000)),
    );
    await db
      .insertInto("audit_events")
      .values([
        {
          org_id: orgId,
          action: "device.service_started",
          target: s.deviceId,
          detail: JSON.stringify({ serviceId: SERVICE }),
        },
        {
          org_id: orgId,
          action: "device.service_launch_authorized",
          target: s.deviceId,
          detail: JSON.stringify({ serviceId: SERVICE }),
        },
        {
          org_id: orgId,
          action: "device.service_started",
          target: s.deviceId,
          detail: JSON.stringify({ serviceId: "invalid name" }),
        },
      ])
      .execute();
    failing = true;
    const deviceScope = { level: "org" as const, orgId };
    const outbox = k.app.get(OutboxService);
    await withOrgScope(orgId, () =>
      kernelTransaction(k, () => oweLoopbackRefreshes(db, outbox, deviceScope, "reach-test", true)),
    );
    const jobs = await owed(loopbackRefreshJobId(s.deviceId, SERVICE, "reach-test"));
    expect(jobs).toHaveLength(1);
    const [record] = jobs;
    expect(record?.data).toEqual({
      orgId,
      deviceId: s.deviceId,
      serviceId: SERVICE,
      change: "reach-test",
    });
  });

  it.each(["owner withdrawal", "lower ceiling", "machine reduction"] as const)(
    "ends loopback grants immediately on %s even when refreshes cannot run",
    async (change) => {
      failing = true;
      const { deviceId, accountId, conversationId, enrollment } = s;
      const { machineId, epoch } = enrollment;
      const browser = await grant(3998, BROWSER_SERVICE);
      const other = await grant(3999);
      const generation = randomUUID();
      const now = Date.now();
      const scope = { scopeId: randomUUID(), conversationId, idleExpiresAt: now + 600000 };
      await db
        .insertInto("device_service_networks")
        .values({
          org_id: orgId,
          device_id: deviceId,
          account_id: accountId,
          machine_id: machineId,
          epoch,
          service: BROWSER_SERVICE,
          revision: 1,
          generation,
          pending: false,
          expires_at: new Date(now + 55000),
          provenance: "test",
          confirmed: JSON.stringify([scope]),
          scopes: JSON.stringify([
            {
              ...scope,
              authority: "test",
              lastUsedAt: now,
              hosts: ["intranet.example:443"],
              loopbackPorts: [{ port: browser.port, expiresAt: Date.parse(browser.expiresAt) }],
            },
          ]),
        })
        .execute();
      const url = `/api/v1/orgs/${orgId}/devices/${deviceId}`;
      const decision = { ...enrollment, ceilingRevision: 1 };
      const consent = { ...decision, kind: "outsideSandbox" };
      const report = (revision: number, outsideSandbox: boolean) =>
        inOrg(() =>
          k.app
            .get(MachineConsents)
            .record(machineId, { epoch, revision, outsideSandbox, hostServices: false }),
        );
      if (change === "machine reduction") {
        expect(await report(2, false)).toBe(true);
      } else {
        const withdrawal = change === "owner withdrawal";
        const res = await s.req(
          withdrawal
            ? {
                method: "DELETE",
                url: `${url}/machine-consents`,
                payload: { ...consent, expectedRevision: 1 },
              }
            : {
                method: "POST",
                url: `${url}/lower-ceiling`,
                payload: { ...decision, outsideSandbox: false },
              },
        );
        expect(res.statusCode, res.body).toBe(withdrawal ? 204 : 201);
      }
      expect((await rows()).map((r) => r.revoke_reason)).toEqual([
        "outside-sandbox-off",
        "outside-sandbox-off",
      ]);
      expect(await audits("device.loopback_revoked")).toHaveLength(2);
      for (const [service, row] of [
        [BROWSER_SERVICE, browser],
        [SERVICE, other],
      ] as const)
        expect(await owed(loopbackRefreshJobId(deviceId, service, `r${row.id}`))).toHaveLength(1);
      const network = await db
        .selectFrom("device_service_networks")
        .select(["generation", "pending"])
        .where("device_id", "=", deviceId)
        .executeTakeFirstOrThrow();
      expect(network.pending).toBe(true);
      expect(network.generation).not.toBe(generation);
      expect(await owed(`service-network-${network.generation}`)).toHaveLength(1);
      // A panel request can reach its write transaction after a successful earlier preview.
      await expect(grant(4000)).rejects.toMatchObject({ code: "loopback_unavailable" });
      if (change === "owner withdrawal") {
        const enabled = await s.req({
          method: "POST",
          url: `${url}/machine-consents`,
          payload: { ...consent, expectedRevision: 2 },
        });
        expect(enabled.statusCode, enabled.body).toBe(201);
      } else if (change === "machine reduction") expect(await report(3, true)).toBe(true);
      expect(await inOrg(() => grants.livePorts(orgId, deviceId, BROWSER_SERVICE))).toEqual([]);
      expect(await inOrg(() => grants.livePorts(orgId, deviceId, SERVICE))).toEqual([]);
    },
  );

  it("a delayed refresh preserves a fresh grant after the owner enables access again", async () => {
    failing = true;
    const {
      deviceId,
      enrollment: { machineId, epoch },
    } = s;
    const report = (revision: number, outsideSandbox: boolean) =>
      inOrg(() =>
        k.app
          .get(MachineConsents)
          .record(machineId, { epoch, revision, outsideSandbox, hostServices: false }),
      );
    const original = await grant(3999);
    expect(await report(2, false)).toBe(true);
    const facts = k.app.get(PermissionFacts);
    const read = facts.deviceSandboxFacts.bind(facts);
    // The old refresh resumes with its original refusal after both intervening commits.
    vi.spyOn(facts, "deviceSandboxFacts").mockImplementationOnce(async (...args) => {
      const disabled = await read(...args);
      expect(disabled.box.loopbackPorts).toBe(false);
      expect(await report(3, true)).toBe(true);
      // Raising the machine ceiling cannot restore the previous owner decision.
      await expect(grant(3999)).rejects.toMatchObject({ code: "loopback_unavailable" });
      const enabled = await s.req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}/machine-consents`,
        payload: {
          machineId,
          epoch,
          kind: "outsideSandbox",
          ceilingRevision: 3,
          expectedRevision: 1,
        },
      });
      expect(enabled.statusCode, enabled.body).toBe(201);
      expect((await grant(3999)).id).not.toBe(original.id);
      return disabled;
    });
    await refresh({ orgId, deviceId, serviceId: SERVICE, change: `r${original.id}` });
    expect(await inOrg(() => grants.livePorts(orgId, deviceId, SERVICE))).toEqual([3999]);
    expect(await audits("device.loopback_revoked")).toHaveLength(1);
  });

  it("public narrowing preserves owner ports until refresh observes owner withdrawal", async () => {
    await withOrgScope(orgId, () =>
      k.app.get(DeviceServices).ensure(use(), spec(), AbortSignal.timeout(30_000)),
    );
    // Keep delivery outstanding after the first refresh to exercise redelivery after withdrawal.
    failing = true;
    const issued = await grant(3999);
    const change = `g${issued.id}`;
    await refresh({ orgId, deviceId: s.deviceId, serviceId: SERVICE, change });
    await waitForRefresh([3999], 1);
    // The policy narrows a separate provider-run device in the same organization.
    await db
      .insertInto("devices")
      .values({
        id: randomUUID(),
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: s.accountId,
        name: "Provider device",
        provider: "device-fake",
      })
      .execute();
    const settings = await inOrg(() =>
      k.app.get(OrgSettingsService).updateAndView(orgId, { deviceNetwork: { hosts: [] } }, ownerId),
    );
    expect(settings.effectiveNetwork).toEqual({ mode: "allowlist", hosts: [] });
    const jobs = await db
      .selectFrom("outbox")
      .select(["job_id", "data"])
      .where("job_name", "=", LOOPBACK_REFRESH_JOB)
      .where("org_id", "=", orgId)
      .execute();
    const ceiling = jobs.filter((j) =>
      j.job_id.startsWith(`dlr-${s.deviceId}-${SERVICE}-corg-${orgId}-`),
    );
    expect(ceiling).toEqual([]);
    expect(
      jobs.filter((job) => job.job_id === loopbackRefreshJobId(s.deviceId, SERVICE, change)),
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ orgId, deviceId: s.deviceId, serviceId: SERVICE, change }),
      }),
    ]);
    expect(await inOrg(() => grants.livePorts(orgId, s.deviceId, SERVICE))).toEqual([3999]);
    expect(await audits("device.loopback_revoked")).toEqual([]);
    // The queued grant refresh must recheck owner consent on delivery.
    await db
      .updateTable("device_owner_consents")
      .set({ revoked_at: new Date(), revoked_reason: "owner" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", s.deviceId)
      .execute();
    expect((await rows())[0]?.revoke_reason).toBeNull();
    await drainRefreshes();
    await waitForRefresh([], 2);
    expect((await rows())[0]?.revoke_reason).toBe("outside-sandbox-off");
    expect(await audits("device.loopback_revoked")).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ reason: "outside-sandbox-off" }),
      }),
    ]);
  });

  it("refuses a grant on a deleted or non-root conversation", async () => {
    await db
      .updateTable("conversations")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", s.conversationId)
      .execute();
    await expect(grant(3999)).rejects.toMatchObject({ code: "conversation.not_found" });
    expect(await rows()).toEqual([]);
  });

  it("a grant waiting on a concurrent deletion sees it and is refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    // the deletion holds the conversation row until the grant waits for it
    const deletion = raw.transaction().execute(async (trx) => {
      await sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${s.conversationId}`.execute(
        trx,
      );
      locked();
      await gate;
    });
    await holding;
    const granting = grant(3999).catch((e: unknown) => e);
    try {
      await waitFor(
        async () => {
          const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%conversations%for share%'`.execute(
            raw,
          );
          return (r.rows[0]?.n ?? 0) > 0;
        },
        20_000,
        "the grant waiting for the conversation row",
      );
    } finally {
      release();
      await deletion;
    }
    expect(await granting).toMatchObject({ code: "conversation.not_found" });
    expect(await rows()).toEqual([]);
  });

  it("retires grants when the effective provider declaration no longer permits loopback", async () => {
    await withOrgScope(orgId, () =>
      k.app.get(DeviceServices).ensure(use(), spec(), AbortSignal.timeout(30_000)),
    );
    await grant(3999);
    await drainRefreshes();
    await waitForRefresh([3999], 1);
    const facts = k.app.get(PermissionFacts);
    const real = facts.deviceSandboxFacts.bind(facts);
    vi.spyOn(facts, "deviceSandboxFacts").mockImplementation(async (...a) => {
      const r = await real(...a);
      return {
        ...r,
        box: { ...r.box, loopbackPorts: false },
      };
    });
    await refresh({ orgId, deviceId: s.deviceId, serviceId: SERVICE });
    expect((await rows())[0]?.revoke_reason).toBe("outside-sandbox-off");
    expect(await audits("device.loopback_revoked")).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ cause: "provider-support" }) }),
    ]);
    await waitForRefresh([], 2);
  });

  it("a failed send owes a delayed follow-up until one lands", async () => {
    const g = await grant(3999);
    failing = true;
    const services = k.app.get(DeviceServices);
    vi.spyOn(services, "refreshLoopback").mockRejectedValueOnce(new Error("machine unreachable"));
    const change = `r${g.id}`;
    await refresh({ orgId, deviceId: s.deviceId, serviceId: SERVICE, change });
    const [first] = await owed(loopbackRefreshJobId(s.deviceId, SERVICE, `${change}-t1`));
    expect(first).toMatchObject({
      data: { orgId, deviceId: s.deviceId, serviceId: SERVICE, change, followUp: 1 },
    });
    expect(new Date(first?.run_at as Date).getTime()).toBeGreaterThan(Date.now());
    // a follow-up that fails again owes the next one
    vi.spyOn(services, "refreshLoopback").mockRejectedValueOnce(new Error("machine unreachable"));
    await refresh(first?.data as never);
    expect(await owed(loopbackRefreshJobId(s.deviceId, SERVICE, `${change}-t2`))).toHaveLength(1);
  });

  it("revokes a deleted device's grants in the deleting transaction", async () => {
    const g = await grant(3999);
    failing = true;
    await withOrgScope(orgId, () =>
      k.app.get(DevicesService).remove(orgId, s.accountId, s.deviceId),
    );
    const [row] = await rows();
    expect(row?.revoke_reason).toBe("revoked");
    expect(await owed(loopbackRefreshJobId(s.deviceId, SERVICE, `r${g.id}`))).toHaveLength(1);
    expect(await audits("device.loopback_revoked")).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ cause: "device-deleted" }) }),
    ]);
  });
});
