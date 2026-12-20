import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScopeWriter } from "../../src/catalog/scope-writer.js";
import { killedBuildCondition } from "../../src/client/browser-kill.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import {
  approvedClientBuild,
  deployedPluginsDeclaringHook,
} from "../../src/extensions/approved-permissions.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { readIsolatedGrant } from "../../src/extensions/isolated/authorization.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import type { PermissionSet } from "../../src/extensions/permission-set.js";
import { readGrantSurfacesBySha256 } from "../../src/extensions/revocation-leases.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import {
  OrgNetworkAllowances,
  readOrgNetworkPolicy,
} from "../../src/orgs/network-allowances.service.js";
import { OrgsService } from "../../src/orgs/orgs.service.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrgWithProviders,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * The grant epoch (isolation capacity spec 2026-12-04, plan task 1.1a) advances in the transaction
 * of every committed change to the authority the isolated grant check reads. Migration 0234 does that
 * with deferred triggers, so the existing revoking writers bump the epoch without code of their
 * own; these tests pin that for each of them, plus the guard that keeps the trigger set equal to
 * the tables the check reads.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let owner: Awaited<ReturnType<ReturnType<typeof accountsFor>["createLocal"]>>;
let ownerId: string;
let orgId: string;

const epoch = async () =>
  BigInt(
    (
      await db
        .selectFrom("extension_grant_epoch")
        .select("epoch")
        .where("id", "=", 1)
        .executeTakeFirstOrThrow()
    ).epoch,
  );

/** Runs `write` and returns how far the epoch moved. */
const moved = async (write: () => Promise<unknown>) => {
  const before = await epoch();
  await write();
  return (await epoch()) - before;
};

/** Inserts through the kernel handle, so the insert joins an open `TransactionHost` transaction. */
const catalogItem = async (name: string) => {
  const id = randomUUID();
  await k.app
    .get(KernelDb)
    .db.insertInto("catalog_items")
    .values({
      id,
      name,
      package_name: `@acme/plugin-${name}`,
      publisher: "Acme",
      description: "Grant epoch fixture",
      latest_version: "1.0.0",
      policy: "allow",
      scope: "all",
      scope_version: 1,
    })
    .execute();
  return id;
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { roles: ["api"], extensions: [fakeExtensionEntry("fake-web")] },
    ),
    { logger: createLogger("error") },
  );
  owner = await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" });
  ownerId = owner.id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("trigger coverage", () => {
  it("puts the trigger on every table the isolated grant check reads", async () => {
    const queries: string[] = [];
    const compiler = new Kysely<never>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (d) => new PostgresIntrospector(d),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log: (event) => {
        queries.push(event.query.sql);
      },
    });
    const compileDb = compiler as unknown as KernelSchemaDb;
    for (const scope of [undefined, "org"])
      for (const installedSha of [undefined, "sha"])
        await readIsolatedGrant(compileDb, {
          plugin: "p",
          installedSha,
          permissions: [] as unknown as PermissionSet,
          orgId: scope,
        });
    // the isolated broker's network policy, cached per grant epoch (plan task 2.7c)
    await readOrgNetworkPolicy(compileDb, "org");
    const isolatedQueries = [...queries];
    await readGrantSurfacesBySha256(compileDb, ["sha"]);
    // the deployed revision's grant (replica rows bound by the revision they serve)
    await deployedPluginsDeclaringHook(compileDb, "run.end");
    await compileDb
      .selectFrom("extension_client_builds as build")
      .select("build.plugin")
      .where((eb) => approvedClientBuild(eb, "build.plugin", "build.package_sha256"))
      .execute();
    await compileDb
      .selectFrom("extension_packages as killed_pkg")
      .select(killedBuildCondition("killed_pkg").as("killed"))
      .execute();

    const named = new Set<string>();
    for (const query of isolatedQueries)
      for (const match of query.matchAll(
        /\b(?:from|join)\s+(?:"?capybara"?\.)?"?([a-z_]+)"?|,\s*(?:"?capybara"?\.)?"([a-z_]+)"/gi,
      )) {
        const name = match[1] ?? match[2];
        if (name) named.add(name.toLowerCase());
      }
    const relations = (
      await sql<{ name: string; kind: string }>`
        SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'capybara'`.execute(raw)
    ).rows;
    const kindOf = new Map(relations.map((row) => [row.name, row.kind]));
    // A view would hide the tables behind it from this guard: the check must read tables only.
    expect([...named].filter((name) => ["v", "m"].includes(kindOf.get(name) ?? ""))).toEqual([]);
    // Common table expressions and keywords are not relations: keep the tables the schema has.
    const read = [...named].filter((name) => ["r", "p"].includes(kindOf.get(name) ?? "")).sort();
    const triggers = (
      await sql<{ name: string; type: number; fn: string; args: string; columns: string[] }>`
        SELECT c.relname AS name, t.tgtype AS type, p.proname AS fn,
          coalesce((SELECT array_agg(a.attname::text) FROM pg_attribute a
            WHERE a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr)), '{}'::text[]) AS columns,
          encode(t.tgargs, 'escape') AS args
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgname = 'grant_epoch'`.execute(raw)
    ).rows.map((row) => ({
      ...row,
      // pg's escape encoding writes each argument followed by a NUL as the four characters \000.
      args: row.args.split("\\000").filter((arg) => arg !== ""),
    }));
    const byTable = new Map(triggers.map((row) => [row.name, row]));
    expect(read).toContain("orgs");
    expect(read).toContain("extension_revision_grants");
    expect(read).toContain("extension_replica_status");
    expect(read).toContain("extension_revision_grant_orgs");
    expect(read).toContain("org_network_allowances");
    expect(read.filter((name) => !byTable.has(name))).toEqual([]);
    const text = isolatedQueries.join("\n");
    /**
     * The columns the grant check reads of `table`, by the aliases it is read under: a bare column
     * name may belong to another table (several tables have `version`, `sha256`, `plugin`).
     */
    const columnsOf = (table: string): Set<string> => {
      const columns = new Set<string>();
      for (const query of queries) {
        const aliases = new Set(
          [
            ...query.matchAll(
              new RegExp(
                `\\b(?:from|join)\\s+(?:"capybara"\\.)?"${table}"\\s+as\\s+"([a-z_][a-z0-9_]*)"`,
                "gi",
              ),
            ),
          ].map((match) => match[1]),
        );
        // Kysely quotes identifiers. The client predicates also write qualified columns directly.
        for (const [, quotedAlias, bareAlias, quotedColumn, bareColumn] of query.matchAll(
          /(?:"([a-z_][a-z0-9_]*)"|\b([a-z_][a-z0-9_]*))\.(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*)\b)/g,
        )) {
          const column = quotedColumn ?? bareColumn;
          if (column !== undefined && aliases.has(quotedAlias ?? bareAlias)) columns.add(column);
        }
      }
      return columns;
    };
    // the tables whose trigger watches only some columns: matched by alias, not by bare name
    const aliased = new Map(
      ["extension_packages", "extension_replica_status"].map((t) => [t, columnsOf(t)] as const),
    );
    const packageColumns = aliased.get("extension_packages") as Set<string>;
    expect([...(aliased.get("extension_replica_status") ?? [])].sort()).toEqual([
      "heartbeat_at",
      "plugin",
      "serving_sha512",
      "source",
      "state",
    ]);
    expect([...packageColumns].sort()).toEqual(["name", "section", "sha256", "sha512", "version"]);
    for (const table of read) {
      const trigger = byTable.get(table);
      if (!trigger) continue;
      expect(trigger.fn, table).toBe(
        table === "extension_replica_status"
          ? "bump_replica_grant_epoch"
          : "bump_extension_grant_epoch",
      );
      // tgtype bits: 4 INSERT, 8 DELETE, 16 UPDATE (row-level AFTER triggers).
      expect({
        table,
        update: (trigger.type & 16) !== 0,
        delete: (trigger.type & 8) !== 0,
      }).toEqual({
        table,
        update: true,
        delete: true,
      });
      if (table !== "orgs")
        expect({ table, insert: (trigger.type & 4) !== 0 }).toEqual({ table, insert: true });
      // Heartbeat is checked separately for freshness transitions before the JSON comparison.
      for (const column of trigger.args) {
        const isRead =
          !(table === "extension_replica_status" && column === "heartbeat_at") &&
          (aliased.get(table)?.has(column) ?? new RegExp(`"?${column}"?\\b`).test(text));
        expect({ table, column, read: isRead }).toEqual({ table, column, read: false });
      }
    }
    // Only heartbeat is both watched and stripped from the JSON comparison.
    expect(byTable.get("extension_replica_status")?.args).toEqual([
      "replica_id",
      "version",
      "sha256",
      "reason",
      "detail",
      "serving_version",
      "http_replica_id",
      "heartbeat_at",
    ]);
    for (const [table, columns] of aliased) {
      const trigger = byTable.get(table);
      expect(trigger, table).toBeDefined();
      const schema = (
        await sql<{ column_name: string }>`
          SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'capybara' AND table_name = ${table}`.execute(raw)
      ).rows.map((row) => row.column_name);
      expect(
        [
          ...(trigger?.columns ?? []),
          ...(trigger?.args ?? []).filter(
            (c) => table !== "extension_replica_status" || c !== "heartbeat_at",
          ),
        ].sort(),
        table,
      ).toEqual(schema.sort());
      // and every column the check reads is watched
      expect(
        [...columns].filter((column) => !(trigger?.columns ?? []).includes(column)),
        table,
      ).toEqual([]);
    }
    const truncating = (
      await sql<{ name: string }>`
        SELECT c.relname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname = 'grant_epoch_truncate'`.execute(raw)
    ).rows.map((row) => row.name);
    expect(read.filter((name) => !truncating.includes(name))).toEqual([]);
    expect(
      Object.fromEntries(
        read.flatMap((name) => {
          const columns = byTable.get(name)?.columns ?? [];
          return columns.length > 0 ? [[name, [...columns].sort()]] : [];
        }),
      ),
    ).toEqual({
      extension_packages: [...packageColumns].sort(),
      extension_replica_status: [
        "heartbeat_at",
        "plugin",
        "serving_sha256",
        "serving_sha512",
        "source",
        "state",
      ],
      orgs: ["deleted_at"],
    });
  });
});

describe("the replica freshness setting", () => {
  it("is set on the kernel's own pool from the reconcile interval; a bare pool falls back", async () => {
    const setting = sql<{ v: string | null }>`SELECT current_setting(
      'capybara.replica_stale_seconds', true) AS v`;
    const interval = k.app.get(KernelConfigService).get().extensionHost.reconcileIntervalSeconds;
    expect((await setting.execute(k.app.get(KernelDb).db)).rows[0]?.v).toBe(String(3 * interval));
    // a pool the kernel did not configure: unset, and the seam falls back to 180 s
    expect([null, ""]).toContain((await setting.execute(raw)).rows[0]?.v ?? null);
  });
});

describe("table semantics", () => {
  it("bumps once per committed transaction, however many rows it writes", async () => {
    expect(
      await moved(() =>
        k.app.get(TransactionHost).run(async () => {
          await catalogItem(`bulk-${randomUUID().slice(0, 8)}`);
          await catalogItem(`bulk-${randomUUID().slice(0, 8)}`);
        }),
      ),
    ).toBe(1n);
  });

  it("bumps when a package digest is backfilled, but leaves unrelated updates alone", async () => {
    const name = `epoch-package-${randomUUID().slice(0, 8)}`;
    const bytes = await pluginTgz({ manifest: { name }, extension: {} });
    const { sha256 } = await asPlatform("ingest the package epoch fixture", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: "epoch" }),
    );
    const packageRow = db.selectFrom("extension_packages").where("sha256", "=", sha256);
    const { sha512 } = await packageRow.select("sha512").executeTakeFirstOrThrow();
    expect(sha512).toMatch(/^[a-f0-9]{128}$/);
    const writePackage = () => db.updateTable("extension_packages").where("sha256", "=", sha256);
    await writePackage().set({ sha512: null }).execute();
    expect(await moved(() => writePackage().set({ source_ref: "updated" }).execute())).toBe(0n);
    expect(await moved(() => writePackage().set({ sha512 }).execute())).toBe(1n);
    expect(
      await moved(() => writePackage().set({ sha512, source_ref: "updated again" }).execute()),
    ).toBe(0n);
    expect(
      await moved(() =>
        writePackage()
          .set({ name: `${name}-renamed` })
          .execute(),
      ),
    ).toBe(1n);
  });

  it("bumps for a TRUNCATE, which fires no row triggers", async () => {
    expect(await moved(() => sql`TRUNCATE capybara.catalog_dependency_edges`.execute(raw))).toBe(
      1n,
    );
  });

  it("is not suppressed by a bump flag left on a pooled session", async () => {
    const itemId = await catalogItem(`stale-${randomUUID().slice(0, 8)}`);
    await raw.connection().execute(async (conn) => {
      // A session-level value (an earlier transaction id, or the old marker) survives on the
      // connection; it must never match the transaction that writes next.
      await sql`SELECT set_config('capybara.grant_epoch_bumped', txid_current()::text, false)`.execute(
        conn,
      );
      const before = await epoch();
      await sql`INSERT INTO capybara.catalog_item_scope_orgs (item_id, org_id) VALUES (${itemId}, ${orgId})`.execute(
        conn,
      );
      expect((await epoch()) - before).toBe(1n);
    });
  });

  it("does not bump for a rolled-back transaction or an org rename", async () => {
    const rollback = new Error("roll back");
    expect(
      await moved(() =>
        k.app
          .get(TransactionHost)
          .run(async () => {
            await catalogItem(`rolled-${randomUUID().slice(0, 8)}`);
            throw rollback;
          })
          .catch((err: unknown) => {
            if (err !== rollback) throw err;
          }),
      ),
    ).toBe(0n);
    expect(
      await moved(() =>
        db.updateTable("orgs").set({ name: "Renamed" }).where("id", "=", orgId).execute(),
      ),
    ).toBe(0n);
  });
});

describe("audit columns", () => {
  it("does not bump when only audit columns change, as in an account erasure cascade", async () => {
    const itemId = await catalogItem(`audit-${randomUUID().slice(0, 8)}`);
    await withOrgScope(orgId, () =>
      k.app
        .get(TransactionHost)
        .run(() =>
          k.app.get(ScopeWriter).setOrgSwitch({ kind: "plugin", id: itemId }, orgId, true, ownerId),
        ),
    );
    expect(
      await moved(() =>
        db
          .updateTable("catalog_item_org_switches")
          .set({ updated_by: null, updated_at: new Date() })
          .where("item_id", "=", itemId)
          .execute(),
      ),
    ).toBe(0n);
    expect(
      await moved(() =>
        db
          .updateTable("catalog_item_org_switches")
          .set({ enabled: false })
          .where("item_id", "=", itemId)
          .execute(),
      ),
    ).toBe(1n);
  });
});

describe("existing revoking writers", () => {
  it("org extension disable (extension.org-disabled)", async () => {
    const configs = k.app.get(OrgExtensionConfigs);
    await withOrgScope(orgId, () => configs.put(orgId, "fake-web", { enabled: true }, ownerId));
    expect(
      await moved(() =>
        withOrgScope(orgId, () => configs.put(orgId, "fake-web", { enabled: false }, ownerId)),
      ),
    ).toBe(1n);
  });

  it("catalog org switch and platform disable (catalog.org-intent-changed)", async () => {
    const itemId = await catalogItem(`switch-${randomUUID().slice(0, 8)}`);
    const writer = k.app.get(ScopeWriter);
    const tx = k.app.get(TransactionHost);
    expect(
      await moved(() =>
        withOrgScope(orgId, () =>
          tx.run(() => writer.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, false, null)),
        ),
      ),
    ).toBe(1n);
    expect(
      await moved(() =>
        asPlatform("disable the fixture plugin", () =>
          tx.run(() => writer.setDisabled({ kind: "plugin", id: itemId }, true)),
        ),
      ),
    ).toBe(1n);
  });

  it("permission snapshot narrowing and extension uninstall", async () => {
    const name = `epoch-${randomUUID().slice(0, 8)}`;
    const installs = k.app.get(ExtensionInstalls);
    const ops = k.app.get(ExtensionAdminOps);
    await asPlatform("stage the fixture extension", async () => {
      const bytes = await pluginTgz({
        manifest: { name, version: "1.0.0" },
        extension: { entry: "export default {}" },
      });
      const review = await installs.ingest(null, bytes, { source: "file", ref: "epoch" });
      await ops.install(name, review.sha256, null);
    });
    const generation = async () =>
      (
        await db
          .selectFrom("extension_installs")
          .select("install_generation")
          .where("name", "=", name)
          .executeTakeFirstOrThrow()
      ).install_generation;
    await db
      .updateTable("extension_installs")
      .set({ updated_by: ownerId })
      .where("name", "=", name)
      .execute();
    const before = await generation();
    expect
      .soft(
        await moved(() =>
          db
            .updateTable("extension_installs")
            .set({ updated_by: null, updated_at: new Date() })
            .where("name", "=", name)
            .execute(),
        ),
      )
      .toBe(0n);
    expect(await generation()).toBe(before);
    expect(
      await moved(() => asPlatform("uninstall the fixture", () => ops.uninstall(name, null))),
    ).toBe(1n);
  });

  it("org network allowance added and removed (org.network_allowance_added / _removed)", async () => {
    const allowances = k.app.get(OrgNetworkAllowances);
    const actor = { accountId: ownerId };
    let id = "";
    expect(
      await moved(async () => {
        id = (await withOrgScope(orgId, () => allowances.add(orgId, "internal.example.com", actor)))
          .id;
      }),
    ).toBe(1n);
    expect(await moved(() => withOrgScope(orgId, () => allowances.remove(orgId, id, actor)))).toBe(
      1n,
    );
  });

  it("org deletion (org.deleted)", async () => {
    // Last: the fixture org goes away.
    expect(
      await moved(() => withOrgScope(orgId, () => k.app.get(OrgsService).softDelete(orgId, owner))),
    ).toBe(1n);
  });
});

describe("replica status grant epoch", () => {
  const plugin = () => `epoch-${randomUUID()}`;
  const arrival = (
    name: string,
    replica: string,
    age = 1,
    state = "loaded",
    digest: string | null = "a".repeat(128),
  ) =>
    sql`INSERT INTO capybara.extension_replica_status
      (plugin, replica_id, source, state, version, serving_sha512, heartbeat_at)
      VALUES (${name}, ${replica}, 'config', ${state}, '1', ${digest}, now() - make_interval(secs => ${age}::int))`;
  const beat = (name: string, age = 0) =>
    sql`UPDATE capybara.extension_replica_status SET heartbeat_at = now() - make_interval(secs => ${age}::int)
      WHERE plugin = ${name} AND replica_id = 'a'`;

  it("counts first arrival, departure, revival and deletion but skips equivalent live arrivals", async () => {
    const name = plugin();
    expect(await moved(() => arrival(name, "a").execute(raw))).toBe(1n);
    expect(await moved(() => beat(name).execute(raw))).toBe(0n);
    expect(await moved(() => beat(name, 3600).execute(raw))).toBe(1n);
    expect(await moved(() => beat(name).execute(raw))).toBe(1n);
    expect(await moved(() => arrival(name, "b").execute(raw))).toBe(0n);
    expect(await moved(() => beat(name, 3600).execute(raw))).toBe(1n);
    expect(await moved(() => beat(name).execute(raw))).toBe(0n);
    expect(
      await moved(() =>
        sql`DELETE FROM capybara.extension_replica_status WHERE plugin=${name} AND replica_id='a'`.execute(
          raw,
        ),
      ),
    ).toBe(1n);
    expect(
      await moved(() =>
        sql`DELETE FROM capybara.extension_replica_status WHERE plugin=${name}`.execute(raw),
      ),
    ).toBe(1n);
  });

  it("counts a lone revival even if the previous heartbeat was stale on insert", async () => {
    const name = plugin();
    await arrival(name, "a", 3600).execute(raw);
    expect(await moved(() => beat(name).execute(raw))).toBe(1n);
  });

  it("ignores unloaded heartbeats but invalidates non-equivalent reports and changes", async () => {
    const name = plugin();
    await arrival(name, "a", 1, "unloaded").execute(raw);
    expect(await moved(() => beat(name).execute(raw))).toBe(0n);
    await arrival(name, "b").execute(raw);
    for (const state of ["pending", "failed"])
      expect(await moved(() => arrival(name, state, 1, state).execute(raw))).toBe(1n);
    expect(await moved(() => arrival(name, "unknown", 1, "loaded", null).execute(raw))).toBe(1n);
    expect(
      await moved(() => arrival(name, "other", 1, "loaded", "b".repeat(128)).execute(raw)),
    ).toBe(1n);
    expect(
      await moved(() =>
        sql`UPDATE capybara.extension_replica_status SET state='failed' WHERE plugin=${name} AND replica_id='b'`.execute(
          raw,
        ),
      ),
    ).toBe(1n);
  });

  it("requires matching source and serving SHA-256 even for the same serving SHA-512", async () => {
    const name = plugin();
    await arrival(name, "a").execute(raw);
    for (const [id, source, sha] of [
      ["install", "install", null],
      ["different", "config", "f".repeat(64)],
    ] as const) {
      expect(
        await moved(() =>
          sql`INSERT INTO capybara.extension_replica_status
        (plugin, replica_id, source, state, version, serving_sha512, serving_sha256)
        VALUES (${name}, ${id}, ${source}, 'loaded', '1', repeat('a',128), ${sha})`.execute(raw),
        ),
      ).toBe(1n);
    }
  });

  it("does not rely on a sibling in the last third of its freshness window", async () => {
    const name = plugin();
    await arrival(name, "a", 150).execute(raw);
    expect(await moved(() => arrival(name, "b").execute(raw))).toBe(1n);
  });

  it.each([false, true])(
    "excludes backdated first arrivals in this transaction (savepoint %s)",
    async (savepoint) => {
      const name = plugin();
      expect(
        await moved(() =>
          raw.transaction().execute(async (tx) => {
            if (savepoint) await sql`SAVEPOINT first_pair`.execute(tx);
            await arrival(name, "a").execute(tx);
            await arrival(name, "b").execute(tx);
            if (savepoint) await sql`RELEASE SAVEPOINT first_pair`.execute(tx);
          }),
        ),
      ).toBe(1n);
    },
  );

  it("always bumps at repeatable read, even on a heartbeat", async () => {
    const name = plugin();
    await arrival(name, "a").execute(raw);
    for (const write of [beat(name), arrival(name, "b")]) {
      expect(
        await moved(() =>
          raw
            .transaction()
            .setIsolationLevel("repeatable read")
            .execute((tx) => write.execute(tx)),
        ),
      ).toBe(1n);
    }
  });

  it("leaves the transaction marker available for a later grant change", async () => {
    const name = plugin();
    await arrival(name, "a").execute(raw);
    expect(
      await moved(() =>
        raw.transaction().execute(async (tx) => {
          await arrival(name, "b").execute(tx);
          await sql`SET CONSTRAINTS ALL IMMEDIATE`.execute(tx);
          const marker = await sql<{
            bumped: boolean;
          }>`SELECT current_setting('capybara.grant_epoch_bumped',true)
        IS NOT DISTINCT FROM txid_current()::text AS bumped`.execute(tx);
          expect(marker.rows[0]?.bumped).toBe(false);
          await sql`INSERT INTO capybara.extension_revision_grants
        (plugin,version,sha512,generation,keys,purposes,purposes_digest,review_hash,approval_scope,source,authority,publisher_evidence)
        VALUES (${name},'1',repeat('a',128),1,'[]','[]',repeat('a',64),'review','all','auto','auto','none')`.execute(
            tx,
          );
        }),
      ),
    ).toBe(1n);
  });
});
