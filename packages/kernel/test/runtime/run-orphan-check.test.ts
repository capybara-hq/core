import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxDeadService } from "../../src/admin/outbox-dead.service.js";
import { AdminOverviewService } from "../../src/admin/overview.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent, EventPayload } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { asPlatform, currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { createLogger } from "../../src/log.js";
import { ConversationLock } from "../../src/runtime/conversation-lock.js";
import { QUEUE_LOST_JOBS_KEY } from "../../src/runtime/queue-lost-jobs.js";
import { RunFinish } from "../../src/runtime/run-finish.js";
import {
  RUN_ORPHAN_CHECK_BOUNDS,
  RUN_ORPHAN_CHECK_JOB,
  RunOrphanCheck,
} from "../../src/runtime/run-orphan-check.job.js";
import { RUN_QUEUE_NAME, runJobId, SUBAGENT_RUN_QUEUE_NAME } from "../../src/runtime/run-queue.js";
import {
  USAGE_REPORT_JOB,
  USAGE_REPORT_QUEUE,
  usageReportJobId,
} from "../../src/runtime/usage-report-jobs.js";
import { scriptRules } from "../fixtures/plugins/model-script/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForRunJobDone,
  waitForTerminal,
} from "../helpers/runs.js";
import {
  backdateRun,
  type ChildRun,
  childRunsOf,
  dropChildJobs,
  runStatus,
} from "../helpers/subagents.js";

/**
 * Transactional outbox spec §6 "Replica death during a run", "Reads never write" and §8.3: the one
 * repair of a run nobody runs is the `run-orphan-check` (a locked interval, worker role). A run in
 * its state for over a minute with neither a BullMQ job nor a conversation lock holder is
 * - `running` (its replica died, BullMQ dropped the job): failed `run.orphaned`, a sub-agent's
 *   failure delivered to its parent at once, the conversation's next run started;
 * - `queued` (the queue lost its job, which the outbox makes impossible): a canary, logged as an
 *   error and shown in the admin overview, and its job owed again.
 * Reading a conversation never changes run state. One kernel (api and worker) whose own tick of
 * the check is stopped: the tests call `check()` and assert what it did.
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));
const MODEL_SCRIPT = fixture("model-script");
const SANDBOX_FAKE = fixture("device-fake");

const CHILD = "You are a sub-agent";
const RULES = [
  { when: { systemIncludes: CHILD }, reply: { text: "child ok" } },
  {
    when: { lastUserIncludes: "SCENARIO child", assistantTurns: 0 },
    reply: {
      toolCalls: [{ name: "Agent", input: { description: "Task", prompt: "task-one" } }],
    },
  },
  {
    // the run's own call that asks (Write: ask): it waits on the approval
    when: { lastUserIncludes: "SCENARIO ask", assistantTurns: 0 },
    reply: {
      toolCalls: [{ name: "Write", input: { file_path: "/workspace/p.txt", content: "p" } }],
    },
  },
  { when: {}, reply: { text: "ok" } },
];

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let root: string;
let subQueue: Queue;
let runQueue: Queue;
let redis: Redis;
/** The error lines the kernel logged (the canary's line among them). */
const errors: Record<string, unknown>[] = [];

/**
 * Smaller pass bounds than production's (500 x 10): one pass still covers the 600 candidates of
 * "reaches an orphan behind healthy candidates" over several pages, and a run beyond one pass
 * needs 751 rows instead of 5001 (each inspected candidate costs a lock, outbox and queue look).
 */
const BOUNDS = { batch: 50, maxPages: 15 };
const BEYOND_ONE_PASS = BOUNDS.batch * BOUNDS.maxPages + 1;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  destroyDb = () => raw.destroy();
  root = await mkdtemp(join(tmpdir(), "cap-run-orphan-check-"));
  const logger = createLogger("error", {
    write: (line) => {
      errors.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, MODEL_SCRIPT, SANDBOX_FAKE],
        extensionConfig: { "model-script": { rules: RULES }, "device-fake": { root } },
      },
    ),
    { logger, overrides: [{ provide: RUN_ORPHAN_CHECK_BOUNDS, useValue: BOUNDS }] },
  );
  // the tests call check() themselves and assert what it repaired
  k.app.get(LockedIntervalScheduler).stop(RUN_ORPHAN_CHECK_JOB);
  redis = new Redis(rd.url);
  subQueue = new Queue(SUBAGENT_RUN_QUEUE_NAME, { connection: redis.duplicate() });
  runQueue = new Queue(RUN_QUEUE_NAME, { connection: redis.duplicate() });
});

afterAll(async () => {
  await subQueue?.close();
  await runQueue?.close();
  redis?.disconnect();
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

let owner: Req;
let ownerId: string;
let adminId: string;
let orgId: string;
let agentId: string;

beforeEach(async () => {
  await subQueue.resume();
  await runQueue.resume();
  await redis.del(QUEUE_LOST_JOBS_KEY);
  await truncateTables(
    db,
    "capybara.audit_events, capybara.subagent_dispatches, capybara.approvals, capybara.questions, capybara.tool_outputs, capybara.conversation_events, capybara.runs, capybara.conversations, capybara.agent_versions, capybara.agent_members, capybara.agents, capybara.memberships, capybara.orgs, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts, capybara.outbox",
  );
  scriptRules([]);
  errors.length = 0;
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  // the dead-letter retry is a super admin write: it re-checks its actor under the admin lock
  adminId = (
    await accountsFor(db).createLocal({
      login: "root",
      password: PW,
      displayName: "Root",
      superAdmin: true,
    })
  ).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Lead",
        instructions: "Lead the work.",
        model: { provider: "model-script", model: "script-1" },
        disabledTools: onlyBuiltins(["Agent", "Write"].map((name) => ({ kind: "builtin", name }))),
        toolPolicies: { Write: "ask" },
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

afterEach(async () => {
  await subQueue.resume();
  await runQueue.resume();
});

type Ev<T extends ConversationEvent["type"]> = ConversationEvent & {
  type: T;
  payload: EventPayload<T>;
};
const ofType = <T extends ConversationEvent["type"]>(events: ConversationEvent[], type: T) =>
  events.filter((e): e is Ev<T> => e.type === type);

const check = () =>
  asPlatform("the scheduled orphan check scans all organizations", () =>
    k.app.get(RunOrphanCheck).check(),
  );

/** The conversation's runs, oldest first. */
const runsOf = (conv: string) =>
  db
    .selectFrom("runs")
    .select(["id", "status", "trigger_seq"])
    .where("conversation_id", "=", conv)
    .orderBy("created_at")
    .execute();

/**
 * A chat conversation with an unconsumed message and a `running` run for it that nobody runs: no
 * job, no lock holder (its replica died), in its state for five minutes. Written by hand, so no
 * worker ever sees it.
 */
async function runningOrphan(): Promise<{ conv: string; runId: string; seq: number }> {
  const conv = await createConv(owner, orgId, agentId);
  const [msg] = await withOrgScope(orgId, () =>
    k.app.get(EventLog).append(conv, [
      {
        type: "user_message",
        payload: { content: [{ type: "text", text: "lost" }], authorAccountId: ownerId },
      },
    ]),
  );
  const seq = msg?.seq as number;
  const runId = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conv,
      status: "running",
      agent_version: 1,
      trigger_account_id: ownerId,
      trigger_seq: seq,
      started_at: sql<Date>`now()`,
    })
    .execute();
  await backdateRun(db, runId);
  return { conv, runId, seq };
}

describe("run-orphan-check", () => {
  it("a worker killed inside onFailed leaves a running run that the check fails with run.orphaned and reports to its parent", async () => {
    // a background child whose job failed (stalls ran out) and whose replica died inside onFailed:
    // the run stays `running`, BullMQ removed the job (removeOnFail), nobody holds the lock
    await subQueue.pause();
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "SCENARIO child");
    await waitForTerminal(db, conv, 1, 20_000);
    const [child] = (await childRunsOf(db, conv)) as [ChildRun];
    expect(await dropChildJobs(subQueue, [child.conversationId])).toBe(1);
    await db
      .updateTable("runs")
      .set({ status: "running", started_at: sql<Date>`now()` })
      .where("id", "=", child.runId)
      .execute();
    await backdateRun(db, child.runId);

    expect(await check()).toEqual({ runningRepaired: 1, queuedReadded: 0 });
    expect(await runStatus(db, child.runId)).toBe("failed");
    const failed = ofType(await eventsOf(db, child.conversationId), "run_failed");
    expect(failed.map((e) => e.payload.error.code)).toEqual(["run.orphaned"]);
    // delivered by the check itself, not by the deliver-to-parent backstop 30 s later
    const delivered = ofType(await eventsOf(db, conv), "subagent_delivery").filter(
      (d) => d.payload.kind === "finished",
    );
    expect(delivered.map((d) => d.payload)).toEqual([
      expect.objectContaining({
        subagentId: child.conversationId,
        status: "failed",
        errorCode: "run.orphaned",
        text: "The run was lost and will not continue",
      }),
    ]);
    // once: a second pass finds nothing
    expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 0 });
  });

  it("a running chat run nobody runs is failed once, its checkpoints dropped, and the waiting message starts the next run", async () => {
    const { conv, runId, seq } = await runningOrphan();
    await db
      .insertInto("lg_checkpoints")
      .values({
        thread_id: runId,
        checkpoint_ns: "",
        checkpoint_id: "cp-1",
        checkpoint_type: "json",
        checkpoint: Buffer.from("{}"),
        metadata_type: "json",
        metadata: Buffer.from("{}"),
      })
      .execute();
    // a message that arrived while the run was "running" waits for it
    const next = await postMessage(owner, orgId, conv, "after");
    expect((await runsOf(conv)).map((r) => r.status)).toEqual(["running"]);

    const finisher = k.app.get(RunFinish);
    const finish = finisher.finishIn.bind(finisher);
    const scopes: ReturnType<typeof currentScope>[] = [];
    const observed = vi.spyOn(finisher, "finishIn").mockImplementation((input) => {
      if (input.runId === runId) scopes.push(currentScope());
      return finish(input);
    });
    try {
      expect(await check()).toEqual({ runningRepaired: 1, queuedReadded: 0 });
      expect(scopes).toEqual([{ kind: "org", orgId }]);
    } finally {
      observed.mockRestore();
    }
    const evs = await eventsOf(db, conv);
    const terminal = evs.filter((e) => e.runId === runId && e.type.startsWith("run_"));
    expect(
      terminal.map((e) => [e.type, (e.payload as { error?: { code: string } }).error?.code]),
    ).toEqual([["run_failed", "run.orphaned"]]);
    expect(
      await db
        .selectFrom("lg_checkpoints")
        .select("thread_id")
        .where("thread_id", "=", runId)
        .execute(),
    ).toEqual([]);
    // the next run started from the waiting message and answered it
    const [, second] = await waitForTerminal(db, conv, 2, 20_000);
    expect(second?.type).toBe("run_finished");
    const runs = await runsOf(conv);
    expect(runs.map((r) => [r.status, Number(r.trigger_seq)])).toEqual([
      ["failed", seq],
      ["completed", next],
    ]);
  });

  it("a queued run whose job was removed from Redis is re-added and reported", async () => {
    await runQueue.pause();
    const conv = await createConv(owner, orgId, agentId);
    const seq = await postMessage(owner, orgId, conv, "hello");
    const jobId = runJobId(conv, seq);
    const job = await waitFor(() => runQueue.getJob(jobId), 10_000, "the run's job");
    const [run] = await runsOf(conv);
    // Redis lost the job (durability broke): neither in BullMQ nor owed by the outbox
    await job.remove();
    await backdateRun(db, run?.id as string);

    expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 1 });
    expect(errors.map((e) => e.msg)).toContain("queued run without a job: the queue lost jobs");
    const attention = await asPlatform("Test the super admin attention overview", () =>
      k.app.get(AdminOverviewService).attention(),
    );
    expect(attention.queue).toEqual([
      { kind: "queue_lost_jobs", count: 1, lastAt: expect.any(String) },
    ]);
    expect(attention.unavailable).toEqual([]);
    // owed again under its own id: the run runs once the queue resumes
    await waitFor(() => runQueue.getJob(jobId), 10_000, "the run's job re-added");
    await runQueue.resume();
    const [t] = await waitForTerminal(db, conv, 1, 20_000);
    expect(t?.type).toBe("run_finished");
    expect(t?.runId).toBe(run?.id);
    expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 0 });
  });

  it("leaves alone a run with its job, with a lock holder, in its state for under a minute, or whose job is still owed", async () => {
    // queued with its job (the run queue is paused)
    await runQueue.pause();
    const withJob = await createConv(owner, orgId, agentId);
    const seq = await postMessage(owner, orgId, withJob, "hello");
    await waitFor(() => runQueue.getJob(runJobId(withJob, seq)), 10_000, "the run's job");
    const [queued] = await runsOf(withJob);
    await backdateRun(db, queued?.id as string);
    // running without a job, but the conversation lock is held (its worker is alive)
    const held = await runningOrphan();
    const lease = await k.app.get(ConversationLock).acquire(held.conv, held.runId);
    expect(lease).not.toBeNull();
    // running without a job or lock, but only for a moment
    const fresh = await runningOrphan();
    await db
      .updateTable("runs")
      .set({ created_at: sql<Date>`now()`, started_at: sql<Date>`now()` })
      .where("id", "=", fresh.runId)
      .execute();
    // queued without a job, but the outbox still owes it (Redis was down)
    const owed = await runningOrphan();
    await db.updateTable("runs").set({ status: "queued" }).where("id", "=", owed.runId).execute();
    await db
      .insertInto("outbox")
      .values({
        queue: RUN_QUEUE_NAME,
        job_name: "run",
        job_id: runJobId(owed.conv, owed.seq),
        data: JSON.stringify({ runId: owed.runId, conversationId: owed.conv }),
        org_id: orgId,
        next_attempt_at: sql<Date>`now() + interval '1 hour'`,
      })
      .execute();
    try {
      expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 0 });
    } finally {
      await lease?.release();
    }
    expect(await runStatus(db, queued?.id as string)).toBe("queued");
    expect(await runStatus(db, held.runId)).toBe("running");
    expect(await runStatus(db, fresh.runId)).toBe("running");
    expect(await runStatus(db, owed.runId)).toBe("queued");
    expect(errors.map((e) => e.msg)).not.toContain("queued run without a job: the queue lost jobs");
  });

  it("deleting an org cancels an in-flight model and settles its run without stale output", async () => {
    scriptRules([
      {
        when: { lastUserIncludes: "delete-running" },
        reply: {
          text: "stale output",
          barrier: { name: "deleted-model", count: 99, timeoutMs: 60_000 },
        },
      },
    ]);
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "delete-running");
    const call = await waitFor(
      async () => (await eventsOf(db, conv)).find((e) => e.type === "model_call"),
      10_000,
      "in-flight model",
    );
    const deleted = await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}` });
    expect(deleted.statusCode, deleted.body).toBe(204);
    await waitForRunJobDone(db, runQueue, call.runId as string, 15_000);
    expect(await runStatus(db, call.runId as string)).toBe("aborted");
    const events = await eventsOf(db, conv);
    expect(
      events.some((e) => e.type === "assistant_message" || e.type === "tool_call_started"),
    ).toBe(false);
    expect(events.filter((e) => e.type === "run_aborted")).toHaveLength(1);
  });

  it("deleting an org settles a waiting run and cancels its approval", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "SCENARIO ask");
    const asked = await waitFor(
      async () => (await eventsOf(db, conv)).find((e) => e.type === "approval_requested"),
      10_000,
      "pending approval",
    );
    await waitFor(
      async () => (await runStatus(db, asked.runId as string)) === "waiting",
      10_000,
      "waiting run",
    );
    const deleted = await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}` });
    expect(deleted.statusCode, deleted.body).toBe(204);
    await waitFor(
      async () => (await runStatus(db, asked.runId as string)) === "aborted",
      10_000,
      "deleted waiting run",
    );
    const pending = await db
      .selectFrom("approvals")
      .select("id")
      .where("run_id", "=", asked.runId as string)
      .where("status", "=", "pending")
      .execute();
    expect(pending).toEqual([]);
  });

  it("settles a deleted org's run even if deletion cleanup was never delivered", async () => {
    const { conv, runId } = await runningOrphan();
    await db
      .updateTable("orgs")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", orgId)
      .execute();
    await check();
    expect(await runStatus(db, runId)).toBe("aborted");
    expect((await eventsOf(db, conv)).some((e) => e.type === "run_aborted")).toBe(true);
    expect(await runQueue.getJob(runJobId(conv, 1))).toBeUndefined();
  });

  it("a deleted org's queued run whose owed job went with the org is no lost job; its usage stays owed", async () => {
    // queued, its job still owed by the outbox (Redis was down): the org's deletion purges the row
    const owed = await runningOrphan();
    await db.updateTable("runs").set({ status: "queued" }).where("id", "=", owed.runId).execute();
    const later = sql<Date>`now() + interval '1 hour'`;
    await db
      .insertInto("outbox")
      .values([
        {
          queue: RUN_QUEUE_NAME,
          job_name: "run",
          job_id: runJobId(owed.conv, owed.seq),
          data: JSON.stringify({ runId: owed.runId, conversationId: owed.conv }),
          org_id: orgId,
          next_attempt_at: later,
        },
        {
          // the usage happened: billing plugins are still told about it
          queue: USAGE_REPORT_QUEUE,
          job_name: USAGE_REPORT_JOB,
          job_id: usageReportJobId(owed.conv, owed.seq),
          data: JSON.stringify({ conversationId: owed.conv, seq: owed.seq }),
          org_id: orgId,
          next_attempt_at: later,
        },
      ])
      .execute();
    const res = await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}` });
    expect(res.statusCode, res.body).toBe(204);
    const left = await db
      .selectFrom("outbox")
      .select(["queue", "job_id"])
      .where("org_id", "=", orgId)
      .where("queue", "in", [RUN_QUEUE_NAME, USAGE_REPORT_QUEUE])
      .execute();
    expect(left).toEqual([
      { queue: USAGE_REPORT_QUEUE, job_id: usageReportJobId(owed.conv, owed.seq) },
    ]);

    expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 0 });
    expect(errors.map((e) => e.msg)).not.toContain("queued run without a job: the queue lost jobs");
    expect(await redis.exists(QUEUE_LOST_JOBS_KEY)).toBe(0);
    expect(await runQueue.getJob(runJobId(owed.conv, owed.seq))).toBeUndefined();
    expect(
      await db
        .selectFrom("outbox")
        .select("id")
        .where("queue", "=", RUN_QUEUE_NAME)
        .where("job_id", "=", runJobId(owed.conv, owed.seq))
        .execute(),
    ).toEqual([]);
  });

  it("rotates across bounded passes to reach an orphan behind more healthy runs than one pass reads", async () => {
    // more queued runs older than the orphan than one pass inspects, each with its job still owed
    // (Redis was down): the first pass stops before the orphan, the next resumes at its cursor
    await sql`
      WITH c AS (
        INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, title)
        SELECT gen_random_uuid()::text, ${orgId}, ${agentId}, ${ownerId}, 'Waiting'
        FROM generate_series(1, ${BEYOND_ONE_PASS}::integer)
        RETURNING id
      ), r AS (
        INSERT INTO capybara.runs
          (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq,
           created_at, queued_at)
        SELECT gen_random_uuid()::text, id, 'queued', 1, ${ownerId}, 1,
          now() - interval '10 minutes', now() - interval '10 minutes'
        FROM c
        RETURNING id, conversation_id
      )
      INSERT INTO capybara.outbox (queue, job_name, job_id, data, org_id, next_attempt_at)
      SELECT ${RUN_QUEUE_NAME}, 'run', 'run-' || conversation_id || '-1',
        jsonb_build_object('runId', id, 'conversationId', conversation_id), ${orgId},
        now() + interval '1 hour'
      FROM r`.execute(db);
    const { runId } = await runningOrphan();
    await db
      .updateTable("runs")
      .set({ started_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", runId)
      .execute();
    expect(await check()).toEqual({ runningRepaired: 0, queuedReadded: 0 });
    expect(await runStatus(db, runId)).toBe("running");
    expect(await check()).toEqual({ runningRepaired: 1, queuedReadded: 0 });
    expect(await runStatus(db, runId)).toBe("failed");
  });

  it("reaches an orphan behind healthy candidates and fails exhausted run delivery", async () => {
    // 600 queued runs older than the orphan, each with its job still owed (Redis was down): a
    // first page of candidates the check must pass over
    await sql`
      WITH c AS (
        INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, title)
        SELECT gen_random_uuid()::text, ${orgId}, ${agentId}, ${ownerId}, 'Waiting'
        FROM generate_series(1, 600)
        RETURNING id
      ), r AS (
        INSERT INTO capybara.runs
          (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq,
           created_at, queued_at)
        SELECT gen_random_uuid()::text, id, 'queued', 1, ${ownerId}, 1,
          now() - interval '10 minutes', now() - interval '10 minutes'
        FROM c
        RETURNING id, conversation_id
      )
      INSERT INTO capybara.outbox (queue, job_name, job_id, data, org_id, next_attempt_at)
      SELECT ${RUN_QUEUE_NAME}, 'run', 'run-' || conversation_id || '-1',
        jsonb_build_object('runId', id, 'conversationId', conversation_id), ${orgId},
        now() + interval '1 hour'
      FROM r`.execute(db);
    // a queued run whose job the outbox gave up on (dead): the super admin's, not a lost job
    const dead = await runningOrphan();
    await db.updateTable("runs").set({ status: "queued" }).where("id", "=", dead.runId).execute();
    await db
      .insertInto("outbox")
      .values({
        queue: RUN_QUEUE_NAME,
        job_name: "run",
        job_id: runJobId(dead.conv, dead.seq),
        data: JSON.stringify({ runId: dead.runId, conversationId: dead.conv }),
        org_id: orgId,
        attempts: 20,
        dead_at: sql<Date>`now()`,
      })
      .execute();
    // the real orphan, in its state for less long than all of them
    const { runId } = await runningOrphan();
    await db
      .updateTable("runs")
      .set({ started_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", runId)
      .execute();
    expect(await check()).toEqual({ runningRepaired: 1, queuedReadded: 0 });
    expect(await runStatus(db, runId)).toBe("failed");
    expect(await runStatus(db, dead.runId)).toBe("failed");
    expect(
      (await eventsOf(db, dead.conv)).find((e) => e.type === "run_failed")?.payload,
    ).toMatchObject({ error: { code: "run.delivery_failed" } });
    expect(errors.map((e) => e.msg)).not.toContain("queued run without a job: the queue lost jobs");
    const row = await db
      .selectFrom("outbox")
      .select("id")
      .where("job_id", "=", runJobId(dead.conv, dead.seq))
      .where("dead_at", "is not", null)
      .executeTakeFirstOrThrow();
    await k.app.get(OutboxDeadService).retry(row.id, { accountId: adminId });
    await drainOutbox(k.app, { jobId: runJobId(dead.conv, dead.seq) });
    await waitForRunJobDone(db, runQueue, dead.runId, 15_000);
    expect(await runStatus(db, dead.runId)).toBe("failed");
    expect((await eventsOf(db, dead.conv)).filter((e) => e.type === "model_call")).toHaveLength(0);
    await postMessage(owner, orgId, dead.conv, "retry explicitly");
    await waitForTerminal(db, dead.conv, 2, 15_000);
    expect((await runsOf(dead.conv)).map((r) => r.status)).toEqual(["failed", "completed"]);
  });

  it("does not fail a live admin retry when another historical dead row remains", async () => {
    await runQueue.pause();
    const dead = await runningOrphan();
    await db.updateTable("runs").set({ status: "queued" }).where("id", "=", dead.runId).execute();
    const jobId = runJobId(dead.conv, dead.seq);
    const rows = await db
      .insertInto("outbox")
      .values(
        [1, 2].map(() => ({
          queue: RUN_QUEUE_NAME,
          job_name: "run",
          job_id: jobId,
          data: JSON.stringify({ runId: dead.runId, conversationId: dead.conv }),
          org_id: orgId,
          attempts: 20,
          dead_at: sql<Date>`now()`,
        })),
      )
      .returning("id")
      .execute();
    const service = k.app.get(RunOrphanCheck) as unknown as {
      failIn(candidate: unknown, deliveryFailed?: boolean): Promise<number | null>;
    };
    const fail = service.failIn.bind(service);
    const spy = vi
      .spyOn(service, "failIn")
      .mockImplementationOnce(async (candidate, deliveryFailed) => {
        await k.app.get(OutboxDeadService).retry(rows[1]?.id as string, { accountId: adminId });
        await drainOutbox(k.app, { jobId });
        expect(await runQueue.getJob(jobId)).toBeDefined();
        return fail(candidate, deliveryFailed);
      });
    try {
      await check();
      expect(spy).toHaveBeenCalledOnce();
      expect(await runStatus(db, dead.runId)).toBe("queued");
      expect((await eventsOf(db, dead.conv)).some((e) => e.type === "run_failed")).toBe(false);
    } finally {
      spy.mockRestore();
      await runQueue.resume();
    }
    await waitForTerminal(db, dead.conv, 1, 15_000);
    expect(await runStatus(db, dead.runId)).toBe("completed");
  });

  it("GET events and opening SSE never change run state", async () => {
    const { conv, runId } = await runningOrphan();
    const jar = cookieJar();
    const r = asUser(k.http, jar);
    const login = await r({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { login: "owner", password: PW },
    });
    expect(login.statusCode).toBe(200);
    for (const url of [
      `/api/v1/orgs/${orgId}/conversations/${conv}/events`,
      `/api/v1/orgs/${orgId}/conversations/${conv}/events?before=end`,
    ]) {
      const res = await r({ method: "GET", url });
      expect(res.statusCode, res.body).toBe(200);
    }
    const ac = new AbortController();
    const res = await fetch(
      `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/conversations/${conv}/stream`,
      { headers: { cookie: jar.header() as string }, signal: ac.signal },
    );
    expect(res.status).toBe(200);
    // the stream's catch-up has been read: anything the open did would have happened by now
    const reader = res.body?.getReader();
    await reader?.read();
    ac.abort();
    expect(await runsOf(conv)).toEqual([expect.objectContaining({ id: runId, status: "running" })]);
    expect(ofType(await eventsOf(db, conv), "run_failed")).toEqual([]);
  });

  it("a finished run has no pending waits", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "SCENARIO ask");
    const approval = await waitFor(
      () =>
        db
          .selectFrom("approvals")
          .select(["id", "run_id"])
          .where("conversation_id", "=", conv)
          .where("status", "=", "pending")
          .executeTakeFirst(),
      20_000,
      "the run's approval",
    );
    await waitFor(
      async () => (await runStatus(db, approval.run_id)) === "waiting",
      20_000,
      "run waiting",
    );
    await waitForRunJobDone(db, runQueue, approval.run_id);
    // the run fails before it suspends (it is still `running`): its terminal transaction cancels
    // the approval it asked for
    await db
      .updateTable("runs")
      .set({ status: "running", waiting_since: null, wait_expires_at: null })
      .where("id", "=", approval.run_id)
      .execute();
    await withOrgScope(orgId, () =>
      k.app.get(RunFinish).finish({
        conversationId: conv,
        runId: approval.run_id,
        status: "failed",
        consumed: null,
        event: { type: "run_failed", payload: { error: { code: "test", message: "failed" } } },
      }),
    );
    expect(
      await db
        .selectFrom("approvals")
        .select("status")
        .where("run_id", "=", approval.run_id)
        .execute(),
    ).toEqual([{ status: "cancelled" }]);
    const decided = ofType(await eventsOf(db, conv), "approval_decided");
    expect(decided.map((e) => e.payload)).toEqual([
      expect.objectContaining({
        approvalId: approval.id,
        decision: "cancelled",
        byAccountId: null,
      }),
    ]);
    // the cancel comes before the run's terminal event
    const evs = await eventsOf(db, conv);
    const at = (type: string) => evs.findIndex((e) => e.type === type);
    expect(at("approval_decided")).toBeLessThan(at("run_failed"));
  });
});
