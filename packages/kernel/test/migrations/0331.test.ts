import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

it("guards only local recovery and never substitutes a writer marker for proof", async () => {
  const pg = await startTestPostgres();
  const db = createDb(pg.url, 2);
  try {
    await migrateThrough(pg.url, "0330");
    const migration = await readFile(
      new URL("../../src/migrations/0331_local_install_recovery.sql", import.meta.url),
      "utf8",
    );
    const apply = sql.raw(`SET LOCAL search_path TO capybara, public; ${migration}`);
    await sql`INSERT INTO capybara.device_service_placements
 (org_id,device_id,extension,service,account_id,machine_id,epoch,digest,placement_id,generation,status,spec,next_spec,install_dispatched_at)
 SELECT 'o',id,CASE WHEN id='other' THEN 'other' ELSE 'local-agents' END,'agents','a',gen_random_uuid(),'e','d',id,1,'retired','{}',
 CASE WHEN id='ordinary' THEN NULL WHEN id='rotation' THEN '{}'::jsonb
 ELSE jsonb_build_object('recovery', jsonb_build_object('stoppedPlacement','confirmed')) END,
 CASE WHEN id='unsent' THEN NULL ELSE now() END FROM unnest(ARRAY['ordinary','rotation','other','unsent','confirmed','unconfirmed']) id`.execute(
      db,
    );
    const snapshot = async () =>
      (
        await sql`SELECT xmin::text,* FROM capybara.device_service_placements ORDER BY device_id`.execute(
          db,
        )
      ).rows;
    const before = await snapshot();
    await apply.execute(db);
    await apply.execute(db);
    expect(await snapshot()).toEqual(before);
    function replace(id: string, writer: boolean, ready = false) {
      return db.transaction().execute(async (trx) => {
        if (writer)
          await sql`SELECT set_config('capybara.recovery_placement',${id},true)`.execute(trx);
        const r =
          await sql`UPDATE capybara.device_service_placements SET next_spec=NULL,status=${ready ? "ready" : "installing"},placement_id=${ready ? id : `${id}-new`} WHERE placement_id=${id} RETURNING device_id`.execute(
            trx,
          );
        return r.rows.length;
      });
    }
    for (const id of ["ordinary", "rotation", "other"]) expect(await replace(id, false)).toBe(1);
    for (const ready of [true, false])
      await expect(replace("unconfirmed", true, ready)).rejects.toThrow(/verified stop/);
    for (const id of ["confirmed", "unsent"]) {
      await expect(replace(id, false)).rejects.toThrow(/compatible writer/);
      expect(await replace(id, true)).toBe(1);
    }
  } finally {
    await db.destroy();
    await pg.stop();
  }
});
