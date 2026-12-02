import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import {
  EVENT_ORG_BACKFILL_JOB,
  EVENT_ORG_BACKFILL_KICKOFF_JOB,
  EVENT_ORG_BACKFILL_KICKOFF_PERIOD_MS,
  EventOrgBackfillJob,
  EventOrgBackfillKickoffJob,
  eventOrgBackfillJobId,
} from "../../src/conversations/event-org-backfill.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { intervalTick, LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { ScheduledRuns } from "../../src/infra/schedule/scheduled-runs.js";
import { createLogger } from "../../src/log.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * Worker-only batched backfill of `conversation_events.org_id` across two replicas (issue #1175):
 * - Deterministic job ids contain no `:`.
 * - Each batch commits in its own short transaction ordered by `(conversation_id, seq)`, resumes
 *   from the last key via the transactional outbox, and stops once zero `NULL` rows remain.
 * - The periodic `@LockedInterval` kickoff runs once per tick across two replicas and owes a
 *   single deterministic job.
 * - Two concurrent worker replicas process mixed rows (pre-expand NULLs across multiple orgs, new
 *   writes with `org_id`, and old-writer NULLs) without deadlocks or missed rows, and prove zero
 *   missing parents and zero org mismatches when done.
 * - Missing parents and mismatched `org_id`s are detected loudly by integrity checks and batches.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let a: TestKernel;
let b: TestKernel;
let owner: Req;
let ownerId: string;
let orgA: string;
let orgB: string;
let agentA: string;
let agentB: string;
let blockDispatch = false;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 4);
  db = kernelDb(raw);
  const cfg = runConfig(
    { pg: pgc.url, redis: rd.url },
    { roles: ["api", "worker"], extensions: [MODEL_FAKE] },
  );
  const opts = {
    logger: createLogger("error", { write: () => {} }),
    overrides: [{ provide: OUTBOX_DISPATCH_FAILS, useValue: () => blockDispatch }] as const,
  };
  a = await startKernel(cfg, opts);
  b = await startKernel(cfg, opts);
  ownerId = (
    await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "Owner" })
  ).id;
  owner = await session(a, "owner");
  orgA = await createOrgWithProviders(a, owner, "Org A");
  orgB = await createOrgWithProviders(a, owner, "Org B");
  agentA = await createAgent(owner, orgA);
  agentB = await createAgent(owner, orgB);
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** Simulates an old replica writing events without `org_id` (leaving `org_id IS NULL`). */
async function insertOldWriterEvents(
  conversationId: string,
  count: number,
  startSeq = 1,
): Promise<void> {
  await sql`
    INSERT INTO capybara.conversation_events (conversation_id, seq, type, payload)
    SELECT ${conversationId}, gs, 'user_message', '{"content":[{"type":"text","text":"old"}]}'::jsonb
    FROM generate_series(${startSeq}::bigint, ${(startSeq + count - 1).toString()}::bigint) AS gs
  `.execute(raw);
  await sql`
    UPDATE capybara.conversations
    SET last_seq = GREATEST(last_seq, ${(startSeq + count - 1).toString()}::bigint)
    WHERE id = ${conversationId}
  `.execute(raw);
}

async function quietKickoff(): Promise<void> {
  for (const k of [a, b]) {
    k.app.get(LockedIntervalScheduler).stop(EVENT_ORG_BACKFILL_KICKOFF_JOB);
  }
  for (const k of [a, b]) {
    const scheduled = k.app.get(ScheduledRuns);
    await expect.poll(() => scheduled.inFlightCount, { timeout: 30_000 }).toBe(0);
  }
  const marker = `cron:${EVENT_ORG_BACKFILL_KICKOFF_JOB}:${intervalTick(EVENT_ORG_BACKFILL_KICKOFF_PERIOD_MS, Date.now()).tick}`;
  const locks = a.app.get(LockService);
  const holder = await locks.holderOf(marker);
  if (holder !== null) await locks.releaseIf(marker, holder);
}

describe("EventOrgBackfillJob on two worker replicas", () => {
  it("builds deterministic job ids without colons", () => {
    expect(EVENT_ORG_BACKFILL_JOB).not.toContain(":");
    expect(EVENT_ORG_BACKFILL_KICKOFF_JOB).not.toContain(":");
    const first = eventOrgBackfillJobId(null);
    expect(first).toBe("conversation-events-org-backfill-first");
    expect(first).not.toContain(":");
    const next = eventOrgBackfillJobId({ conversationId: "conv:with:colons", seq: "42" });
    expect(next).not.toContain(":");
    expect(next).toBe(eventOrgBackfillJobId({ conversationId: "conv:with:colons", seq: "42" }));
    expect(next).not.toBe(eventOrgBackfillJobId({ conversationId: "conv:with:colons", seq: "43" }));
  });

  it("commits each batch independently, resumes from the last key, and verifies integrity", async () => {
    const convA = await createConv(owner, orgA, agentA);
    const convB = await createConv(owner, orgB, agentB);

    await insertOldWriterEvents(convA, 6, 1);
    await insertOldWriterEvents(convB, 6, 1);
    await withOrgScope(orgA, () =>
      a.app.get(EventLog).append(convA, [
        {
          type: "user_message",
          payload: { authorAccountId: ownerId, content: [{ type: "text", text: "new write a" }] },
        },
      ]),
    );
    await withOrgScope(orgB, () =>
      b.app.get(EventLog).append(convB, [
        {
          type: "user_message",
          payload: { authorAccountId: ownerId, content: [{ type: "text", text: "new write b" }] },
        },
      ]),
    );

    expect(await a.app.get(EventOrgBackfillJob).anyNullOrg()).toBe(true);

    // Pause outbox dispatch briefly so we can observe the committed state right after batch 1.
    blockDispatch = true;
    try {
      const b1 = await a.app.get(EventOrgBackfillJob).runBatch({ after: null, batchSize: 5 });
      expect(b1.updated).toBe(5);
      expect(b1.next).not.toBeNull();
      expect(b1.done).toBe(false);

      // Batch 1 already committed 5 rows while the remaining 7 rows stay NULL.
      const remainingAfterB1 = await sql<{ n: number }>`
        SELECT count(*)::int AS n
        FROM capybara.conversation_events
        WHERE conversation_id IN (${convA}, ${convB}) AND org_id IS NULL`.execute(raw);
      expect(remainingAfterB1.rows[0]?.n).toBe(7);

      // The continuation batch is owed in the outbox under its deterministic cursor job id.
      const owedNext = await db
        .selectFrom("outbox")
        .select("job_id")
        .where("job_id", "=", eventOrgBackfillJobId(b1.next))
        .execute();
      expect(owedNext).toHaveLength(1);
    } finally {
      blockDispatch = false;
    }

    // Let the workers drain the chained batches to completion.
    await expect
      .poll(async () => (await a.app.get(EventOrgBackfillJob).verifyIntegrity()).remainingNulls, {
        timeout: 30_000,
      })
      .toBe(0);

    const integrity = await a.app.get(EventOrgBackfillJob).verifyIntegrity();
    expect(integrity).toEqual({ missingParents: 0, mismatchedOrgs: 0, remainingNulls: 0 });

    const orgCounts = await sql<{ conversation_id: string; org_id: string | null; n: number }>`
      SELECT conversation_id, org_id, count(*)::int AS n
      FROM capybara.conversation_events
      WHERE conversation_id IN (${convA}, ${convB})
      GROUP BY conversation_id, org_id
      ORDER BY conversation_id`.execute(raw);
    expect(orgCounts.rows).toEqual(
      [
        { conversation_id: convA, org_id: orgA, n: 7 },
        { conversation_id: convB, org_id: orgB, n: 7 },
      ].sort((x, y) => x.conversation_id.localeCompare(y.conversation_id)),
    );
  });

  it("kickoff runs once per tick across two replicas and owes one deterministic job", async () => {
    const convA = await createConv(owner, orgA, agentA);
    await insertOldWriterEvents(convA, 3, 1);

    await quietKickoff();
    blockDispatch = true;
    try {
      const runs = [a, b].map((k) => vi.spyOn(k.app.get(EventOrgBackfillKickoffJob), "runOnce"));
      try {
        await Promise.all([
          a.app.get(EventOrgBackfillKickoffJob).tick(),
          b.app.get(EventOrgBackfillKickoffJob).tick(),
        ]);
        expect(runs.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBe(1);
      } finally {
        for (const spy of runs) spy.mockRestore();
      }

      const firstId = eventOrgBackfillJobId(null);
      expect(firstId).not.toContain(":");
      const owed = await db
        .selectFrom("outbox")
        .select("job_id")
        .where("job_id", "=", firstId)
        .execute();
      expect(owed).toHaveLength(1);
    } finally {
      blockDispatch = false;
    }
    await expect
      .poll(async () => (await a.app.get(EventOrgBackfillJob).verifyIntegrity()).remainingNulls, {
        timeout: 30_000,
      })
      .toBe(0);
  });

  it("backfills mixed rows across two concurrent worker replicas with zero orphans or mismatches", async () => {
    const convA = await createConv(owner, orgA, agentA);
    const convB = await createConv(owner, orgB, agentB);

    // Pre-expand NULL rows in both orgs.
    await insertOldWriterEvents(convA, 30, 1);
    await insertOldWriterEvents(convB, 30, 1);

    // New writes through both replicas that populate org_id directly.
    await withOrgScope(orgA, () =>
      a.app.get(EventLog).append(convA, [
        {
          type: "user_message",
          payload: {
            authorAccountId: ownerId,
            content: [{ type: "text", text: "replica a write" }],
          },
        },
      ]),
    );
    await withOrgScope(orgB, () =>
      b.app.get(EventLog).append(convB, [
        {
          type: "user_message",
          payload: {
            authorAccountId: ownerId,
            content: [{ type: "text", text: "replica b write" }],
          },
        },
      ]),
    );

    // Run both replicas' backfill jobs concurrently while an old replica writes more NULL rows.
    // Pause outbox dispatch during the direct pair so both concurrent batches are measured cleanly
    // before the two BullMQ workers drain all remaining chained batches.
    blockDispatch = true;
    try {
      const [r1, r2] = await Promise.all([
        a.app.get(EventOrgBackfillJob).runBatch({ after: null, batchSize: 10 }),
        b.app.get(EventOrgBackfillJob).runBatch({ after: null, batchSize: 10 }),
        (async () => {
          await insertOldWriterEvents(convA, 5, 32);
          await insertOldWriterEvents(convB, 5, 32);
        })(),
      ]);

      // Both replicas committed non-overlapping 10-row batches via FOR UPDATE SKIP LOCKED.
      expect(r1.updated).toBe(10);
      expect(r2.updated).toBe(10);
    } finally {
      blockDispatch = false;
    }

    // Let the two workers finish the owed continuation batches, then trigger one catch-up pass for
    // any old-writer rows inserted behind the cursor.
    await expect
      .poll(async () => (await a.app.get(EventOrgBackfillJob).verifyIntegrity()).remainingNulls, {
        timeout: 30_000,
      })
      .toBe(0);
    await a.app.get(EventOrgBackfillKickoffJob).runOnce({ batchSize: 10 });
    await expect
      .poll(async () => (await b.app.get(EventOrgBackfillJob).verifyIntegrity()).remainingNulls, {
        timeout: 30_000,
      })
      .toBe(0);

    expect(await a.app.get(EventOrgBackfillJob).verifyIntegrity()).toEqual({
      missingParents: 0,
      mismatchedOrgs: 0,
      remainingNulls: 0,
    });
  });

  it("is idempotent and stops when no NULL org_id rows remain", async () => {
    expect(await a.app.get(EventOrgBackfillJob).anyNullOrg()).toBe(false);
    expect(await a.app.get(EventOrgBackfillKickoffJob).runOnce()).toBe(false);
    expect(await b.app.get(EventOrgBackfillKickoffJob).runOnce()).toBe(false);

    const repeat = await a.app.get(EventOrgBackfillJob).runBatch({ after: null, batchSize: 10 });
    expect(repeat).toEqual({
      updated: 0,
      last: null,
      next: null,
      done: true,
      integrity: { missingParents: 0, mismatchedOrgs: 0, remainingNulls: 0 },
    });
  });

  it("detects missing parents and mismatched org_ids in integrity checks and batch execution", async () => {
    const convA = await createConv(owner, orgA, agentA);

    // Temporarily bypass FK triggers as superuser to prove verifyIntegrity() and runBatch() fail
    // loudly if corrupt pre-existing rows (orphan or mismatched org) ever exist.
    await raw.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = 'replica'`.execute(trx);
      await sql`
        INSERT INTO capybara.conversation_events (conversation_id, seq, org_id, type, payload)
        VALUES
          ('missing-parent-conv', 1, NULL, 'user_message', '{}'::jsonb),
          (${convA}, 9999, ${orgB}, 'user_message', '{}'::jsonb)
      `.execute(trx);
    });

    try {
      const report = await a.app.get(EventOrgBackfillJob).verifyIntegrity();
      expect(report.missingParents).toBe(1);
      expect(report.mismatchedOrgs).toBe(1);
      expect(report.remainingNulls).toBe(1);

      await expect(
        b.app.get(EventOrgBackfillJob).runBatch({ after: null, batchSize: 10 }),
      ).rejects.toThrow(/without a parent conversation/);
    } finally {
      await raw.transaction().execute(async (trx) => {
        await sql`SET LOCAL session_replication_role = 'replica'`.execute(trx);
        await sql`
          DELETE FROM capybara.conversation_events
          WHERE conversation_id = 'missing-parent-conv'
             OR (conversation_id = ${convA} AND seq = 9999)
        `.execute(trx);
      });
    }

    expect(await a.app.get(EventOrgBackfillJob).verifyIntegrity()).toEqual({
      missingParents: 0,
      mismatchedOrgs: 0,
      remainingNulls: 0,
    });
  });
});
