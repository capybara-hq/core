import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const FIRST_CONTRACT = "0219_event_org_constraint_check.sql";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  raw = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-event-org-contract-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < FIRST_CONTRACT) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(earlier, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: earlier });
});

afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
  if (earlier) rmSync(earlier, { recursive: true, force: true });
});

it("refuses an unfinished backfill and contracts a backfilled deployment without changing its data", async () => {
  await sql`
    INSERT INTO capybara.accounts (id, display_name) VALUES ('owner', 'Owner');
    INSERT INTO capybara.orgs (id, slug, name) VALUES
      ('one', 'one', 'One'), ('two', 'two', 'Two');
    INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES ('agent', 'one', 'owner', 'org', 1);
    INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, last_seq)
      VALUES ('conv', 'one', 'agent', 'owner', 1);
    INSERT INTO capybara.conversation_events (conversation_id, seq, type, payload)
      VALUES ('conv', 1, 'user_message', '{"content":[{"type":"text","text":"before"}]}');
    INSERT INTO capybara.connectors (id, org_id, slug, name, connector, status)
      VALUES ('docs', 'one', 'docs', 'Docs', 'mcp', 'active');
    INSERT INTO capybara.connector_tools
      (connector_id, name, spec, spec_hash, status, default_policy, policy_source)
      VALUES ('docs', 'read', '{}', 'one', 'enabled', 'ask', 'derived');
    INSERT INTO capybara.org_tool_policies (org_id, tool_key, policy, unattended_policy)
      VALUES ('one', 'Bash', 'deny', 'deny');
    INSERT INTO capybara.org_git_push_denials (org_id, target)
      VALUES ('one', 'acme/private');
  `.execute(raw);

  const db = kernelDb(raw);
  const policies = async () => ({
    tools: await db.selectFrom("org_tool_policies").selectAll().execute(),
    git: await db.selectFrom("org_git_push_denials").selectAll().execute(),
  });
  const before = await policies();
  const apply = () => migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const constraints = async () =>
    (
      await sql<{ conname: string; convalidated: boolean }>`
        SELECT conname, convalidated
        FROM pg_constraint
        WHERE conrelid = 'capybara.conversation_events'::regclass
          AND conname IN ('conversation_events_conversation_org_fkey', 'conversation_events_org_id_present')
        ORDER BY conname
      `.execute(raw)
    ).rows;

  await expect(apply()).rejects.toThrow(/wait for EventOrgBackfillJob/i);
  expect(await constraints()).toEqual([
    { conname: "conversation_events_conversation_org_fkey", convalidated: false },
  ]);

  await sql`UPDATE capybara.conversation_events SET org_id = 'one' WHERE conversation_id = 'conv'`.execute(
    raw,
  );
  const events = () => db.selectFrom("conversation_events").selectAll().execute();
  const backfilled = await events();
  expect(backfilled).toHaveLength(1);
  await apply();

  expect(await events()).toEqual(backfilled);
  expect(await constraints()).toEqual([
    { conname: "conversation_events_conversation_org_fkey", convalidated: true },
  ]);
  await expect(
    sql`INSERT INTO capybara.conversation_events (conversation_id, seq, type, payload)
      VALUES ('conv', 2, 'user_message', '{}')`.execute(raw),
  ).rejects.toMatchObject({ code: "23502", column: "org_id" });
  await expect(
    sql`INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, payload)
      VALUES ('conv', 'two', 2, 'user_message', '{}')`.execute(raw),
  ).rejects.toMatchObject({
    code: "23503",
    constraint: "conversation_events_conversation_org_fkey",
  });

  const tools = await db.selectFrom("connector_tools").selectAll().execute();
  expect(tools).toEqual([
    expect.objectContaining({ name: "read", default_policy: "ask", policy_source: "derived" }),
  ]);
  expect(tools[0]).not.toHaveProperty("declaration_policy");
  expect(await policies()).toEqual(before);
});
