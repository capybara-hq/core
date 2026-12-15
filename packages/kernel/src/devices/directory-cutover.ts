import { createHash, type KeyObject, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import {
  assertDirectoryZero,
  assertDrained,
  type Census,
  DirectoryCutoverGuard,
  type DirectoryScope,
  type Target,
} from "./directory-cutover-guard.js";
import { withdrawLockedDated } from "./withdraw-authority.js";

function check(ok: unknown, stage: string): asserts ok {
  if (!ok) throw new Error(`Directory cutover blocked: ${stage}`);
}

// Per application context, including nested providers. A caught add still poisons this run.
export class DirectoryOutbox implements Pick<OutboxService, "add" | "addMany" | "addDead"> {
  private attempted = false;
  assertClean() {
    check(!this.attempted, "outbox");
  }
  async add(): Promise<never> {
    this.attempted = true;
    throw new Error("Directory cutover blocked: outbox");
  }
  addDead() {
    return this.add();
  }
  addMany() {
    return this.add();
  }
}

type Binding = { deployment: string; image: string; checkpointC: string; generation: string };
export type DirectoryApproval = {
  manifest: Binding & { roster: DirectoryScope[]; inventory: Census[] };
  signature: string;
  resume?: {
    proof: { manifestDigest: string; generation: string; pages: number; evidenceDigest: string };
    signature: string;
  };
};
// Supplied by the controller independently of the signed file. The controller owns
// exclusion and session termination. This synchronous check never waits on external I/O.
export type Reservation = Binding & {
  manifestDigest: string;
  publicKey: KeyObject;
  assertHeld: () => undefined;
};
export type CutoverInput = { approval: DirectoryApproval; reservation: Reservation };
export function cutoverDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function cutoverMessage(purpose: "inventory" | "resume", digest: string) {
  return Buffer.from(`capybara-directory-cutover/v1/${purpose}/${digest}`);
}

function authorize({ approval, reservation }: CutoverInput) {
  check(reservation.assertHeld() === undefined, "reservation");
  const { manifest, signature, resume } = approval;
  const { publicKey, manifestDigest, generation } = reservation;
  check(
    publicKey.type === "public" &&
      publicKey.asymmetricKeyType === "ed25519" &&
      manifest.deployment &&
      manifest.generation &&
      generation &&
      manifest.deployment === reservation.deployment &&
      manifest.image === reservation.image &&
      /^sha256:[a-f0-9]{64}$/.test(manifest.image) &&
      /^[a-f0-9]{64}$/.test(manifest.checkpointC) &&
      manifest.checkpointC === reservation.checkpointC &&
      manifestDigest === cutoverDigest(manifest) &&
      verify(
        null,
        cutoverMessage("inventory", manifestDigest),
        publicKey,
        Buffer.from(signature, "base64"),
      ),
    "signature",
  );
  if (!resume) {
    check(manifest.generation === generation, "generation");
    return 0;
  }
  const { proof } = resume;
  check(
    proof.manifestDigest === manifestDigest &&
      proof.generation === generation &&
      Number.isSafeInteger(proof.pages) &&
      proof.pages >= 0 &&
      verify(
        null,
        cutoverMessage("resume", cutoverDigest(proof)),
        publicKey,
        Buffer.from(resume.signature, "base64"),
      ),
    "resume",
  );
  return proof.pages;
}

type Page = {
  orgId: string;
  deviceId: string;
  targets: Target[];
  remaining: Target[];
  offset: number;
  before: Epoch[];
  after: Epoch[];
};
type Entry = Census["ledger"][number];
type Epoch = [string, string, number, number];
function epochs(row: Census): Epoch[] {
  return row.ledger.filter((e) => e.kind === "epoch").map((e) => JSON.parse(e.identity) as Epoch);
}
function plan(inventory: Census[]) {
  const pages: Page[] = [];
  for (const row of inventory) {
    const initial = epochs(row);
    const platform = initial.find(([kind]) => kind === "platform");
    const org = initial.find(([kind]) => kind === "org");
    const orgStart = pages.length;
    const devices = new Map(initial.filter(([kind]) => kind === "device").map((e) => [e[1], e]));
    for (const deviceId of row.targetDevices) {
      const remaining = row.targets.filter((t) => t.deviceId === deviceId);
      for (let offset = 0; offset < remaining.length; offset += 32) {
        const before: Epoch[] = [];
        if (platform || pages.length) before.push(platform ?? ["platform", "platform", 0, 0]);
        if (org || pages.length > orgStart) before.push(org ?? ["org", row.orgId, 0, 0]);
        const device = devices.get(deviceId);
        const revision = (device?.[2] ?? 0) + offset / 32;
        const full = device?.[3] ?? 0;
        if (device || offset) before.push(["device", deviceId, revision, full]);
        pages.push({
          orgId: row.orgId,
          deviceId,
          targets: remaining.slice(offset, offset + 32),
          remaining,
          offset,
          before,
          after: [
            platform ?? ["platform", "platform", 0, 0],
            org ?? ["org", row.orgId, 0, 0],
            ["device", deviceId, revision + 1, full],
          ],
        });
      }
    }
  }
  return pages;
}

function same(a: unknown, b: unknown) {
  check(isDeepStrictEqual(a, b), "evidence");
}

// Compare the full ledger outside page transactions. A retry may subtract only
// a contiguous, independently attested prefix of the original deterministic pages.
function reconcile(original: Census[], actual: Census[], completed: Page[]) {
  assertDrained(original);
  assertDrained(actual);
  same(
    original.map((r) => r.orgId),
    actual.map((r) => r.orgId),
  );
  for (const [index, before] of original.entries()) {
    const after = actual[index];
    check(after, "roster");
    same([before.member, before.targetDevices], [after.member, after.targetDevices]);
    const pages = completed.filter((p) => p.orgId === before.orgId);
    const done = new Map(pages.flatMap((p) => p.targets).map((t) => [t.id, t]));
    same(
      before.targets.filter((t) => !done.has(t.id)),
      after.targets,
    );
    check(
      before.directories.reduce((a, b) => a + b) === before.targets.length &&
        after.directories.reduce((a, b) => a + b) === after.targets.length,
      "targets",
    );
    const expected = epochs(before);
    function epoch(kind: string, id: string) {
      let entry = expected.find((e) => e[0] === kind && e[1] === id);
      if (!entry) {
        entry = [kind, id, 0, 0];
        expected.push(entry);
      }
      return entry;
    }
    if (completed.length) epoch("platform", "platform");
    for (const page of pages) {
      epoch("org", page.orgId);
      epoch("device", page.deviceId)[2]++;
    }
    same(
      new Set(expected.map((e) => JSON.stringify(e))),
      new Set(epochs(after).map((e) => JSON.stringify(e))),
    );
    const priorAudits = new Set(
      before.ledger.filter((e) => e.kind === "audit").map((e) => e.identity),
    );
    const audited = new Set<string>();
    const revoked = new Set<string>();
    const unchanged = (entry: Entry, post: boolean) => {
      if (entry.kind === "epoch") return [];
      if (entry.kind === "audit" && post && !priorAudits.has(entry.identity)) {
        const [, at, action, device, id, reason, root, actor, token] = JSON.parse(entry.identity);
        const target = done.get(id);
        check(
          target &&
            at &&
            action === "device.directory_revoked" &&
            device === target.deviceId &&
            reason === "duration_removed" &&
            root === target.root &&
            actor === null &&
            token === null &&
            !audited.has(id),
          "audit",
        );
        audited.add(id);
        return [];
      }
      if (entry.kind === "directory") {
        const [id, ...values] = JSON.parse(entry.identity);
        if (done.has(id)) {
          const timestamp = values.pop();
          check(post ? !!timestamp : timestamp === null, "revocation");
          if (post) revoked.add(id);
          return [JSON.stringify(["directory", id, ...values])];
        }
      }
      return [JSON.stringify(entry)];
    };
    same(
      before.ledger.flatMap((e) => unchanged(e, false)).sort(),
      after.ledger.flatMap((e) => unchanged(e, true)).sort(),
    );
    check(audited.size === done.size && revoked.size === done.size, "receipts");
  }
}

// The device and authority locks serialize all normal grant and admission writers.
// Only this device's remaining targets are read here. The full roster is checked
// before traversal and after the last commit, under the deployment fence.
async function checkDevice(db: KernelSchemaDb, page: Page, offset: number) {
  const { orgId, deviceId, remaining } = page;
  const { rows } = await sql<Target>`
 SELECT c.org_id AS "orgId", c.id,c.device_id AS "deviceId",c.root_conversation_id AS root,
 c.granted_by AS "accountId",m.id AS "machineId",m.consent->>'epoch' AS epoch,
 to_char(c.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt"
 FROM capybara.conversation_device_directories c
 LEFT JOIN capybara.devices d ON d.org_id=c.org_id AND d.id=c.device_id AND d.deleted_at IS NULL
 AND d.owner_kind='personal' AND d.owner_account_id=c.granted_by
 LEFT JOIN capybara.memberships a ON a.org_id=d.org_id AND a.account_id=d.owner_account_id
 LEFT JOIN capybara.conversations v ON v.org_id=a.org_id AND v.account_id=a.account_id
 AND v.id=c.root_conversation_id AND v.device_id=c.device_id
 LEFT JOIN capybara.device_machines m ON m.org_id=v.org_id AND m.device_id=v.device_id
 AND m.account_id=v.account_id AND m.revoked_at IS NULL
 WHERE c.org_id=${orgId} AND c.device_id=${deviceId} AND c.revoked_at IS NULL ORDER BY c.id`.execute(
    db,
  );
  same(rows, remaining.slice(offset));
  const {
    rows: [status],
  } = await sql<{ blocked: boolean }>`SELECT EXISTS(
 SELECT FROM capybara.device_delegations WHERE org_id=${orgId} AND device_id=${deviceId} AND revoked_at IS NULL
 UNION ALL SELECT FROM capybara.device_work_dependencies w
 JOIN capybara.conversation_device_directories c ON c.org_id=w.org_id AND c.id=w.authority_id
 WHERE w.org_id=${orgId} AND w.authority_kind='directory' AND c.device_id=${deviceId}
 AND c.id=ANY(${remaining.map((t) => t.id)}::text[])
 UNION ALL SELECT FROM capybara.device_machines WHERE org_id=${orgId} AND device_id=${deviceId} AND pending_ceiling_reductions<>'[]'::jsonb
 UNION ALL SELECT FROM capybara.device_withdrawals WHERE org_id=${orgId} AND state<>'complete'
 UNION ALL SELECT FROM capybara.device_work_bindings WHERE org_id=${orgId} AND device_id=${deviceId} AND status<>'stopped'
 UNION ALL SELECT FROM capybara.sandbox_operation_intents WHERE org_id=${orgId} AND device_id=${deviceId}
 AND NOT (state='completed' OR (state='revoked' AND revoke_acknowledged AND NOT owner_acknowledged_uncertain))
 UNION ALL SELECT FROM capybara.device_host_services WHERE org_id=${orgId} AND device_id=${deviceId}
 UNION ALL SELECT FROM capybara.device_service_placements WHERE org_id=${orgId} AND device_id=${deviceId} AND (status<>'stopped' OR reservations<>0)
 UNION ALL SELECT FROM capybara.device_provider_stop_evidence WHERE org_id=${orgId} AND device_id=${deviceId} AND settled_at IS NULL
 UNION ALL SELECT FROM capybara.device_enrollment_debts WHERE org_id=${orgId} AND device_id=${deviceId}
 UNION ALL SELECT FROM capybara.device_service_networks WHERE org_id=${orgId} AND device_id=${deviceId}
 AND (pending OR scopes<>'[]'::jsonb OR confirmed<>'[]'::jsonb)
 UNION ALL SELECT FROM capybara.outbox WHERE org_id=${orgId} AND queue IN ('cap-kernel-maintenance','cap-device-service-events')
 ) AS blocked`.execute(db);
  check(status && !status.blocked, "device guard");
}

// A backend can retain unflushed counts from previous transactions. Compare
// deltas on the same connection, never absolute counters across pooled clients.
async function writes(db: KernelSchemaDb) {
  const { rows } = await sql<{ name: string; ins: number; upd: number; del: number }>`
 SELECT schemaname||'.'||relname AS name,n_tup_ins::int AS ins,n_tup_upd::int AS upd,n_tup_del::int AS del
 FROM pg_catalog.pg_stat_xact_user_tables WHERE n_tup_ins+n_tup_upd+n_tup_del>0`.execute(db);
  return new Map(rows.map((row) => [row.name, row]));
}

async function verifyEpochs(db: KernelSchemaDb, page: Page, expected: Epoch[]) {
  const { rows } = await sql<{
    kind: string;
    id: string;
    revision: number;
    full_revision: number;
  }>`SELECT kind,id,revision,full_revision FROM capybara.permission_authority_epochs
 WHERE (kind='platform' AND id='platform') OR (kind='org' AND id=${page.orgId}) OR (kind='device' AND id=${page.deviceId})`.execute(
    db,
  );
  same(
    new Set(rows.map((r) => JSON.stringify([r.kind, r.id, r.revision, r.full_revision]))),
    new Set(expected.map((e) => JSON.stringify(e))),
  );
}

async function verifyEffects(
  db: KernelSchemaDb,
  page: Page,
  ids: string[],
  initialized: number,
  baseline: Awaited<ReturnType<typeof writes>>,
) {
  const { orgId, deviceId } = page;
  const {
    rows: [proof],
  } = await sql<{ ok: boolean }>`SELECT
 (SELECT count(*)=${ids.length} FROM capybara.conversation_device_directories d
 JOIN jsonb_to_recordset(${JSON.stringify(page.targets)}::jsonb) AS expected(id text,root text,"accountId" text,"expiresAt" timestamptz)
 ON d.id=expected.id AND d.root_conversation_id=expected.root AND d.granted_by=expected."accountId" AND d.expires_at=expected."expiresAt"
 WHERE d.org_id=${orgId} AND d.device_id=${deviceId} AND d.id=ANY(${ids}::text[])
 AND d.revoked_at IS NOT NULL AND d.xmin=pg_current_xact_id()::xid
 AND EXISTS(SELECT FROM capybara.audit_events a WHERE a.org_id=d.org_id AND a.target=d.device_id
 AND a.action='device.directory_revoked' AND a.xmin=d.xmin AND a.actor_account_id IS NULL AND a.actor_token_id IS NULL
 AND a.detail=jsonb_build_object('directoryId',d.id,'rootConversationId',d.root_conversation_id,'reason','duration_removed'))) AS ok`.execute(
    db,
  );
  check(proof?.ok, "audit or epoch");
  // Transaction-local counters include trigger writes and insert/delete pairs.
  // They do not detect ON CONFLICT DO NOTHING, hence the rejecting CLI provider.
  const delta = new Map<string, number[]>();
  for (const [name, row] of await writes(db)) {
    const prior = baseline.get(name);
    const counts = [
      row.ins - (prior?.ins ?? 0),
      row.upd - (prior?.upd ?? 0),
      row.del - (prior?.del ?? 0),
    ];
    if (counts.some((n) => n !== 0)) delta.set(name, counts);
    baseline.delete(name);
  }
  check(baseline.size === 0, "write counters");
  same(
    delta,
    new Map([
      ["capybara.conversation_device_directories", [0, ids.length, 0]],
      ["capybara.audit_events", [ids.length, 0, 0]],
      ["capybara.permission_authority_epochs", [initialized, 1, 0]],
    ]),
  );
}

@Injectable()
export class DirectoryCutover {
  constructor(
    @Inject(KernelDb) private readonly database: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(DirectoryCutoverGuard) private readonly guard: DirectoryCutoverGuard,
    @Inject(OutboxService) private readonly outbox: DirectoryOutbox,
  ) {}
  async run(request: CutoverInput) {
    check(this.outbox instanceof DirectoryOutbox && !this.txHost.current(), "context");
    this.outbox.assertClean();
    const input = { approval: structuredClone(request.approval), reservation: request.reservation };
    const start = authorize(input);
    const { manifest, resume } = input.approval;
    const { roster, inventory } = manifest;
    const pages = plan(inventory);
    check(pages.length && start <= pages.length, "pages");
    const current = await this.guard.read(roster, inventory);
    if (resume) check(resume.proof.evidenceDigest === cutoverDigest(current), "recovery evidence");
    reconcile(inventory, current, pages.slice(0, start));
    let revoked = 0;
    for (const page of pages.slice(start)) {
      await withOrgScope(page.orgId, () => this.withdraw(page, input));
      revoked += page.targets.length;
      check(input.reservation.assertHeld() === undefined, "reservation");
      await withOrgScope(page.orgId, () => this.recount(page));
    }
    const final = await this.guard.read(roster, inventory);
    assertDirectoryZero(final);
    reconcile(inventory, final, pages);
    authorize(input);
    this.outbox.assertClean();
    return { revoked, pages: pages.length - start };
  }

  @Transactional({ accessMode: "read only" })
  private async recount(page: Page) {
    const { orgId, deviceId } = page;
    const result = await this.database
      .selectFrom("conversation_device_directories")
      .select(({ fn }) => fn.countAll().as("n"))
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    check(
      Number(result.n) === page.remaining.length - page.offset - page.targets.length,
      "progress",
    );
  }

  @Transactional()
  private async withdraw(page: Page, input: CutoverInput) {
    const db = this.database.db;
    const { orgId, deviceId, targets } = page;
    const ids = targets.map((t) => t.id);
    check(ids.length && ids.length <= 32, "size");
    await sql`SET LOCAL lock_timeout='1s'`.execute(db);
    await sql`SET LOCAL statement_timeout='10s'`.execute(db);
    const baseline = await writes(db);
    await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .noWait()
      .executeTakeFirstOrThrow();
    await this.ceilings.lock({ orgId, deviceId }, "device");
    authorize(input);
    const locked = await db
      .selectFrom("conversation_device_directories")
      .select("id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "in", ids)
      .where("revoked_at", "is", null)
      .orderBy("id")
      .forUpdate()
      .noWait()
      .execute();
    same(
      locked.map((r) => r.id),
      ids,
    );
    await checkDevice(db, page, page.offset);
    await verifyEpochs(db, page, page.before);
    await withdrawLockedDated(db, this.outbox, this.ceilings, { orgId, deviceId }, ids);
    await checkDevice(db, page, page.offset + ids.length);
    await verifyEpochs(db, page, page.after);
    await verifyEffects(db, page, ids, 3 - page.before.length, baseline);
    check(input.reservation.assertHeld() === undefined, "reservation");
    this.outbox.assertClean();
  }
}
