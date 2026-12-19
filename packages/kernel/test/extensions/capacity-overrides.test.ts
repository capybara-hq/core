import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  CapacityOverrides,
  InvalidOrgCapacityOverride,
} from "../../src/extensions/isolated/capacity-overrides.js";
import { OrgCapacityOverride } from "../../src/extensions/isolated/capacity-overrides.schemas.js";
import { LaneDemandStore, MINUTE_MS } from "../../src/extensions/isolated/demand.js";
import * as isolationMetrics from "../../src/extensions/isolated/metrics.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { SuperAdminLock } from "../../src/identity/super-admin.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_ROOT_LOGGER } from "../../src/infra/tokens.js";
import type { KernelLogger } from "../../src/log.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor, handlesFor } from "../helpers/identity.js";
import {
  ageSessionAuthentication,
  createOrg,
  PW,
  type Req,
  reauthenticate,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { inTestOperationScope } from "../platform/operation-scope.js";

const plugin = "fake-context";
const path = `/api/v1/admin/extensions/${plugin}/capacity`;
let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let peerPool: ReturnType<typeof createDb>;
let kernel: TestKernel;
let db: KernelSchemaDb;
let peerDb: KernelSchemaDb;
let peer: CapacityOverrides;
let admin: Req;
let adminId: string;
let orgA: string;
let orgB: string;
let token: { token: string; record: { id: string } };

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 3);
  db = kernelDb(raw);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      { db: { rls: "enforce" }, roles: ["api"], extensions: [fakeExtensionEntry(plugin)] },
    ),
  );
  const cfg = kernel.app.get(KernelConfigService).get();
  peerPool = createDb(cfg.db.url, 2, () => {}, { rls: "enforce" });
  peerDb = kernelDb(peerPool);
  const handles = handlesFor(peerPool);
  peer = new CapacityOverrides(
    kernel.app.get(KernelConfigService),
    handles.db,
    handles.txHost,
    kernel.app.get(SuperAdminLock),
    kernel.app.get<KernelLogger>(KERNEL_ROOT_LOGGER),
  );
  adminId = (
    await accountsFor(db).createLocal({
      login: "capacity-admin",
      password: PW,
      displayName: "Platform",
      superAdmin: true,
    })
  ).id;
  admin = await session(kernel, "capacity-admin");
  [orgA, orgB] = await Promise.all([
    createOrg(admin, "Capacity A"),
    createOrg(admin, "Capacity B"),
  ]);
  token = await asPlatform("capacity test creates a PAT", () =>
    kernel.app.get(ApiTokenService).createPersonal(adminId, { name: "capacity-test" }),
  );
});

afterAll(async () => {
  await kernel?.close();
  await Promise.all([peerPool?.destroy(), raw?.destroy()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

function pat(method: "PATCH" | "PUT", url: string, payload: Record<string, unknown>) {
  return kernel.http.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${token.token}` },
  });
}

async function runOperation(id: string, input: unknown) {
  const op = kernel.app.get(PlatformOperations).get(id);
  if (!op) throw new Error(`Missing operation ${id}`);
  const ctx = {
    orgId: orgA,
    actorAccountId: adminId,
    agentId: randomUUID(),
    conversationId: randomUUID(),
    runId: null,
    signal: new AbortController().signal,
  };
  return inTestOperationScope(op, ctx, () => op.run(op.input.parse(input), ctx));
}

async function capacityWriteState() {
  const [rows, audit] = await Promise.all([
    db
      .selectFrom("extension_capacity_overrides")
      .select(["org_id", "overrides"])
      .where("plugin", "=", plugin)
      .orderBy("org_id")
      .execute(),
    db
      .selectFrom("audit_events")
      .select("id")
      .where("action", "=", "extension.capacity_updated")
      .where("target", "=", plugin)
      .orderBy("id")
      .execute(),
  ]);
  return { rows, audit };
}

it("shares committed limits and audits PAT and Platform quota adjustments in either direction", async () => {
  expect(await peer.readFor(plugin, orgA)).toEqual({ extension: null, org: null });
  const orgPath = `${path}/orgs/${orgA}`;
  const first = await pat("PATCH", path, {
    laneClass: "stream",
    maxLanesPerGroup: 7,
    minWarmLanes: 0,
  });
  expect(first.statusCode, first.body).toBe(200);
  expect(await peer.readFor(plugin, orgA)).toEqual({
    extension: { laneClass: "stream", maxLanesPerGroup: 7, minWarmLanes: 0 },
    org: null,
  });

  const orgWrite = await pat("PATCH", orgPath, { weight: 4, maxShare: 0.4 });
  expect(orgWrite.statusCode, orgWrite.body).toBe(200);
  expect(await peer.readFor(plugin, orgA)).toMatchObject({ org: { weight: 4, maxShare: 0.4 } });
  expect(await peer.readFor(plugin, orgB)).toMatchObject({ org: null });
  expect(
    await runOperation("extensions.platform-set-org-capacity", {
      name: plugin,
      targetOrgId: orgA,
      weight: 9,
      maxShare: 0.7,
    }),
  ).toEqual({ overrides: { weight: 9, maxShare: 0.7 } });
  expect(
    await runOperation("extensions.platform-set-capacity", {
      name: plugin,
      laneClass: "standard",
      maxLanesPerGroup: 3,
      minWarmLanes: null,
    }),
  ).toEqual({ overrides: { laneClass: "standard", maxLanesPerGroup: 3 } });
  expect(await peer.readFor(plugin, orgA)).toEqual({
    extension: { laneClass: "standard", maxLanesPerGroup: 3 },
    org: { weight: 9, maxShare: 0.7 },
  });

  const audit = await db
    .selectFrom("audit_events")
    .select(["actor_account_id", "actor_token_id", "org_id", "detail"])
    .where("action", "=", "extension.capacity_updated")
    .where("target", "=", plugin)
    .execute();
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        actor_account_id: adminId,
        actor_token_id: token.record.id,
        org_id: null,
        detail: {
          via: "pat",
          before: null,
          after: { laneClass: "stream", maxLanesPerGroup: 7, minWarmLanes: 0 },
        },
      }),
      expect.objectContaining({
        actor_account_id: adminId,
        actor_token_id: null,
        org_id: orgA,
        detail: expect.objectContaining({
          via: "agent",
          operation: "extensions.platform-set-org-capacity",
          before: { weight: 4, maxShare: 0.4 },
          after: { weight: 9, maxShare: 0.7 },
        }),
      }),
    ]),
  );
});

it("requires browser step-up to return from dedicated to auto", async () => {
  expect((await pat("PATCH", path, { mode: "dedicated" })).statusCode).toBe(200);
  const dedicatedState = await capacityWriteState();
  const clear = await pat("PATCH", path, { mode: null, maxLanesPerGroup: 12 });
  expect(clear.json()).toMatchObject({ error: { code: "auth.reauth_browser_required" } });
  expect(await capacityWriteState()).toEqual(dedicatedState);
  const denied = await pat("PUT", `${path}/mode`, { mode: "auto" });
  expect(denied.json()).toMatchObject({ error: { code: "auth.session_required" } });
  expect(await capacityWriteState()).toEqual(dedicatedState);

  const orgPath = `${path}/orgs/${orgA}`;
  expect((await pat("PATCH", orgPath, { mode: "dedicated" })).statusCode).toBe(200);
  expect((await pat("PATCH", orgPath, { mode: null })).statusCode).toBe(200);

  await ageSessionAuthentication(db, adminId);
  const staleState = await capacityWriteState();
  const stale = await admin({ method: "PUT", url: `${path}/mode`, payload: { mode: "auto" } });
  expect(stale.json()).toMatchObject({ error: { code: "auth.reauth_required" } });
  expect(await capacityWriteState()).toEqual(staleState);
  await reauthenticate(admin);
  const unsupported = await admin({
    method: "PUT",
    url: `${path}/mode`,
    payload: { mode: "pooled" },
  });
  expect(unsupported.statusCode, unsupported.body).toBe(400);
  expect(await capacityWriteState()).toEqual(staleState);
  const automatic = await admin({ method: "PUT", url: `${path}/mode`, payload: { mode: "auto" } });
  expect(automatic.statusCode, automatic.body).toBe(200);
  expect((await pat("PATCH", orgPath, { mode: "dedicated" })).statusCode).toBe(200);
  const orgDedicatedState = await capacityWriteState();
  await expect(
    runOperation("extensions.platform-set-org-capacity", {
      name: plugin,
      targetOrgId: orgA,
      mode: null,
      weight: 11,
    }),
  ).rejects.toMatchObject({ code: "auth.reauth_browser_required" });
  expect(await capacityWriteState()).toEqual(orgDedicatedState);
  const inherit = await admin({
    method: "PUT",
    url: `${orgPath}/mode`,
    payload: { mode: "inherit" },
  });
  expect(inherit.statusCode, inherit.body).toBe(200);
  expect((await pat("PATCH", path, { mode: "dedicated" })).statusCode).toBe(200);
  const config = kernel.app.get(KernelConfigService);
  const current = config.get();
  const get = vi.spyOn(config, "get").mockReturnValue({
    ...current,
    extensionHost: {
      ...current.extensionHost,
      capacity: { ...current.extensionHost.capacity, lanes: { mode: "dedicated" } },
    },
  });
  try {
    const reset = await pat("PATCH", path, { mode: null });
    expect(reset.statusCode, reset.body).toBe(200);
  } finally {
    get.mockRestore();
  }
});

it("keeps the prior limits and audit state when an outer transaction rolls back", async () => {
  const before = await peer.readFor(plugin);
  const beforeWrite = await capacityWriteState();
  const service = kernel.app.get(CapacityOverrides);
  const rollback = new Error("roll back capacity");
  await expect(
    asPlatform("test capacity rollback", () =>
      kernel.app.get(TransactionHost).run(async () => {
        await service.patch(plugin, null, { maxLanesPerGroup: 27 }, { accountId: adminId });
        expect(await service.readFor(plugin)).toMatchObject({
          extension: { maxLanesPerGroup: 27 },
        });
        throw rollback;
      }),
    ),
  ).rejects.toBe(rollback);
  expect(await service.readFor(plugin)).toEqual(before);
  expect(await peer.readFor(plugin)).toEqual(before);
  expect(await capacityWriteState()).toEqual(beforeWrite);
});

it("applies stricter upgrade and lane limits on a peer without any invalidation", async () => {
  const name = "capacity-lost-invalidation";
  const service = kernel.app.get(CapacityOverrides);
  await service.patch(name, null, { maxLanesPerGroup: 8 }, { accountId: adminId });
  await service.patch(name, orgA, { maxUpgrades: 5 }, { accountId: adminId });
  expect(await peer.readFor(name, orgA)).toEqual({
    extension: { maxLanesPerGroup: 8 },
    org: { maxUpgrades: 5 },
  });
  // Commit the same row changes as the writer, with no after-commit work.
  await db
    .updateTable("extension_capacity_overrides")
    .set({ overrides: '{"maxUpgrades":0}' })
    .where("plugin", "=", name)
    .where("org_id", "=", orgA)
    .execute();
  await db
    .updateTable("extension_capacity_overrides")
    .set({ overrides: '{"maxLanesPerGroup":1}' })
    .where("plugin", "=", name)
    .where("org_id", "is", null)
    .execute();
  expect(await peer.readFor(name, orgA)).toEqual({
    extension: { maxLanesPerGroup: 1 },
    org: { maxUpgrades: 0 },
  });
  expect(await peer.readFor(name, orgB)).toEqual({ extension: { maxLanesPerGroup: 1 }, org: null });
});

it("inherits absent rows without decoding an absent org override", async () => {
  const decode = vi.spyOn(OrgCapacityOverride, "safeParse");
  try {
    expect(await peer.readFor(randomUUID(), orgA)).toEqual({ extension: null, org: null });
    expect(decode).not.toHaveBeenCalled();
  } finally {
    decode.mockRestore();
  }
});

it("forces RLS for deployment and per-org overrides", async () => {
  const name = "capacity-rls-fixture";
  await db
    .insertInto("extension_capacity_overrides")
    .values([
      { plugin: name, org_id: null, overrides: '{"maxLanesPerGroup":3}' },
      { plugin: name, org_id: orgA, overrides: '{"weight":2}' },
      { plugin: name, org_id: orgB, overrides: '{"maxShare":0.7}' },
    ])
    .execute();
  const rows = () =>
    peerDb
      .selectFrom("extension_capacity_overrides")
      .select("org_id")
      .where("plugin", "=", name)
      .execute();
  expect(await withOrgScope(orgA, rows)).toEqual([{ org_id: orgA }]);
  expect(await withOrgScope(orgB, rows)).toEqual([{ org_id: orgB }]);
  expect(await asPlatform("test platform capacity scope", rows)).toHaveLength(3);
  await expect(
    withOrgScope(orgB, () =>
      peerDb
        .insertInto("extension_capacity_overrides")
        .values({
          plugin: "capacity-rls-denied",
          org_id: orgA,
          overrides: "{}",
        })
        .execute(),
    ),
  ).rejects.toThrow(/row-level security/);
  const policy = await sql<{ enabled: boolean; forced: boolean }>`
    SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
    FROM pg_class WHERE oid = 'capybara.extension_capacity_overrides'::regclass
  `.execute(raw);
  expect(policy.rows).toEqual([{ enabled: true, forced: true }]);
});

it("keeps independent limits and uses dedicated for an unsupported stored preference", async () => {
  const name = "capacity-mode-fixture";
  await db
    .insertInto("extension_capacity_overrides")
    .values({
      plugin: name,
      org_id: null,
      overrides: '{"mode":"pooled","maxLanesPerGroup":3}',
    })
    .execute();
  expect((await peer.readFor(name)).extension).toEqual({ mode: "dedicated", maxLanesPerGroup: 3 });
});

it("refuses a corrupt org override without affecting other orgs, plugins or deployment reads", async () => {
  const name = "capacity-corrupt-fixture";
  await db
    .insertInto("extension_capacity_overrides")
    .values([
      { plugin: name, org_id: null, overrides: '{"maxLanesPerGroup":3}' },
      {
        plugin: name,
        org_id: orgB,
        overrides: '{"maxUpgrades":0,"maxShare":7,"bad":"private-canary"}',
      },
    ])
    .execute();
  const invalid = vi.spyOn(isolationMetrics, "recordInvalidOrgOverride");
  const log = vi
    .spyOn(kernel.app.get<KernelLogger>(KERNEL_ROOT_LOGGER), "error")
    .mockImplementation(() => {});
  try {
    await expect(peer.readFor(name, orgB)).rejects.toMatchObject({
      code: "extension.admission_refused",
      message: expect.stringContaining("maxUpgrades"),
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("capacity"), {
      plugin: name,
      orgId: orgB,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-canary");
    expect(await peer.readFor(name, orgA)).toEqual({
      extension: { maxLanesPerGroup: 3 },
      org: null,
    });
    expect(await peer.readFor(name)).toEqual({ extension: { maxLanesPerGroup: 3 }, org: null });
    expect(await peer.readFor("other-plugin", orgB)).toEqual({ extension: null, org: null });
    expect(invalid).toHaveBeenCalledExactlyOnceWith(name);
  } finally {
    log.mockRestore();
    invalid.mockRestore();
  }
});

it("leaves a deferred corrupt org override unreported until its consumer reports it (#2308)", async () => {
  const name = "capacity-corrupt-deferred";
  await db
    .insertInto("extension_capacity_overrides")
    .values({ plugin: name, org_id: orgB, overrides: '{"maxUpgrades":0,"bad":"private-canary"}' })
    .execute();
  const invalid = vi.spyOn(isolationMetrics, "recordInvalidOrgOverride");
  const log = vi
    .spyOn(kernel.app.get<KernelLogger>(KERNEL_ROOT_LOGGER), "error")
    .mockImplementation(() => {});
  try {
    const error = await peer.readFor(name, orgB, { deferReport: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidOrgCapacityOverride);
    expect(error).toMatchObject({ code: "extension.admission_refused" });
    // a cold admission whose grant is then denied drops it here: nothing was logged or counted
    expect(log).not.toHaveBeenCalled();
    expect(invalid).not.toHaveBeenCalled();
    (error as InvalidOrgCapacityOverride).report();
    (error as InvalidOrgCapacityOverride).report();
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("capacity"), {
      plugin: name,
      orgId: orgB,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-canary");
    expect(invalid).toHaveBeenCalledExactlyOnceWith(name);
  } finally {
    log.mockRestore();
    invalid.mockRestore();
  }
});

it("requires a complete dedicated repair and makes the restored limit visible to a peer", async () => {
  const orgPath = `${path}/orgs/${orgB}`;
  await db
    .insertInto("extension_capacity_overrides")
    .values({ plugin, org_id: orgB, overrides: '{"maxUpgrades":0,"weight":"private-canary"}' })
    .execute();
  const before = await capacityWriteState();
  const view = await admin({ method: "GET", url: orgPath });
  expect(view.statusCode).toBe(409);
  expect(view.json().error.message).toContain("PATCH");
  expect(view.body).not.toContain("private-canary");
  const limits = { weight: 1, maxShare: 0.25, maxUpgrades: 0 };
  for (const patch of [
    { weight: 2 },
    { ...limits, mode: null },
    { mode: "dedicated", weight: 1, maxShare: 0.25 },
  ]) {
    expect((await pat("PATCH", orgPath, patch)).statusCode).toBe(409);
  }
  expect(await capacityWriteState()).toEqual(before);
  await expect(peer.readFor(plugin, orgB)).rejects.toMatchObject({
    code: "extension.admission_refused",
  });
  const repair = { ...limits, mode: "dedicated" };
  expect((await pat("PATCH", orgPath, repair)).statusCode).toBe(200);
  expect((await peer.readFor(plugin, orgB)).org).toEqual(repair);
  const event = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("action", "=", "extension.capacity_updated")
    .where("target", "=", plugin)
    .where("org_id", "=", orgB)
    .orderBy("at", "desc")
    .executeTakeFirstOrThrow();
  expect(event.detail).toMatchObject({ beforeInvalid: true, after: repair });
  expect(JSON.stringify(event.detail)).not.toContain("private-canary");
});

it("merges replica demand only within the same minute and keeps org rows isolated", async () => {
  const store = kernel.app.get(LaneDemandStore);
  const revision = "test-demand";
  const now = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS - MINUTE_MS;
  const report = (orgId: string, unary: number, stream: number, replicas: number, at: number) =>
    store.write(
      [
        {
          plugin,
          revision,
          replicas,
          samples: [{ mode: "org", orgId, demand: { unary, stream } }],
        },
      ],
      at,
    );
  await Promise.all([
    report(orgA, 8, 2, 2, now),
    report(orgA, 5, 8, 2, now),
    report(orgB, 12, 0, 1, now),
  ]);
  expect(await store.read(plugin, revision, 8)).toEqual(
    expect.arrayContaining([
      { mode: "org", orgId: orgA, demand: { unary: 16, stream: 16 } },
      { mode: "org", orgId: orgB, demand: { unary: 12, stream: 0 } },
    ]),
  );
  await report(orgA, 3, 0, 2, now + MINUTE_MS);
  await report(orgA, 80, 40, 2, now);
  const visible = await withOrgScope(orgA, () =>
    peerDb
      .selectFrom("extension_lane_demand")
      .where("revision", "=", revision)
      .select(["org_id", "unary_demand", "stream_demand"])
      .execute(),
  );
  expect(visible).toEqual([{ org_id: orgA, unary_demand: 6, stream_demand: 0 }]);
});
