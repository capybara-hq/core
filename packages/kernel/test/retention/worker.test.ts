import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ConversationsService } from "../../src/conversations/conversations.service.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { currentScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { oweConversationPurge, retentionJobId } from "../../src/retention/jobs.js";
import { RetentionSweep } from "../../src/retention/sweep.job.js";
import { RetentionWorker } from "../../src/retention/worker.js";
import { modelUsageJobId } from "../../src/runtime/usage-report-jobs.js";
import { conversationsFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { ceilingWritesOver, handlesFor } from "../helpers/identity.js";
import { seedConversation } from "../helpers/tool-fixtures.js";
import { configFrom } from "../helpers/tools.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
beforeAll(async () => {
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(server.url, 5);
});
afterAll(async () => {
  await pool?.destroy();
  await server?.stop();
});
beforeEach(async () => {
  await truncateTables(
    pool,
    "capybara.accounts, capybara.orgs, capybara.retention_work, capybara.audit_events, capybara.outbox, capybara.deployment_settings",
  );
});

async function fixture() {
  const seed = await seedConversation(pool);
  const h = handlesFor(pool);
  const db = h.db;
  const outbox = new OutboxService(h.txHost, db, async () => {});
  const settings = { destructiveEnabled: true };
  const config = configFrom(() => ({ retention: settings }));
  const clear = vi.fn(async (_orgId: string, _ids: readonly string[]) => true);
  const expire = vi.fn<ConversationsService["expireForRetention"]>(async () => true);
  const worker = new RetentionWorker(
    db,
    h.txHost,
    outbox,
    config as never,
    { expireForRetention: expire } as never,
    ceilingWritesOver(h),
    { clear } as never,
  );
  const sweep = new RetentionSweep(
    db,
    h.txHost,
    outbox,
    config as never,
    undefined as never,
    undefined as never,
  );
  const work = (kind: "org-scan" | "platform-audit" | "purge") =>
    db.selectFrom("retention_work").selectAll().where("kind", "=", kind).executeTakeFirstOrThrow();
  const run = async (kind: "org-scan" | "platform-audit" | "purge") => {
    const row = await work(kind);
    await worker.run(row.id, retentionJobId(row.id, row.generation));
  };
  return { seed, h, db, outbox, settings, clear, expire, worker, sweep, work, run };
}

it("owes a replay-safe first purge even with the destructive gate off, and defers through the recovery hold", async () => {
  const { seed, h, db, outbox, settings, worker, sweep, work, run } = await fixture();
  settings.destructiveEnabled = false;
  await sweep.discover();
  expect(await db.selectFrom("retention_work").select("id").execute()).toEqual([]);
  await h.txHost.run(async () => {
    await db
      .updateTable("conversations")
      .set({ deleted_at: new Date() })
      .where("id", "=", seed.conversationId)
      .execute();
    await oweConversationPurge(db.db, outbox, seed);
    await oweConversationPurge(db.db, outbox, seed);
  });
  const first = await work("purge");
  expect(
    await db
      .selectFrom("outbox")
      .select("data")
      .where("job_name", "=", "retention-batch")
      .execute(),
  ).toEqual([{ data: { workId: first.id } }]);
  await run("purge");
  expect((await work("purge")).generation).toBe(0);
  settings.destructiveEnabled = true;
  await Promise.all([
    worker.run(first.id, retentionJobId(first.id, 0)),
    worker.run(first.id, retentionJobId(first.id, 0)),
  ]);
  const held = await work("purge");
  expect(held.state).toBe("blocked");
  expect(held.generation).toBe(1);
  expect(held.due_at.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  await worker.run(first.id, retentionJobId(first.id, 0));
  expect((await work("purge")).generation).toBe(1);
});

it("discovers existing deletions with age retention off and rotates an exhausted delivery", async () => {
  const { seed, db, sweep, work, run, expire } = await fixture();
  await db
    .updateTable("conversations")
    .set({ deleted_at: new Date() })
    .where("id", "=", seed.conversationId)
    .execute();
  await sweep.discover();
  await run("org-scan");
  expect((await work("purge")).target).toBe(seed.conversationId);
  expect(expire).not.toHaveBeenCalled();
  const scan = await work("org-scan");
  await db
    .updateTable("retention_work")
    .set({ due_at: new Date(0) })
    .where("id", "=", scan.id)
    .execute();
  await sweep.discover();
  expect((await work("org-scan")).generation).toBe(scan.generation + 1);
});

it("enrolls an existing deletion even when a stored age policy is malformed", async () => {
  const { seed, db, sweep, work } = await fixture();
  await db
    .updateTable("conversations")
    .set({ deleted_at: new Date() })
    .where("id", "=", seed.conversationId)
    .execute();
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ retention: { conversationDays: "broken" } }) })
    .where("id", "=", seed.orgId)
    .execute();

  await sweep.discover();

  expect(await work("purge")).toMatchObject({ target: seed.conversationId, state: "ready" });
});

it("rechecks policy and removes only its org's expired, deliverable detail", async () => {
  const { seed, db, sweep, run, clear } = await fixture();
  const old = new Date(Date.now() - 9 * 86_400_000);
  const usage = await db
    .insertInto("model_usage")
    .values(
      [1, 2].map(() => ({
        org_id: seed.orgId,
        extension: "x",
        purpose: "embedding",
        provider: "x",
        model: "x",
        input_tokens: 1,
        occurred_at: old,
      })),
    )
    .returning("id")
    .execute();
  const protectedId = usage[0]?.id;
  if (!protectedId) throw new Error("missing seeded model usage");
  await db
    .updateTable("model_usage")
    .set({ reported_at: new Date() })
    .where("id", "=", protectedId)
    .execute();
  clear.mockImplementation(async (_orgId, ids) => {
    expect(currentScope()).toMatchObject({ orgId: seed.orgId });
    return !ids.includes(modelUsageJobId(protectedId));
  });
  await sql`INSERT INTO capybara.audit_events(org_id,action,at) VALUES (${seed.orgId},'old',${old}), (NULL,'old',${old})`.execute(
    db.db,
  );
  await sweep.discover();
  await run("org-scan");
  expect(await db.selectFrom("model_usage").select("id").execute()).toHaveLength(2);
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ retention: { auditDays: 2, usageDays: 2 } }) })
    .where("id", "=", seed.orgId)
    .execute();
  await run("org-scan");
  expect(await db.selectFrom("model_usage").select("id").execute()).toEqual([{ id: protectedId }]);
  expect(
    await db.selectFrom("audit_events").select("org_id").where("action", "=", "old").execute(),
  ).toEqual([{ org_id: null }]);
  expect(
    (await db.selectFrom("retention_coverage").selectAll().executeTakeFirstOrThrow())
      .usage_incomplete_since,
  ).toEqual(old);
  await run("platform-audit");
  expect(
    await db.selectFrom("audit_events").select("id").where("action", "=", "old").execute(),
  ).toHaveLength(1);
  await db
    .insertInto("deployment_settings")
    .values({ key: "retention", value: JSON.stringify({ platformAuditDays: 1 }), updated_by: null })
    .onConflict((oc) => oc.column("key").doUpdateSet((eb) => ({ value: eb.ref("excluded.value") })))
    .execute();
  await run("platform-audit");
  expect(
    await db.selectFrom("audit_events").select("id").where("action", "=", "old").execute(),
  ).toHaveLength(0);
});

it("keeps a tombstoned tree while a device acknowledgement or run is outstanding", async () => {
  const { seed, db, sweep, work, run } = await fixture();
  await db
    .updateTable("conversations")
    .set({ deleted_at: new Date(Date.now() - 40 * 86_400_000) })
    .where("id", "=", seed.conversationId)
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: "device",
      org_id: seed.orgId,
      owner_kind: "personal",
      owner_account_id: seed.accountId,
      name: "Box",
      provider: "device-fake",
      network_mode: "allowlist",
      network_hosts: "[]",
      report: "{}",
    })
    .execute();
  await db
    .insertInto("device_conversation_notices")
    .values({
      id: "notice",
      device_id: "device",
      org_id: seed.orgId,
      conversation_id: seed.conversationId,
      kind: "conversation_deleted",
      created_at: new Date(Date.now() - 86_400_000),
    })
    .execute();
  await sweep.discover();
  await run("org-scan");
  await run("purge");
  expect((await work("purge")).blocked_reason).toBe("tree_obligation");
  await db.deleteFrom("device_conversation_notices").where("id", "=", "notice").execute();
  await db
    .insertInto("runs")
    .values({
      id: "retention-wait",
      conversation_id: seed.conversationId,
      status: "waiting",
      agent_version: 1,
      trigger_account_id: seed.accountId,
      trigger_seq: 0,
    })
    .execute();
  await run("purge");
  expect((await work("purge")).blocked_reason).toBe("tree_obligation");
  expect(
    await db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", seed.conversationId)
      .executeTakeFirst(),
  ).toBeDefined();
});

it("persists an operational failure and clears it on successful replay", async () => {
  const { seed, db, sweep, work, run, clear } = await fixture();
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ retention: { usageDays: 1 } }) })
    .where("id", "=", seed.orgId)
    .execute();
  await sql`INSERT INTO capybara.model_usage(org_id,extension,purpose,provider,model,input_tokens,occurred_at) VALUES (${seed.orgId},'x','embedding','p','m',1,now()-interval '2 days')`.execute(
    db.db,
  );
  clear.mockRejectedValueOnce(new Error("queue unavailable"));
  await sweep.discover();
  await expect(run("org-scan")).rejects.toThrow("queue unavailable");
  expect(await work("org-scan")).toMatchObject({
    generation: 0,
    state: "blocked",
    blocked_reason: "processing_failed",
  });
  await run("org-scan");
  expect(await work("org-scan")).toMatchObject({
    generation: 1,
    state: "ready",
    blocked_reason: null,
  });
});

it("rejects an expiry when a competing delivery advances the scan generation before admission", async () => {
  const { seed, h, db, sweep, work, run, expire } = await fixture();
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ retention: { conversationDays: 1 } }) })
    .where("id", "=", seed.orgId)
    .execute();
  await sql`UPDATE capybara.conversations SET updated_at=now()-interval '5 days' WHERE id=${seed.conversationId}`.execute(
    db.db,
  );
  await sweep.discover();
  const scan = await work("org-scan");
  const changed = vi.fn();
  const service = conversationsFor(h, {
    eventLog: { publishChanged: changed } as never,
    agents: {} as never,
  });
  expire.mockImplementation(async (...args) => {
    await db
      .updateTable("retention_work")
      .set({ generation: scan.generation + 1 })
      .where("id", "=", scan.id)
      .execute();
    return service.expireForRetention(...args);
  });
  await run("org-scan");
  expect(expire).toHaveBeenCalledOnce();
  expect(
    await db
      .selectFrom("conversations")
      .select("deleted_at")
      .where("id", "=", seed.conversationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deleted_at: null });
  expect(
    await db.selectFrom("retention_work").select("id").where("kind", "=", "purge").execute(),
  ).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
});

it("commits one batch for competing deliveries and resumes after the continuation is lost", async () => {
  const { seed, db, sweep, work, worker } = await fixture();
  await db
    .updateTable("conversations")
    .set({ deleted_at: new Date(Date.now() - 40 * 86_400_000) })
    .where("id", "=", seed.conversationId)
    .execute();
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
    SELECT ${seed.conversationId},${seed.orgId},seq,'user_message','{}'
    FROM generate_series(1,131) seq`.execute(pool);
  await sweep.discover();
  const started = await work("purge");
  const id = retentionJobId(started.id, started.generation);
  const otherPool = createDb(server.url, 2);
  try {
    const other = handlesFor(otherPool);
    const secondWorker = new RetentionWorker(
      other.db,
      other.txHost,
      new OutboxService(other.txHost, other.db, async () => {}),
      configFrom(() => ({ retention: { destructiveEnabled: true } })) as never,
      {} as never,
      ceilingWritesOver(other),
      { clear: async () => true } as never,
    );
    await Promise.all([worker.run(started.id, id), secondWorker.run(started.id, id)]);
    const firstBatch = await work("purge");
    expect(firstBatch.generation).toBe(started.generation + 1);
    expect(await db.selectFrom("conversation_events").select("seq").execute()).toHaveLength(3);

    // The durable generation survives a job lost after commit.
    await db
      .deleteFrom("outbox")
      .where("job_id", "=", retentionJobId(firstBatch.id, firstBatch.generation))
      .execute();
    await db
      .updateTable("retention_work")
      .set({ due_at: new Date(0) })
      .where("id", "=", firstBatch.id)
      .execute();
    await sweep.discover();
    const resumed = await work("purge");
    expect(resumed.generation).toBe(firstBatch.generation + 1);
    await secondWorker.run(resumed.id, retentionJobId(resumed.id, resumed.generation));
    expect(await db.selectFrom("conversation_events").select("seq").execute()).toEqual([]);
    const finish = await work("purge");
    await secondWorker.run(finish.id, retentionJobId(finish.id, finish.generation));
    expect((await work("purge")).state).toBe("done");
  } finally {
    await otherPool.destroy();
  }
});

it("leaves a deleted child and its dispatch under a live root with a waiting run", async () => {
  const { seed, db, sweep, worker } = await fixture();
  await sql`INSERT INTO capybara.conversations
    (id,org_id,account_id,agent_id,kind,parent_conversation_id,deleted_at)
    VALUES ('child',${seed.orgId},${seed.accountId},${seed.agentId},'subagent',
      ${seed.conversationId},now()-interval '40 days')`.execute(pool);
  await sql`INSERT INTO capybara.runs (id,conversation_id,agent_version,trigger_account_id,status)
    VALUES ('parent-run',${seed.conversationId},1,${seed.accountId},'waiting')`.execute(pool);
  await db
    .insertInto("subagent_dispatches")
    .values({
      parent_run_id: "parent-run",
      budget_run_id: "parent-run",
      parent_call_id: "call",
      parent_conversation_id: seed.conversationId,
      child_conversation_id: "child",
      child_run_id: "child-run",
      step: 1,
    })
    .execute();

  await sweep.discover();
  expect
    .soft(
      await db.selectFrom("retention_work").select("target").where("kind", "=", "purge").execute(),
    )
    .toEqual([]);

  // Even an independently delivered work row cannot claim a child as its root.
  const row = await db
    .insertInto("retention_work")
    .values({ kind: "purge", target: "child", org_id: seed.orgId })
    .onConflict((oc) => oc.columns(["kind", "target"]).doUpdateSet({ target: "child" }))
    .returning(["id", "generation"])
    .executeTakeFirstOrThrow();
  await worker.run(row.id, retentionJobId(row.id, row.generation));

  expect(await db.selectFrom("subagent_dispatches").select("parent_run_id").execute()).toEqual([
    { parent_run_id: "parent-run" },
  ]);
  expect(
    await db.selectFrom("conversations").select("id").where("id", "=", "child").execute(),
  ).toEqual([{ id: "child" }]);
});

it("purges revoked private hosts after 30 days once their kill is acknowledged", async () => {
  const { seed, db, sweep, run } = await fixture();
  await db
    .insertInto("devices")
    .values({
      id: "device",
      org_id: seed.orgId,
      owner_kind: "personal",
      owner_account_id: seed.accountId,
      name: "Box",
      provider: "device-local",
      report: "{}",
    })
    .execute();
  const day = 86_400_000;
  const host = (id: string, revokedDaysAgo: number | null, acked: boolean) => ({
    id,
    org_id: seed.orgId,
    device_id: "device",
    host: `${id}.corp`,
    granted_by: seed.accountId,
    revoked_at: revokedDaysAgo === null ? null : new Date(Date.now() - revokedDaysAgo * day),
    kill_tags: revokedDaysAgo === null ? null : [],
    kill_acked_at: acked ? new Date() : null,
  });
  await db
    .insertInto("device_private_hosts")
    .values([
      // old, revoked and its kill acknowledged: purged
      host("gone", 31, true),
      // old and revoked, its kill still owed: kept for the sweep to owe it again
      host("owed", 31, false),
      // revoked recently: kept
      host("recent", 5, true),
      // still remembered: kept
      host("live", null, false),
    ])
    .execute();
  await sweep.discover();
  await run("org-scan");
  expect(
    (await db.selectFrom("device_private_hosts").select("id").orderBy("id").execute()).map(
      (r) => r.id,
    ),
  ).toEqual(["live", "owed", "recent"]);
});
