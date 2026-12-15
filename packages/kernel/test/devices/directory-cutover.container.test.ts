import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareRlsTestDb } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { ModulesContainer } from "@nestjs/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import * as secrets from "../../src/ctx/secrets.js";
import { createDb } from "../../src/db/pool.js";
import {
  cutoverDigest,
  cutoverMessage,
  type DirectoryApproval,
  DirectoryCutover,
  type Reservation,
} from "../../src/devices/directory-cutover.js";
import {
  assertDirectoryZero,
  assertDrained,
  assertSameInventory,
  DirectoryCutoverGuard,
} from "../../src/devices/directory-cutover-guard.js";
import { runDirectoryCutover } from "../../src/infra/cli/cutover-command.js";
import * as inputs from "../../src/infra/cli/cutover-inputs.js";
import { type Permit, reserve } from "../../src/infra/cli/cutover-reservation.js";
import {
  openDirectoryMaintenance,
  withdrawDeviceDirectories,
} from "../../src/infra/cli/directory-cutover.js";
import { afterCommit } from "../../src/infra/database/after-commit.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_QUEUES } from "../../src/infra/queue/queue-names.js";
import { KERNEL_BUS, REDIS, REDIS_SUBSCRIBER } from "../../src/infra/tokens.js";
import { createLogger } from "../../src/log.js";
import { PushOwed } from "../../src/push/push-owed.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionTransitions } from "../../src/sandbox/permission-transitions.js";
import { fixture, machineId } from "./grant-fixture.js";

const replica = fixture(true);
let runtimeUrl: string;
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
  runtimeUrl = config.url;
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
const keys = generateKeyPairSync("ed25519");
const controller = generateKeyPairSync("ed25519");
const logger = createLogger("error");
const config = () =>
  resolveConfig(
    {
      masterKey: randomBytes(32).toString("base64"),
      redis: { url: "redis://127.0.0.1:1" },
      db: { url: runtimeUrl, rls: "enforce", mode: "split" },
    },
    {},
  );
const signature = (purpose: "inventory" | "resume", value: unknown) =>
  sign(null, cutoverMessage(purpose, cutoverDigest(value)), keys.privateKey).toString("base64");
async function approved() {
  const manifest = {
    checkpointC: "c".repeat(64),
    image: `sha256:${"a".repeat(64)}`,
    controller: cutoverDigest(
      controller.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    ),
    volume: cutoverDigest("volume"),
    configuration: cutoverDigest("config"),
    deployment: "lab",
    database: decodeURIComponent(new URL(runtimeUrl).pathname.slice(1)),
    generation: "generation",
    roster,
    inventory: await census(),
  };
  const approval: DirectoryApproval = { manifest, signature: signature("inventory", manifest) };
  const reservation: Reservation = {
    checkpointC: manifest.checkpointC,
    image: manifest.image,
    deployment: manifest.deployment,
    database: manifest.database,
    controller: manifest.controller,
    volume: manifest.volume,
    configuration: manifest.configuration,
    attempt: "attempt-one",
    handoff: null,
    generation: manifest.generation,
    publicKey: keys.publicKey,
    manifestDigest: cutoverDigest(manifest),
    assertHeld: () => {},
  };
  return { approval, reservation };
}
async function batch() {
  await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,device_id,root_conversation_id,granted_by,path,expires_at)
 SELECT 'dir-'||n,'o','d','one','a','/dir/'||n,now()+n*interval '1 hour' FROM generate_series(-18,17) n`.execute(
    replica().raw,
  );
  return approved();
}
async function totals() {
  const result = await sql<{
    revoked: number;
    audits: number;
    epoch: number | null;
  }>`SELECT (SELECT count(*)::int FROM capybara.conversation_device_directories WHERE revoked_at IS NOT NULL) AS revoked,
 (SELECT count(*)::int FROM capybara.audit_events WHERE action='device.directory_revoked') AS audits,
 (SELECT revision FROM capybara.permission_authority_epochs WHERE kind='device' AND id='d') AS epoch`.execute(
    replica().raw,
  );
  return result.rows[0];
}
it("uses the signed inventory for 32 + 4 targets without a profile or placement change", async () => {
  const input = await batch();
  const result = await withdrawDeviceDirectories(config(), logger, input);
  expect(result).toEqual({ pages: 2, revoked: 36 });
  expect(await totals()).toEqual({ revoked: 36, audits: 36, epoch: 2 });
  assertDirectoryZero(await census());
});
it.each(["signature", "generation", "roster", "date", "replace", "enrollment"] as const)(
  "refuses %s drift before writing",
  async (kind) => {
    await two();
    const input = await approved();
    const raw = replica().raw;
    if (kind === "signature") input.approval.signature = Buffer.alloc(64).toString("base64");
    if (kind === "generation") input.reservation.generation = "other";
    if (kind === "roster")
      await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('late','late','Late')`.execute(raw);
    if (kind === "date")
      await sql`UPDATE capybara.conversation_device_directories SET expires_at=expires_at+interval '1 microsecond'`.execute(
        raw,
      );
    if (kind === "replace")
      await sql`UPDATE capybara.conversation_device_directories SET id='substitute' WHERE id='past'`.execute(
        raw,
      );
    if (kind === "enrollment")
      await sql`UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{epoch}','"other"')`.execute(
        raw,
      );
    await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow(
      /Directory cutover blocked/,
    );
    expect(await totals()).toEqual({ revoked: 0, audits: 0, epoch: null });
  },
);
it.each([
  ["device", sql`SELECT id FROM capybara.devices WHERE id='d' FOR UPDATE`],
  [
    "directory",
    sql`SELECT id FROM capybara.conversation_device_directories WHERE id='past' FOR UPDATE`,
  ],
  ["ceiling", sql`SELECT pg_advisory_xact_lock(hashtext('permission-authority-device-d'))`],
] as const)(
  "refuses %s contention on another connection without skipping a device",
  async (_, lock) => {
    await two();
    const input = await approved();
    await replica()
      .raw.transaction()
      .execute(async (trx) => {
        await lock.execute(trx);
        await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow(/lock/i);
      });
    expect(await totals()).toEqual({ revoked: 0, audits: 0, epoch: null });
  },
);
it.each([
  "late grant",
  "other device grant",
  "other device binding",
  "dependency",
  "substitution",
  "enrollment",
  "network",
  "org epoch",
  "signature",
] as const)("rechecks %s under the page locks", async (kind) => {
  await two();
  await binding.execute(replica().raw);
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('other','o','personal','a','device-local')`.execute(
    replica().raw,
  );
  const input = await approved();
  const raw = replica().raw;
  const app = await openDirectoryMaintenance(config(), logger);
  try {
    const ceilings = app.get(PermissionCeilingWrites);
    const lock = ceilings.lock.bind(ceilings);
    vi.spyOn(ceilings, "lock").mockImplementationOnce(async (...args) => {
      await lock(...args);
      if (kind === "other device grant")
        await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision,starts_at,expires_at) VALUES ('late','o','other','a','other','{}','{}',now(),NULL)`.execute(
          raw,
        );
      if (kind === "other device binding")
        await sql`UPDATE capybara.device_work_bindings SET device_id='other',status='stopping',stopped_at=NULL WHERE id='b'`.execute(
          raw,
        );
      if (kind === "late grant")
        await sql`UPDATE capybara.device_delegations SET revoked_at=NULL,revoked_reason=NULL`.execute(
          raw,
        );
      if (kind === "dependency")
        await sql`INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope) VALUES ('o','b','directory','past',1,'{}')`.execute(
          raw,
        );
      if (kind === "substitution")
        await sql`UPDATE capybara.conversation_device_directories SET expires_at=expires_at+interval '1 microsecond' WHERE id='past'`.execute(
          raw,
        );
      if (kind === "enrollment")
        await sql`UPDATE capybara.device_machines SET revoked_at=now()`.execute(raw);
      if (kind === "network") await network("d").execute(raw);
      if (kind === "org epoch")
        await sql`INSERT INTO capybara.permission_authority_epochs(kind,id,revision) VALUES ('org','o',7)`.execute(
          raw,
        );
      if (kind === "signature") input.reservation.manifestDigest = "0".repeat(64);
    });
    await expect(app.get(DirectoryCutover).run(input)).rejects.toThrow(/Directory cutover blocked/);
    expect(await totals()).toEqual({ revoked: 0, audits: 0, epoch: null });
    if (kind === "late grant")
      expect((await census()).find((r) => r.orgId === "o")?.grants).toEqual([0, 0, 1]);
  } finally {
    await app.close();
  }
});

it.each([
  "publication",
  "stale CAS",
  "missing audit",
  "profile change",
  "direct outbox",
  "lost reservation",
] as const)("rolls back the complete page on %s", async (kind) => {
  await two();
  const input = await approved();
  const app = await openDirectoryMaintenance(config(), logger);
  try {
    const ceilings = app.get(PermissionCeilingWrites);
    const publish = ceilings.publishLocked.bind(ceilings);
    const epochs = app.get(PermissionAuthorityEpochStore);
    const bump = epochs.bumpLocked.bind(epochs);
    if (kind === "stale CAS")
      vi.spyOn(epochs, "bumpLocked").mockImplementationOnce((level, id, n) =>
        bump(level, id, n + 1),
      );
    vi.spyOn(ceilings, "publishLocked").mockImplementationOnce(async (...args) => {
      await publish(...args);
      const db = app.get(KernelDb).db;
      if (kind === "publication") throw new Error("failed publication");
      if (kind === "missing audit")
        await sql`DELETE FROM capybara.audit_events WHERE org_id='o'`.execute(db);
      if (kind === "profile change")
        await sql`UPDATE capybara.conversations SET permission_revision=permission_revision+1 WHERE org_id='o'`.execute(
          db,
        );
      if (kind === "direct outbox")
        await sql`INSERT INTO capybara.outbox(org_id,queue,job_name,job_id,data) VALUES ('o','other','extra','job','{}')`.execute(
          db,
        );
      if (kind === "lost reservation")
        input.reservation.assertHeld = () => {
          throw new Error("reservation lost");
        };
    });
    await expect(app.get(DirectoryCutover).run(input)).rejects.toThrow(
      /failed publication|Authority changed|Directory cutover blocked|reservation lost/,
    );
    expect(await totals()).toEqual({ revoked: 0, audits: 0, epoch: null });
    assertSameInventory(input.approval.manifest.inventory, await census());
  } finally {
    await app.close();
  }
});

it.each(["add", "addMany", "addDead"] as const)(
  "isolates nested %s attempts including swallowed duplicates from normal delivery",
  async (method) => {
    await two();
    const raw = replica().raw;
    await sql`INSERT INTO capybara.outbox(org_id,queue,job_name,job_id,data) VALUES ('o','cap-push-deliver','push-deliver','duplicate','{}')`.execute(
      raw,
    );
    const input = await approved();
    const app = await openDirectoryMaintenance(config(), logger);
    try {
      const outbox = app.get(OutboxService);
      const ceilings = app.get(PermissionCeilingWrites);
      for (const service of [
        ceilings,
        app.get(PermissionTransitions),
        app.get(EventLog),
        app.get(PushOwed),
        app.get(DirectoryCutover),
      ]) {
        expect(Reflect.get(service, "outbox")).toBe(outbox);
      }
      const publish = ceilings.publishLocked.bind(ceilings);
      const job = {
        orgId: "o",
        queue: "cap-push-deliver",
        name: "push-deliver",
        jobId: "duplicate",
        data: {},
      } as const;
      vi.spyOn(ceilings, "publishLocked").mockImplementationOnce(async (...args) => {
        await publish(...args);
        const attempted =
          method === "addMany"
            ? outbox.addMany([job])
            : method === "addDead"
              ? outbox.addDead(job, 1, "test")
              : outbox.add(job);
        await expect(attempted).rejects.toThrow("outbox");
        const normal = replica();
        await normal.tx.run(async () => {
          expect(await normal.outbox.add(job)).toBe(false);
        });
      });
      await expect(app.get(DirectoryCutover).run(input)).rejects.toThrow("outbox");
      expect(await totals()).toEqual({ revoked: 0, audits: 0, epoch: null });
      assertSameInventory(input.approval.manifest.inventory, await census());
    } finally {
      await app.close();
    }
  },
);

async function interrupted() {
  const input = await batch();
  const app = await openDirectoryMaintenance(config(), logger);
  try {
    const ceilings = app.get(PermissionCeilingWrites);
    const publish = ceilings.publishLocked.bind(ceilings);
    vi.spyOn(ceilings, "publishLocked").mockImplementationOnce(async (...args) => {
      await publish(...args);
      afterCommit(() => {
        input.reservation.assertHeld = () => {
          throw new Error("lost acknowledgement");
        };
      });
    });
    await expect(app.get(DirectoryCutover).run(input)).rejects.toThrow("lost acknowledgement");
    expect(await totals()).toEqual({ revoked: 32, audits: 32, epoch: 1 });
    input.reservation.assertHeld = () => {};
    return input;
  } finally {
    await app.close();
  }
}

async function attest(input: Awaited<ReturnType<typeof approved>>, pages: number) {
  input.reservation.handoff = "e".repeat(64);
  const proof = {
    handoff: input.reservation.handoff,
    manifestDigest: input.reservation.manifestDigest,
    generation: input.reservation.generation,
    pages,
    evidenceDigest: cutoverDigest(await guard.read(roster, input.approval.manifest.inventory)),
  };
  input.approval.resume = { proof, signature: signature("resume", proof) };
}
it("requires explicit recovery evidence after lost acknowledgement and never increments a completed page twice", async () => {
  const input = await interrupted();
  await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow(
    /evidence|audit/,
  );
  await attest(input, 1);
  input.reservation.generation = "replacement";
  await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow("resume");
  await attest(input, 1);
  expect(await withdrawDeviceDirectories(config(), logger, input)).toEqual({
    pages: 1,
    revoked: 4,
  });
  await attest(input, 2);
  expect(await withdrawDeviceDirectories(config(), logger, input)).toEqual({
    pages: 0,
    revoked: 0,
  });
  expect(await totals()).toEqual({ revoked: 36, audits: 36, epoch: 2 });
});

it.each(["audit", "epoch", "date", "substitute", "replaced census"] as const)(
  "refuses ambiguous recovery with altered %s",
  async (kind) => {
    const input = await interrupted();
    const raw = replica().raw;
    if (kind === "audit")
      await sql`DELETE FROM capybara.audit_events WHERE org_id='o'`.execute(raw);
    if (kind === "epoch")
      await sql`UPDATE capybara.permission_authority_epochs SET revision=2 WHERE kind='device'`.execute(
        raw,
      );
    if (kind === "date")
      await sql`UPDATE capybara.conversation_device_directories SET expires_at=now() WHERE revoked_at IS NOT NULL`.execute(
        raw,
      );
    if (kind === "substitute")
      await sql`UPDATE capybara.conversation_device_directories SET id='new-'||id WHERE revoked_at IS NULL`.execute(
        raw,
      );
    if (kind === "replaced census") input.approval = (await approved()).approval;
    await attest(input, 1);
    await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow(
      "Directory cutover blocked",
    );
    expect((await totals())?.revoked).toBe(32);
  },
);

it("uses canonical signed byte ordering without reordering arrays", () => {
  expect(cutoverDigest({ z: 1, a: [{ z: 1, a: 2 }] })).toBe(
    cutoverDigest({ a: [{ a: 2, z: 1 }], z: 1 }),
  );
  expect(cutoverDigest([1, 2])).not.toBe(cutoverDigest([2, 1]));
});
it("rejects a reviewer signature without the exact controller handoff", async () => {
  const input = await interrupted();
  await attest(input, 1);
  input.reservation.handoff = "f".repeat(64);
  await expect(withdrawDeviceDirectories(config(), logger, input)).rejects.toThrow("resume");
  expect((await totals())?.revoked).toBe(32);
});

it("boots only the offline maintenance graph", async () => {
  const app = await openDirectoryMaintenance(config(), logger);
  try {
    for (const token of [
      REDIS,
      REDIS_SUBSCRIBER,
      KERNEL_BUS,
      ...KERNEL_QUEUES.map((name) => getQueueToken(name)),
    ])
      expect(() => app.get(token)).toThrow();
    for (const module of app.get(ModulesContainer).values()) {
      expect(module.controllers.size).toBe(0);
      expect(module.metatype?.name).not.toMatch(
        /Worker|Schedule|Relay|Gateway|ExtensionHost|Http|Queue|Redis/,
      );
    }
  } finally {
    await app.close();
  }
});
it.each(["complete", "page", "final", "database"] as const)(
  "returns only confirmed counts at %s and never opens sealed data",
  async (stage) => {
    const input = await batch();
    if (stage !== "database") {
      await pool.destroy();
      pool = createDb(runtimeUrl, 2, undefined, { rls: "enforce" });
      const tx = new TransactionHost(pool, logger);
      guard = new DirectoryCutoverGuard(new KernelDb(pool, tx), tx);
    }
    const block = vi.fn(() => {
      throw new Error("no sealed data");
    });
    const keyring = secrets.createKeyring;
    const spy = vi.spyOn(secrets, "createKeyring").mockImplementation((...args) => ({
      ...keyring(...args),
      wrap: block,
      unwrap: block,
      deriveKey: block,
    }));
    const load = vi
      .spyOn(inputs, "deploymentInputs")
      .mockResolvedValue({ config: config(), claim: () => input });
    const read = DirectoryCutoverGuard.prototype.read;
    let reads = 0;
    const fail = vi
      .spyOn(DirectoryCutoverGuard.prototype, "read")
      .mockImplementation(async function (this: DirectoryCutoverGuard, ...args) {
        const expected = `cap-cutover-${cutoverDigest(["lab", "generation", "attempt-one"]).slice(0, 48)}`;
        const session = await sql<{
          application_name: string;
        }>`SELECT application_name FROM pg_stat_activity WHERE datname=current_database() AND usename='capybara_runtime'`.execute(
          replica().raw,
        );
        expect(session.rows).toEqual([{ application_name: expected }]);
        if (++reads === 2 && stage === "final") {
          return replica()
            .raw.transaction()
            .execute(async (trx) => {
              await sql`LOCK TABLE capybara.conversation_device_directories IN ACCESS EXCLUSIVE MODE`.execute(
                trx,
              );
              return read.apply(this, args);
            });
        }
        return read.apply(this, args);
      });
    const original = PermissionCeilingWrites.prototype.publishLocked;
    const publish = vi.spyOn(PermissionCeilingWrites.prototype, "publishLocked");
    if (stage === "page")
      publish.mockImplementationOnce(async function (this: PermissionCeilingWrites, ...args) {
        await original.apply(this, args);
        // A late competing runtime session must abort even after the first session check.
        await sql`SELECT 1`.execute(pool);
      });
    try {
      const result = await runDirectoryCutover({}, () => {
        throw new Error("watchdog");
      });
      const pages = stage === "page" || stage === "database" ? 0 : 2;
      expect(result).toEqual({ stage, pages, revoked: pages ? 36 : 0 });
      expect((await totals())?.revoked).toBe(pages ? 36 : 0);
      expect(spy).toHaveBeenCalled();
      expect(block).not.toHaveBeenCalled();
      expect(reads).toBe(stage === "database" ? 0 : pages ? 2 : 1);
    } finally {
      spy.mockRestore();
      load.mockRestore();
      fail.mockRestore();
      publish.mockRestore();
    }
  },
);

it("serializes a retry against another process replacing the generation on the same volume", async () => {
  await two();
  const state = mkdtempSync(join(tmpdir(), "cutover-process-"));
  try {
    const { approval } = await approved();

    const spki = (key: typeof keys.publicKey) =>
      key.export({ format: "der", type: "spki" }).toString("base64");
    const { deployment, database, image, checkpointC, generation, inventory } = approval.manifest;
    const initial: Permit = {
      deployment,
      database,
      image,
      checkpointC,
      generation,
      manifestDigest: cutoverDigest(approval.manifest),
      slot: 0,
      volume: cutoverDigest("volume"),
      configuration: cutoverDigest("config"),
      reviewer: cutoverDigest(spki(keys.publicKey)),
      until: Date.now() + 60000,
      attempt: "one",
      prior: null,
    };
    writeFileSync(join(state, "identity"), initial.volume);
    const signed = (permit: Permit) => ({
      permit,
      signature: sign(
        null,
        cutoverMessage("permit", cutoverDigest(permit)),
        controller.privateKey,
      ).toString("base64"),
    });
    reserve(
      state,
      approval,
      signed(initial),
      keys.publicKey,
      controller.publicKey,
      () => undefined,
    );
    const retry: Permit = {
      ...initial,
      slot: 1,
      attempt: "two",
      prior: {
        previous: cutoverDigest(initial),
        attempt: "one",
        generation,
        termination: cutoverDigest("receipt"),
        writeDeniedAt: 1,
        terminatedAt: 2,
        reconciledAt: 3,
        continuous: true,
        reconciliation: cutoverDigest(inventory),
      },
    };
    const successor = { ...retry, generation: "new", attempt: "three" };
    const authorize = (p: Permit) => {
      const proof = {
        generation: p.generation,
        manifestDigest: p.manifestDigest,
        pages: 0,
        evidenceDigest: cutoverDigest(inventory),
        handoff: cutoverDigest(p),
      };
      return { ...approval, resume: { proof, signature: signature("resume", proof) } };
    };
    const child = `
 import {readFileSync} from "node:fs";
 import {createPublicKey} from "node:crypto";
 import {approvalSchema,reserve} from "./packages/kernel/src/infra/cli/cutover-reservation.ts";
 const [state,auth,signed,...keys]=JSON.parse(readFileSync(0,"utf8"));
 const [reviewer,controller]=keys.map(k=>createPublicKey({format:"der",type:"spki",key:Buffer.from(k,"base64")}));
 reserve(state,approvalSchema.parse(auth),signed,reviewer,controller,()=>undefined);
 process.stdout.write("claimed");
 `;
    let calls = 0,
      claimed = false;
    expect(() =>
      reserve(state, authorize(retry), signed(retry), keys.publicKey, controller.publicKey, () => {
        if (++calls !== 2) return;
        const cwd = fileURLToPath(new URL("../../../../", import.meta.url));
        const result = execFileSync(
          process.execPath,
          [
            "--conditions=@capybara-hq/source",
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            child,
          ],
          {
            cwd,
            env: { ...process.env, TSX_TSCONFIG_PATH: join(cwd, "tsconfig.base.json") },
            encoding: "utf8",
            input: JSON.stringify([
              state,
              authorize(successor),
              signed(successor),
              spki(keys.publicKey),
              spki(controller.publicKey),
            ]),
          },
        );
        claimed = result === "claimed";
      }),
    ).toThrow();
    expect(claimed).toBe(true);
    expect(() =>
      reserve(
        state,
        authorize(successor),
        signed(successor),
        keys.publicKey,
        controller.publicKey,
        () => undefined,
      ),
    ).toThrow();
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
