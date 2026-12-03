import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { oweConversationPurge, retentionJobId } from "../../src/retention/jobs.js";
import { PURGE_BATCH_SIZE } from "../../src/retention/purge-batch.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let first: TestKernel;
let second: TestKernel;
let queue: Queue;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 4);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    {
      roles: ["worker"],
      extensions: [],
      retention: { destructiveEnabled: true },
    },
  );
  first = await startKernel(config);
  second = await startKernel(config);
  queue = first.app.get(getQueueToken(MAINTENANCE_QUEUE_NAME));
});
afterAll(async () => {
  await Promise.all([first?.close(), second?.close()]);
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

beforeEach(async () => {
  await queue.pause();
});
afterEach(async () => {
  await queue.resume();
});

/** Creates the purge through its transactional producer, so both workers see the same real job. */
async function fixture(count = PURGE_BATCH_SIZE + 1, deletedDaysAgo = 40) {
  const target = await seedConversation(raw);
  const db = kernelDb(raw);
  const scoped = first.app.get(KernelDb);
  await withOrgScope(target.orgId, () =>
    first.app.get(TransactionHost).run(async () => {
      await scoped
        .updateTable("conversations")
        .set({ deleted_at: sql<Date>`now()-${deletedDaysAgo}::integer * interval '1 day'` })
        .where("id", "=", target.conversationId)
        .execute();
      await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
      SELECT ${target.conversationId},${target.orgId},seq,'user_message','{}'::jsonb
      FROM generate_series(1,${count}::integer) seq`.execute(scoped.db);
      await oweConversationPurge(scoped.db, first.app.get(OutboxService), target);
    }),
  );
  const progress = () =>
    db
      .selectFrom("retention_work")
      .select(["id", "generation", "state", "blocked_reason"])
      .where("target", "=", target.conversationId)
      .where("org_id", "=", target.orgId)
      .executeTakeFirstOrThrow();
  const { id } = await progress();
  const delivery = async (generation: number) => {
    const jobId = retentionJobId(id, generation);
    await expect.poll(() => queue.getJobState(jobId)).toBe("waiting");
    const job = await queue.getJob(jobId);
    if (!job) throw new Error(`Missing retention delivery ${jobId}`);
    return job;
  };
  const events = () =>
    db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", target.conversationId)
      .orderBy("seq")
      .execute();
  const root = () =>
    db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", target.conversationId)
      .executeTakeFirst();
  return { target, progress, delivery, events, root, firstJob: await delivery(0) };
}

/** Hold the root until PostgreSQL shows the first processor waiting with the work row claimed. */
async function overlap(rootId: string, start: () => Promise<void>, compete: () => Promise<void>) {
  let active: Promise<void> | undefined;
  try {
    await raw.transaction().execute(async (trx) => {
      const {
        rows: [locker],
      } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid FROM capybara.conversations
        WHERE id=${rootId} FOR UPDATE`.execute(trx);
      if (!locker) throw new Error("Missing conversation lock holder");
      active = start();
      const blocked = async () => {
        const result = await sql<{ blocked: boolean }>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE ${locker.pid} = ANY(pg_blocking_pids(pid))
        AND query ILIKE '%conversations%for update%'
      ) AS blocked`.execute(raw);
        return result.rows[0]?.blocked;
      };
      await expect.poll(blocked).toBe(true);
      let competed = false;
      const contender = compete().then(
        () => {
          competed = true;
          return { ok: true } as const;
        },
        (error: unknown) => {
          competed = true;
          return { ok: false, error } as const;
        },
      );
      await expect.poll(() => competed).toBe(true);
      const result = await contender;
      if (!result.ok) throw result.error;
    });
  } finally {
    await active;
  }
}

it("commits one slice when both replicas receive the same generation concurrently", async () => {
  const f = await fixture();
  await overlap(
    f.target.conversationId,
    () => first.app.get(MaintenanceProcessor).process(f.firstJob),
    async () => {
      await second.app.get(MaintenanceProcessor).process(f.firstJob);
      expect((await f.progress()).generation).toBe(0);
    },
  );
  expect(await f.progress()).toMatchObject({ generation: 1, state: "ready" });
  expect(await f.events()).toEqual([{ seq: String(PURGE_BATCH_SIZE + 1) }]);
});

it("skips a stale generation delivered while the other replica owns the continuation", async () => {
  const f = await fixture();
  const a = first.app.get(MaintenanceProcessor);
  await a.process(f.firstJob);
  const next = await f.delivery(1);
  await overlap(
    f.target.conversationId,
    () => second.app.get(MaintenanceProcessor).process(next),
    async () => {
      await a.process(f.firstJob);
      expect((await f.progress()).generation).toBe(1);
      expect(await f.events()).toEqual([{ seq: String(PURGE_BATCH_SIZE + 1) }]);
    },
  );
  expect(await f.events()).toEqual([]);
  expect((await f.progress()).generation).toBe(2);
});

it("resumes the committed continuation from the outbox on another replica", async () => {
  const f = await fixture();
  await first.app.get(MaintenanceProcessor).process(f.firstJob);
  const continuation = await f.delivery(1);
  expect(continuation.data).toEqual({ workId: (await f.progress()).id });
  await second.app.get(MaintenanceProcessor).process(continuation);
  await queue.resume();
  await expect.poll(async () => (await f.progress()).state).toBe("done");
  expect(await f.root()).toBeUndefined();
});

it("keeps finalized progress when a completed generation reappears on another replica", async () => {
  const f = await fixture(0);
  await first.app.get(MaintenanceProcessor).process(f.firstJob);
  const done = await f.progress();
  expect(done.state).toBe("done");
  await second.app.get(MaintenanceProcessor).process(f.firstJob);
  expect(await f.progress()).toEqual(done);
});

it("preserves a held root when a second worker receives the original delivery", async () => {
  const f = await fixture(1, 5);
  await first.app.get(MaintenanceProcessor).process(f.firstJob);
  await second.app.get(MaintenanceProcessor).process(f.firstJob);
  expect(await f.progress()).toMatchObject({
    generation: 1,
    state: "blocked",
    blocked_reason: "recovery_hold",
  });
  expect(await f.events()).toEqual([{ seq: "1" }]);
  expect(await f.root()).toBeDefined();
});

it("processes another org's independent purge while the first org's root is locked", async () => {
  const f = await fixture(0);
  const other = await fixture(0);
  await overlap(
    f.target.conversationId,
    () => first.app.get(MaintenanceProcessor).process(f.firstJob),
    async () => {
      await second.app.get(MaintenanceProcessor).process(other.firstJob);
      expect((await other.progress()).state).toBe("done");
      expect(await f.root()).toBeDefined();
    },
  );
  expect((await f.progress()).state).toBe("done");
});
