import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import type { KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import type { ReplicaStatusStore } from "../../src/extensions/sources.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import { grantDeclaredRevision } from "../helpers/approve-configured-fixture.js";
import { prepareHostTestDb, testExtensionIdentity, testHost } from "../helpers/extensions.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
const hosts: ExtensionHost[] = [];
const warned: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
const log = {
  info() {},
  warn: (msg: string, fields?: Record<string, unknown>) => warned.push({ msg, fields }),
  error() {},
};

const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const host = (opts: { autoApprove?: boolean } = {}) => {
  const h = testHost(deps, {}, { registry: new ExtensionRegistry(), ...opts });
  hosts.push(h);
  return h;
};
const grants = async (plugin: string) =>
  kernelDb(deps.db)
    .selectFrom("extension_revision_grants")
    .selectAll()
    .where("plugin", "=", plugin)
    .orderBy("version")
    .execute();
/** Whether perm-a's migrations ran: its journal exists (the reconcile made the schema itself). */
const migrated = async () =>
  (
    await sql<{
      journal: string | null;
    }>`SELECT to_regclass('plugin_perm_a._migrations')::text AS journal`.execute(deps.db)
  ).rows[0]?.journal != null;

/** Grants each config-declared fixture's revision (as `capybara bootstrap approve` would). */
async function approve(...specs: string[]): Promise<void> {
  for (const p of await ExtensionHost.inspect(specs, { [KERNEL_FIXTURE_TRUST]: true })) {
    await grantDeclaredRevision(deps.db, p.facts);
  }
}

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await prepareHostTestDb(pg.url, ["perm-a", "perm-dep", "perm-opt", "thrower"]);
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  deps = {
    db: createDb(pg.url, 5),
    dbUrl: pg.url,
    redis,
    locks: new LockService(redis, createLogger("error")),
    busSubscriber: sub,
    redisUrl: rd.url,
    keyring: createKeyring(Buffer.alloc(32, 1), []),
    embedTokens: new EmbedTickets(createKeyring(Buffer.alloc(32, 1), [])),
    hooks: undefined,
    shares: undefined,
    runWorkers: false,
    log,
  };
});
afterAll(async () => {
  await sub?.close();
  redis?.disconnect();
  await deps?.db.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  warned.length = 0;
  await sql`TRUNCATE capybara.extension_revision_grants, capybara.audit_events CASCADE`.execute(
    deps.db,
  );
  await sql`DROP TABLE IF EXISTS plugin_perm_a._migrations, plugin_perm_a.perm_items`.execute(
    deps.db,
  );
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
});

describe("ExtensionHost.load admits each revision by its own grant", () => {
  it("no grant → pending, not migrated or loaded; the warning names the plugin and the review", async () => {
    const h = host();
    await h.load([fx("perm-a")]);
    expect(h.manifests()).toEqual([]);
    expect(h.pending()).toEqual([
      {
        plugin: "perm-a",
        version: "0.1.0",
        reason: "grant",
        status: "missing_grant",
        detail: expect.stringContaining("perm-a@0.1.0 has no live grant"),
      },
    ]);
    expect(await migrated()).toBe(false);
    expect(warned.some((w) => w.fields?.plugin === "perm-a" && /grant/i.test(w.msg))).toBe(true);
    expect(await grants("perm-a")).toEqual([]);
  });

  it("loads once granted (its migrations run)", async () => {
    await approve(fx("perm-a"));
    const h = host();
    await h.load([fx("perm-a")]);
    expect(h.manifests().map((m) => m.name)).toEqual(["perm-a"]);
    expect(h.pending()).toEqual([]);
    expect(await migrated()).toBe(true);
  });

  it("an upgrade without its own grant waits; requires-dependents wait with the reason, optional ones load", async () => {
    await approve(fx("perm-a"), fx("perm-dep"), fx("perm-opt"));
    const h = host();
    await h.load([fx("perm-a-more"), fx("perm-dep"), fx("perm-opt")]);
    expect(h.manifests().map((m) => m.name)).toEqual(["perm-opt"]);
    expect(h.pending()).toEqual([
      expect.objectContaining({ plugin: "perm-a", version: "0.2.0", reason: "grant" }),
      {
        plugin: "perm-dep",
        version: "0.1.0",
        reason: "dependency",
        blockedBy: [{ extensionPoint: "counter@1", providers: ["perm-a"] }],
      },
    ]);
    expect(
      warned.some((w) => w.fields?.plugin === "perm-dep" && JSON.stringify(w).includes("perm-a")),
    ).toBe(true);
  });

  it.each([
    ["fewer", "perm-a-less", "0.3.0"],
    ["the same", "perm-a-same", "0.1.1"],
  ])(
    "an upgrade with %s permissions is a new revision: no grant of the older one carries over",
    async (_, fixture, version) => {
      await approve(fx("perm-a"));
      const h = host();
      await h.load([fx(fixture)]);
      expect(h.manifests()).toEqual([]);
      expect(h.pending()).toEqual([
        expect.objectContaining({ plugin: "perm-a", version, reason: "grant" }),
      ]);
      await approve(fx(fixture));
      expect(await h.activatePending()).toEqual(["perm-a"]);
      expect(h.manifests().map((m) => m.version)).toEqual([version]);
    },
  );

  it("an older revision (a rollback, an old replica restarted) is not served under the newer one's grant", async () => {
    await approve(fx("perm-a-more"));
    const old = host();
    await old.load([fx("perm-a")]);
    expect(old.manifests()).toEqual([]);
    expect(old.pending()).toEqual([
      expect.objectContaining({ plugin: "perm-a", version: "0.1.0", reason: "grant" }),
    ]);
    const next = host();
    await next.load([fx("perm-a-more")]);
    expect(next.manifests().map((m) => m.version)).toEqual(["0.2.0"]);
  });

  it("a revoked grant is not served, a partially revoked one is", async () => {
    await approve(fx("perm-a"));
    await kernelDb(deps.db)
      .updateTable("extension_revision_grants")
      .set({
        state: "partially_revoked",
        disabled_keys: JSON.stringify(["permissions.network:a.example.com"]),
      })
      .where("plugin", "=", "perm-a")
      .execute();
    const partial = host();
    await partial.load([fx("perm-a")]);
    expect(partial.manifests().map((m) => m.name)).toEqual(["perm-a"]);
    await Promise.all(hosts.splice(0).map((x) => x.close()));
    await kernelDb(deps.db)
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", "perm-a")
      .execute();
    const revoked = host();
    await revoked.load([fx("perm-a")]);
    expect(revoked.manifests()).toEqual([]);
    expect(revoked.pending()).toEqual([
      expect.objectContaining({ plugin: "perm-a", reason: "grant", status: "missing_grant" }),
    ]);
  });

  it("a whole-grant revocation unloads a serving config-declared revision; it waits for review", async () => {
    await approve(fx("perm-a"));
    const written: { plugin: string; state: string; reason: string | null }[] = [];
    const status = {
      write: async (row: { plugin: string; state: string; reason: string | null }) => {
        written.push({ plugin: row.plugin, state: row.state, reason: row.reason });
      },
      note: async () => {},
      heartbeat: async () => {},
      removeAll: async () => {},
    } as unknown as ReplicaStatusStore;
    const h = testHost(deps, {}, { registry: new ExtensionRegistry(), status });
    hosts.push(h);
    await h.load([fx("perm-a")]);
    expect(h.manifests().map((m) => m.name)).toEqual(["perm-a"]);
    await kernelDb(deps.db)
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", "perm-a")
      .execute();
    // the revocation's fence on this replica (the commit's local fence, or a sibling's hint)
    await h.fenceRevocation("perm-a");
    await expect.poll(() => h.manifests().map((m) => m.name)).toEqual([]);
    await expect
      .poll(() => written.filter((w) => w.plugin === "perm-a").at(-1))
      .toEqual({ plugin: "perm-a", state: "pending", reason: "approval" });
    // a new review grants it again: the next convergence loads it, no restart
    for (const p of await ExtensionHost.inspect([fx("perm-a")], { [KERNEL_FIXTURE_TRUST]: true })) {
      await grantDeclaredRevision(deps.db, p.facts, { source: "operator_cli" });
    }
    await h.converge();
    expect(h.manifests().map((m) => m.name)).toEqual(["perm-a"]);
  });

  it("autoApprove records an auto grant for a fixture and loads it, with the banner; once only", async () => {
    const h = host({ autoApprove: true });
    await h.load([fx("perm-a"), fx("perm-dep")]);
    expect(h.manifests().map((m) => m.name)).toEqual(["perm-a", "perm-dep"]);
    expect(h.pending()).toEqual([]);
    expect(await grants("perm-a")).toEqual([
      expect.objectContaining({ source: "auto", authority: "auto", approved_by: null }),
    ]);
    expect(warned.some((w) => /autoApprove/.test(w.msg))).toBe(true);
    const h2 = host({ autoApprove: true });
    await h2.load([fx("perm-a")]);
    expect(await grants("perm-a")).toHaveLength(1);
  });

  it("refuses a live auto grant with NODE_ENV=production and reports it", async () => {
    await approve(fx("perm-a"));
    await kernelDb(deps.db)
      .updateTable("extension_revision_grants")
      .set({ source: "auto", authority: "auto" })
      .where("plugin", "=", "perm-a")
      .execute();
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const h = host();
      await h.load([fx("perm-a")]);
      expect(h.manifests()).toEqual([]);
      expect(h.pending()).toEqual([
        expect.objectContaining({ plugin: "perm-a", reason: "grant", status: "auto_refused" }),
      ]);
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});

describe("ExtensionHost.migrateOnly admits by the revision's own grant", () => {
  it("does not migrate a revision without a grant and reports it; migrates it once granted", async () => {
    const seen: string[] = [];
    const r = await ExtensionHost.migrateOnly([fx("perm-a")], {
      [KERNEL_FIXTURE_TRUST]: true,
      dbUrl: deps.dbUrl,
      extensionIdentity: testExtensionIdentity(deps.db, deps.dbUrl),
      onPending: (p) => seen.push(...p.map((x) => `${x.plugin}:${x.status}`)),
    });
    expect(r).toEqual([]);
    expect(seen).toEqual(["perm-a:missing_grant"]);
    expect(await migrated()).toBe(false);
    await approve(fx("perm-a"));
    const r2 = await ExtensionHost.migrateOnly([fx("perm-a")], {
      [KERNEL_FIXTURE_TRUST]: true,
      dbUrl: deps.dbUrl,
      extensionIdentity: testExtensionIdentity(deps.db, deps.dbUrl),
    });
    expect(r2.map((x) => x.plugin)).toEqual(["perm-a"]);
  });
});

describe("ExtensionHost.inspect", () => {
  it("不调用 setup、不需要 Redis：返回拓扑序的清单、目录与权限集合", async () => {
    const r = await ExtensionHost.inspect([fx("perm-dep"), fx("perm-a"), fx("throws")], {
      [KERNEL_FIXTURE_TRUST]: true,
    });
    expect(r.map((x) => x.manifest.name)).toEqual(["perm-a", "perm-dep", "thrower"]);
    expect(r[0]?.permissions.tables).toEqual(["perm_items"]);
  });
});
