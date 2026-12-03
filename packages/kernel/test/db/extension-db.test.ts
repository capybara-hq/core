import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPostgresContainer, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { extensionDbIdentity, extensionDbPool } from "../../src/db/extension-db.js";
import { transferKnownExtensionSchemas } from "../../src/db/extension-schema-transfer.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ensureMigrated, unrunMigrations } from "../../src/extensions/migrate-lock.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { migrateAll } from "../../src/kernel.js";
import { runConfig, startKernel } from "../helpers/runs.js";

const fixture = fileURLToPath(new URL("../fixtures/plugins/db-identity/index.ts", import.meta.url));
const bootstrap = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const password = "disposable-extension-roles-test";
const digest = "a".repeat(64);
let pg: TestContainer;
let redis: TestContainer;
let admin: ReturnType<typeof createDb>;
let runtime: ReturnType<typeof createDb>;
let url: string;
let ownerUrl: string;
let extensionsUrl: string;

function roleUrl(role: string) {
  const connection = new URL(pg.url);
  connection.username = role;
  connection.password = password;
  return connection.toString();
}

beforeAll(async () => {
  [pg, redis] = await Promise.all([startPostgresContainer(), startTestRedis()]);
  url = roleUrl("capybara_runtime");
  ownerUrl = roleUrl("capybara_owner");
  extensionsUrl = roleUrl("capybara_extensions");
  admin = createDb(pg.url, 2);
  runtime = createDb(url, 2);
  await admin.transaction().execute(async (tx) => {
    await sql`select set_config('capybara.bootstrap_owner_password', ${password}, true),
      set_config('capybara.bootstrap_runtime_password', ${password}, true),
      set_config('capybara.bootstrap_extensions_password', ${password}, true)`.execute(tx);
    await sql.raw(bootstrap).execute(tx);
  });

  // Stage using the legacy administrator as the serving URL. Serving switches to runtime below.
  await migrateAll(
    runConfig(
      { pg: pg.url, redis: redis.url },
      { db: { url: pg.url, migrationUrl: ownerUrl, extensionsUrl }, extensions: [fixture] },
    ),
  );
  await sql`create table public.operator_private (id int)`.execute(admin);
});

afterAll(async () => {
  await Promise.all([runtime?.destroy(), admin?.destroy()]);
  await Promise.all([redis?.stop(), pg?.stop()]);
});

it("uses the shared login for the config-declared migration and ctx.db", async () => {
  const app = await startKernel(
    runConfig(
      { pg: url, redis: redis.url },
      {
        db: { url, extensionsUrl, rls: "scoped" },
        extensions: [fixture],
        roles: ["api"],
      },
    ),
  );
  const sessions = () =>
    sql`select pid from pg_catalog.pg_stat_activity
    where usename = 'capybara_extensions'`
      .execute(admin)
      .then((r) => r.rows);
  try {
    const host = app.app.get(ExtensionHost);
    const original = await sessions();
    expect(original).toHaveLength(1);
    await sql`insert into plugin_db_identity.session_info (kind) values ('fail-setup')`.execute(
      admin,
    );
    await expect(host.reload("db-identity")).rejects.toThrow("Requested setup failure");
    await expect.poll(sessions).toEqual(original);
    await sql`delete from plugin_db_identity.session_info where kind = 'fail-setup'`.execute(admin);
    await host.reload("db-identity");
    await expect.poll(sessions).toEqual([{ pid: expect.any(Number) }]);
    expect(await sessions()).not.toEqual(original);
    const rows = await sql`select * from plugin_db_identity.session_info order by kind`.execute(
      admin,
    );
    expect(rows.rows).toEqual(
      ["migration", "runtime", "runtime"].map((kind) => ({
        kind,
        login: "capybara_extensions",
        path: "plugin_db_identity",
        scope: "platform",
      })),
    );
  } finally {
    await app.close();
  }
  await expect.poll(sessions).toEqual([]);
});

it("gives two extensions independent paths on the same login", async () => {
  const identity = extensionDbIdentity({ url, extensionsUrl });
  const first = extensionDbPool(identity.resolve("db-identity"), "db-identity", { rls: "scoped" });
  const second = extensionDbPool(identity.resolve("db-peer"), "db-peer", { rls: "scoped" });
  try {
    await sql`create schema plugin_db_peer authorization capybara_extensions`.execute(admin);
    const query = sql`select current_user as login, array_to_string(current_schemas(false), ',') as path,
      pg_backend_pid() as pid`;
    const [a, b] = await Promise.all([query.execute(first), query.execute(second)]);
    expect(a.rows).toEqual([
      {
        login: "capybara_extensions",
        path: "plugin_db_identity,public",
        pid: expect.any(Number),
      },
    ]);
    expect(b.rows).toEqual([
      { login: "capybara_extensions", path: "plugin_db_peer,public", pid: expect.any(Number) },
    ]);
    expect(a.rows).not.toEqual(b.rows);
  } finally {
    await Promise.all([first.destroy(), second.destroy()]);
  }
});

it("evaluates the local policy predicate on a scoped extension connection", async () => {
  const identity = extensionDbIdentity({ url, extensionsUrl }).resolve("db-identity");
  const pool = extensionDbPool(identity, "db-identity", { rls: "enforce" });
  try {
    const query = sql`select rls_admits('one') is true as one, rls_admits('two') is true as two,
      rls_admits(null) is true as unbound`;
    const [one, two] = await Promise.all([
      withOrgScope("one", () => query.execute(pool)),
      withOrgScope("two", () => query.execute(pool)),
    ]);
    expect(one.rows).toEqual([{ one: true, two: false, unbound: false }]);
    expect(two.rows).toEqual([{ one: false, two: true, unbound: false }]);
  } finally {
    await pool.destroy();
  }
});

it("closes an extension pool even when its drained caller still holds a transaction", async () => {
  const identity = extensionDbIdentity({ url, extensionsUrl }).resolve("db-identity");
  const pool = extensionDbPool(identity, "db-identity", { rls: "scoped" });
  let resolveReady = (_pid: number) => {};
  let rejectReady = (_error: unknown) => {};
  let releaseCaller = () => {};
  const ready = new Promise<number>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const caller = new Promise<void>((resolve) => {
    releaseCaller = resolve;
  });
  const result = pool
    .transaction()
    .execute(async (tx) => {
      const {
        rows: [session],
      } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
      if (!session) throw new Error("No transaction session");
      resolveReady(session.pid);
      await caller;
    })
    .catch((error: unknown) => {
      rejectReady(error);
      return error;
    });
  try {
    const pid = await ready;
    await pool.destroy();
    await expect
      .poll(async () => {
        const query = await sql`select pid from pg_stat_activity where pid = ${pid}`.execute(admin);
        return query.rows;
      })
      .toEqual([]);
  } finally {
    releaseCaller();
    await result;
    await pool.destroy();
  }
});

it("authenticates the target URL before transferring any legacy data", async () => {
  await sql`create schema plugin_db_preflight`.execute(admin);
  const target = new URL(extensionsUrl);
  target.password = "incorrect-fixture-password";
  const invalid = extensionDbIdentity({ url, extensionsUrl: target.toString() });
  await expect(transferKnownExtensionSchemas(pg.url, invalid, ["db-preflight"])).rejects.toThrow(
    /Cannot verify extension database login/,
  );
  await sql`create database db_preflight_mismatch`.execute(admin);
  const differentDb = new URL(pg.url);
  differentDb.pathname = "/db_preflight_mismatch";
  const wrongAdmin = createDb(differentDb.toString(), 1);
  try {
    await sql`create schema capybara`.execute(wrongAdmin);
    const otherTarget = new URL(extensionsUrl);
    otherTarget.pathname = differentDb.pathname;
    const wrong = extensionDbIdentity({ url, extensionsUrl: otherTarget.toString() });
    await expect(
      transferKnownExtensionSchemas(pg.url, wrong, ["db-preflight"]),
    ).rejects.toHaveProperty("cause.message", "The extension URL points to another database");
  } finally {
    await wrongAdmin.destroy();
  }
  const { rows } = await sql`select pg_get_userbyid(nspowner) as owner from pg_namespace
    where nspname = 'plugin_db_preflight'`.execute(admin);
  expect(rows).toEqual([{ owner: decodeURIComponent(new URL(pg.url).username) }]);
});

it("denies kernel objects during a catalog migration and publishes only after retry succeeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "capybara-extension-db-"));
  const name = "db-catalog";
  const file = "0001_items.sql";
  const db = kernelDb(runtime);
  const login = extensionDbIdentity({ url, extensionsUrl }).resolve(name);
  const events: unknown[] = [];
  const deps = {
    db,
    dbUrl: url,
    extensionDb: login,
    bus: {
      async publish(_topic: string, data: unknown) {
        events.push(data);
      },
    },
  };
  try {
    await db
      .insertInto("extension_packages")
      .values({
        sha256: digest,
        name,
        package_name: "@test/db-catalog",
        version: "1.0.0",
        size: 1,
        section: JSON.stringify({}),
        blob_store: "pg",
        source: "file",
        source_ref: "fixture",
      })
      .execute();
    await db
      .insertInto("extension_installs")
      .values({
        name,
        sha256: digest,
        version: "1.0.0",
        source: "file",
        desired_state: "enabled",
      })
      .execute();
    for (const probe of [
      "select * from capybara.orgs",
      "select capybara.rls_admits('org')",
      "select nextval('capybara.org_tool_policy_row_revision_seq')",
      "select * from capybara._migrations",
      "select * from public.operator_private",
    ]) {
      await writeFile(join(dir, file), probe);
      await expect(ensureMigrated(deps, name, digest, dir)).rejects.toThrow(/permission denied/);
    }
    expect(events).toEqual([]);
    expect(
      await db
        .selectFrom("extension_installs")
        .select("migrated_sha")
        .where("name", "=", name)
        .executeTakeFirst(),
    ).toEqual({ migrated_sha: null });
    const migration =
      "create table items as select current_user as owner, current_schema() as schema";
    await writeFile(join(dir, file), migration);
    const outcomes = await Promise.all([
      ensureMigrated(deps, name, digest, dir),
      ensureMigrated(deps, name, digest, dir),
    ]);
    expect(outcomes).toContain("migrated");
    expect(events).toEqual([{ plugin: name, sha256: digest }]);
    expect((await sql`select * from plugin_db_catalog.items`.execute(admin)).rows).toEqual([
      { owner: "capybara_extensions", schema: "plugin_db_catalog" },
    ]);
    expect(await unrunMigrations(db, name, [{ file, sql: migration }], login)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("refuses unexpected objects before changing an extension schema owner", async () => {
  await sql`create schema plugin_db_unexpected;
    create table plugin_db_unexpected.intruder (id int);
    alter table plugin_db_unexpected.intruder owner to capybara_runtime`.execute(admin);
  const shared = extensionDbIdentity({ url, extensionsUrl });
  await expect(transferKnownExtensionSchemas(pg.url, shared, ["db-unexpected"])).rejects.toThrow(
    /plugin_db_unexpected\.intruder.*capybara_runtime/,
  );
});

it("transfers known schemas and journals again to two independent owners", async () => {
  await sql`create schema plugin_db_left;
    create schema plugin_db_right;
    create schema plugin_unregistered;
    create table plugin_db_left._migrations (name text, checksum text);
    create table plugin_db_left.items (id serial, note text);
    insert into plugin_db_left._migrations values ('0001_items.sql', 'retained-checksum');
    insert into plugin_db_left.items(note) values ('old item');
    create function plugin_db_right.answer() returns integer language sql as 'select 42';
    create role fixture_left login password 'disposable-extension-roles-test';
    create role fixture_right login password 'disposable-extension-roles-test';
    insert into capybara.extension_name_owners (name, package_name)
      values ('db-left', '@test/db-left'), ('db-right', '@test/db-right')`.execute(admin);
  const shared = extensionDbIdentity({ url, extensionsUrl });
  await transferKnownExtensionSchemas(pg.url, shared, []);
  const scoped = {
    resolve(name: string) {
      if (name !== "db-left" && name !== "db-right") return shared.resolve(name);
      const login = name === "db-left" ? "fixture_left" : "fixture_right";
      return { login, url: roleUrl(login), separate: true };
    },
  };
  // PostgreSQL requires the target owner to hold database CREATE for schema ownership.
  const {
    rows: [db],
  } = await sql<{ database: string }>`select current_database() as database`.execute(admin);
  if (!db) throw new Error("No fixture database");
  await sql`grant create on database ${sql.id(db.database)} to fixture_left, fixture_right`.execute(
    admin,
  );
  await transferKnownExtensionSchemas(pg.url, scoped, []);
  await transferKnownExtensionSchemas(pg.url, scoped, []);
  const owners = await sql`select nspname, pg_get_userbyid(nspowner) as owner
    from pg_namespace where nspname in ('plugin_db_left', 'plugin_db_right', 'plugin_unregistered')
    order by nspname`.execute(admin);
  expect(owners.rows).toEqual([
    { nspname: "plugin_db_left", owner: "fixture_left" },
    { nspname: "plugin_db_right", owner: "fixture_right" },
    { nspname: "plugin_unregistered", owner: decodeURIComponent(new URL(pg.url).username) },
  ]);
  expect((await sql`select * from plugin_db_left._migrations`.execute(admin)).rows).toEqual([
    { name: "0001_items.sql", checksum: "retained-checksum" },
  ]);
  expect((await sql`select * from plugin_db_left.items`.execute(admin)).rows).toEqual([
    { id: 1, note: "old item" },
  ]);
  expect(
    (
      await sql`select pg_get_userbyid(relowner) as owner from pg_class
    where oid in ('plugin_db_left._migrations'::regclass, 'plugin_db_left.items_id_seq'::regclass)
    order by relname`.execute(admin)
    ).rows,
  ).toEqual([{ owner: "fixture_left" }, { owner: "fixture_left" }]);
  expect(
    (
      await sql`select pg_get_userbyid(proowner) as owner from pg_proc
    where oid = 'plugin_db_right.answer()'::regprocedure`.execute(admin)
    ).rows,
  ).toEqual([{ owner: "fixture_right" }]);
  const left = extensionDbPool(scoped.resolve("db-left"), "db-left", { rls: "off" });
  try {
    expect((await sql`select note from items`.execute(left)).rows).toEqual([{ note: "old item" }]);
    await expect(sql`select plugin_db_right.answer()`.execute(left)).rejects.toThrow(
      /permission denied/,
    );
  } finally {
    await left.destroy();
  }
});
