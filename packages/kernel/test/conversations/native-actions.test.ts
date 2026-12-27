import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { nativeActionsSql } from "../../src/conversations/native-actions.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: TestContainer;
let writer: ReturnType<typeof createDb>;
let reader: ReturnType<typeof createDb>;
let seed: Awaited<ReturnType<typeof seedConversation>>;
let other: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  writer = createDb(pg.url, 2);
  reader = createDb(pg.url, 2);
});

afterAll(async () => {
  await Promise.all([writer?.destroy(), reader?.destroy()]);
  await pg?.stop();
});

beforeEach(async () => {
  seed = await seedConversation(writer);
  other = randomUUID();
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${other}, 'Other')`.execute(
    writer,
  );
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${seed.orgId}, ${seed.accountId}, 'admin'), (${seed.orgId}, ${other}, 'owner')`.execute(
    writer,
  );
});

async function actions(viewer = seed.accountId, orgId = seed.orgId) {
  const { rows } = await sql`SELECT * FROM (${nativeActionsSql(orgId, viewer)}) AS actions
    ORDER BY conversation_id, action`.execute(reader);
  return rows;
}

async function start(conversationId = seed.conversationId, initiator = seed.accountId) {
  const runId = randomUUID();
  await sql`INSERT INTO capybara.runs
    (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
    VALUES (${runId}, ${conversationId}, 'waiting', 1, ${initiator}, 0)`.execute(writer);
  return { runId, conversationId };
}

type Run = Awaited<ReturnType<typeof start>>;

async function question(run: Run, watch = false) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.questions (id, org_id, conversation_id, run_id, call_id, spec, expires_at)
    VALUES (${id}, ${seed.orgId}, ${run.conversationId}, ${run.runId}, ${id},
    ${JSON.stringify({ watch, form: { title: "Hidden detail" } })}::jsonb, now() + interval '1 hour')`.execute(
    writer,
  );
  return id;
}

async function approval(
  run: Run,
  requestedFor: string | null = seed.accountId,
  role: string | null = null,
  kind = "tool",
) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.approvals
    (id, org_id, conversation_id, run_id, call_id, tool_key, spec_hash, requested_for, approver_role, kind, expires_at)
    VALUES (${id}, ${seed.orgId}, ${run.conversationId}, ${run.runId}, ${id}, 'run', 'hash',
      ${requestedFor}, ${role}, ${kind}, now() + interval '1 hour')`.execute(writer);
  return id;
}

async function child(parent: string) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, kind, parent_conversation_id)
    VALUES (${id}, ${seed.orgId}, ${seed.agentId}, ${seed.accountId}, 'subagent', ${parent})`.execute(
    writer,
  );
  return id;
}

const root = (action: string) => ({ conversation_id: seed.conversationId, action });

it("projects distinct kinds only and observes answers, cancellation and expiry from another pool", async () => {
  const run = await start();
  const a = await approval(run);
  const q = await question(run);
  const q2 = await question(run);
  expect(await actions()).toEqual([root("approval"), root("question")]);
  await sql`UPDATE capybara.questions SET status = 'answered' WHERE id = ${q}`.execute(writer);
  expect(await actions()).toEqual([root("approval"), root("question")]);
  await sql`UPDATE capybara.approvals SET status = 'cancelled' WHERE id = ${a}`.execute(writer);
  expect(await actions()).toEqual([root("question")]);
  const a2 = await approval(run);
  await sql`UPDATE capybara.approvals SET expires_at = now() WHERE id = ${a2}`.execute(writer);
  await sql`UPDATE capybara.questions SET expires_at = now() WHERE id = ${q2}`.execute(writer);
  expect(await actions()).toEqual([]);
});

it("never mistakes a child wait, passive watch or self-approval by role for a prompt", async () => {
  const run = await start();
  await sql`UPDATE capybara.runs SET wait_expires_at = now() + interval '1 hour' WHERE id = ${run.runId}`.execute(
    writer,
  );
  await question(run, true);
  await approval(run, null, "admin");
  await approval(run, other, "guest");
  expect(await actions()).toEqual([]);
  expect(await actions(other)).toEqual([]);
  await approval(run);
  expect(await actions()).toEqual([root("approval")]);
});

it("follows the initiator, current role and explicit secure-input recipient", async () => {
  const run = await start(seed.conversationId, other);
  await question(run);
  await approval(run, null, "owner");
  await approval(run, null, "guest", "secure_input");
  expect(await actions()).toEqual([]);
  await approval(run, null, "member");
  expect(await actions()).toEqual([root("approval")]);
  await sql`UPDATE capybara.memberships SET role = 'guest'
    WHERE org_id = ${seed.orgId} AND account_id = ${seed.accountId}`.execute(writer);
  expect(await actions()).toEqual([]);
  await approval(run, seed.accountId, null, "secure_input");
  expect(await actions()).toEqual([root("approval")]);
});

it("maps nested actionable requests to the live root and drops them on branch removal", async () => {
  const branch = await child(seed.conversationId);
  const run = await start(await child(branch));
  await question(run);
  await approval(run);
  expect(await actions()).toEqual([root("approval"), root("question")]);
  await sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${branch}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
});

it("filters archived roots, lost membership, other organizations and hidden agents", async () => {
  const run = await start();
  await question(run);
  expect(await actions()).toEqual([root("question")]);
  const foreign = await seedConversation(writer);
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${foreign.orgId}, ${seed.accountId}, 'admin')`.execute(writer);
  expect(await actions(seed.accountId, foreign.orgId)).toEqual([]);
  await sql`UPDATE capybara.conversations SET archived_at = now() WHERE id = ${seed.conversationId}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
  await sql`UPDATE capybara.conversations SET archived_at = NULL WHERE id = ${seed.conversationId}`.execute(
    writer,
  );
  await sql`UPDATE capybara.agents SET owner_account_id = ${other}, visibility = 'members' WHERE id = ${seed.agentId}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
  await sql`UPDATE capybara.agents SET visibility = 'org' WHERE id = ${seed.agentId}`.execute(
    writer,
  );
  expect(await actions()).toEqual([root("question")]);
  await sql`DELETE FROM capybara.memberships WHERE org_id = ${seed.orgId} AND account_id = ${seed.accountId}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
});

it("does not follow a subagent through another person's branch or into a cycle", async () => {
  const branch = await child(seed.conversationId);
  const leaf = await child(branch);
  const run = await start(leaf);
  await approval(run);
  await sql`UPDATE capybara.conversations SET account_id = ${other} WHERE id = ${branch}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
  await sql`UPDATE capybara.conversations SET account_id = ${seed.accountId},
    parent_conversation_id = ${leaf} WHERE id = ${branch}`.execute(writer);
  expect(await actions()).toEqual([]);
});

it("ignores stale requests after the run ends or a request references another conversation's run", async () => {
  const run = await start();
  await approval({ ...run, conversationId: await child(seed.conversationId) });
  expect(await actions()).toEqual([]);
  await question(run);
  await approval(run);
  await sql`UPDATE capybara.runs SET status = 'aborted', finished_at = now()
    WHERE id = ${run.runId}`.execute(writer);
  expect(await actions()).toEqual([]);
});

it("uses only active statuses even when a terminal run lacks a finish timestamp", async () => {
  const run = await start();
  await question(run);
  await approval(run);
  for (const status of ["queued", "running", "waiting"]) {
    await sql`UPDATE capybara.runs SET status = ${status} WHERE id = ${run.runId}`.execute(writer);
    expect(await actions()).toEqual([root("approval"), root("question")]);
  }
  for (const status of ["completed", "failed", "aborted"]) {
    await sql`UPDATE capybara.runs SET status = ${status} WHERE id = ${run.runId}`.execute(writer);
    expect(await actions()).toEqual([]);
  }
  await sql`UPDATE capybara.runs SET status = 'waiting', finished_at = now() WHERE id = ${run.runId}`.execute(
    writer,
  );
  expect(await actions()).toEqual([]);
});
