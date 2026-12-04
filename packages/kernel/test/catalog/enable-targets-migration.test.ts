import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

/**
 * 0233_enable_request_targets.sql: legacy `enable` requests get `detail.target` (their plugin),
 * pending enable uniqueness moves to (org, target), the other kinds keep pending item uniqueness.
 * Migrates to the file before it, seeds legacy rows, then applies it (and its body once more).
 */
const FILE = "0233_enable_request_targets.sql";
const ITEM = "00000000-0000-0000-0000-000000000001";
const ITEM2 = "00000000-0000-0000-0000-000000000002";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
const dirs: string[] = [];

const copyMigrations = (pred: (f: string) => boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "cap-mig-"));
  dirs.push(dir);
  for (const f of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (f.endsWith(".sql") && pred(f)) copyFileSync(join(KERNEL_MIGRATIONS_DIR, f), join(dir, f));
  }
  return dir;
};
const q = async <T>(text: string) => (await sql<T>`${sql.raw(text)}`.execute(db)).rows as T[];
const code = async (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 3);
  await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f < FILE) });
  await sql`insert into capybara.accounts (id, display_name) values ('a1', 'A')`.execute(db);
  await sql`insert into capybara.orgs (id, slug, name) values ('o1', 'o1', 'O')`.execute(db);
  await sql`insert into capybara.catalog_items (id, name, publisher, description, latest_version)
    values (${ITEM}, 'plug', 'p', 'd', '1.0.0'), (${ITEM2}, 'plug2', 'p', 'd', '1.0.0')`.execute(
    db,
  );
  await sql`insert into capybara.catalog_requests (id, org_id, item_id, kind, stage, status)
    values ('00000000-0000-0000-0000-0000000000b1', 'o1', ${ITEM}, 'enable', 'org', 'pending'),
           ('00000000-0000-0000-0000-0000000000b2', 'o1', ${ITEM}, 'enable', 'org', 'approved'),
           ('00000000-0000-0000-0000-0000000000b3', 'o1', ${ITEM}, 'access', 'deployment', 'pending')`.execute(
    db,
  );
  await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f <= FILE) });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const targets = () =>
  q<{ id: string; detail: unknown }>(
    "select id, detail from capybara.catalog_requests where kind = 'enable' order by id",
  );

describe("0233 enable request targets", () => {
  it("gives every legacy enable request its plugin target", async () => {
    expect(await targets()).toEqual([
      {
        id: "00000000-0000-0000-0000-0000000000b1",
        detail: { target: { kind: "plugin", id: ITEM } },
      },
      {
        id: "00000000-0000-0000-0000-0000000000b2",
        detail: { target: { kind: "plugin", id: ITEM } },
      },
    ]);
    expect(await q("select detail from capybara.catalog_requests where kind = 'access'")).toEqual([
      { detail: null },
    ]);
  });

  it("runs again without changing anything (idempotent backfill)", async () => {
    const before = await targets();
    const body = readFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), "utf8");
    await db.transaction().execute(async (trx) => {
      await sql`set local search_path to capybara, public`.execute(trx);
      await sql.raw(body).execute(trx);
    });
    expect(await targets()).toEqual(before);
  });

  it("keeps one pending enable request per (org, target) and pending item uniqueness for access", async () => {
    // a second pending request for the same plugin target
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, item_id, kind, stage, detail)
          values ('00000000-0000-0000-0000-0000000000c1', 'o1', ${ITEM}, 'enable', 'org',
            ${JSON.stringify({ target: { kind: "plugin", id: ITEM } })}::jsonb)`.execute(db),
      ),
    ).toBe("23505");
    // targets other than plugins name no item, and are unique per target
    const model = JSON.stringify({ target: { kind: "model", id: '["p","m"]' } });
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, kind, stage, detail)
          values ('00000000-0000-0000-0000-0000000000c2', 'o1', 'enable', 'org', ${model}::jsonb)`.execute(
          db,
        ),
      ),
    ).toBe("ok");
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, kind, stage, detail)
          values ('00000000-0000-0000-0000-0000000000c3', 'o1', 'enable', 'org', ${model}::jsonb)`.execute(
          db,
        ),
      ),
    ).toBe("23505");
    // an enable request without a target, or a plugin target that differs from its item, is refused
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, item_id, kind, stage)
          values ('00000000-0000-0000-0000-0000000000c4', 'o1', ${ITEM2}, 'enable', 'org')`.execute(
          db,
        ),
      ),
    ).toBe("23514");
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, item_id, kind, stage, detail)
          values ('00000000-0000-0000-0000-0000000000c5', 'o1', ${ITEM2}, 'enable', 'org',
            ${JSON.stringify({ target: { kind: "plugin", id: ITEM } })}::jsonb)`.execute(db),
      ),
    ).toBe("23514");
    // access keeps its pending (org, kind, item) uniqueness
    expect(
      await code(
        sql`insert into capybara.catalog_requests (id, org_id, item_id, kind, stage)
          values ('00000000-0000-0000-0000-0000000000c6', 'o1', ${ITEM}, 'access', 'deployment')`.execute(
          db,
        ),
      ),
    ).toBe("23505");
    const indexes = await q<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'capybara' and tablename = 'catalog_requests' and indexname like '%pending%' order by indexname",
    );
    expect(indexes.map((i) => i.indexname)).toEqual([
      "catalog_requests_pending_enable_uq",
      "catalog_requests_pending_entry_uq",
      "catalog_requests_pending_item_kind_uq",
      "catalog_requests_pending_setup_uq",
    ]);
  });
});
