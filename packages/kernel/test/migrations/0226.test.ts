import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

/**
 * 0226 (local agents spec Part 2): kind `external` has no agent and names its target; every other
 * kind keeps its agent. A conversation written before the migration stays valid.
 */

const MIGRATION = "0226_external_conversations.sql";
const TARGET = JSON.stringify({ extension: "claude-code", targetKey: "claude", label: "Claude" });

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  raw = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-external-conversations-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < MIGRATION) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(earlier, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: earlier });
  await sql`
    INSERT INTO capybara.accounts (id, display_name) VALUES ('owner', 'Owner');
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('one', 'one', 'One');
    INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES ('agent', 'one', 'owner', 'org', 1);
    INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, last_seq, source)
      VALUES ('before', 'one', 'agent', 'owner', 0, 'web');
  `.execute(raw);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
});

afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
  if (earlier) rmSync(earlier, { recursive: true, force: true });
});

const insert = (
  id: string,
  kind: string,
  agentId: string | null,
  external: string | null,
  state?: string,
) =>
  sql`
    INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, kind, external, source, external_state)
    VALUES (${id}, 'one', ${agentId}, 'owner', ${kind}, ${external}::jsonb, 'web',
      ${state ?? "idle"})
  `.execute(raw);

it("keeps a conversation written before it, with the new columns' defaults, and validates the shape", async () => {
  const row = (
    await sql<{
      kind: string;
      external: unknown;
      external_state: string;
      external_delivered_seq: string;
    }>`
      SELECT kind, external, external_state, external_delivered_seq
      FROM capybara.conversations WHERE id = 'before'
    `.execute(raw)
  ).rows[0];
  expect(row).toEqual({
    kind: "chat",
    external: null,
    external_state: "idle",
    external_delivered_seq: "0",
  });
  const constraints = (
    await sql<{ conname: string; convalidated: boolean }>`
      SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'capybara.conversations'::regclass
        AND conname = 'conversations_external_shape'
    `.execute(raw)
  ).rows;
  expect(constraints).toEqual([{ conname: "conversations_external_shape", convalidated: true }]);
});

it("takes an external conversation without an agent", async () => {
  await insert("ext", "external", null, TARGET, "running");
  const row = (
    await sql<{ agent_id: string | null; external: unknown; external_state: string }>`
      SELECT agent_id, external, external_state FROM capybara.conversations WHERE id = 'ext'
    `.execute(raw)
  ).rows[0];
  expect(row).toEqual({
    agent_id: null,
    external: { extension: "claude-code", targetKey: "claude", label: "Claude" },
    external_state: "running",
  });
});

it("refuses a chat or sub-agent conversation without an agent, or with a target", async () => {
  await expect(insert("chat-no-agent", "chat", null, null)).rejects.toThrow(
    /conversations_external_shape/,
  );
  await expect(insert("sub-no-agent", "subagent", null, null)).rejects.toThrow(
    /conversations_external_shape/,
  );
  await expect(insert("chat-target", "chat", "agent", TARGET)).rejects.toThrow(
    /conversations_external_shape/,
  );
});

it("refuses an external conversation with an agent or without a target", async () => {
  await expect(insert("ext-agent", "external", "agent", TARGET)).rejects.toThrow(
    /conversations_external_shape/,
  );
  await expect(insert("ext-no-target", "external", null, null)).rejects.toThrow(
    /conversations_external_shape/,
  );
});

it("refuses an external state outside running, waiting, idle and ended", async () => {
  await expect(insert("ext-state", "external", null, TARGET, "busy")).rejects.toThrow(
    /conversations_external_state_check/,
  );
  for (const state of ["waiting", "idle", "ended"]) {
    await insert(`ext-${state}`, "external", null, TARGET, state);
  }
});
