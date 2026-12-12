import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { CapacityOverrides } from "../../src/extensions/isolated/capacity-overrides.js";
import { LaneDemandStore, MINUTE_MS } from "../../src/extensions/isolated/demand.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { SuperAdminLock } from "../../src/identity/super-admin.js";
import { CacheService } from "../../src/infra/cache/cache.service.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor, handlesFor } from "../helpers/identity.js";
import {
  ageSessionAuthentication,
  createOrg,
  gate,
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
let peerRedis: Redis;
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
  peerRedis = new Redis(redis.url);
  const handles = handlesFor(peerPool);
  peer = new CapacityOverrides(
    kernel.app.get(KernelConfigService),
    handles.db,
    handles.txHost,
    new CacheService(peerRedis, createLogger("error", { write: () => {} })),
    kernel.app.get(SuperAdminLock),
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
  peerRedis?.disconnect();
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

const generationKey = (name: string) => `cache:capacity-override-generation:${name}`;

async function capacityWriteState() {
  const [rows, audit, generation] = await Promise.all([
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
    peerRedis.get(generationKey(plugin)),
  ]);
  return { rows, audit, generation };
}

it("shares cache invalidation and audits PAT and Platform quota adjustments in either direction", async () => {
  expect(await peer.readFor(plugin, orgA)).toEqual({ extension: null, org: null });
  expect(await peerRedis.get(generationKey(plugin))).toMatch(/^[0-9a-f-]{36}$/);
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
  expect(dedicatedState.generation).not.toBeNull();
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

it("keeps the prior cache and audit state when an outer transaction rolls back", async () => {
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

it.each(["read error", "missing key"])(
  "ignores generation-zero capacity entries on a generation %s",
  async (fault) => {
    const name = `capacity-generation-${fault.replace(" ", "-")}`;
    const key = generationKey(name);
    const service = kernel.app.get(CapacityOverrides);
    // Keep a stale value in the slot previously used when the generation was unavailable.
    await peerRedis.set(key, "0");
    expect(await peer.readFor(name)).toEqual({ extension: null, org: null });
    await service.patch(name, null, { maxLanesPerGroup: 8 }, { accountId: adminId });
    if (fault === "missing key") expect(await peerRedis.del(key)).toBe(1);

    const read = peerRedis.get.bind(peerRedis);
    const get = vi.spyOn(peerRedis, "get");
    if (fault === "read error") get.mockRejectedValueOnce(new Error("generation GET failed"));
    const set = vi.spyOn(peer.cacheService, "setJson");
    try {
      expect(await peer.readFor(name)).toEqual({
        extension: { maxLanesPerGroup: 8 },
        org: null,
      });
      if (fault === "read error") {
        expect(get.mock.calls).toEqual([[key]]);
        expect(set).not.toHaveBeenCalled();
      } else {
        expect(await read(key)).toMatch(/^[0-9a-f-]{36}$/);
        expect(set).toHaveBeenCalledTimes(1);
      }
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  },
);

it("keeps a read that finishes after commit from refilling the current cache entry", async () => {
  const name = "capacity-stale-read-fixture";
  const service = kernel.app.get(CapacityOverrides);
  await service.patch(name, null, { maxLanesPerGroup: 3 }, { accountId: adminId });
  const cache = peer.cacheService;
  const setJson = cache.setJson.bind(cache);
  const reachedCache = gate();
  const finishRead = gate();
  const set = vi.spyOn(cache, "setJson").mockImplementationOnce(async (...args) => {
    reachedCache.open();
    await finishRead.promise;
    await setJson(...args);
  });
  const stale = peer.readFor(name);
  try {
    await Promise.race([
      reachedCache.promise,
      stale.then(() => {
        throw new Error("Read finished before reaching the cache write");
      }),
    ]);
    await service.patch(name, null, { maxLanesPerGroup: 8 }, { accountId: adminId });
  } finally {
    finishRead.open();
    await stale.finally(() => set.mockRestore());
  }

  expect(await stale).toEqual({ extension: { maxLanesPerGroup: 3 }, org: null });
  expect(await peer.readFor(name)).toEqual({ extension: { maxLanesPerGroup: 8 }, org: null });
  await service.patch(name, null, { maxLanesPerGroup: null }, { accountId: adminId });
  expect(await peer.readFor(name)).toEqual({ extension: null, org: null });
});

it("reads the generation and cache entry initialized by a competing replica", async () => {
  const name = "capacity-competing-initializer";
  const key = generationKey(name);
  const winner = "competing-generation";
  const rows = { extension: { maxLanesPerGroup: 11 }, org: null };
  const cache = kernel.app.get(CapacityOverrides).cacheService;
  const get = peerRedis.get.bind(peerRedis);
  const reads = vi.spyOn(peerRedis, "get").mockImplementationOnce(async (...args) => {
    const value = await get(...args);
    await cache.set(key, winner, 60);
    await cache.setJson(`capacity-overrides:${JSON.stringify([name, null, winner])}`, rows, 15);
    return value;
  });
  try {
    expect(await peer.readFor(name)).toEqual(rows);
    expect(await get(key)).toBe(winner);
  } finally {
    reads.mockRestore();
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

it("treats a malformed scope as inherited without discarding the other scope", async () => {
  const name = "capacity-fallback-fixture";
  await db
    .insertInto("extension_capacity_overrides")
    .values([
      { plugin: name, org_id: null, overrides: '{"maxLanesPerGroup":3}' },
      { plugin: name, org_id: orgB, overrides: '{"maxShare":7}' },
    ])
    .execute();
  expect(await peer.readFor(name, orgB)).toEqual({
    extension: { maxLanesPerGroup: 3 },
    org: null,
  });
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
