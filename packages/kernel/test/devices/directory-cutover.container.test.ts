import { prepareRlsTestDb } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  assertDirectoryZero,
  assertDrained,
  assertSameInventory,
  DirectoryCutoverGuard,
} from "../../src/devices/directory-cutover-guard.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { fixture, machineId } from "./grant-fixture.js";

const replica = fixture(true);
let guard: DirectoryCutoverGuard;
let pool: ReturnType<typeof createDb>;
const roster = [
  { orgId: "o", member: "a" },
  { orgId: "empty", member: null },
  { orgId: "other", member: "a" },
];
beforeAll(async () => {
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: replica().url, rls: "enforce" }),
  );
  pool = createDb(config.url, 2, undefined, { rls: "enforce" });
  const host = new TransactionHost(pool, createLogger("error"));
  guard = new DirectoryCutoverGuard(new KernelDb(pool, host), host);
});
afterAll(async () => {
  await pool?.destroy();
});
beforeEach(async () => {
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('empty','empty','Empty'),('other','other','Other');
 INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('other','a','owner');
 UPDATE capybara.device_service_placements SET status='stopped';
 UPDATE capybara.device_delegations SET revoked_at=now(), revoked_reason='test';
 TRUNCATE capybara.permission_authority_epochs,capybara.audit_events`.execute(replica().raw);
});
const census = () => guard.read(roster);
async function two() {
  await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,granted_by,path,expires_at)
 VALUES ('past','o','d','one','a','/old','2000-01-01 00:00:00.000123+00'),
 ('future','o','d','two','a','/later','2100-01-01 00:00:00.000456+00')`.execute(replica().raw);
}
it("keeps zero orgs and counts both original dates without disclosing paths", async () => {
  const z = await census();
  assertDrained(z);
  expect(z.map((x) => x.directories)).toEqual([
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]);
  await two();
  const rows = await census();
  assertDrained(rows);
  const o = rows.find((x) => x.orgId === "o");
  expect(o?.directories).toEqual([1, 1, 0]);
  expect(o?.grants).toEqual([0, 0, 0]);
  expect(o?.targets).toContainEqual(
    expect.objectContaining({ id: "past", machineId, expiresAt: "2000-01-01T00:00:00.000123Z" }),
  );
  expect(JSON.stringify(rows)).not.toContain("/old");
  expect(() => assertSameInventory(z, rows)).toThrow();
});
it("rejects incomplete rosters, duplicates, inaccessible witnesses, disabled RLS and foreign rows", async () => {
  for (const expected of [
    roster.slice(1),
    [...roster, ...roster],
    [...roster, { orgId: "lost", member: null }],
    roster.map((x) => ({ ...x, member: "missing" })),
  ])
    await expect(guard.read(expected)).rejects.toThrow();
  const { db, tx } = replica();
  await expect(new DirectoryCutoverGuard(db, tx).read(roster)).rejects.toThrow("visibility");
  await expect(guard.txHost.run(() => guard.read(roster))).rejects.toThrow("ambient transaction");
  await withOrgScope("o", async () => {
    const visible = await sql`SELECT org_id FROM capybara.memberships WHERE account_id='a'`.execute(
      pool,
    );
    expect(visible.rows).toEqual([{ org_id: "o" }]);
  });
});
it("keeps local IDs scoped and checks every org for open withdrawals", async () => {
  await sql`INSERT INTO capybara.device_withdrawals(org_id,id,scope,phase,state) VALUES
 ('o','shared','org','done','complete'),('other','shared','org','delegation','pending')`.execute(
    replica().raw,
  );
  const rows = await census();
  expect(() => assertDrained(rows)).toThrow("withdrawal");
  expect(rows.find((x) => x.orgId === "o")?.blockers).toEqual([]);
});
it("refuses missing 0281 schema even if no decisions remain", async () => {
  const raw = replica().raw;
  await sql`ALTER TABLE capybara.device_withdrawals RENAME TO missing_withdrawals`.execute(raw);
  try {
    await expect(census()).rejects.toThrow();
  } finally {
    await sql`ALTER TABLE capybara.missing_withdrawals RENAME TO device_withdrawals`.execute(raw);
  }
});
it("rejects a NULL expiry without counting revoked decisions", async () => {
  await two();
  await sql`UPDATE capybara.conversation_device_directories SET expires_at=NULL, revoked_at=CASE WHEN id='past' THEN now() END`.execute(
    replica().raw,
  );
  const rows = await census();
  expect(rows.find((x) => x.orgId === "o")?.directories).toEqual([0, 0, 1]);
  expect(() => assertDrained(rows)).toThrow("untimed");
});
const binding = sql`INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,tag,status,stopped_at,required_scope,machine_id,epoch)
VALUES ('b','o','d','a','i','tag','stopped',now(),'{}',${machineId},'test')`;
const receipt = sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch,settled_at)
VALUES ('o','d','host','svc','service','original',${machineId},'test',now())`;
const network = (
  id: string,
) => sql`INSERT INTO capybara.device_service_networks(org_id,device_id,account_id,machine_id,epoch,service,revision,generation,pending,expires_at,provenance,scopes)
VALUES ('o',${id},'a','m','test','browser.browser',1,gen_random_uuid(),true,now(),'test','[]')`;
it.each([
  ["grant", sql`UPDATE capybara.device_delegations SET revoked_at=NULL,revoked_reason=NULL`],
  ["registration", sql`UPDATE capybara.device_machines SET revoked_at=now()`],
  ["ownership", sql`UPDATE capybara.conversation_device_directories SET granted_by='someone'`],
  ["reduction", sql`UPDATE capybara.device_machines SET pending_ceiling_reductions='[{}]'`],
  ["binding", sql`UPDATE capybara.device_work_bindings SET status='stopping',stopped_at=NULL`],
  [
    "dependency",
    sql`INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope) VALUES ('o','b','directory','past',1,'{}')`,
  ],
  [
    "host",
    sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service) VALUES ('o','d','local-agents','agents')`,
  ],
  ["placement", sql`UPDATE capybara.device_service_placements SET status='ready'`],
  [
    "debt",
    sql`INSERT INTO capybara.device_enrollment_debts(org_id,device_id,account_id,machine_id,epoch,id,placement_id,service) VALUES ('o','d','a',${machineId},'test','debt','p','svc')`,
  ],
  ["network", network("d")],
  [
    "outbox",
    sql`INSERT INTO capybara.outbox(org_id,queue,job_name,job_id,data) VALUES ('o','cap-kernel-maintenance','device-grant','job','{}')`,
  ],
  [
    "stop",
    sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch) VALUES ('o','d','host','svc','service','original',${machineId},'test')`,
  ],
  [
    "operation",
    sql`INSERT INTO capybara.sandbox_operation_intents(operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,tag,rules,epochs,provider,provider_version,instance_machine_id,instance_id,instance_created_at,deadline,retain_until,state,execution_id) VALUES (gen_random_uuid(),'o','a','d','one','one',0,'exec','input','01234567-89ab-7def-8123-456789abcdef','{}','{}','device-local','1',${machineId},'instance',now(),now()+interval '1 minute',now()+interval '1 day','dispatching',gen_random_uuid())`,
  ],
] as const)(
  "blocks %s independently even when a binding was already stopped",
  async (reason, statement) => {
    await two();
    await binding.execute(replica().raw);
    assertDrained(await census());
    await statement.execute(replica().raw);
    const rows = await census();
    expect(rows.flatMap((row) => row.blockers)).toEqual([reason]);
    expect(() => assertDrained(rows)).toThrow(reason);
  },
);
it("keeps the original target devices through the final scan and ignores unrelated networks", async () => {
  await two();
  const raw = replica().raw;
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('other','o','personal','a','device-local')`.execute(
    raw,
  );
  await network("other").execute(raw);
  const before = await census();
  assertDrained(before);
  const unchanged = await census();
  assertSameInventory(before, unchanged);
  await sql`UPDATE capybara.device_service_networks SET revision=revision+1 WHERE device_id='other'`.execute(
    raw,
  );
  const drift = await census();
  assertDrained(drift);
  expect(() => assertSameInventory(before, drift)).toThrow("inventory drift");
  await sql`UPDATE capybara.conversation_device_directories SET revoked_at=now()`.execute(raw);
  await network("d").execute(raw);
  const final = await guard.read(roster, before);
  expect(() => assertDrained(final)).toThrow("network");
});
it("detects a settled new stop plus equal-count receipt and outbox replacements", async () => {
  const raw = replica().raw;
  const initial = await census();
  await receipt.execute(raw);
  const settled = await census();
  expect(() => assertSameInventory(initial, settled)).toThrow();
  await sql`DELETE FROM capybara.device_provider_stop_evidence`.execute(raw);
  await receipt.execute(raw);
  const replaced = await census();
  expect(() => assertSameInventory(settled, replaced)).toThrow();
  const job = sql`INSERT INTO capybara.outbox(org_id,queue,job_name,job_id,data) VALUES ('o','cap-kernel-maintenance','device-grant','job','{}')`;
  await job.execute(raw);
  const before = await census();
  await sql`DELETE FROM capybara.outbox`.execute(raw);
  await job.execute(raw);
  const after = await census();
  expect(() => assertSameInventory(before, after)).toThrow();
});
it.each([
  sql`UPDATE capybara.device_machines SET consent_revision=consent_revision+1`,
  sql`INSERT INTO capybara.permission_authority_epochs(kind,id) VALUES ('device','d')`,
  sql`INSERT INTO capybara.audit_events(at,org_id,action,target,detail) VALUES (now(),'o','device.directory_revoked','d','{}')`,
  sql`UPDATE capybara.conversation_device_directories SET expires_at=expires_at+interval '1 microsecond'`,
])("refuses registration, epoch, audit or timestamp drift %#", async (change) => {
  await two();
  const before = await census();
  assertSameInventory(before, await census());
  await change.execute(replica().raw);
  const after = await census();
  expect(() => assertSameInventory(before, after)).toThrow();
});
it("distinguishes eligible dated targets from the required final zero", async () => {
  await two();
  const rows = await census();
  assertDrained(rows);
  expect(() => assertDirectoryZero(rows)).toThrow("directories");
  await sql`UPDATE capybara.conversation_device_directories SET revoked_at=now()`.execute(
    replica().raw,
  );
  assertDirectoryZero(await guard.read(roster, rows));
});
it("counts past, future and untimed grants without promoting any of them", async () => {
  const raw = replica().raw;
  await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision,starts_at,expires_at)
 VALUES ('past','o','d','a','one','{}','{}',now()-interval '2h',now()-interval '1h'),
 ('future','o','d','a','two','{}','{}',now(),now()+interval '1h'),
 ('untimed','o','d','a','other','{}','{}',now(),NULL)`.execute(raw);
  const rows = await census();
  expect(rows.find((x) => x.orgId === "o")?.grants).toEqual([1, 1, 1]);
  expect(() => assertDrained(rows)).toThrow("grant");
});
it("does not count an unconfirmed retirement as host proof", async () => {
  await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch,retired_at)
 VALUES ('o','d','host','svc','service','old',${machineId},'test',now())`.execute(replica().raw);
  const rows = await census();
  expect(() => assertDrained(rows)).toThrow("stop");
});
it.each(["scopes", "confirmed"])("blocks a nonpending target network with %s", async (column) => {
  await two();
  await network("d").execute(replica().raw);
  await sql`UPDATE capybara.device_service_networks SET pending=false, ${sql.ref(column)}='[{}]'`.execute(
    replica().raw,
  );
  const rows = await census();
  expect(() => assertDrained(rows)).toThrow("network");
});
it("detects removal of a previously stopped host placement and its exact origin", async () => {
  const original = await census();
  await sql`DELETE FROM capybara.device_service_placements`.execute(replica().raw);
  const changed = await census();
  expect(() => assertSameInventory(original, changed)).toThrow("inventory drift");
});
it("refuses a lost forced policy before accepting an empty set", async () => {
  const raw = replica().raw;
  await sql`ALTER TABLE capybara.device_work_dependencies NO FORCE ROW LEVEL SECURITY`.execute(raw);
  try {
    await expect(census()).rejects.toThrow("visibility");
  } finally {
    await sql`ALTER TABLE capybara.device_work_dependencies FORCE ROW LEVEL SECURITY`.execute(raw);
  }
});
it.each(["memberships", "conversation_device_directories", "device_work_dependencies"])(
  "rejects a permissive policy on %s, including tables without witnesses",
  async (table) => {
    const raw = replica().raw;
    await two();
    const rel = sql.table(`capybara.${table}`);
    await sql`CREATE POLICY accidental_read ON ${rel} FOR SELECT USING (true)`.execute(raw);
    try {
      if (table !== "device_work_dependencies") {
        const exposed = await withOrgScope("empty", () =>
          sql`SELECT 1 FROM ${rel} WHERE org_id='o' LIMIT 1`.execute(pool),
        );
        expect(exposed.rows).toHaveLength(1);
      }
      await expect(census()).rejects.toThrow("visibility");
    } finally {
      await sql`DROP POLICY accidental_read ON ${rel}`.execute(raw);
    }
  },
);
it("detects an altered org policy even with FORCE still in effect", async () => {
  const raw = replica().raw;
  await two();
  await sql`ALTER POLICY org_scope ON capybara.conversation_device_directories USING(true)`.execute(
    raw,
  );
  try {
    await expect(census()).rejects.toThrow("visibility");
  } finally {
    await sql`ALTER POLICY org_scope ON capybara.conversation_device_directories USING(capybara.rls_admits(org_id))`.execute(
      raw,
    );
  }
});
it.each(["0280", "0281"])("requires the exact %s migration checksum", async (prefix) => {
  const raw = replica().raw;
  const {
    rows: [record],
  } = await sql<{
    name: string;
    checksum: string;
  }>`SELECT name,checksum FROM capybara._migrations WHERE left(name,4)=${prefix}`.execute(raw);
  if (!record) throw new Error("Missing test migration");
  await sql`UPDATE capybara._migrations SET checksum='invalid' WHERE name=${record.name}`.execute(
    raw,
  );
  try {
    await expect(census()).rejects.toThrow("migration");
  } finally {
    await sql`UPDATE capybara._migrations SET checksum=${record.checksum} WHERE name=${record.name}`.execute(
      raw,
    );
  }
});
it("blocks org service-event deliveries and leaves platform evidence to the operator", async () => {
  const raw = replica().raw;
  await sql`INSERT INTO capybara.outbox(org_id,queue,job_name,job_id,data) VALUES
 (NULL,'cap-kernel-maintenance','device-grant','platform','{}'),
 ('other','cap-device-service-events','delivery','pending','{}')`.execute(raw);
  const rows = await census();
  expect(rows.find((r) => r.orgId === "other")?.blockers).toEqual(["outbox"]);
  expect(rows.flatMap((r) => r.ledger).filter((r) => r.kind === "outbox")).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain('"device-grant"');
});
it.each([
  [
    "root epoch",
    sql`INSERT INTO capybara.permission_authority_epochs(kind,id) VALUES ('root','one')`,
  ],
  [
    "profile",
    sql`UPDATE capybara.conversations SET permission_profile='full-access' WHERE id='one'`,
  ],
  [
    "profile revision",
    sql`UPDATE capybara.conversations SET permission_revision=permission_revision+1 WHERE id='one'`,
  ],
  [
    "consent",
    sql`UPDATE capybara.conversations SET permission_consent='{"sensitive":"do-not-export"}' WHERE id='one'`,
  ],
  ["dependency", sql`UPDATE capybara.device_work_dependencies SET revision=2`],
  [
    "scope",
    sql`UPDATE capybara.device_work_dependencies SET required_scope='{"path":"do-not-export"}'`,
  ],
  ["host", sql`UPDATE capybara.device_host_services SET placement_id='changed'`],
  ["debt", sql`UPDATE capybara.device_enrollment_debts SET placement_id='changed'`],
  [
    "network",
    sql`UPDATE capybara.device_service_networks SET scopes='[{"scopeId":"do-not-export"}]'`,
  ],
] as const)("detects %s drift with unchanged blocker counts", async (_, change) => {
  const raw = replica().raw;
  await binding.execute(raw);
  await network("d").execute(raw);
  await sql`INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope) VALUES ('o','b','directory','historic',1,'{}');
 INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id) VALUES ('o','d','local-agents','agents','old')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.device_enrollment_debts(org_id,device_id,account_id,machine_id,epoch,id,placement_id,service) VALUES ('o','d','a',${machineId},'test','debt','original','svc')`.execute(
    raw,
  );
  const before = await census();
  await change.execute(raw);
  const after = await census();
  expect(before.map((r) => r.blockers)).toEqual(after.map((r) => r.blockers));
  expect(JSON.stringify(after)).not.toContain("do-not-export");
  expect(() => assertSameInventory(before, after)).toThrow("inventory drift");
});
