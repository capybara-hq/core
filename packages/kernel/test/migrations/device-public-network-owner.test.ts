import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startPostgresContainer } from "@capybara-hq/testing";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { conversions } from "./fixtures/device-public-network.js";
import { migrateThrough } from "./migrate-through.js";

const file = "0286_device_public_network.sql";
const source = await readFile(new URL(`../../src/migrations/${file}`, import.meta.url), "utf8");
const { input, v3, baseline } = conversions[0];
let server: Awaited<ReturnType<typeof startPostgresContainer>>;
let ownerUrl: string;
let owner: pg.Client;

// Bootstrap the real owner in an isolated cluster. The normal RLS helper would
// apply the target before we could seed a legacy publication and install a fault.
beforeAll(async () => {
  server = await startPostgresContainer();
  const bootstrap = await readFile(
    new URL("../../../../docker/db-roles.sql", import.meta.url),
    "utf8",
  );
  const admin = new pg.Client({ connectionString: server.url });
  const login = new URL(server.url);
  login.username = "capybara_owner";
  login.password = randomUUID();
  await admin.connect();
  try {
    await admin.query("BEGIN");
    await admin.query(
      `SELECT set_config('capybara.bootstrap_owner_password',$1,true),
      set_config('capybara.bootstrap_runtime_password',$2,true),
      set_config('capybara.bootstrap_provisioner_password',$3,true),
      set_config('capybara.bootstrap_legacy_role',current_user,true)`,
      [login.password, randomUUID(), randomUUID()],
    );
    await admin.query(bootstrap);
    await admin.query("COMMIT");
  } finally {
    await admin.end();
  }
  await migrateThrough(login.href, "0285");
  login.searchParams.set("options", "-c capybara.rls=enforce -c capybara.scope=platform");
  ownerUrl = login.href;
  owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  await owner.query(`INSERT INTO orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO accounts(id,display_name) VALUES ('a','Alice');
    INSERT INTO devices(id,org_id,owner_kind,owner_account_id,network_hosts) VALUES
      ('d1','one','personal','a','["one.example"]'),('d2','two','personal','a','["two.example"]');
    INSERT INTO deployment_settings(key,value) VALUES ('devicesNetwork','{"default":"open"}')`);
  await owner.query(
    "INSERT INTO permission_config_publication(id,projection,fingerprint) VALUES ('platform',$1,$2)",
    [input, v3.hash],
  );
});
afterAll(async () => {
  await owner?.end();
  await server?.stop();
});

const rows = async (query: string) => (await owner.query(query)).rows;
const migrateTarget = () => migrateThrough(ownerUrl, "0286");
async function snapshot() {
  const stage = await rows("SELECT to_regclass('capybara.permission_config_stage') AS relation");
  return {
    journal: await rows("SELECT * FROM _migrations ORDER BY name"),
    active: await rows("SELECT * FROM permission_config_publication"),
    staged: stage[0].relation === null ? null : await rows("SELECT * FROM permission_config_stage"),
    devices: await rows("SELECT * FROM devices ORDER BY id"),
    columns: await rows(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='capybara' AND table_name='devices' AND column_name IN ('network_mode','network_hosts') ORDER BY column_name",
    ),
    orgs: await rows("SELECT id,settings FROM orgs ORDER BY id"),
    pg: await rows("SELECT * FROM deployment_settings ORDER BY key"),
  };
}

it("rolls back owner migration faults and replays a committed stage under forced RLS", async () => {
  expect(
    await rows(`SELECT current_user AS login, r.rolsuper, r.rolbypassrls, c.relowner=r.oid AS owns,
      c.relrowsecurity, c.relforcerowsecurity, current_setting('capybara.rls') AS mode
      FROM pg_roles r JOIN pg_class c ON c.oid='capybara.devices'::regclass WHERE r.rolname=current_user`),
  ).toEqual([
    {
      login: "capybara_owner",
      rolsuper: false,
      rolbypassrls: false,
      owns: true,
      relrowsecurity: true,
      relforcerowsecurity: true,
      mode: "enforce",
    },
  ]);
  await owner.query("BEGIN; SET LOCAL capybara.scope='org'; SET LOCAL capybara.org_id='one'");
  try {
    expect(await rows("SELECT id FROM devices")).toEqual([{ id: "d1" }]);
  } finally {
    await owner.query("ROLLBACK");
  }
  const before = await snapshot();
  expect(before.devices).toHaveLength(2);
  expect(before.columns).toHaveLength(2);
  expect(before.staged).toBeNull();
  expect(before.journal.some((row) => row.name === file)).toBe(false);

  // Fail once during the data rewrite and once after DDL, just before commit.
  await owner.query(`CREATE FUNCTION fail_network_cutover() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_user <> 'capybara_owner' OR current_setting('capybara.rls') <> 'enforce' THEN
        RAISE EXCEPTION 'unexpected migration identity or RLS mode';
      END IF;
      RAISE EXCEPTION 'injected fault on %', TG_TABLE_NAME;
    END $$`);
  for (const [table, event] of [
    ["orgs", "UPDATE"],
    ["_migrations", "INSERT"],
  ] as const) {
    await owner.query(`CREATE TRIGGER fail_cutover AFTER ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION fail_network_cutover()`);
    try {
      await expect(migrateTarget()).rejects.toMatchObject({
        cause: { code: "P0001", message: `injected fault on ${table}` },
      });
      expect(await snapshot()).toEqual(before);
    } finally {
      await owner.query(`DROP TRIGGER fail_cutover ON ${table}`);
    }
  }

  await migrateTarget();
  const committed = await snapshot();
  expect(committed.journal.filter((row) => row.name === file)).toHaveLength(1);
  expect(committed.active).toEqual(before.active);
  expect(committed.columns).toEqual([]);
  expect(committed.staged).toEqual([
    {
      id: "platform",
      previous_hash: v3.hash,
      baseline: JSON.parse(baseline.bytes),
      baseline_hash: baseline.hash,
    },
  ]);
  expect(committed.orgs).toEqual(
    ["one", "two"].map((id) => ({ id, settings: { deviceNetwork: { hosts: [] } } })),
  );
  expect(committed.pg).toContainEqual(
    expect.objectContaining({ key: "devicesNetwork", value: { mode: "allowlist", hosts: [] } }),
  );

  // Journal replay skips the file. Execute its body separately after commit
  // to exercise the pending-stage branch with the legacy columns already gone.
  await migrateTarget();
  expect(await snapshot()).toEqual(committed);
  await owner.query("BEGIN; SET LOCAL search_path TO capybara, public");
  try {
    await owner.query(source);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
  expect(await snapshot()).toEqual(committed);
});
