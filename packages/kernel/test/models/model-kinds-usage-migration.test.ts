import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

/** 0089_model_kinds_usage.sql: the model disabled lists and model usage (0088 -> 0089). */
const FILE = "0089_model_kinds_usage.sql";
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
const tables = () =>
  q<{ table_name: string }>(`select table_name from information_schema.tables
    where table_schema = 'capybara'
      and table_name in ('model_disabled', 'model_usage') order by table_name`);

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 3);
  await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f < FILE) });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("0089 model kinds and usage", () => {
  it("creates both tables; a rerun of the file is a no-op", async () => {
    expect(await tables()).toEqual([]);
    const upTo = copyMigrations((f) => f <= FILE);
    await migrate(pg.url, { schema: "capybara", dir: upTo });
    expect(await tables()).toEqual([
      { table_name: "model_disabled" },
      { table_name: "model_usage" },
    ]);
    await sql`insert into capybara.accounts (id, display_name) values ('a1', 'A')`.execute(db);
    await sql`insert into capybara.orgs (id, slug, name) values ('o1', 'o1', 'O')`.execute(db);
    await sql`insert into capybara.model_disabled (org_id, provider, model, disabled_by)
      values (null, 'p', 'm', 'a1'), ('o1', 'p', 'm', 'a1')`.execute(db);
    // one row per (scope, provider, model): the platform's null org is one scope
    await expect(
      sql`insert into capybara.model_disabled (org_id, provider, model)
        values (null, 'p', 'm')`.execute(db),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      sql`insert into capybara.model_disabled (org_id, provider, model)
        values ('o1', 'p', 'm')`.execute(db),
    ).rejects.toThrow(/duplicate key/);
    await sql`insert into capybara.model_usage
      (org_id, extension, purpose, provider, model, input_tokens)
      values ('o1', 'memory', 'memory_embed', 'p', 'e', 12)`.execute(db);
    expect(
      await q(
        "select org_id, input_tokens, reported_at, id is not null as has_id from capybara.model_usage",
      ),
    ).toEqual([{ org_id: "o1", input_tokens: 12, reported_at: null, has_id: true }]);
    expect(
      await q<{ indexname: string }>(`select indexname from pg_indexes
        where schemaname = 'capybara' and tablename in ('model_disabled', 'model_usage')
        order by indexname`),
    ).toEqual([
      { indexname: "model_disabled_scope_key" },
      { indexname: "model_usage_org_time" },
      { indexname: "model_usage_pkey" },
      { indexname: "model_usage_unreported" },
    ]);
    // the statements themselves are idempotent: running the file again changes nothing
    const text = readFileSync(join(upTo, FILE), "utf8");
    await sql`set search_path to capybara, public`.execute(db);
    await sql.raw(text).execute(db);
    expect(await q("select count(*)::int as n from capybara.model_disabled")).toEqual([{ n: 2 }]);
    expect(await q("select count(*)::int as n from capybara.model_usage")).toEqual([{ n: 1 }]);
    // deleting an account keeps the rows with a null actor; deleting an org removes its rows
    await sql`delete from capybara.accounts where id = 'a1'`.execute(db);
    expect(await q("select disabled_by from capybara.model_disabled")).toEqual([
      { disabled_by: null },
      { disabled_by: null },
    ]);
    await sql`delete from capybara.orgs where id = 'o1'`.execute(db);
    expect(await q("select org_id from capybara.model_disabled")).toEqual([{ org_id: null }]);
    expect(await q("select count(*)::int as n from capybara.model_usage")).toEqual([{ n: 0 }]);
  });
});

/**
 * 0160_model_usage_image_kind.sql: the row's call kind, its image count and its output and cache
 * tokens (0159 -> 0160).
 */
const FILE_0160 = "0160_model_usage_image_kind.sql";

describe("0160 model usage kind and output images", () => {
  it("existing rows read kind embedding, 0 output images and 0 tokens; a rerun is a no-op", async () => {
    await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f < FILE_0160) });
    await sql`insert into capybara.orgs (id, slug, name) values ('o2', 'o2', 'O')`.execute(db);
    await sql`insert into capybara.model_usage
      (org_id, extension, purpose, provider, model, input_tokens)
      values ('o2', 'memory', 'memory_embed', 'p', 'e', 7)`.execute(db);
    const upTo = copyMigrations((f) => f <= FILE_0160);
    await migrate(pg.url, { schema: "capybara", dir: upTo });
    const rows = () =>
      q(`select input_tokens, kind, output_images, output_tokens, cache_read_tokens,
        cache_write_tokens from capybara.model_usage order by input_tokens`);
    const zeros = { output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
    expect(await rows()).toEqual([
      { input_tokens: 7, kind: "embedding", output_images: 0, ...zeros },
    ]);
    await sql`insert into capybara.model_usage
      (org_id, extension, purpose, provider, model, input_tokens, kind, output_images,
       output_tokens, cache_read_tokens, cache_write_tokens)
      values ('o2', 'art', 'art.cover', 'p', 'i', 9, 'image_generation', 2, 30, 3, 4)`.execute(db);
    const text = readFileSync(join(upTo, FILE_0160), "utf8");
    await sql`set search_path to capybara, public`.execute(db);
    await sql.raw(text).execute(db);
    expect(await rows()).toEqual([
      { input_tokens: 7, kind: "embedding", output_images: 0, ...zeros },
      {
        input_tokens: 9,
        kind: "image_generation",
        output_images: 2,
        output_tokens: 30,
        cache_read_tokens: 3,
        cache_write_tokens: 4,
      },
    ]);
  });
});

it("adds nullable model usage snapshots without rewriting recorded usage", async () => {
  const file = readdirSync(KERNEL_MIGRATIONS_DIR).find((name) =>
    name.endsWith("_model_usage_price_snapshot.sql"),
  );
  expect(file).toBeDefined();
  if (file === undefined) return;
  await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f < file) });
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('pricing-account', 'U')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('pricing-org', 'pricing-org', 'O')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES ('pricing-agent', 'pricing-org', 'pricing-account', 'org', 1)`.execute(db);
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
    VALUES ('pricing-conversation', 'pricing-org', 'pricing-agent', 'pricing-account')`.execute(db);
  await sql`INSERT INTO capybara.conversation_events (conversation_id, seq, type, idem_key, payload)
    VALUES ('pricing-conversation', 1, 'usage', 'old-usage',
      '{"step":1,"provider":"p","model":"m","inputTokens":7,"cacheWriteByTtl":[{"ttl":300,"tokens":8}]}'),
      ('pricing-conversation', 2, 'usage', 'old-auxiliary',
       '{"purpose":"title","step":0,"inputTokens":"invalid"}')`.execute(db);
  await sql`INSERT INTO capybara.model_usage
    (org_id, extension, purpose, provider, model, input_tokens, kind, reported_at)
    VALUES ('pricing-org', 'memory', 'embedding', 'p', 'e', 12, 'embedding', now()),
           ('pricing-org', 'art', 'image', 'p', 'i', 30, 'image_generation', null)`.execute(db);
  const events = () =>
    q(`SELECT * FROM capybara.conversation_events
    WHERE conversation_id = 'pricing-conversation' ORDER BY seq`);
  const usage = () =>
    q(`SELECT to_jsonb(model_usage) - 'price_snapshot' AS row
    FROM capybara.model_usage WHERE org_id = 'pricing-org' ORDER BY input_tokens`);
  const eventRows = await events();
  const usageRows = await usage();

  await migrate(pg.url, { schema: "capybara", dir: copyMigrations((f) => f <= file) });
  expect(await events()).toEqual(eventRows);
  expect(await usage()).toEqual(usageRows);
  expect(
    await q(`SELECT price_snapshot FROM capybara.model_usage
    WHERE org_id = 'pricing-org' ORDER BY input_tokens`),
  ).toEqual([{ price_snapshot: null }, { price_snapshot: null }]);
});
