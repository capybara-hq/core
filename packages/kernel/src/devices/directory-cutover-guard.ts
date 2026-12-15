import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";

// One allowlist drives both the policy inventory and the negative controls.
// Probe existence only, never read a foreign identifier or payload.
const scopedTables = [
  "memberships",
  "devices",
  "conversations",
  "device_machines",
  "device_delegations",
  "conversation_device_directories",
  "device_work_dependencies",
  "device_work_bindings",
  "device_service_networks",
  "device_service_placements",
  "device_host_services",
  "device_provider_stop_evidence",
  "device_enrollment_debts",
  "device_withdrawals",
  "sandbox_operation_intents",
  "outbox",
  "audit_events",
] as const;

async function verifySnapshot(db: KernelSchemaDb, orgId: string) {
  // The operator checks the full approved release journal. This guard runs only at D/E.
  const {
    rows: [journal],
  } = await sql<{ ok: boolean }>`SELECT count(*)=2 AND bool_and(
   (name='0280_expand_device_grants.sql' AND checksum='4dda65f1ae350d90b74164ff5c5a418fcd3257196d4f402f856cfeb9ebcae5e3')
   OR (name='0281_device_withdrawals.sql' AND checksum='fd8718c29e742ce2b6ac72b4cf1e7c2fc67492f51a8bdba97a6379464d2f00c9')
 ) AS ok FROM capybara._migrations WHERE left(name,4) IN ('0280','0281')`.execute(db);
  requireGate(journal?.ok, "migration");

  const foreign = scopedTables.map(
    (table) => sql`EXISTS(SELECT FROM ${sql.table(`capybara.${table}`)} WHERE org_id<>${orgId})`,
  );
  const {
    rows: [check],
  } = await sql<{ isolated: boolean }>`SELECT
 NOT (${sql.join(foreign, sql` OR `)}) AS isolated`.execute(db);
  requireGate(check?.isolated, "visibility");

  // A table can be empty. Require its single read policy even without a witness.
  // Migration 0224 caches the two scope settings only for conversations here.
  const {
    rows: [policies],
  } = await sql<{ ok: boolean }>`
 SELECT count(*)=${scopedTables.length} AND bool_and(
   c.relforcerowsecurity AND row_security_active(c.oid)
   AND (SELECT count(*)=1 AND bool_and(p.polname='org_scope' AND p.polpermissive
      AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
      AND pg_get_expr(p.polqual,p.polrelid) IS NOT DISTINCT FROM pg_get_expr(p.polwithcheck,p.polrelid)
      AND CASE WHEN c.relname='conversations' THEN
          pg_get_expr(p.polqual,p.polrelid) LIKE '%rls_admits(org_id, ( SELECT %rls_scope_unrestricted()%'
          AND pg_get_expr(p.polqual,p.polrelid) LIKE '%current_setting(''capybara.org_id''%true)%'
          AND pg_get_expr(p.polqual,p.polrelid) NOT LIKE '% OR %'
        ELSE pg_get_expr(p.polqual,p.polrelid) IN ('rls_admits(org_id)','capybara.rls_admits(org_id)') END)
   FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polcmd IN ('*','r')) IS TRUE
 ) AS ok
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='capybara' AND c.relname IN (${sql.join(scopedTables)})`.execute(db);
  requireGate(policies?.ok, "visibility");
}

// Supplied independently of the kernel census. Null denotes a verified empty scope.
export type DirectoryScope = { orgId: string; member: string | null };
type Counts = [number, number, number];
export type Target = {
  id: string;
  orgId: string;
  deviceId: string;
  root: string;
  accountId: string;
  machineId: string;
  epoch: string;
  expiresAt: string;
};
export type Census = Awaited<ReturnType<typeof readDirectoryOrg>>;

function requireGate(ok: unknown, stage: string): asserts ok {
  if (!ok) throw new Error(`Directory cutover blocked: ${stage}`);
}

// The operator's restricted ledger must never be returned by a route or logged.
// Use fresh snapshots under the external writer fence. Only the roster is platform-wide.
@Injectable()
export class DirectoryCutoverGuard {
  constructor(
    @Inject(KernelDb) private readonly database: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}
  async read(roster: readonly DirectoryScope[], frozen?: readonly Census[]) {
    requireGate(!this.txHost.current(), "ambient transaction");
    requireGate(!frozen || frozen.length === roster.length, "frozen roster");
    const expected = new Map(roster.map((x) => [x.orgId, x]));
    requireGate(expected.size === roster.length && roster.some((x) => x.member), "roster");
    // org-filter: deployment-wide complete roster including deleted and empty orgs
    const orgs = await asPlatform("directory cutover roster", () => {
      return this.database.selectFrom("orgs").select("id").orderBy("id").execute();
    });
    requireGate(orgs.length === expected.size && orgs.every((o) => expected.has(o.id)), "roster");
    const rows: Census[] = [];
    for (const { id } of orgs) {
      const scope = expected.get(id);
      requireGate(scope, "scope");
      const previous = frozen?.find((x) => x.orgId === id);
      requireGate(!frozen || previous, "frozen roster");
      rows.push(await withOrgScope(id, () => this.readScope(scope, previous?.targetDevices ?? [])));
    }
    return rows;
  }
  @Transactional({ accessMode: "read only", isolationLevel: "repeatable read" })
  private async readScope(scope: DirectoryScope, devices: readonly string[]) {
    // Use a common timezone for the restricted ledger across operator sessions.
    await sql`SET LOCAL TIME ZONE 'UTC'`.execute(this.database.db);
    return readDirectoryOrg(this.database.db, scope, devices);
  }
}

export function assertDrained(rows: readonly Census[]) {
  requireGate(rows.length, "roster");
  for (const row of rows) {
    const first = row.blockers[0];
    if (first) throw new Error(`Directory cutover blocked: ${first}`);
  }
}

// Z and the final read require zero. A successful drain alone may still have dated targets.
export function assertDirectoryZero(rows: readonly Census[]) {
  assertDrained(rows);
  requireGate(
    rows.every((row) => row.directories.every((count) => count === 0)),
    "directories",
  );
}

export function assertSameInventory(before: readonly Census[], after: readonly Census[]) {
  // Exact dates stay fixed even when a decision crosses now() between checkpoints.
  const stable = (rows: readonly Census[]) =>
    rows.map(({ directories, grants, ...rest }) => ({
      ...rest,
      grantCount: grants.reduce((a, b) => a + b),
      directoryCount: directories.reduce((a, b) => a + b),
    }));
  requireGate(isDeepStrictEqual(stable(before), stable(after)), "inventory drift");
}

async function readDirectoryOrg(
  db: KernelSchemaDb,
  { orgId, member }: DirectoryScope,
  devices: readonly string[],
) {
  const {
    rows: [scope],
  } = await sql<{ ok: boolean; visible: boolean }>`SELECT
 current_setting('capybara.scope',true)='org' AND current_setting('capybara.org_id',true)=${orgId}
 AND current_setting('capybara.rls',true)='enforce'
 AND current_setting('transaction_read_only')='on'
 AND current_setting('transaction_isolation')='repeatable read'
 AND capybara.rls_admits(${orgId}) AS ok,
 EXISTS(SELECT FROM capybara.memberships WHERE org_id=${orgId} AND (${member}::text IS NULL OR account_id=${member})) AS visible`.execute(
    db,
  );
  requireGate(scope?.ok && scope.visible === (member !== null), "visibility");
  await verifySnapshot(db, orgId);
  const { rows: decisions } = await sql<{
    kind: "directory" | "grant";
    id: string;
    deviceId: string;
    root: string;
    accountId: string | null;
    machineId: string | null;
    epoch: string | null;
    expiresAt: string | null;
    past: boolean;
    owner: boolean | null;
  }>`
 SELECT 'directory' AS kind,c.id,c.device_id AS "deviceId",c.root_conversation_id AS root,
 c.granted_by AS "accountId",m.id AS "machineId",m.consent->>'epoch' AS epoch,
 to_char(c.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt",
 c.expires_at<=now() AS past,
 d.owner_account_id=c.granted_by AND d.owner_kind='personal' AND d.deleted_at IS NULL
 AND v.account_id=c.granted_by AND v.device_id=c.device_id AND a.account_id IS NOT NULL AS owner
 FROM capybara.conversation_device_directories c
 LEFT JOIN capybara.devices d ON d.org_id=c.org_id AND d.id=c.device_id
 LEFT JOIN capybara.memberships a ON a.org_id=c.org_id AND a.account_id=c.granted_by
 LEFT JOIN capybara.conversations v ON v.org_id=c.org_id AND v.id=c.root_conversation_id
 LEFT JOIN capybara.device_machines m ON m.org_id=c.org_id AND m.device_id=c.device_id
 AND m.account_id=c.granted_by AND m.revoked_at IS NULL
 WHERE c.org_id=${orgId} AND c.revoked_at IS NULL
 UNION ALL
 SELECT 'grant',id,device_id,coalesce(conversation_id,task_id),account_id,NULL,NULL,
 to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),expires_at<=now(),true
 FROM capybara.device_delegations WHERE org_id=${orgId} AND revoked_at IS NULL ORDER BY 1,2`.execute(
    db,
  );
  const directories: Counts = [0, 0, 0],
    grants: Counts = [0, 0, 0];
  const blockers = new Set<string>();
  const targets: Target[] = [];
  const targetDevices = new Set(devices);
  for (const row of decisions) {
    const counts = row.kind === "grant" ? grants : directories;
    counts[row.expiresAt === null ? 2 : row.past ? 0 : 1]++;
    if (row.kind === "grant") {
      blockers.add("grant");
      continue;
    }
    const { deviceId, id, root, accountId, machineId, epoch, expiresAt } = row;
    targetDevices.add(deviceId);
    if (!row.owner || !accountId) blockers.add("ownership");
    else if (!machineId || !epoch) blockers.add("registration");
    else if (!expiresAt) blockers.add("untimed");
    else targets.push({ orgId, id, deviceId, root, accountId, machineId, epoch, expiresAt });
  }
  const frozen = [...targetDevices].sort();
  const violations = await orgBlockers(db, orgId, frozen);
  for (const { reason } of violations) blockers.add(reason);
  const ledger = await readLedger(db, orgId);
  return {
    orgId,
    member,
    directories,
    grants,
    targets,
    targetDevices: frozen,
    blockers: [...blockers].sort(),
    ledger,
  };
}

async function readLedger(db: KernelSchemaDb, orgId: string) {
  // Platform outbox rows and external receipts are independently checked by the operator.
  // Use text for bigint and timestamp precision. No paths, command arguments or queue payloads.
  const { rows } = await sql<{ kind: string; identity: string }>`
 SELECT 'registration' AS kind,jsonb_build_array(id,device_id,account_id,consent_revision,consent->>'epoch',revoked_at)::text AS identity FROM capybara.device_machines WHERE org_id=${orgId}
 UNION ALL SELECT 'grant',jsonb_build_array(id,device_id,account_id,conversation_id,task_id,expires_at,revoked_at,revision)::text
 FROM capybara.device_delegations WHERE org_id=${orgId}
 UNION ALL SELECT 'directory',jsonb_build_array(id,device_id,granted_by,root_conversation_id,expires_at,revoked_at)::text
 FROM capybara.conversation_device_directories WHERE org_id=${orgId}
 UNION ALL SELECT 'operation',jsonb_build_array(operation_id,device_id,account_id,instance_id,instance_machine_id,method,tag,state,outcome_unknown,revoke_acknowledged,owner_acknowledged_uncertain)::text FROM capybara.sandbox_operation_intents WHERE org_id=${orgId}
 UNION ALL SELECT 'binding',jsonb_build_array(id,device_id,account_id,instance_id,machine_id,epoch,tag,service,placement_id,tree_id,status,stopped_at)::text FROM capybara.device_work_bindings WHERE org_id=${orgId}
 UNION ALL SELECT 'profile',jsonb_build_array(id,device_id,account_id,permission_profile,permission_revision,
   encode(sha256(convert_to(permission_consent::text,'UTF8')),'hex'))::text
 FROM capybara.conversations WHERE org_id=${orgId}
 UNION ALL SELECT 'dependency',jsonb_build_array(binding_id,authority_kind,authority_id,revision,expires_at,
   encode(sha256(convert_to(required_scope::text,'UTF8')),'hex'))::text
 FROM capybara.device_work_dependencies WHERE org_id=${orgId}
 UNION ALL SELECT 'network',jsonb_build_array(device_id,account_id,machine_id,epoch,service,generation,revision,
   pending,attempts,expires_at,confirmed_until,
   encode(sha256(convert_to(jsonb_build_array(scopes,confirmed,provenance)::text,'UTF8')),'hex'))::text
 FROM capybara.device_service_networks WHERE org_id=${orgId}
 UNION ALL SELECT 'host',jsonb_build_array(device_id,extension,service,placement_id,digest,started_at,stop_owed_at,created_at)::text
 FROM capybara.device_host_services WHERE org_id=${orgId}
 UNION ALL SELECT 'debt',jsonb_build_array(device_id,account_id,machine_id,epoch,id,boot_id,
   placement_id,service,tree_id,tag,instance_id,created_at)::text
 FROM capybara.device_enrollment_debts WHERE org_id=${orgId}
 UNION ALL SELECT 'placement',jsonb_build_array(device_id,account_id,extension,service,machine_id,epoch,placement_id,generation,status,reservations)::text FROM capybara.device_service_placements WHERE org_id=${orgId}
 UNION ALL SELECT 'receipt',jsonb_build_array(obligation_id,source_kind,source_id,target_kind,target_id,device_id,machine_id,epoch,allocation_id,stop_owed_at,settled_at,retired_at)::text FROM capybara.device_provider_stop_evidence WHERE org_id=${orgId}
 UNION ALL SELECT 'withdrawal',jsonb_build_array(id,scope,provider,generation,state)::text FROM capybara.device_withdrawals WHERE org_id=${orgId}
 UNION ALL SELECT 'outbox',jsonb_build_array(id,queue,job_name,job_id,CASE WHEN job_name='device-grant' THEN data->>'kind' END,run_at,dead_at)::text FROM capybara.outbox WHERE org_id=${orgId}
 UNION ALL SELECT 'audit',jsonb_build_array(id,at,action,target,detail->>'directoryId',detail->>'reason',detail->>'rootConversationId',actor_account_id,actor_token_id)::text FROM capybara.audit_events WHERE org_id=${orgId} AND action LIKE 'device.%'
 UNION ALL SELECT 'epoch',jsonb_build_array(kind,id,revision,full_revision)::text FROM capybara.permission_authority_epochs
 WHERE (kind='platform' AND id='platform') OR (kind='org' AND id=${orgId}) OR (kind='device' AND id IN (SELECT id FROM capybara.devices WHERE org_id=${orgId}))
 OR (kind='root' AND id IN (SELECT id FROM capybara.conversations WHERE org_id=${orgId}))
 ORDER BY 1,2`.execute(db);
  return rows;
}

// Page checks include dependencies on previously withdrawn IDs from the signed inventory.
export async function orgBlockers(
  db: KernelSchemaDb,
  orgId: string,
  frozen: string[],
  original: string[] = [],
) {
  const { rows: violations } = await sql<{ reason: string }>`
 SELECT 'grant' AS reason WHERE EXISTS(SELECT FROM capybara.device_delegations WHERE org_id=${orgId} AND revoked_at IS NULL)
 UNION ALL SELECT 'binding' WHERE EXISTS(SELECT FROM capybara.device_work_bindings WHERE org_id=${orgId} AND status<>'stopped')
 UNION ALL SELECT 'operation' WHERE EXISTS(SELECT FROM capybara.sandbox_operation_intents WHERE org_id=${orgId}
 AND NOT (state='completed' OR (state='revoked' AND revoke_acknowledged AND NOT owner_acknowledged_uncertain)))
 UNION ALL SELECT 'dependency' WHERE EXISTS(SELECT FROM capybara.device_work_dependencies w
 JOIN capybara.conversation_device_directories c ON c.org_id=w.org_id AND c.id=w.authority_id
 WHERE w.org_id=${orgId} AND w.authority_kind='directory' AND (c.revoked_at IS NULL OR c.id=ANY(${original}::text[])))
 UNION ALL SELECT 'reduction' WHERE EXISTS(SELECT FROM capybara.device_machines WHERE org_id=${orgId} AND pending_ceiling_reductions<>'[]'::jsonb)
 UNION ALL SELECT 'withdrawal' WHERE EXISTS(SELECT FROM capybara.device_withdrawals WHERE org_id=${orgId} AND state<>'complete')
 UNION ALL SELECT 'host' WHERE EXISTS(SELECT FROM capybara.device_host_services WHERE org_id=${orgId})
 UNION ALL SELECT 'placement' WHERE EXISTS(SELECT FROM capybara.device_service_placements WHERE org_id=${orgId} AND (status<>'stopped' OR reservations<>0))
 UNION ALL SELECT 'stop' WHERE EXISTS(SELECT FROM capybara.device_provider_stop_evidence WHERE org_id=${orgId} AND settled_at IS NULL)
 UNION ALL SELECT 'debt' WHERE EXISTS(SELECT FROM capybara.device_enrollment_debts WHERE org_id=${orgId})
 UNION ALL SELECT 'network' WHERE EXISTS(SELECT FROM capybara.device_service_networks WHERE org_id=${orgId}
 AND device_id=ANY(${frozen}::text[]) AND service='browser.browser' AND (pending OR scopes<>'[]'::jsonb OR confirmed<>'[]'::jsonb))
 UNION ALL SELECT 'outbox' WHERE EXISTS(SELECT FROM capybara.outbox WHERE org_id=${orgId} AND queue IN ('cap-kernel-maintenance','cap-device-service-events'))`.execute(
    db,
  );
  return violations;
}
