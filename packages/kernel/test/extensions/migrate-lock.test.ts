import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPostgresContainer, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionDbIdentity } from "../../src/db/extension-db.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  ensureMigrated,
  MIGRATE_LOCK_PREFIX,
  unrunMigrations,
} from "../../src/extensions/migrate-lock.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";
import { truncateTables } from "../helpers/db.js";
import { prepareHostTestDb, testExtensionIdentity } from "../helpers/extensions.js";
import { cleanupInOrder } from "../helpers/fixture-cleanup.js";
import {
  migrationLocksFree,
  migrationState,
  reviewedMigrationDir,
} from "../helpers/reviewed-migrations.js";

/**
 * 插件迁移的持锁协调（C16，F-P）：独立连接上的 `pg_try_advisory_lock`，拿不到返回 busy；拿到后复核
 * `migrated_sha`、执行迁移、写 `migrated_sha`、发布 `plugins.migrated`；会话结束即释放锁（不泄漏到连接池）。
 */

let pgc: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let identity: ExtensionDbIdentity;
const NAMES = ["ml-a", "ml-b", "ml-c", "ml-d"];
let dir: string;
const published: { topic: string; payload: unknown }[] = [];
const bus = {
  async publish(topic: string, payload: unknown) {
    published.push({ topic, payload });
  },
};
const SHA1 = "a".repeat(64);
const SHA2 = "b".repeat(64);

async function seed(name: string, sha: string, migratedSha: string | null): Promise<void> {
  for (const s of [SHA1, SHA2]) {
    await db
      .insertInto("extension_packages")
      .values({
        sha256: s,
        name,
        package_name: `@t/${name}`,
        version: s === SHA1 ? "1.0.0" : "2.0.0",
        size: 1,
        section: JSON.stringify({}),
        blob_store: "pg",
        source: "file",
        source_ref: "upload",
      })
      .onConflict((oc) => oc.column("sha256").doNothing())
      .execute();
  }
  await db
    .insertInto("extension_installs")
    .values({
      name,
      sha256: sha,
      version: "x",
      source: "file",
      desired_state: "enabled",
      migrated_sha: migratedSha,
    })
    .execute();
}

const migratedSha = async (name: string) =>
  (
    await db
      .selectFrom("extension_installs")
      .select("migrated_sha")
      .where("name", "=", name)
      .executeTakeFirstOrThrow()
  ).migrated_sha;

// Each extension migrates as its own login, as the host does.
const resolve = (name: string) => () => identity.resolve(name);
const deps = (name: string) => ({ db, dbUrl: pgc.url, extensionDb: resolve(name), bus });

beforeAll(async () => {
  pgc = await startPostgresContainer();
  await prepareHostTestDb(pgc.url, NAMES);
  const raw = createDb(pgc.url, 3);
  destroyDb = () => raw.destroy();
  db = kernelDb(raw);
  identity = testExtensionIdentity(raw, pgc.url);
  dir = await mkdtemp(join(tmpdir(), "migrate-lock-"));
  await writeFile(
    join(dir, "0001_init.sql"),
    "CREATE TABLE IF NOT EXISTS hits (id serial PRIMARY KEY);\nINSERT INTO hits DEFAULT VALUES;\n",
  );
});
afterAll(async () => {
  await cleanupInOrder(
    () => destroyDb?.(),
    () => (dir ? rm(dir, { recursive: true, force: true }) : undefined),
    () => pgc?.stop(),
  );
});
beforeEach(async () => {
  published.length = 0;
  await truncateTables(db, "capybara.extension_installs, capybara.extension_packages");
  // Empty each extension's schema; the schema itself stays, owned by the extension's login.
  await sql`DO $$
    DECLARE t record;
    BEGIN
      FOR t IN SELECT schemaname, tablename FROM pg_tables
        WHERE schemaname IN ('plugin_ml_a', 'plugin_ml_b', 'plugin_ml_c', 'plugin_ml_d')
      LOOP
        EXECUTE format('DROP TABLE %I.%I CASCADE', t.schemaname, t.tablename);
      END LOOP;
    END $$`.execute(db);
});

describe("ensureMigrated", () => {
  it("requires a live device acknowledgement at ordinary install migration", async () => {
    const name = "ml-a";
    await seed(name, SHA1, null);
    const key = "permissions.deviceaccess.host:echo";
    const revision = { plugin: name, version: "1.0.0", sha512: SHA1 + SHA1 };
    await db
      .updateTable("extension_packages")
      .set({ sha512: revision.sha512 })
      .where("sha256", "=", SHA1)
      .execute();
    const source = { ...(await reviewedMigrationDir(dir)), hostServices: ["echo"] };
    const before = await migrationState(db, "plugin_ml_a");
    await expect(ensureMigrated(deps(name), name, SHA1, source)).rejects.toThrow(
      /requires device full access/,
    );
    expect(await migrationState(db, "plugin_ml_a")).toEqual(before);
    expect(await migratedSha(name)).toBeNull();
    expect(published).toEqual([]);
    expect(await migrationLocksFree(pgc.url, name, "plugin_ml_a")).toBe(true);
    const h = databaseHandles(db, createLogger("error"));
    const grants = new ExtensionRevisionGrants(h.db, h.txHost, NO_OUTBOX);
    await grants.record({
      revision,
      reviewHash: "review",
      publisher: { evidence: "none" },
      source: "operator_cli",
      approvedBy: null,
      approvalScope: { mode: "all" },
      realms: { device: [key] },
      purposes: [key, "permissions.deviceaccess:echo", "execution.full-access:device"].map(
        (key) => ({ key, en: "Run echo", zh: "运行服务" }),
      ),
    });
    expect(await ensureMigrated(deps(name), name, SHA1, source)).toBe("migrated");
    expect(await migratedSha(name)).toBe(SHA1);
  });

  it("拿到锁：执行迁移、写 migrated_sha、发布 plugins.migrated；再调一次不重复执行", async () => {
    await seed("ml-a", SHA1, null);
    expect(await ensureMigrated(deps("ml-a"), "ml-a", SHA1, await reviewedMigrationDir(dir))).toBe(
      "migrated",
    );
    expect(await migratedSha("ml-a")).toBe(SHA1);
    const hits = await sql<{ n: number }>`SELECT count(*)::int AS n FROM plugin_ml_a.hits`.execute(
      db,
    );
    expect(hits.rows[0]?.n).toBe(1);
    expect(published).toEqual([
      { topic: "plugins.migrated", payload: { plugin: "ml-a", sha256: SHA1 } },
    ]);
    expect(await ensureMigrated(deps("ml-a"), "ml-a", SHA1, await reviewedMigrationDir(dir))).toBe(
      "migrated",
    );
    expect(published).toHaveLength(1);
  });

  it("锁被别的会话持有 → busy，不执行；持有方释放后能拿到（锁不泄漏）", async () => {
    await seed("ml-b", SHA1, null);
    const holder = new pg.Client({ connectionString: pgc.url });
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [`${MIGRATE_LOCK_PREFIX}ml-b`]);
      expect(
        await ensureMigrated(deps("ml-b"), "ml-b", SHA1, await reviewedMigrationDir(dir)),
      ).toBe("busy");
      expect(await migratedSha("ml-b")).toBeNull();
      expect(published).toEqual([]);
    } finally {
      await holder.end();
    }
    expect(await ensureMigrated(deps("ml-b"), "ml-b", SHA1, await reviewedMigrationDir(dir))).toBe(
      "migrated",
    );
    // 多次 busy / migrated 之后，池里没有任何会话还拿着这把锁
    const held = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(
      db,
    );
    expect(held.rows[0]?.n).toBe(0);
  });

  it("两个调用并发：迁移只执行一次，另一个 busy 或看到已迁移", async () => {
    await seed("ml-c", SHA1, null);
    const migrations = await reviewedMigrationDir(dir);
    const r = await Promise.all([
      ensureMigrated(deps("ml-c"), "ml-c", SHA1, migrations),
      ensureMigrated(deps("ml-c"), "ml-c", SHA1, migrations),
      ensureMigrated(deps("ml-c"), "ml-c", SHA1, migrations),
    ]);
    expect(r).toContain("migrated");
    const hits = await sql<{ n: number }>`SELECT count(*)::int AS n FROM plugin_ml_c.hits`.execute(
      db,
    );
    expect(hits.rows[0]?.n).toBe(1);
    expect(published.filter((p) => p.topic === "plugins.migrated")).toHaveLength(1);
  });

  it("没有迁移目录：直接记下 migrated_sha；安装记录已换包时不迁移旧目标（busy）", async () => {
    await seed("ml-d", SHA2, SHA1);
    expect(await ensureMigrated(deps("ml-d"), "ml-d", SHA2, undefined)).toBe("migrated");
    expect(await migratedSha("ml-d")).toBe(SHA2);
    // 请求的是 SHA1，但记录已指向 SHA2
    expect(await ensureMigrated(deps("ml-d"), "ml-d", SHA1, await reviewedMigrationDir(dir))).toBe(
      "busy",
    );
    expect(await migratedSha("ml-d")).toBe(SHA2);
  });

  it("迁移失败：抛错、不写 migrated_sha，锁随会话释放", async () => {
    await seed("ml-a", SHA1, null);
    const bad = await mkdtemp(join(tmpdir(), "migrate-lock-bad-"));
    try {
      await writeFile(join(bad, "0001_bad.sql"), "THIS IS NOT SQL;");
      await expect(
        ensureMigrated(deps("ml-a"), "ml-a", SHA1, await reviewedMigrationDir(bad)),
      ).rejects.toThrow(/0001_bad/);
      expect(await migratedSha("ml-a")).toBeNull();
      expect(
        await ensureMigrated(deps("ml-a"), "ml-a", SHA1, await reviewedMigrationDir(dir)),
      ).toBe("migrated");
    } finally {
      await rm(bad, { recursive: true, force: true });
    }
  });
});

describe("ensureMigrated against the reviewed package", () => {
  it("refuses a tampered or a planted migration file and runs none of it", async () => {
    await seed("ml-a", SHA1, null);
    const reviewed = await reviewedMigrationDir(dir);
    const own = await mkdtemp(join(tmpdir(), "migrate-lock-tampered-"));
    try {
      await writeFile(join(own, "0001_init.sql"), "CREATE TABLE IF NOT EXISTS tampered (id int);");
      await expect(
        ensureMigrated(deps("ml-a"), "ml-a", SHA1, { ...reviewed, dir: own }),
      ).rejects.toThrow(/0001_init\.sql was modified/);
      await writeFile(join(own, "0001_init.sql"), await readFile(join(dir, "0001_init.sql")));
      await writeFile(
        join(own, "0002_planted.sql"),
        "CREATE TABLE IF NOT EXISTS planted (id int);",
      );
      await expect(
        ensureMigrated(deps("ml-a"), "ml-a", SHA1, { ...reviewed, dir: own }),
      ).rejects.toThrow(/0002_planted\.sql is not reviewed/);
      expect(await migratedSha("ml-a")).toBeNull();
      const tables = await sql<{ tablename: string }>`SELECT tablename FROM pg_tables
        WHERE schemaname = 'plugin_ml_a'`.execute(db);
      expect(tables.rows).toEqual([]);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});

describe("unrunMigrations（降级判断）", () => {
  it("目标版本的迁移文件都已执行（含 checksum 一致）→ 空；缺的或改过的列出来", async () => {
    await seed("ml-b", SHA1, null);
    await ensureMigrated(deps("ml-b"), "ml-b", SHA1, await reviewedMigrationDir(dir));
    const init = {
      file: "0001_init.sql",
      sql: "CREATE TABLE IF NOT EXISTS hits (id serial PRIMARY KEY);\nINSERT INTO hits DEFAULT VALUES;\n",
    };
    expect(await unrunMigrations("ml-b", [init], resolve("ml-b"))).toEqual([]);
    expect(await unrunMigrations("ml-b", [], resolve("ml-b"))).toEqual([]);
    expect(
      await unrunMigrations(
        "ml-b",
        [init, { file: "0002_more.sql", sql: "SELECT 1;" }],
        resolve("ml-b"),
      ),
    ).toEqual(["0002_more.sql"]);
    expect(await unrunMigrations("ml-b", [{ ...init, sql: "SELECT 2;" }], resolve("ml-b"))).toEqual(
      ["0001_init.sql"],
    );
    // The extension never migrated (no _migrations table in its schema)
    expect(await unrunMigrations("ml-c", [init], resolve("ml-c"))).toEqual(["0001_init.sql"]);
  });
});
