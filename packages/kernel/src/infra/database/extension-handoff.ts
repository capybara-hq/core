import { type Kysely, sql } from "kysely";
import type { ExtensionEffectEnvelope } from "../../ctx/durable-effects.service.js";
import { pluginSchemaName } from "../../db/extension-db.js";

export const isExtensionTransaction = (db: Kysely<unknown>): boolean => db.isTransaction;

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

interface HandoffRow {
  id: string;
  envelope: ExtensionEffectEnvelope;
  attempts: number;
}

async function withVerifiedHandoff<T>(
  db: Kysely<unknown>,
  plugin: string,
  extensionLogin: string | null,
  run: (db: Kysely<unknown>, name: string) => Promise<T>,
): Promise<T | undefined> {
  const name = handoffTable(plugin);
  return db.transaction().execute(async (tx) => {
    await sql`set local lock_timeout = '500ms'`.execute(tx);
    await sql`set local statement_timeout = '1000ms'`.execute(tx);
    const relation = async () => {
      const { rows } = await sql<{ valid: boolean }>`
        select c.relkind = 'r' and
          case when ${extensionLogin}::text is null then
            pg_catalog.pg_get_userbyid(c.relowner) = current_user
          else
            pg_catalog.pg_get_userbyid(c.relowner) <> ${extensionLogin}
          end as valid
        from pg_catalog.pg_class c where c.oid = pg_catalog.to_regclass(${name})
      `.execute(tx);
      return rows[0];
    };
    const before = await relation();
    if (!before) return undefined;
    if (!before.valid) throw new Error("Invalid extension handoff relation");
    await sql`lock table ${sql.table(name)} in access share mode`.execute(tx);
    if (!(await relation())?.valid) throw new Error("Invalid extension handoff relation");
    return run(tx, name);
  });
}

export async function readHandoff(
  db: Kysely<unknown>,
  plugin: string,
  extensionLogin: string | null,
  batch: number,
): Promise<HandoffRow[]> {
  const rows = await withVerifiedHandoff(db, plugin, extensionLogin, async (trx, name) => {
    const result = await sql<HandoffRow>`
      select id, envelope, attempts from ${sql.table(name)}
      where next_attempt_at <= pg_catalog.now()
      order by next_attempt_at, id limit ${batch}
    `.execute(trx);
    return result.rows;
  });
  return rows ?? [];
}

export async function retryHandoff(
  db: Kysely<unknown>,
  plugin: string,
  extensionLogin: string | null,
  row: Pick<HandoffRow, "id" | "attempts">,
): Promise<void> {
  const delay = Math.min(300, 2 ** row.attempts);
  await withVerifiedHandoff(db, plugin, extensionLogin, async (tx, name) => {
    await sql`
      update ${sql.table(name)}
      set attempts = attempts + 1, next_attempt_at = pg_catalog.now() + make_interval(secs => ${delay})
      where id = ${row.id} and attempts = ${row.attempts}
    `.execute(tx);
  });
}

export async function settleHandoff(
  db: Kysely<unknown>,
  plugin: string,
  extensionLogin: string | null,
  id: string,
): Promise<void> {
  await withVerifiedHandoff(db, plugin, extensionLogin, async (trx, name) => {
    await sql`delete from ${sql.table(name)} where id = ${id}`.execute(trx);
  });
}
