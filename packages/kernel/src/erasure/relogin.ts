import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";

type Result = { removed: number; blocked?: string };
const blocked = (reason: string): Result => ({ removed: 0, blocked: reason });

/** A surviving binding names another org, device or owner. Never infer which one is right. */
export const RELOGIN_OWNERSHIP = "device_relogin-ownership";
/** A terminal decision whose personal device is gone has no trustworthy account. */
export const RELOGIN_UNATTRIBUTABLE = "device_relogin-unattributable";

/**
 * The page's candidates, mappings or outcomes changed while it waited for its locks. Roll back
 * the caller's transaction, progress included, and rediscover from the first remaining hash.
 */
export class ReloginPageChanged extends Error {
  constructor() {
    super("Device replacement decisions changed during their purge");
  }
}

type Candidate = {
  candidate_hash: string;
  device_id: string;
  outcome: string;
  owner_kind: string | null;
  owner_account_id: string | null;
};

/**
 * The first page of decisions in scope by ascending hash, without row locks. An account sweep
 * finds every outcome on the account's personal devices of this org (soft deletes included),
 * pending rows naming the account directly, and pending rows naming one of its sessions.
 * The org scope (null account) takes every row of the org, parentless ones included.
 */
function discover(db: KernelSchemaDb, orgId: string, accountId: string | null) {
  const subject =
    accountId === null
      ? sql`TRUE`
      : sql`(d.owner_kind = 'personal' AND d.owner_account_id = ${accountId})
        OR (r.outcome = 'pending' AND r.account_id = ${accountId})
        OR (r.outcome = 'pending' AND EXISTS (SELECT FROM capybara.sessions s
          WHERE s.id = r.session_id AND s.account_id = ${accountId}))`;
  return sql<Candidate>`SELECT r.candidate_hash, r.device_id, r.outcome, d.owner_kind,
      d.owner_account_id
    FROM capybara.device_relogin r
    LEFT JOIN capybara.devices d ON d.org_id = r.org_id AND d.id = r.device_id
    WHERE r.org_id = ${orgId} AND (${subject})
    ORDER BY r.candidate_hash LIMIT ${PURGE_BATCH_SIZE}`.execute(db);
}

const key = (rows: readonly Candidate[]) =>
  JSON.stringify(
    rows.map((r) => [r.candidate_hash, r.device_id, r.outcome, r.owner_kind, r.owner_account_id]),
  );

/**
 * Whether any surviving binding of the locked page disagrees with its decision, in either
 * direction: the device, the predecessor and successor machines, the pending account's session,
 * and other decisions naming the same device or machines. Bindings hidden by org scope count.
 */
async function ownershipConflict(db: KernelSchemaDb, orgId: string, hashes: readonly string[]) {
  // org-filter: deployment-wide read finds surviving incoming and outgoing links of another org.
  const { rows } = await asPlatform("check device replacement links before their purge", () =>
    sql`SELECT FROM capybara.device_relogin r
      LEFT JOIN capybara.devices d ON d.id = r.device_id
      WHERE r.org_id = ${orgId} AND r.candidate_hash = ANY(${hashes}::text[]) AND (
        d.org_id <> r.org_id OR d.owner_kind <> 'personal'
        OR (r.outcome = 'pending' AND d.owner_account_id <> r.account_id)
        OR EXISTS (SELECT FROM capybara.sessions s
          WHERE s.id = r.session_id AND s.account_id <> r.account_id)
        OR EXISTS (SELECT FROM capybara.device_machines m
          WHERE m.id IN (r.predecessor_id, r.successor_id) AND (m.org_id <> r.org_id
            OR m.device_id <> r.device_id
            OR m.account_id <> coalesce(d.owner_account_id, r.account_id, m.account_id)))
        OR EXISTS (SELECT FROM capybara.device_relogin o
          WHERE o.candidate_hash <> r.candidate_hash
            AND (o.device_id = r.device_id OR o.predecessor_id IN (r.predecessor_id, r.successor_id)
              OR o.successor_id IN (r.predecessor_id, r.successor_id))
            AND (o.org_id <> r.org_id OR o.device_id <> r.device_id)))
      LIMIT 1`.execute(db),
  );
  return rows.length > 0;
}

/** A terminal decision of this org without its personal device here: no account to give it. */
async function unattributable(db: KernelSchemaDb, orgId: string) {
  const { rows } = await sql`SELECT FROM capybara.device_relogin r
    WHERE r.org_id = ${orgId} AND r.outcome <> 'pending' AND NOT EXISTS (
      SELECT FROM capybara.devices d WHERE d.org_id = r.org_id AND d.id = r.device_id
        AND d.owner_kind = 'personal')
    LIMIT 1`.execute(db);
  return rows.length > 0;
}

/**
 * Erases the next page of up to 128 whole decisions of an org purge (`accountId` null) or of an
 * account erasure in one org, in the caller's transaction. The caller holds the request
 * generation and the org admission fence. Takes the org row, the account fence, every surviving
 * device of the page by ascending id, then the decisions by ascending hash, and repeats the page
 * selection under those locks. A changed page throws {@link ReloginPageChanged}. Deletes only
 * verified rows in the org's own scope, without staging a cancellation. An account sweep stops
 * on terminal rows it cannot attribute; only their org's purge may delete them.
 */
export async function purgeReloginPage(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string | null,
): Promise<Result> {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return blocked("org-scope");
  const org = await db
    .selectFrom("orgs")
    .select("deleted_at")
    .where("id", "=", orgId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!org) return { removed: 0 };
  if (accountId === null && !org.deleted_at) return blocked("org-tombstone");
  if (accountId !== null) {
    const fence = await db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .where("status", "=", "disabled")
      .where("erasure_requested", "=", true)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!fence) return blocked("account-fence");
  }

  const found = (await discover(db, orgId, accountId)).rows;
  if (!found.length) {
    if (accountId !== null && (await unattributable(db, orgId)))
      return blocked(RELOGIN_UNATTRIBUTABLE);
    return { removed: 0 };
  }
  const hashes = found.map((r) => r.candidate_hash);
  // Parents first, by ascending id, then the decisions by ascending hash. Never the reverse.
  const parents = [...new Set(found.filter((r) => r.owner_kind).map((r) => r.device_id))];
  const locked = parents.length
    ? (
        await sql<{ id: string }>`SELECT id FROM capybara.devices
          WHERE org_id = ${orgId} AND id = ANY(${parents}::text[])
          ORDER BY id COLLATE "C" FOR NO KEY UPDATE`.execute(db)
      ).rows
    : [];
  await sql`SELECT FROM capybara.device_relogin
    WHERE org_id = ${orgId} AND candidate_hash = ANY(${hashes}::text[])
    ORDER BY candidate_hash FOR UPDATE`.execute(db);
  const again = (await discover(db, orgId, accountId)).rows;
  if (locked.length !== parents.length || key(again) !== key(found)) throw new ReloginPageChanged();

  if (await ownershipConflict(db, orgId, hashes)) return blocked(RELOGIN_OWNERSHIP);
  const removed = await db
    .deleteFrom("device_relogin")
    .where("org_id", "=", orgId)
    .where("candidate_hash", "in", hashes)
    .executeTakeFirst();
  return { removed: Number(removed.numDeletedRows) };
}

/**
 * The account's surviving decisions anywhere: direct pending rows, pending rows naming one of
 * its sessions, any outcome on its personal devices, and terminal rows nobody can be given.
 * Runs in the platform scope of the final account checks, while the parents still exist.
 */
export async function reloginAccountResidual(
  db: KernelSchemaDb,
  accountId: string,
): Promise<string | undefined> {
  if (currentScope()?.kind !== "platform") return "account-scope";
  const { rows } = await sql`SELECT FROM capybara.device_relogin r
    WHERE (r.outcome = 'pending' AND (r.account_id = ${accountId} OR EXISTS (
        SELECT FROM capybara.sessions s WHERE s.id = r.session_id AND s.account_id = ${accountId})))
      OR EXISTS (SELECT FROM capybara.devices d
        WHERE d.id = r.device_id AND d.owner_account_id = ${accountId})
      OR (r.outcome <> 'pending' AND NOT EXISTS (SELECT FROM capybara.devices d
        WHERE d.org_id = r.org_id AND d.id = r.device_id AND d.owner_kind = 'personal'))
    LIMIT 1`.execute(db);
  return rows.length ? "account-reference-device_relogin" : undefined;
}
