import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const file = "0214_model_usage_price_snapshot.sql";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let migrations: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  migrations = mkdtempSync(join(tmpdir(), "cap-price-snapshot-migration-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < file) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(migrations, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: migrations });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (migrations) rmSync(migrations, { recursive: true, force: true });
});

const q = async (text: string) => (await sql.raw(text).execute(db)).rows;

it("adds nullable model usage snapshots without rewriting recorded usage", async () => {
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

  copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(migrations, file));
  await migrate(pg.url, { schema: "capybara", dir: migrations });
  expect(await events()).toEqual(eventRows);
  expect(await usage()).toEqual(usageRows);
  expect(
    await q(`SELECT price_snapshot FROM capybara.model_usage
    WHERE org_id = 'pricing-org' ORDER BY input_tokens`),
  ).toEqual([{ price_snapshot: null }, { price_snapshot: null }]);
});
