import { createHash } from "node:crypto";
import { type Kysely, sql } from "kysely";
import type { ExtensionEffectEnvelope } from "../../ctx/durable-effects.service.js";
import { ExtensionEffectFailure } from "../../ctx/durable-failure.js";
import { pluginSchemaName } from "../../db/extension-db.js";

export const isExtensionTransaction = (db: Pick<Kysely<unknown>, "isTransaction">): boolean =>
  db.isTransaction;

export const EXTENSION_EFFECT_HANDOFF = "_capybara_effect_handoff";

export function handoffTable(plugin: string): string {
  return `${pluginSchemaName(plugin)}.${EXTENSION_EFFECT_HANDOFF}`;
}

export async function appendEffect(
  tx: Kysely<unknown>,
  plugin: string,
  envelope: ExtensionEffectEnvelope,
): Promise<void> {
  try {
    await sql`
    insert into ${sql.table(handoffTable(plugin))} (id, envelope)
    values (pg_catalog.gen_random_uuid(), cast(${JSON.stringify(envelope)} as jsonb))
  `.execute(tx.withoutPlugins());
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "42P01") {
      throw new Error(
        `Extension handoff for ${plugin} is unavailable. Run capybara migrate using the split-role schema provisioning procedure.`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Which handoff relation the relay may claim from. `login`: the extension's own login in split
 * mode (the table must never be its), null in single mode (the table is the kernel login's).
 * `expected`: split mode, the relation the reconcile recorded (`extension_handoff_tables`): any
 * other relation of that name, a dropped and recreated one included, claims nothing.
 */
export interface HandoffGuard {
  login: string | null;
  expected?: { oid: string; owner: string };
}

export interface HandoffRow {
  id: string;
  envelope: ExtensionEffectEnvelope;
  attempts: number;
  created_at: Date;
}

async function withVerifiedHandoff<T>(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  run: (db: Kysely<unknown>, name: string) => Promise<T>,
): Promise<T> {
  const extensionLogin = guard.login;
  const name = handoffTable(plugin);
  return db.transaction().execute(async (tx) => {
    await sql`set local lock_timeout = '500ms'`.execute(tx);
    await sql`set local statement_timeout = '1000ms'`.execute(tx);
    const relation = async () => {
      const { rows } = await sql<{ valid: boolean; oid: string; owner: string }>`
        select c.relkind = 'r' and
          case when ${extensionLogin}::text is null then
            pg_catalog.pg_get_userbyid(c.relowner) = current_user
          else
            pg_catalog.pg_get_userbyid(c.relowner) <> ${extensionLogin}
          end as valid,
          c.oid::text as oid, pg_catalog.pg_get_userbyid(c.relowner) as owner
        from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass(${name})
      `.execute(tx);
      const row = rows[0];
      // split mode: only the relation the reconcile recorded, owned by the recorded owner
      const { expected } = guard;
      if (row && expected && (row.oid !== expected.oid || row.owner !== expected.owner)) {
        throw new ExtensionEffectFailure(
          "handoff_foreign",
          "The extension handoff table is not the provisioned one",
        );
      }
      return row;
    };
    const before = await relation();
    if (!before)
      throw new ExtensionEffectFailure("handoff_missing", "The extension handoff table is missing");
    if (!before.valid) throw new Error("Invalid extension handoff relation");
    await sql`lock table ${sql.table(name)} in access share mode`.execute(tx);
    if (!(await relation())?.valid) throw new Error("Invalid extension handoff relation");
    return run(tx, name);
  });
}

export async function readHandoff(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  batch: number,
): Promise<HandoffRow[]> {
  return withVerifiedHandoff(db, plugin, guard, async (trx, name) => {
    const result = await sql<HandoffRow>`
      select id, envelope, attempts, created_at from ${sql.table(name)}
      where parked_at is null and next_attempt_at <= pg_catalog.now()
      order by next_attempt_at, id limit ${batch}
    `.execute(trx);
    return result.rows;
  });
}

export async function retryHandoff(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  row: Pick<HandoffRow, "id" | "attempts">,
  reason: string,
): Promise<void> {
  const delay = Math.min(300, 2 ** Math.min(9, row.attempts));
  await withVerifiedHandoff(db, plugin, guard, async (tx, name) => {
    await sql`
      update ${sql.table(name)}
      set attempts = least(19, attempts + 1), last_error = ${reason}, next_attempt_at = pg_catalog.now() + make_interval(secs => ${delay})
      where id = ${row.id} and attempts = ${row.attempts}
    `.execute(tx);
  });
}

/**
 * Defers a row to the next attempt in `delaySeconds` without spending one of its attempts: for a
 * failure of the kernel's own state (a grant it cannot confirm now), not of the effect.
 */
export async function deferHandoff(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  row: Pick<HandoffRow, "id" | "attempts">,
  reason: string,
  delaySeconds: number,
): Promise<void> {
  await withVerifiedHandoff(db, plugin, guard, async (tx, name) => {
    await sql`
      update ${sql.table(name)}
      set last_error = ${reason}, next_attempt_at = pg_catalog.now() + make_interval(secs => ${delaySeconds})
      where id = ${row.id} and attempts = ${row.attempts}
    `.execute(tx);
  });
}

export async function settleHandoff(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  id: string,
): Promise<void> {
  await withVerifiedHandoff(db, plugin, guard, async (trx, name) => {
    await sql`delete from ${sql.table(name)} where id = ${id}`.execute(trx);
  });
}

export interface HandoffReference {
  plugin: string;
  rowId: string;
  hash: string;
  size: number;
}

export function handoffReference(plugin: string, row: HandoffRow): HandoffReference {
  const bytes = JSON.stringify(row.envelope);
  return {
    plugin,
    rowId: row.id,
    hash: createHash("sha256").update(bytes).digest("hex"),
    size: Buffer.byteLength(bytes),
  };
}

export async function readHandoffRow(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  id: string,
): Promise<HandoffRow | undefined> {
  return withVerifiedHandoff(
    db,
    plugin,
    guard,
    async (tx, name) =>
      (
        await sql<HandoffRow>`select id, envelope, attempts, created_at from ${sql.table(name)} where id = ${id}`.execute(
          tx,
        )
      ).rows[0],
  );
}

export async function markHandoffParked(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  id: string,
  reason: string,
): Promise<void> {
  await withVerifiedHandoff(db, plugin, guard, async (tx, name) => {
    await sql`update ${sql.table(name)} set parked_at = pg_catalog.now(), last_error = ${reason} where id = ${id}`.execute(
      tx,
    );
  });
}

export async function readUnreferencedParks(
  db: Kysely<unknown>,
  plugin: string,
  guard: HandoffGuard,
  batch: number,
): Promise<(HandoffRow & { has_reference: boolean })[]> {
  return withVerifiedHandoff(db, plugin, guard, async (tx, name) => {
    const { rows } = await sql<HandoffRow & { has_reference: boolean }>`
      select source.id, source.envelope, source.attempts, source.created_at,
        job.id is not null as has_reference
      from ${sql.table(name)} source
      left join lateral (
        select job.id, job.org_id from capybara.outbox job
        where job.job_name = 'extension-effect-redrive'
          and job.data->>'plugin' = ${plugin} and job.data->>'rowId' = source.id::text
        limit 1
      ) job on true
      where source.parked_at is not null and (job.id is null or (job.org_id is not null and not exists (
        select 1 from capybara.orgs org where org.id = job.org_id and org.deleted_at is null
      )))
      order by source.parked_at, source.id limit ${batch}
    `.execute(tx);
    return rows;
  });
}
