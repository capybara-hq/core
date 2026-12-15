import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0280");
  db = createDb(pg.url, 2);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    db,
  );
  await migrateThrough(pg.url, "0281");
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

function insert(id: string, scope: string, provider: string | null, org: string | null = "one") {
  return sql<{
    generation: string;
  }>`INSERT INTO capybara.device_withdrawals(org_id,id,scope,provider)
    VALUES (${org},${id},${scope},${provider}) RETURNING generation`.execute(db);
}

it("allows one active gate per org, scope and provider while retaining completed history", async () => {
  const generations = [];
  for (const [id, scope, provider] of [
    ["a", "org", null],
    ["b", "org-provider", "local"],
    ["c", "platform-provider", "local"],
    ["d", "org-provider", "other"],
  ] as const) {
    const result = await insert(id, scope, provider);
    expect(result.rows[0]?.generation).toEqual(expect.any(String));
    generations.push(result.rows[0]?.generation);
  }
  expect(new Set(generations).size).toBe(4);
  await expect(insert("duplicate", "org", null)).rejects.toMatchObject({ code: "23505" });
  await expect(insert("duplicate", "org-provider", "local")).rejects.toMatchObject({
    code: "23505",
  });
  await sql`UPDATE capybara.device_withdrawals SET state='complete', phase='done' WHERE org_id='one' AND id='a'`.execute(
    db,
  );
  await insert("replacement", "org", null);
  await expect(insert("a", "org-provider", "new")).rejects.toMatchObject({ code: "23505" });
  await expect(insert("e", "org", null, null)).rejects.toMatchObject({ code: "23502" });
});

it.each([
  ["org", "local"],
  ["org-provider", null],
  ["platform-provider", null],
  ["org-provider", ""],
  ["platform-provider", " "],
  ["unknown", "local"],
] as const)("rejects scope %s with provider %s", async (scope, provider) => {
  await expect(insert("invalid", scope, provider)).rejects.toMatchObject({ code: "23514" });
});

it("resumes the committed page under lock and refuses a stale generation", async () => {
  const {
    rows: [gate],
  } = await insert("page", "org-provider", "paged");
  await db.transaction().execute(async (tx) => {
    await sql`UPDATE capybara.device_withdrawals SET state='running',phase='directory',device_id='dev',cursor='last'
      WHERE org_id='one' AND id='page' AND generation=${gate?.generation}`.execute(tx);
  });
  await db.transaction().execute(async (tx) => {
    const row =
      await sql`SELECT generation,state,phase,device_id,cursor FROM capybara.device_withdrawals
      WHERE org_id='one' AND id='page' FOR UPDATE`.execute(tx);
    expect(row.rows).toEqual([
      {
        generation: gate?.generation,
        state: "running",
        phase: "directory",
        device_id: "dev",
        cursor: "last",
      },
    ]);
    const stale = await sql`UPDATE capybara.device_withdrawals SET cursor='wrong'
      WHERE org_id='one' AND id='page' AND generation=gen_random_uuid() RETURNING id`.execute(tx);
    expect(stale.rows).toEqual([]);
    const resumed = await sql`UPDATE capybara.device_withdrawals SET cursor='next'
      WHERE org_id='one' AND id='page' AND generation=${gate?.generation} AND cursor='last'
      RETURNING cursor`.execute(tx);
    expect(resumed.rows).toEqual([{ cursor: "next" }]);
  });
  await expect(
    sql`UPDATE capybara.device_withdrawals SET state='complete' WHERE org_id='one' AND id='page'`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: "23514" });
});

it.each(["state", "phase"])("rejects unknown withdrawal %s values", async (column) => {
  await expect(
    sql`INSERT INTO capybara.device_withdrawals(org_id,id,scope,${sql.id(column)})
    VALUES ('one','bad','org','unknown')`.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
});

it("forces read and write isolation even for the same gate id in two orgs", async () => {
  await insert("shared", "platform-provider", "shared", "one");
  await insert("shared", "platform-provider", "shared", "two");
  const flags = await sql`SELECT relrowsecurity,relforcerowsecurity FROM pg_class
    WHERE oid='capybara.device_withdrawals'::regclass`.execute(db);
  expect(flags.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  for (const org of ["one", "two"]) {
    await expect(
      db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE pg_read_all_data`.execute(tx);
        await sql`SELECT set_config('capybara.rls','enforce',true),set_config('capybara.scope','org',true),
        set_config('capybara.org_id',${org},true)`.execute(tx);
        const visible =
          await sql`SELECT org_id FROM capybara.device_withdrawals WHERE id='shared'`.execute(tx);
        expect(visible.rows).toEqual([{ org_id: org }]);
        await sql`SET LOCAL ROLE pg_write_all_data`.execute(tx);
        await sql`INSERT INTO capybara.device_withdrawals(org_id,id,scope)
        VALUES (${org === "one" ? "two" : "one"},'foreign','org')`.execute(tx);
      }),
    ).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("row-level security"),
    });
  }
});
