import { randomBytes } from "node:crypto";
import {
  createKeyring,
  extensionLoginName,
  KernelConfigSchema,
  unsealExtensionDbPassword,
} from "@capybara-hq/kernel";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  type TestContainer,
  testExtensionDbUrl,
} from "../src/index.js";

// The tenancy suites (the kernel enforce tests, the plugins' two-org enforce tests through the
// dual-replica harness) run on logins this fixture provisions: through the worker's reconcile
// path and the database's own non-superuser provisioner, never as the container superuser.

const FIRST = "rls-fixture-first";
const LATER = "rls-fixture-later";

let pgc: TestContainer;
let admin: pg.Client;
let database: string;

beforeAll(async () => {
  pgc = await startTestPostgres();
  admin = new pg.Client({ connectionString: pgc.url });
  await admin.connect();
  database = new URL(pgc.url).pathname.slice(1);
});

afterAll(async () => {
  await admin?.end();
  await pgc?.stop();
});

const dbConfig = () =>
  KernelConfigSchema.shape.db.parse({ url: pgc.url, poolMax: 2, rls: "enforce" });

/** How the login of `name` was made and what the kernel recorded for it. */
async function provisioning(name: string, provisioner: string) {
  const { rows } = await admin.query(
    `select (r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls)
         as elevated,
       exists (select from pg_auth_members m join pg_roles p on p.oid = m.member
         where m.roleid = r.oid and p.rolname = $3 and m.admin_option) as "provisionerAdmin",
       (select pg_get_userbyid(c.relowner) from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $4 and c.relname = '_capybara_effect_handoff') as "handoffOwner",
       l.state, l.reconciled_generation = l.generation as reconciled,
       (select count(*)::int from capybara.audit_events
         where action = 'extension.db_login.provisioned' and target = $1) as audited
     from capybara.extension_db_logins l, pg_roles r
     where l.name = $1 and r.rolname = $2`,
    [name, extensionLoginName(database, name), provisioner, `plugin_${name.replaceAll("-", "_")}`],
  );
  return rows[0];
}

it("provisions each fixture login through the reconcile path and the database's own provisioner", async () => {
  await registerTestExtensionNames([FIRST]);
  const db = await prepareRlsTestDb(dbConfig());
  expect(db.mode).toBe("split");
  const provisioner = new URL(db.provisionerUrl as string).username;
  const { rows: provisionerRole } = await admin.query(
    `select (rolsuper or rolbypassrls or rolreplication or rolcreatedb) as elevated,
       rolcreaterole as createrole from pg_roles where rolname = $1`,
    [provisioner],
  );
  expect(provisionerRole).toEqual([{ elevated: false, createrole: true }]);

  // A name registered after the database was prepared is provisioned the same way.
  await registerTestExtensionNames([LATER]);
  for (const name of [FIRST, LATER]) {
    expect(await provisioning(name, provisioner)).toEqual({
      elevated: false,
      // a role the provisioner created (PostgreSQL 16+ grants its creator ADMIN on it)
      provisionerAdmin: true,
      handoffOwner: provisioner,
      state: "ready",
      reconciled: true,
      // only the reconcile audits a provisioned login
      audited: 1,
    });
    const client = new pg.Client({ connectionString: await testExtensionDbUrl(pgc.url, name) });
    await client.connect();
    try {
      const { rows } = await client.query("select current_user as login");
      expect(rows).toEqual([{ login: extensionLoginName(database, name) }]);
    } finally {
      await client.end();
    }
  }

  // Another sealing key re-seals the rows, and the plaintext the fixture hands out stays theirs.
  const otherKey = randomBytes(32).toString("base64");
  await prepareRlsTestDb(dbConfig(), undefined, { masterKey: otherKey });
  const { rows } = await admin.query(
    `select name, password_revision as revision, password_master_key_id as "masterKeyId",
       password_sealed as sealed from capybara.extension_db_logins order by name`,
  );
  expect(rows.map((r) => r.name)).toEqual([FIRST, LATER]);
  for (const row of rows) {
    const password = unsealExtensionDbPassword(
      createKeyring(Buffer.from(otherKey, "base64"), []),
      { database, name: row.name, revision: row.revision },
      { sealed: row.sealed, masterKeyId: row.masterKeyId },
    );
    const handedOut = new URL(await testExtensionDbUrl(pgc.url, row.name));
    expect(decodeURIComponent(handedOut.password)).toBe(password);
  }
});
