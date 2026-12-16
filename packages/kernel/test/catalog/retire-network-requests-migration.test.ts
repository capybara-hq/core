import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFreshDatabase,
  prepareRlsTestDb,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  testMigrationUrl,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor } from "../helpers/identity.js";
import { PW, type Req, runConfig, session, startKernel, type TestKernel } from "../helpers/runs.js";
import { conversions } from "../migrations/fixtures/device-public-network.js";
import { inTestOperationScope } from "../platform/operation-scope.js";

// The v3 publication without configured profiles converts to the ordinary startup config.
const { v3, baseline } = conversions[1];
const convertedSettings = [
  { id: "one", settings: { deviceNetwork: { hosts: [] } } },
  { id: "two", settings: {} },
];
const file = "0284_retire_network_requests.sql";
const dir = mkdtempSync(join(tmpdir(), "cap-host-requests-"));
let pg: TestContainer;
let redis: TestContainer;
let db: ReturnType<typeof createDb>;
let kernel: TestKernel;
let admin: string;
let member: string;
const pending = randomUUID();
const approved = randomUUID();
const plugin = randomUUID();
const enable = randomUUID();
const setup = randomUUID();
const model = randomUUID();
const other = randomUUID();

const query = async (text: string) => (await sql.raw(text).execute(db)).rows;
const publication = () =>
  query("select id, projection, fingerprint from capybara.permission_config_publication");
const stage = () =>
  query("select id, previous_hash, baseline, baseline_hash from capybara.permission_config_stage");
const requests = () => query("select * from capybara.catalog_requests order by id");
const evidence = async () => ({
  requests: await query(
    "select * from capybara.catalog_requests where kind <> 'network_allowlist' order by id",
  ),
  settings: await query("select id, settings from capybara.orgs order by id"),
  audit: await query("select * from capybara.audit_events order by id"),
});
const checks = () =>
  query(`select conname, convalidated, pg_get_constraintdef(oid) as definition
  from pg_constraint where conrelid = 'capybara.catalog_requests'::regclass
  and conname in ('catalog_requests_target_check','catalog_requests_kind_check') order by conname`);
const migrateFixture = () => migrate(pg.url, { schema: "capybara", dir });

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  db = createDb(pg.url, 3);
  for (const f of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (f.endsWith(".sql") && f < file) copyFileSync(join(KERNEL_MIGRATIONS_DIR, f), join(dir, f));
  }
  await migrateFixture();
  await sql`insert into capybara.permission_config_publication (id, projection, fingerprint)
    values ('platform', ${v3.bytes}::jsonb, ${v3.hash})`.execute(db);
  const accounts = accountsFor(kernelDb(db));
  admin = (await accounts.createLocal({ login: "boss", password: PW, displayName: "Boss" })).id;
  member = (await accounts.createLocal({ login: "mia", password: PW, displayName: "Mia" })).id;
  await sql`insert into capybara.orgs (id,slug,name,settings) values
    ('one','one','One','{"deviceNetwork":{"extraHosts":["approved.example"]}}'),
    ('two','two','Two','{}')`.execute(db);
  await sql`insert into capybara.memberships (org_id,account_id,role) values
    ('one',${admin},'owner'),('one',${member},'member'),('two',${member},'member')`.execute(db);
  await sql`insert into capybara.catalog_items (id,name,publisher,description,latest_version,scope)
    values (${plugin},'reports','p','d','1.0.0','optional')`.execute(db);
  await sql`insert into capybara.agents (id,org_id,owner_account_id,visibility,current_version)
    values ('writer','one',${member},'org',1)`.execute(db);
  await sql`insert into capybara.agent_versions (agent_id,version,definition,created_by)
    values ('writer',1,'{"name":"Writer"}',${member})`.execute(db);
  await sql`insert into capybara.catalog_requests
    (id,org_id,kind,stage,requested_by,status,detail,decided_at,dismissed_at) values
    (${pending},'one','network_allowlist','org',${member},'pending','{"hosts":["pending.example"]}',null,null),
    (${approved},'one','network_allowlist','org',${member},'approved','{"hosts":["approved.example"]}',now(),null),
    (gen_random_uuid(),'two','network_allowlist','org',${member},'rejected','{"hosts":["denied.example"]}',now(),now()),
    (gen_random_uuid(),'two','network_allowlist','org',${member},'pending','{"hosts":["other.example"]}',null,null)`.execute(
    db,
  );
  await sql`insert into capybara.audit_events (org_id,action,target,detail) values
    ('one','catalog.requested',${pending},'{"kind":"network_allowlist","hosts":["pending.example"]}'),
    ('one','catalog.request_decided',${approved},'{"kind":"network_allowlist","decision":"approve"}'),
    ('one','org.settings_updated','one',${JSON.stringify({ requestId: approved })}::jsonb),
    ('two','catalog.requested',${other},'{"kind":"enable"}')`.execute(db);
  const target = { kind: "plugin", id: plugin };
  const detail = JSON.stringify({ target, subject: target, followers: [{ accountId: admin }] });
  await sql`insert into capybara.catalog_requests
    (id,org_id,kind,stage,requested_by,status,item_id,detail,created_at) values
    (${enable},'one','enable','org',${member},'pending',${plugin},${detail}::jsonb,'2026-01-03'),
    (${other},'two','enable','org',${member},'pending',${plugin},${detail}::jsonb,'2026-01-04'),
    (gen_random_uuid(),'two','enable','org',${member},'cancelled',${plugin},${detail}::jsonb,'2026-01-01'),
    (gen_random_uuid(),'one','access','deployment',${member},'pending',${plugin},'{"hosts":["pending.example"]}','2026-01-01')`.execute(
    db,
  );
  await sql`insert into capybara.catalog_requests (id,org_id,kind,stage,requested_by,entry_name)
    values (gen_random_uuid(),'one','import','deployment',${member},'external')`.execute(db);
  await sql`insert into capybara.catalog_requests (id,org_id,kind,stage,requested_by,agent_id,pending_keys,created_at)
    values (${setup},'one','connector_setup','org',${member},'writer','["docs"]','2026-01-02')`.execute(
    db,
  );
  const modelTarget = { kind: "model", id: JSON.stringify(["model-fake", "fake-1"]) };
  await sql`insert into capybara.catalog_requests (id,org_id,kind,stage,requested_by,detail,created_at)
    values (${model},'one','enable','org',${member},${JSON.stringify({ target: modelTarget })}::jsonb,'2026-01-01')`.execute(
    db,
  );
});

afterAll(async () => {
  await kernel?.close();
  await db?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
  rmSync(dir, { recursive: true, force: true });
});

const journal = () => query("select * from capybara._migrations order by name");

// The role harness bootstraps the logins, then migrates as capybara_owner before
// provisioning extensions. Observe the journal and table under that same login.
async function migrateAsOwner(url: string) {
  const config = runConfig({ pg: url, redis: redis.url });
  await prepareRlsTestDb({ ...config.db, rls: "enforce" }, undefined, {
    masterKey: config.masterKey,
    redisUrl: redis.url,
  });
  const owner = createDb(await testMigrationUrl(url), 1);
  try {
    const result = await sql`select current_user as login, r.rolsuper, r.rolbypassrls,
      c.relrowsecurity, c.relforcerowsecurity, c.relowner = r.oid as owns_table
      from pg_roles r join pg_class c on c.oid = 'capybara.catalog_requests'::regclass
      where r.rolname = current_user`.execute(owner);
    expect(result.rows).toEqual([
      {
        login: "capybara_owner",
        rolsuper: false,
        rolbypassrls: false,
        relrowsecurity: true,
        relforcerowsecurity: true,
        owns_table: true,
      },
    ]);
    expect(
      (await sql`select name from capybara._migrations where name = ${file}`.execute(owner)).rows,
    ).toEqual([{ name: file }]);
    expect(
      (
        await sql`select conname from pg_constraint
      where conrelid = 'capybara.catalog_requests'::regclass and convalidated
        and conname in ('catalog_requests_kind_check','catalog_requests_target_check')
        and pg_get_constraintdef(oid) not like '%network_allowlist%'`.execute(owner)
      ).rows,
    ).toHaveLength(2);
  } finally {
    await owner.destroy();
  }
}

async function upgrade() {
  const before = await evidence();
  expect(before.settings).toEqual([
    { id: "one", settings: { deviceNetwork: { extraHosts: ["approved.example"] } } },
    { id: "two", settings: {} },
  ]);
  const original = await requests();
  const constraints = await checks();
  const history = await journal();
  expect(original).toHaveLength(before.requests.length + 4);
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
  const body = readFileSync(join(dir, file), "utf8");
  // A live reader blocks ACCESS EXCLUSIVE. Release only after the bounded wait fails.
  await db.transaction().execute(async (trx) => {
    await sql`lock table capybara.catalog_requests in access share mode`.execute(trx);
    await expect(migrateFixture()).rejects.toMatchObject({ cause: { code: "55P03" } });
  });
  const replay = async (abort: boolean) =>
    db.transaction().execute(async (trx) => {
      await sql`set local search_path to capybara, public`.execute(trx);
      await sql.raw(body).execute(trx);
      // Observe 0284 alone before rollback. Only the later 0286 may replace approved hosts.
      expect(
        (await sql`select id, settings from capybara.orgs order by id`.execute(trx)).rows,
      ).toEqual(abort ? before.settings : convertedSettings);
      if (abort) throw new Error("abort after checks");
    });
  await expect(replay(true)).rejects.toThrow("abort after checks");
  expect(await journal()).toEqual(history);
  expect(await checks()).toEqual(constraints);
  expect(await requests()).toEqual(original);
  expect(await evidence()).toEqual(before);

  expect(
    (await sql`select name from capybara._migrations where name = ${file}`.execute(db)).rows,
  ).toEqual([]);
  await migrateAsOwner(pg.url);
  const converted = { ...before, settings: convertedSettings };
  expect(await requests()).toEqual(before.requests);
  expect(await evidence()).toEqual(converted);
  expect(
    await query("select value from capybara.deployment_settings where key = 'devicesNetwork'"),
  ).toEqual([{ value: { mode: "allowlist", hosts: [] } }]);
  // SQL stages v4 while the verified v3 publication remains active until startup.
  expect(await publication()).toEqual([
    { id: "platform", projection: JSON.parse(v3.bytes), fingerprint: v3.hash },
  ]);
  const staged = [
    {
      id: "platform",
      previous_hash: v3.hash,
      baseline: JSON.parse(baseline.bytes),
      baseline_hash: baseline.hash,
    },
  ];
  expect(await stage()).toEqual(staged);
  const upgraded = await checks();
  expect(upgraded).toEqual(
    ["catalog_requests_kind_check", "catalog_requests_target_check"].map((conname) => ({
      conname,
      convalidated: true,
      definition: expect.not.stringContaining("network_allowlist"),
    })),
  );
  await replay(false);
  expect(await requests()).toEqual(before.requests);
  expect(await evidence()).toEqual(converted);
  expect(await stage()).toEqual(staged);
  expect(await checks()).toEqual(upgraded);
}

async function list(id: string, actorAccountId: string) {
  const op = kernel.app.get(PlatformOperations).get(id);
  if (!op) throw new Error(id);
  const ctx = {
    orgId: "one",
    actorAccountId,
    agentId: "writer",
    conversationId: randomUUID(),
    runId: randomUUID(),
    signal: new AbortController().signal,
  };
  return (await inTestOperationScope(op, ctx, () => op.run(op.input.parse({}), ctx))) as {
    total: number;
    next: string | null;
    items: { id: string; kind: string; name?: string }[];
  };
}

describe("the upgraded request catalog", () => {
  const base = "/api/v1/orgs/one";
  let boss: Req;
  let mia: Req;

  beforeAll(async () => {
    await upgrade();
    kernel = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
    expect(await stage()).toEqual([]);
    expect(await publication()).toEqual([
      { id: "platform", projection: JSON.parse(baseline.bytes), fingerprint: baseline.hash },
    ]);
    expect((await evidence()).settings).toEqual(convertedSettings);
    boss = await session(kernel, "boss");
    mia = await session(kernel, "mia");
  });

  it("refuses filing and stale decisions without changing settings, requests or audits", async () => {
    const before = await evidence();
    const filed = await mia({
      method: "POST",
      url: `${base}/catalog-requests/network`,
      payload: { hosts: ["pending.example"] },
    });
    expect(filed.statusCode).toBe(404);
    for (const res of [
      await boss({
        method: "POST",
        url: `${base}/catalog-requests/${pending}/decide`,
        payload: { approve: true },
      }),
      await boss({
        method: "POST",
        url: `${base}/catalog-requests/${pending}/decide`,
        payload: { approve: false },
      }),
      await mia({ method: "POST", url: `${base}/catalog-requests/${approved}/dismiss` }),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error.code).toBe("catalog.request_not_found");
    }
    expect(await evidence()).toEqual(before);
    expect(await requests()).toEqual(before.requests);
  });

  it("lists only surviving pending requests with their admin-facing names", async () => {
    const waiting = await list("requests.pending", admin);
    expect(waiting).toMatchObject({
      total: 3,
      next: null,
      items: [
        { id: enable, kind: "enable", name: "reports" },
        { id: setup, kind: "connector_setup", name: "Writer" },
        { id: model, kind: "enable", name: "enable" },
      ],
    });
  });

  it("keeps requester history scoped and omits the retired host field", async () => {
    const mine = await list("requests.list-mine", member);
    expect(mine.total).toBe(5);
    expect(mine.items.map((r) => r.id)).toEqual(expect.arrayContaining([enable, setup, model]));
    for (const row of mine.items) {
      expect(row).not.toHaveProperty("network");
      expect([pending, approved, other]).not.toContain(row.id);
    }
  });

  it("preserves admin inbox order and clears retired decision notices for the requester", async () => {
    for (const [req, expected] of [
      [boss, [enable, setup, model]],
      [mia, []],
    ] as const) {
      const inbox = await req({ method: "GET", url: `${base}/inbox` });
      expect(inbox.statusCode, inbox.body).toBe(200);
      const items = inbox.json().items as { id: string; type: string }[];
      expect(items.filter((i) => i.type.startsWith("catalog_request")).map((i) => i.id)).toEqual(
        expected,
      );
    }
  });

  it("rejects retired and malformed targets and keeps valid enable targets unique", async () => {
    const insert = (kind: string, detail: object | null = null, item: string | null = null) =>
      sql`insert into capybara.catalog_requests (id,org_id,stage,kind,detail,item_id)
      values (gen_random_uuid(),'one','org',${kind},${detail === null ? null : JSON.stringify(detail)}::jsonb,${item})`.execute(
        db,
      );
    await expect(insert("network_allowlist", { hosts: ["retired.example"] })).rejects.toMatchObject(
      {
        code: "23514",
      },
    );
    for (const attempt of [
      () => insert("import"),
      () => insert("connector_setup"),
      () => insert("enable", { target: { kind: "plugin", id: randomUUID() } }, plugin),
    ])
      await expect(attempt()).rejects.toMatchObject({
        code: "23514",
        constraint: "catalog_requests_target_check",
      });
    const detail = { target: { kind: "skill", id: randomUUID() } };
    // Leave the shared upgraded fixture unchanged when checking uniqueness.
    let firstInsertSucceeded = false;
    await expect(
      db.transaction().execute(async (trx) => {
        const add = () =>
          sql`insert into capybara.catalog_requests (id,org_id,stage,kind,detail)
      values (gen_random_uuid(),'one','org','enable',${JSON.stringify(detail)}::jsonb)`.execute(
            trx,
          );
        await add();
        firstInsertSucceeded = true;
        await add();
        throw new Error("Unexpectedly inserted a duplicate pending enable request");
      }),
    ).rejects.toMatchObject({ code: "23505", constraint: "catalog_requests_pending_enable_uq" });
    expect(firstInsertSucceeded).toBe(true);
  });
});

it("installs both validated checks as the restricted owner on a fresh database", async () => {
  const fresh = await createFreshDatabase(pg.url);
  try {
    const empty = createDb(fresh.url, 1);
    try {
      expect(
        (await sql`select to_regclass('capybara.catalog_requests') as relation`.execute(empty))
          .rows,
      ).toEqual([{ relation: null }]);
      await migrateAsOwner(fresh.url);
      expect((await sql`select id from capybara.catalog_requests`.execute(empty)).rows).toEqual([]);
    } finally {
      await empty.destroy();
    }
  } finally {
    await fresh.drop();
  }
});
