import { createHash } from "node:crypto";
import { PERMISSION_CATALOG_VERSION } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { HostIsolation } from "../../src/extensions/execution-realm.js";
import { HOST_NO_ISOLATION_KEY } from "../../src/extensions/execution-realm.js";
import { ReplicaIsolationStore } from "../../src/extensions/isolated/status.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import {
  ForcingKeyRetirement,
  forcingKeyPoint,
  retirableForcingKey,
} from "../../src/extensions/realm-retirement.js";
import {
  type ExecutionRealm,
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { GRANT_REVOKED_TOPIC } from "../../src/extensions/revocation.js";
import { leaseStateOf, realmAfterRevocation } from "../../src/extensions/revocation-leases.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

/**
 * Retiring `host.no-isolation` when the isolation supervisor becomes available (plan task 1.3b),
 * and the forcing keys of extension points the catalog marks isolatable once every live replica
 * runs that catalog (2.5b).
 * The retirement and its audit commit in one transaction that advances the grant epoch once; the
 * local fence and the hint follow the commit. Racing replicas end with one writer per grant
 * generation. With no other forcing key the server realm retires and the revision belongs in the
 * isolated tier (1.3e's lease path, enforced from 1.5a); another forcing key keeps the reviewed
 * exception. The lifecycle retires only on a positive readiness signal.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let grants: ExtensionRevisionGrants;
let retirement: ForcingKeyRetirement;
const fenceRevocation = vi.fn(async (_plugin: string) => {});
const publish = vi.fn(async (_topic: string, _payload: unknown) => {});

const revision = (plugin: string): RevisionIdentity => ({
  plugin,
  version: "1.0.0",
  sha512: createHash("sha512").update(plugin).digest("hex"),
});

const ROUTE_KEY = "permissions.http.member:GET /probe";

const record = (
  rev: RevisionIdentity,
  realms: Partial<Record<ExecutionRealm, string[]>> = { server: [HOST_NO_ISOLATION_KEY] },
) =>
  grants.record({
    revision: rev,
    purposes: [
      { key: "permissions.kv", zh: "缓存结果", en: "Caches results" },
      ...(Object.keys(realms) as ExecutionRealm[]).map((realm) => ({
        key: fullAccessKey(realm),
        zh: "完全访问",
        en: "Full access",
      })),
      ...((realms.server ?? []).includes(ROUTE_KEY)
        ? [{ key: ROUTE_KEY, zh: "提供探测路由", en: "Serves a probe route" }]
        : []),
      ...(realms.server ?? [])
        .filter(
          (key) =>
            key.startsWith("requires:") ||
            key.startsWith("ui.embed:") ||
            key.startsWith("permissions.hooks.policy:") ||
            key.startsWith("permissions.deviceaccess"),
        )
        .map((key) => ({ key, zh: "读取上下文", en: "Reads context" })),
    ],
    realms,
    reviewHash: `review-${rev.plugin}`,
    approvalScope: { mode: "all" },
    source: "review",
    publisher: { evidence: "pin_only" },
    approvedBy: "admin",
  });

const epoch = async () =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
    ).rows[0]?.epoch ?? "0",
  );

const audits = (plugin: string) =>
  kernelDb(raw)
    .selectFrom("audit_events")
    .select(["action", "actor_account_id", "detail"])
    .where("target", "=", plugin)
    .where("action", "=", "extension.full_access_retired")
    .execute();

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 6);
  const log = createLogger("error");
  const handles = databaseHandles(raw, log);
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  retirement = new ForcingKeyRetirement(
    handles.db,
    handles.txHost,
    grants,
    { fenceRevocation },
    { publish },
    log,
    { get: () => ({ extensionHost: { reconcileIntervalSeconds: 60 } }) } as never,
  );
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('admin', 'Admin')`.execute(
    raw,
  );
});

afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

describe("ForcingKeyRetirement: the host reason", () => {
  it("retires the host reason with its audit, bumps the epoch once, then fences and hints", async () => {
    const rev = revision("only-host");
    const granted = await record(rev);
    fenceRevocation.mockClear();
    publish.mockClear();
    const before = await epoch();
    const out = await retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]);
    expect((await epoch()) - before).toBe(1n);
    expect(out).toEqual({
      revision: rev,
      generation: granted.generation,
      retired: [HOST_NO_ISOLATION_KEY],
      realmRetired: true,
      remaining: [],
    });
    const after = await grants.live(rev);
    expect(after?.state).toBe("approved");
    expect(after?.retiredForcing).toEqual({ server: [HOST_NO_ISOLATION_KEY] });
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
    const [row] = await audits(rev.plugin);
    expect(row).toMatchObject({ action: "extension.full_access_retired", actor_account_id: null });
    expect(row?.detail).toMatchObject({
      forcingKey: HOST_NO_ISOLATION_KEY,
      realm: "server",
      realmRetired: true,
      generation: granted.generation,
    });
    expect(fenceRevocation).toHaveBeenCalledWith(rev.plugin);
    expect(publish).toHaveBeenCalledWith(GRANT_REVOKED_TOPIC, { plugin: rev.plugin });
  });

  it("hands the revision to the isolated tier through the lease path (1.3e)", async () => {
    const rev = revision("swap");
    const granted = await record(rev);
    await retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]);
    const surface = await grants.live(rev);
    expect(surface).toBeDefined();
    if (!surface) return;
    // the lease sees the lost server full access; the tier after it is isolated
    expect(leaseStateOf(surface).realmsRevoked).toEqual(["server"]);
    expect(realmAfterRevocation(surface, "server")).toBe("isolated");
  });

  it("keeps the reviewed exception when another forcing key still applies", async () => {
    const rev = revision("route");
    const granted = await record(rev, { server: [ROUTE_KEY, HOST_NO_ISOLATION_KEY] });
    const out = await retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]);
    expect(out).toMatchObject({ realmRetired: false, remaining: [ROUTE_KEY] });
    const after = await grants.live(rev);
    expect(after?.retiredKeys).toEqual([]);
    if (after) expect(leaseStateOf(after).realmsRevoked).toEqual([]);
  });

  it("has one writer per grant generation: racing replicas retire once", async () => {
    const rev = revision("race");
    const granted = await record(rev);
    const before = await epoch();
    const results = await Promise.all([
      retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]),
      retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]),
      retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await epoch()) - before).toBe(1n);
    expect(await audits(rev.plugin)).toHaveLength(1);
    // again later: nothing to do, no write
    const again = await epoch();
    expect(
      await retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]),
    ).toBeUndefined();
    expect(await epoch()).toBe(again);
  });

  it("is keyed by the grant generation: a stale or revoked generation is left alone", async () => {
    const rev = revision("stale");
    const granted = await record(rev);
    expect(
      await retirement.retire(rev, granted.generation + 1, [HOST_NO_ISOLATION_KEY]),
    ).toBeUndefined();
    await grants.revoke(rev, "admin");
    expect(
      await retirement.retire(rev, granted.generation, [HOST_NO_ISOLATION_KEY]),
    ).toBeUndefined();
    expect(await audits(rev.plugin)).toHaveLength(0);
  });

  it("retireHostReason retires every live grant still carrying the host reason, and only those", async () => {
    const a = revision("all-a");
    const b = revision("all-b");
    const browser = revision("all-browser");
    await record(a);
    await record(b, { server: [ROUTE_KEY, HOST_NO_ISOLATION_KEY] });
    await record(browser, { browser: ["permissions.client"] });
    const out = await retirement.retireHostReason();
    const names = out.map((r) => r.revision.plugin);
    expect(names).toEqual(expect.arrayContaining(["all-a", "all-b"]));
    expect(names).not.toContain("all-browser");
    // nothing left to retire: a second pass writes nothing
    const before = await epoch();
    expect(await retirement.retireHostReason()).toEqual([]);
    expect(await epoch()).toBe(before);
  });
});

const PUSH = "execution.provider.unsupported:push-provider@1";
const CHANNEL = "execution.provider.unsupported:channel@1";
const CONTEXT_CONSUMER = "requires:context@1";
/** A catalog marking push and context isolatable at version 10. */
const MARKED = { "push-provider@1": 10, "context@1": 10 };

/** One replica's rows: an isolation row reporting `catalog` and/or a plugin status row. */
async function replica(
  id: string,
  opts: {
    catalog?: number | null;
    status?: boolean;
    isolation?: boolean;
    ageSeconds?: number;
  },
): Promise<void> {
  const age = opts.ageSeconds ?? 0;
  if (opts.isolation ?? true) {
    await sql`INSERT INTO capybara.extension_replica_isolation
      (replica_id, state, placement, catalog_version, catalog_reported_at, heartbeat_at)
      VALUES (${id}, 'not_configured', '[]'::jsonb, ${opts.catalog ?? null},
        now() - make_interval(secs => ${age}), now() - make_interval(secs => ${age}))`.execute(raw);
  }
  if (opts.status) {
    await sql`INSERT INTO capybara.extension_replica_status
      (replica_id, plugin, version, source, state, heartbeat_at)
      VALUES (${id}, 'any', '1.0.0', 'install', 'loaded', now() - make_interval(secs => ${age}))`.execute(
      raw,
    );
  }
}

async function clearReplicas(): Promise<void> {
  await sql`DELETE FROM capybara.extension_replica_isolation`.execute(raw);
  await sql`DELETE FROM capybara.extension_replica_status`.execute(raw);
}

describe("the forcing keys of an extension point", () => {
  it("names the point of a provider contract key or a consumer declaration, nothing else", () => {
    expect(forcingKeyPoint(PUSH)).toBe("push-provider@1");
    expect(forcingKeyPoint(CONTEXT_CONSUMER)).toBe("context@1");
    expect(forcingKeyPoint("execution.provider.unsupported:no-such-point@1")).toBeUndefined();
    expect(forcingKeyPoint(HOST_NO_ISOLATION_KEY)).toBeUndefined();
    expect(forcingKeyPoint(ROUTE_KEY)).toBeUndefined();
  });

  it("is retirable only when its point is marked at a version every live replica runs", () => {
    expect(retirableForcingKey(CHANNEL, 19)).toBe(false);
    expect(retirableForcingKey(CHANNEL, 20)).toBe(true);
    expect(retirableForcingKey(PUSH, 10, MARKED)).toBe(true);
    expect(retirableForcingKey(PUSH, 9, MARKED)).toBe(false);
    expect(retirableForcingKey(CHANNEL, 99, MARKED)).toBe(false);
    expect(retirableForcingKey("permissions.http:GET /probe", 99)).toBe(false);
    for (const key of [
      ROUTE_KEY,
      "permissions.http.admin:GET /admin",
      "permissions.http.public:GET /ui",
      "permissions.http.embed:GET /ui/data",
      "ui.embed:board",
      "execution.provider.unsupported:connector@1",
      "requires:web-fetch@1",
      "optional:connector@1",
    ]) {
      expect(retirableForcingKey(key, 11), key).toBe(false);
      expect(retirableForcingKey(key, 12), key).toBe(true);
    }
  });
});

describe("ForcingKeyRetirement: extension points marked isolatable (2.5b)", () => {
  it("is fail closed until every live replica reports the catalog that marked the point", async () => {
    await clearReplicas();
    const rev = revision("gate-push");
    const granted = await record(rev, { server: [PUSH] });
    const unchanged = async () => {
      expect(await retirement.retireIsolatedPoints(MARKED)).toEqual([]);
      const live = await grants.live(rev);
      expect(live?.retiredForcing).toEqual({});
      expect(live?.retiredKeys).toEqual([]);
    };
    // no live replica at all
    expect(await retirement.catalogFloor()).toBeUndefined();
    await unchanged();
    // an old replica on catalog 9
    await replica("new", { catalog: 10, status: true });
    await replica("old", { catalog: 9, status: true });
    expect(await retirement.catalogFloor()).toBe(9);
    await unchanged();
    // a replica from before the column (reports nothing)
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = NULL
      WHERE replica_id = 'old'`.execute(raw);
    expect(await retirement.catalogFloor()).toBe(0);
    await unchanged();
    // a live replica with plugin status rows but no isolation row
    await sql`DELETE FROM capybara.extension_replica_isolation WHERE replica_id = 'old'`.execute(
      raw,
    );
    expect(await retirement.catalogFloor()).toBe(0);
    await unchanged();
    // the old replica is gone: its rows are past the staleness window
    await sql`DELETE FROM capybara.extension_replica_status WHERE replica_id = 'old'`.execute(raw);
    await replica("old", { catalog: 9, status: true, ageSeconds: 3600 });
    expect(await retirement.catalogFloor()).toBe(10);
    fenceRevocation.mockClear();
    publish.mockClear();
    const before = await epoch();
    const out = await retirement.retireIsolatedPoints(MARKED);
    expect(out).toEqual([
      {
        revision: rev,
        generation: granted.generation,
        retired: [PUSH],
        realmRetired: true,
        remaining: [],
      },
    ]);
    expect((await epoch()) - before).toBe(1n);
    const after = await grants.live(rev);
    expect(after?.retiredForcing).toEqual({ server: [PUSH] });
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
    if (after) {
      expect(leaseStateOf(after).realmsRevoked).toEqual(["server"]);
      expect(realmAfterRevocation(after, "server")).toBe("isolated");
    }
    const [row] = await audits(rev.plugin);
    expect(row?.detail).toMatchObject({
      forcingKey: PUSH,
      reason: "extension point marked isolatable",
      realmRetired: true,
      generation: granted.generation,
    });
    expect(fenceRevocation).toHaveBeenCalledWith(rev.plugin);
    expect(publish).toHaveBeenCalledWith(GRANT_REVOKED_TOPIC, { plugin: rev.plugin });
    // nothing left: a second pass writes nothing
    const again = await epoch();
    expect(await retirement.retireIsolatedPoints(MARKED)).toEqual([]);
    expect(await epoch()).toBe(again);
  });

  it("counts a version only while the replica's last row write reported it", async () => {
    await clearReplicas();
    const rev = revision("gate-reused-id");
    await record(rev, { server: [PUSH] });
    await replica("new", { catalog: 10, status: true });
    // the kernel writes the version and the heartbeat from one now()
    await replica("reused", { catalog: 10, status: true });
    expect(await retirement.catalogFloor()).toBe(10);
    // a rollback to an older image that reuses the replica id: it refreshes the heartbeat a second
    // later, well within the staleness window, and never writes the report
    await sql`UPDATE capybara.extension_replica_isolation
      SET heartbeat_at = catalog_reported_at + interval '1 second'
      WHERE replica_id = 'reused'`.execute(raw);
    expect(await retirement.catalogFloor()).toBe(0);
    expect(await retirement.retireIsolatedPoints(MARKED)).toEqual([]);
    expect((await grants.live(rev))?.retiredForcing).toEqual({});
    // the newer image writes its row again: both columns from one now(), the version counts
    await sql`UPDATE capybara.extension_replica_isolation
      SET catalog_reported_at = now(), heartbeat_at = now()
      WHERE replica_id = 'reused'`.execute(raw);
    expect(await retirement.catalogFloor()).toBe(10);
    expect(await retirement.retireIsolatedPoints(MARKED)).toEqual([
      expect.objectContaining({ retired: [PUSH], realmRetired: true }),
    ]);
  });

  it("retires consumer keys, keeps other forcing keys and leaves unmarked points alone", async () => {
    await clearReplicas();
    await replica("new", { catalog: 10, status: true });
    const route = revision("marked-route");
    const host = revision("marked-host");
    const consumer = revision("marked-consumer");
    const channel = revision("unmarked-channel");
    await record(route, { server: [PUSH, ROUTE_KEY] });
    await record(host, { server: [PUSH, HOST_NO_ISOLATION_KEY] });
    await record(consumer, { server: [CONTEXT_CONSUMER] });
    await record(channel, { server: [CHANNEL] });
    const out = await retirement.retireIsolatedPoints(MARKED);
    const by = new Map(out.map((r) => [r.revision.plugin, r]));
    expect(by.get("marked-route")).toMatchObject({
      retired: [PUSH],
      realmRetired: false,
      remaining: [ROUTE_KEY],
    });
    expect(by.get("marked-host")).toMatchObject({
      retired: [PUSH],
      realmRetired: false,
      remaining: [HOST_NO_ISOLATION_KEY],
    });
    expect(by.get("marked-consumer")).toMatchObject({
      retired: [CONTEXT_CONSUMER],
      realmRetired: true,
    });
    expect(by.has("unmarked-channel")).toBe(false);
    expect((await grants.live(channel))?.retiredForcing).toEqual({});
    // the reviewed exception keeps its full access
    const kept = await grants.live(route);
    expect(kept?.retiredKeys).toEqual([]);
    if (kept) expect(leaseStateOf(kept).realmsRevoked).toEqual([]);
  });

  it("has one writer per grant generation across racing replicas", async () => {
    await clearReplicas();
    await replica("new", { catalog: 10, status: true });
    const rev = revision("marked-race");
    await record(rev, { server: [PUSH] });
    const before = await epoch();
    const results = await Promise.all([
      retirement.retireIsolatedPoints(MARKED),
      retirement.retireIsolatedPoints(MARKED),
      retirement.retireIsolatedPoints(MARKED),
    ]);
    expect(results.flat().filter((r) => r.revision.plugin === rev.plugin)).toHaveLength(1);
    expect((await epoch()) - before).toBe(1n);
    expect(await audits(rev.plugin)).toHaveLength(1);
  });

  it("each replica's isolation row reports the catalog it runs", async () => {
    await clearReplicas();
    const store = new ReplicaIsolationStore(databaseHandles(raw, createLogger("error")).db, {
      get: () => ({ extensionHost: {}, http: {} }),
    } as never);
    await store.write("self", { probe: undefined, placement: [] });
    const row = await kernelDb(raw)
      .selectFrom("extension_replica_isolation")
      .select(["catalog_version", "catalog_reported_at", "heartbeat_at"])
      .where("replica_id", "=", "self")
      .executeTakeFirst();
    expect(row?.catalog_version).toBe(PERMISSION_CATALOG_VERSION);
    expect(row?.catalog_reported_at).toEqual(row?.heartbeat_at);
    expect(await retirement.catalogFloor()).toBe(PERMISSION_CATALOG_VERSION);
  });

  it("keeps existing grants unchanged across the catalog 12 to 13 rollout", async () => {
    await clearReplicas();
    const rev = revision("engine-rollout");
    await record(rev, { server: ["permissions.fullaccess.rawegress"] });
    const before = await grants.live(rev);
    await replica("old", { catalog: 12, status: true });
    await replica("new", { catalog: 13, status: true });
    expect(await retirement.catalogFloor()).toBe(12);
    await retirement.retireIsolatedPoints();
    expect(await grants.live(rev)).toEqual(before);
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 13,
      heartbeat_at = now(), catalog_reported_at = now() WHERE replica_id = 'old'`.execute(raw);
    expect(await retirement.catalogFloor()).toBe(13);
    await retirement.retireIsolatedPoints();
    expect(await grants.live(rev)).toEqual(before);
  });

  it("retires dial-in at floor 17 and only brokered cloud at floor 19", async () => {
    await clearReplicas();
    const rev = revision("device-docker");
    const third = revision("third-party");
    const base = "execution.provider.unsupported:device-provider@2";
    const dial = `${base}:dial-in`;
    await record(third, { server: [`${base}:cloud`] });
    await record(rev, { server: [dial, `${base}:cloud`] });
    await replica("old", { catalog: 16, status: true });
    await replica("current", { catalog: 17, status: true });
    const before = await grants.live(rev);
    await retirement.retireIsolatedPoints();
    expect(await grants.live(rev)).toEqual(before);
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 17,
      heartbeat_at = now(), catalog_reported_at = now() WHERE replica_id = 'old'`.execute(raw);
    await retirement.retireIsolatedPoints();
    expect((await grants.live(rev))?.retiredForcing.server).toEqual([dial]);
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 18 WHERE replica_id = 'old'`.execute(
      raw,
    );
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 19 WHERE replica_id = 'current'`.execute(
      raw,
    );
    await retirement.retireIsolatedPoints();
    expect((await grants.live(rev))?.retiredForcing.server).toEqual([dial]);
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 19 WHERE replica_id = 'old'`.execute(
      raw,
    );
    await retirement.retireIsolatedPoints();
    expect((await grants.live(third))?.retiredForcing.server ?? []).toEqual([]);
    expect((await grants.live(rev))?.retiredForcing.server?.slice().sort()).toEqual(
      [dial, `${base}:cloud`].sort(),
    );
  });

  it("keeps the catalog 21 service acknowledgement until every replica reaches 22", async () => {
    await clearReplicas();
    const rev = revision("service-rollout");
    const server = [
      "permissions.deviceaccess:browser",
      "permissions.deviceaccess.loopbackports",
      "permissions.deviceaccess.siteaccess",
    ];
    await record(rev, { server });
    await replica("old", { catalog: 21, status: true });
    await replica("new", { catalog: 22, status: true });
    const before = await grants.live(rev);
    expect(before?.realms.server?.slice().sort()).toEqual([...server].sort());
    await retirement.retireIsolatedPoints();
    expect(await grants.live(rev)).toEqual(before);
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 22,
      heartbeat_at = now(), catalog_reported_at = now() WHERE replica_id = 'old'`.execute(raw);
    await retirement.retireIsolatedPoints();
    const after = await grants.live(rev);
    expect(after?.retiredForcing.server?.slice().sort()).toEqual([...server].sort());
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
  });

  it("retires the model provider reason only at catalog floor 18", async () => {
    const key = "execution.provider.unsupported:model-provider@2";
    await clearReplicas();
    const rev = revision("model-rollout");
    await record(rev, { server: [key] });
    await replica("old", { catalog: 17, status: true });
    await replica("new", { catalog: 18, status: true });
    await retirement.retireIsolatedPoints();
    expect((await grants.live(rev))?.retiredForcing).toEqual({});
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 18,
      heartbeat_at = now(), catalog_reported_at = now() WHERE replica_id = 'old'`.execute(raw);
    await retirement.retireIsolatedPoints();
    expect((await grants.live(rev))?.retiredForcing.server).toEqual([key]);
    expect((await grants.live(rev))?.retiredKeys).toContain(fullAccessKey("server"));
  });

  it("retires policy reasons at floor 14 and keeps unrelated server authority", async () => {
    const policy = "permissions.hooks.policy:model.request";
    const provider = "execution.provider.unsupported:model-provider@2";
    expect(retirableForcingKey(policy, 13)).toBe(false);
    expect(retirableForcingKey(policy, 14)).toBe(true);
    await clearReplicas();
    const rev = revision("model-policy");
    await record(rev, { server: [policy, provider] });
    await replica("current", { catalog: 14, status: true });
    await retirement.retireIsolatedPoints();
    const after = await grants.live(rev);
    expect(after?.retiredForcing.server).toEqual([policy]);
    expect(after?.retiredKeys).not.toContain(fullAccessKey("server"));
    expect(after?.keys).toContain(policy);
  });

  it("retires surface reasons once across catalog 11 to 12 without withdrawing the permissions", async () => {
    await clearReplicas();
    const rev = revision("board-rollout");
    const reasons = [ROUTE_KEY, "ui.embed:board"];
    await record(rev, { server: reasons });
    await replica("old", { catalog: 11, status: true });
    await replica("new", { catalog: 12, status: true });
    await retirement.retireIsolatedPoints();
    expect((await grants.live(rev))?.retiredForcing).toEqual({});
    await sql`UPDATE capybara.extension_replica_isolation SET catalog_version = 12,
      heartbeat_at = now(), catalog_reported_at = now() WHERE replica_id = 'old'`.execute(raw);
    const results = await Promise.all([
      retirement.retireIsolatedPoints(),
      retirement.retireIsolatedPoints(),
    ]);
    expect(results.flat().filter((r) => r.revision.plugin === rev.plugin)).toHaveLength(1);
    const after = await grants.live(rev);
    expect(after?.retiredForcing.server).toEqual(reasons);
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
    expect(after?.keys).toEqual(expect.arrayContaining(reasons));
    expect(await audits(rev.plugin)).toHaveLength(2);
  });

  it("retires identity-source@1's provider key once every live replica runs catalog 11 (2.5a, #1458)", async () => {
    await clearReplicas();
    const IDENTITY = "execution.provider.unsupported:identity-source@1";
    const rev = revision("extra-pin-signin");
    const granted = await record(rev, { server: [IDENTITY] });
    // a replica from after #1817 runs catalog 10, which does not mark identity-source@1
    await replica("new", { catalog: 11, status: true });
    await replica("catalog-10", { catalog: 10, status: true });
    expect(await retirement.retireIsolatedPoints()).toEqual([]);
    expect((await grants.live(rev))?.retiredForcing).toEqual({});
    // it is replaced by a catalog 11 replica: the key and the server full access retire
    await sql`UPDATE capybara.extension_replica_isolation
      SET catalog_version = 11, catalog_reported_at = now(), heartbeat_at = now()
      WHERE replica_id = 'catalog-10'`.execute(raw);
    const out = await retirement.retireIsolatedPoints();
    expect(out.filter((r) => r.revision.plugin === rev.plugin)).toEqual([
      {
        revision: rev,
        generation: granted.generation,
        retired: [IDENTITY],
        realmRetired: true,
        remaining: [],
      },
    ]);
    const after = await grants.live(rev);
    // no live server realm: an extra-manifest pin's tier is isolated from now on (extraPinTier)
    if (after) {
      expect(leaseStateOf(after).realmsRevoked).toEqual(["server"]);
      expect(realmAfterRevocation(after, "server")).toBe("isolated");
    }
  });

  it("keeps the server full access of an identity source outside the sign-in slice", async () => {
    await clearReplicas();
    await replica("new", { catalog: 11, status: true });
    const IDENTITY = "execution.provider.unsupported:identity-source@1";
    const SHAPE = "execution.identity.unsupported";
    const rev = revision("identity-and-directory");
    // a grant reviewed on catalog 11 carries the shape key beside the provider key a review on
    // an older catalog recorded
    await record(rev, { server: [IDENTITY, SHAPE] });
    const out = await retirement.retireIsolatedPoints();
    expect(out.find((r) => r.revision.plugin === rev.plugin)).toMatchObject({
      retired: [IDENTITY],
      realmRetired: false,
      remaining: [SHAPE],
    });
    const after = await grants.live(rev);
    expect(after?.retiredKeys).toEqual([]);
    // the server realm stays: an extra-manifest pin keeps its in-process tier
    if (after) expect(leaseStateOf(after).realmsRevoked).toEqual([]);
  });

  it("retires the last Lark provider key only when every replica reaches catalog 20", async () => {
    await clearReplicas();
    await replica("new", { catalog: 19, status: true });
    await replica("latest", { catalog: 20, status: true });
    const DIRECTORY = "execution.provider.unsupported:directory@1";
    const IDENTITY = "execution.provider.unsupported:identity-source@1";
    const rev = revision("lark-shaped");
    // reviewed on catalog 10: every provider key forced the server, no shape key
    await record(rev, { server: [CHANNEL, DIRECTORY, IDENTITY] });
    const out = await retirement.retireIsolatedPoints();
    expect(out.find((r) => r.revision.plugin === rev.plugin)).toMatchObject({
      retired: [DIRECTORY, IDENTITY],
      realmRetired: false,
      remaining: [CHANNEL],
    });
    const after = await grants.live(rev);
    expect(after?.retiredKeys).toEqual([]);
    if (after) expect(leaseStateOf(after).realmsRevoked).toEqual([]);
    await clearReplicas();
    await replica("latest", { catalog: 20, status: true });
    const final = await retirement.retireIsolatedPoints();
    expect(final.find((r) => r.revision.plugin === rev.plugin)).toMatchObject({
      retired: [CHANNEL],
      realmRetired: true,
    });
    expect((await grants.live(rev))?.retiredKeys).toEqual([fullAccessKey("server")]);
  });

  it("retires nothing without a marked point", async () => {
    await clearReplicas();
    await replica("new", { catalog: 10, status: true });
    const rev = revision("nothing-marked");
    await record(rev, { server: [PUSH] });
    expect(await retirement.retireIsolatedPoints({})).toEqual([]);
    expect((await grants.live(rev))?.retiredForcing).toEqual({});
  });
});

describe("ExtensionLifecycle host-reason retirement", () => {
  const lifecycle = (probe: () => HostIsolation) => {
    const retireAll = vi.fn(async () => []);
    const retireIsolatedPoints = vi.fn(async () => []);
    const probeIsolation = vi.fn(async () => probe());
    const subject = new ExtensionLifecycle(
      {
        converge: async () => {},
        probeIsolation,
        configurablePlugins: () => [],
        declared: () => new Map(),
      } as never,
      { publish: async () => {}, subscribe: async () => async () => {} },
      { heartbeat: async () => {}, prune: async () => {}, replicaId: "r1" } as never,
      { installedNames: async () => [] } as never,
      { get: () => ({ extensionHost: { reconcileIntervalSeconds: 60 } }) } as never,
      createLogger("error"),
      { invalidate: () => {} },
      { on: () => () => {} } as never,
      { retireHostReason: retireAll, retireIsolatedPoints },
    );
    return { subject, retireAll, retireIsolatedPoints, probeIsolation };
  };

  it("retires only on a stable positive readiness signal, never on configuration alone", async () => {
    for (const probe of ["not_configured", "failing"] as const) {
      const { subject, retireAll, probeIsolation } = lifecycle(() => probe);
      await subject.start();
      await subject.reconcile("start");
      await subject.reconcile("periodic");
      await subject.reconcile("periodic");
      expect(probeIsolation).toHaveBeenCalledTimes(3);
      expect(retireAll).not.toHaveBeenCalled();
      await subject.stop();
    }
    // a failing probe inside the window starts it again
    const results: HostIsolation[] = [
      "available",
      "available",
      "failing",
      "available",
      "available",
    ];
    const flaky = lifecycle(() => results.shift() ?? "available");
    await flaky.subject.start();
    await flaky.subject.reconcile("start");
    for (let i = 0; i < 4; i++) await flaky.subject.reconcile("periodic");
    expect(flaky.retireAll).not.toHaveBeenCalled();
    await flaky.subject.reconcile("periodic");
    expect(flaky.retireAll).toHaveBeenCalledTimes(1);
    await flaky.subject.stop();

    const { subject, retireAll, probeIsolation } = lifecycle(() => "available");
    await subject.start();
    await subject.reconcile("start");
    // an ordinary change does not probe; periodic ones fill the window
    await subject.reconcile("changed:x");
    expect(probeIsolation).toHaveBeenCalledTimes(1);
    await subject.reconcile("periodic");
    expect(retireAll).not.toHaveBeenCalled();
    await subject.reconcile("periodic");
    expect(retireAll).toHaveBeenCalledTimes(1);
    await subject.stop();
  });

  it("checks isolated points on the first and every periodic convergence, whatever the probe", async () => {
    for (const probe of ["not_configured", "failing", "available"] as const) {
      const { subject, retireIsolatedPoints } = lifecycle(() => probe);
      await subject.start();
      await subject.reconcile("start");
      expect(retireIsolatedPoints).toHaveBeenCalledTimes(1);
      await subject.reconcile("changed:x");
      expect(retireIsolatedPoints).toHaveBeenCalledTimes(1);
      await subject.reconcile("periodic");
      expect(retireIsolatedPoints).toHaveBeenCalledTimes(2);
      await subject.stop();
    }
    // a failed read is retried on the next period, never thrown out of the convergence
    const failing = lifecycle(() => "available");
    failing.retireIsolatedPoints.mockRejectedValueOnce(new Error("db down"));
    await failing.subject.start();
    await expect(failing.subject.reconcile("start")).resolves.toBeUndefined();
    await failing.subject.reconcile("periodic");
    expect(failing.retireIsolatedPoints).toHaveBeenCalledTimes(2);
    await failing.subject.stop();
  });
});
