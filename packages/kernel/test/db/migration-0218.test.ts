import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let dir: string;
const name = "0218_data_erasure.sql";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cap-erasure-migration-"));
  for (const file of await readdir(KERNEL_MIGRATIONS_DIR))
    if (file.endsWith(".sql") && file < name)
      await copyFile(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir });
  db = createDb(server.url, 2);
});
afterAll(async () => {
  await db?.destroy();
  await server?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("preserves existing provenance and lets erasure clear an author without changing the record owner", async () => {
  await sql`insert into capybara.accounts (id,display_name) values ('owner','Owner'),('author','Author')`.execute(
    db,
  );
  await sql`insert into capybara.api_tokens (id,kind,account_id,name,token_hash,created_by)
    values ('token','personal','owner','test','test-hash','author')`.execute(db);
  await copyFile(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
  await migrate(server.url, { schema: "capybara", dir });
  const token = () =>
    sql`select created_by,account_id from capybara.api_tokens where id='token'`.execute(db);
  expect((await token()).rows).toEqual([{ created_by: "author", account_id: "owner" }]);
  const columns = await sql<{ table_name: string; is_nullable: string }>`
    select table_name, is_nullable from information_schema.columns where table_schema='capybara' and
    ((table_name in ('agent_versions','api_tokens','channel_connections','invitations',
                     'eval_runs','eval_sets','device_projects') and column_name='created_by') or
     (table_name='eval_cases' and column_name='added_by'))`.execute(db);
  expect(columns.rows).toHaveLength(8);
  expect(columns.rows.every((row) => row.is_nullable === "YES")).toBe(true);
  await expect(
    sql`delete from capybara.accounts where id='author'`.execute(db),
  ).rejects.toMatchObject({ code: "23503" });
  await sql`update capybara.api_tokens set created_by=null where created_by='author'`.execute(db);
  await sql`delete from capybara.accounts where id='author'`.execute(db);
  expect((await token()).rows).toEqual([{ created_by: null, account_id: "owner" }]);
});
