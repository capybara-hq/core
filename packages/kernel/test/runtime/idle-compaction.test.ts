import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Job } from "bullmq";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { ModelPurposesService } from "../../src/models/purposes.js";
import { CompactionService } from "../../src/runtime/compaction.service.js";
import { CompactionSettingsService } from "../../src/runtime/compaction-settings.service.js";
import { IdleCompactionJob } from "../../src/runtime/idle-compaction.js";
import {
  IDLE_COMPACTION_JOB,
  type IdleCompactionJobData,
  type IdleCompactionJobInput,
} from "../../src/runtime/idle-compaction-jobs.js";
import { IdleReturn } from "../../src/runtime/idle-return.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { type OrgQuota, RUN_QUOTA } from "../../src/runtime/quota.js";
import { modelSchedulingForRun } from "../../src/runtime/run-execution.js";
import { ACTIVE_RUN_STATUSES, RUN_JOB, RunJobs } from "../../src/runtime/run-jobs.js";
import { RunsProcessor } from "../../src/runtime/run-processors.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { RunWorker } from "../../src/runtime/run-worker.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  createAgent,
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
} from "../helpers/runs.js";

/**
 * The idle compaction job (idle compaction spec §4.3, §5.1): one delivery of `idle-compact-<runId>`
 * re-reads the conversation, decides through `idleFireDecision` and starts an idle compact run
 * through `RunQueue.startIdleCompaction`. Each case arms a job the way Task 9 does (the maintenance
 * queue's adds fail, so the owed row stays in the outbox), reads the row's data, then fires it:
 * through the outbox and the maintenance processor (the happy path) or `IdleCompactionJob.fire`
 * directly (every refusal, which writes no event).
 *
 * model-fake declares `[300, 3600]` and passes the in-context gate; the org turns the long cache
 * tier on (1 h) and the size floor down to the settings' lowest (50,000 tokens, decision D6), and
 * keeps one recent turn so the seeded long turn is what the compaction plan summarizes.
 */

const HOOKS_PROBE = fileURLToPath(
  new URL("../fixtures/plugins/hooks-probe/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let owner: Req;
let ownerId: string;

/** While true, the maintenance queue's adds fail (the armed rows stay owed). */
let holdMaintenance = true;
/** Org names are unique per account: one per setup. */
let orgCount = 0;

/** About 220k characters: with the reply, the last call is over 50,000 tokens. */
const LONG_TEXT = "lorem ipsum dolor sit amet ".repeat(8_200);

const IDLE_SETTINGS = {
  idleMinTokensFloor: 50_000,
  idleMinWindowRatio: 0.1,
  keepRecentTurns: 1,
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, HOOKS_PROBE],
        extensionConfig: {
          "model-fake": {
            models: [
              { id: "fake-1", contextWindow: 400_000 },
              { id: "fake-nc", contextWindow: 400_000, noCache: true },
              // another conversation model (a different window), and the compaction model
              { id: "fake-2", contextWindow: 300_000, noCache: true },
              { id: "fake-c", contextWindow: 200_000, noCache: true },
            ],
          },
        },
      },
    ),
    {
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (q: string) => holdMaintenance && q === MAINTENANCE_QUEUE_NAME,
        },
      ],
    },
  );
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

beforeEach(async () => {
  holdMaintenance = true;
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.outbox, capybara.deployment_settings, capybara.model_purpose_mappings",
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
});

async function patchOrg(orgId: string, payload: Record<string, unknown>): Promise<void> {
  const res = await owner({ method: "PATCH", url: `/api/v1/orgs/${orgId}/settings`, payload });
  expect(res.statusCode, res.body).toBe(200);
}

/** The hooks-probe extension on in the org, with its per-org behaviour. */
async function probeHooks(orgId: string, cfg: Record<string, unknown> = {}): Promise<void> {
  const enabled = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
    payload: { enabled: true },
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  const configured = await owner({
    method: "POST",
    url: "/plugins/hooks-probe/config",
    payload: { orgId, ...cfg },
  });
  expect(configured.statusCode, configured.body).toBe(200);
}

/** The last `model.request` payload of `purpose` in the org (hooks-probe), or undefined. */
async function lastModelRequest(orgId: string, purpose: string): Promise<unknown> {
  const res = await owner({
    method: "GET",
    url: `/plugins/hooks-probe/counts?orgId=${orgId}&purpose=${purpose}`,
  });
  return (res.json() as { last: Record<string, unknown> }).last["model.request"];
}

/** A cache-mode job's data (the org maps no compaction model here). */
type CacheJobData = Extract<IdleCompactionJobData, { mode: "cache" }>;

interface Armed {
  orgId: string;
  agentId: string;
  conv: string;
  data: CacheJobData;
}

/** Posts a turn and waits for the run triggered by that message. */
async function turn(orgId: string, conv: string, text: string): Promise<void> {
  const seq = await postMessage(owner, orgId, conv, text);
  const run = await waitFor(
    () =>
      db
        .selectFrom("runs")
        .select("status")
        .where("conversation_id", "=", conv)
        .where("trigger_seq", "=", String(seq))
        .where("compact", "=", false)
        .where("status", "not in", ACTIVE_RUN_STATUSES)
        .executeTakeFirst(),
    30_000,
    `the run for message ${seq} to settle`,
  );
  expect(run.status).toBe("completed");
}

/** The data of the newest owed idle compaction row of the conversation. */
async function armedData(conv: string): Promise<CacheJobData> {
  const rows = await db
    .selectFrom("outbox")
    .select("data")
    .where("job_name", "=", IDLE_COMPACTION_JOB)
    .orderBy("id", "desc")
    .execute();
  const data = rows
    .map((r) => r.data as unknown as CacheJobData)
    .find((d) => d.conversationId === conv);
  if (!data) throw new Error("no idle compaction job owed");
  return data;
}

/**
 * Waits until the arming turn's side calls wrote their run-less `usage` events: the completed run
 * enqueues its title and prompt suggestion jobs after the commit, so both land after `run_finished`
 * and a case counting the conversation's events must not race them.
 */
async function sideCallsSettled(conv: string): Promise<void> {
  await waitFor(
    async () => {
      const purposes = (await eventsOf(db, conv))
        .filter((e) => e.type === "usage")
        .map((e) => (e.payload as { purpose?: string }).purpose);
      return purposes.includes("title") && purposes.includes("suggestion") ? true : null;
    },
    30_000,
    "the arming turn's title and suggestion usage",
  );
}

/** A cache-mode conversation with a long prefix, ready for its first live turn. */
async function seedCacheConversation(
  hooks?: Record<string, unknown>,
): Promise<Omit<Armed, "data">> {
  const orgId = await createOrgWithProviders(k, owner, `Acme ${++orgCount}`);
  await patchOrg(orgId, { promptCache: { longTtl: true }, compaction: IDLE_SETTINGS });
  if (hooks) await probeHooks(orgId, hooks);
  const agentId = await createAgent(owner, orgId, { provider: "model-fake", model: "fake-1" });
  const conv = await createConv(owner, orgId, agentId);
  const [e] = await withOrgScope(orgId, () =>
    k.app.get(EventLog).append(conv, [
      {
        type: "user_message",
        payload: { content: [{ type: "text", text: LONG_TEXT }], authorAccountId: ownerId },
      },
    ]),
  );
  await db
    .updateTable("conversations")
    .set({ consumed_seq: String(e?.seq) })
    .where("id", "=", conv)
    .execute();
  return { orgId, agentId, conv };
}

/** Runs a live turn whose finish owes an idle compaction job, then reads that job. */
async function arm(hooks?: Record<string, unknown>): Promise<Armed> {
  const { orgId, agentId, conv } = await seedCacheConversation(hooks);
  await turn(orgId, conv, "echo:ok");
  await sideCallsSettled(conv);
  return { orgId, agentId, conv, data: await armedData(conv) };
}

/** Records a settled summary over the long prefix and leaves the latest turn intact. */
async function summarizeBeforeLatestTurn(orgId: string, conv: string): Promise<number> {
  const latest = (await eventsOf(db, conv)).findLast((e) => e.type === "user_message");
  if (!latest) throw new Error("missing latest user turn");
  const [summary] = await withOrgScope(orgId, () =>
    k.app.get(EventLog).append(conv, [
      {
        type: "compaction_summary",
        payload: {
          coversUpToSeq: latest.seq - 1,
          text: "The earlier turn was summarized.",
          savedTokens: 900,
          step: 0,
          method: "transcript",
        },
      },
    ]),
  );
  if (!summary) throw new Error("missing compaction summary");
  return summary.seq;
}

const fire = (data: IdleCompactionJobInput, now?: number) =>
  withOrgScope(data.orgId, () => k.app.get(IdleCompactionJob).fire(data, now));

/** A logger that drops every line. */
const QUIET = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/**
 * Fires `data` directly through a job built from the app's providers with a recording logger (the
 * kernel logger is transient: the app's job holds its own); returns the outcome and the job's one
 * `info` line.
 */
async function fireLogged(
  data: IdleCompactionJobInput,
  now?: number,
  compactions: Pick<CompactionService, "probeIdle"> = k.app.get(CompactionService),
): Promise<{ outcome: string; line: Record<string, unknown> | undefined }> {
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  const job = new IdleCompactionJob(
    k.app.get(KernelDb),
    k.app.get(CompactionSettingsService),
    k.app.get(AccountsService),
    k.app.get(ProviderRegistry),
    k.app.get(ModelPurposesService),
    compactions,
    k.app.get(RunQueue),
    { ...QUIET, info: (msg, fields) => lines.push([msg, fields]) },
  );
  const outcome = await withOrgScope(data.orgId, () => job.fire(data, now));
  return { outcome, line: lines.find(([msg]) => msg === "idle compaction job")?.[1] };
}

const idleRuns = (conv: string) =>
  db
    .selectFrom("runs")
    .select(["id", "status"])
    .where("conversation_id", "=", conv)
    .where("compact_origin", "=", "idle")
    .execute();

async function deliverIdleJob(): Promise<void> {
  // Keep delivery blocked until the update commits. Otherwise the relay can claim the row
  // with its original delay and delete it before the test makes it due.
  const due = await db
    .updateTable("outbox")
    .set({ run_at: sql<Date>`now()`, next_attempt_at: sql<Date>`now()` })
    .where("job_name", "=", IDLE_COMPACTION_JOB)
    .executeTakeFirstOrThrow();
  expect(due.numUpdatedRows).toBe(1n);
  holdMaintenance = false;
  await drainOutbox(k.app, { jobName: IDLE_COMPACTION_JOB });
}

/** Waits until the conversation's idle compact run completed; returns its id. */
async function idleRunCompleted(conv: string): Promise<string> {
  const runs = await waitFor(
    async () => {
      const rows = await idleRuns(conv);
      return rows.length > 0 && rows.every((r) => r.status === "completed") ? rows : null;
    },
    30_000,
    "the idle compact run completed",
  );
  expect(runs).toHaveLength(1);
  return runs[0]?.id as string;
}

const ofRun = (events: ConversationEvent[], runId: string) =>
  events.filter((e) => e.runId === runId);

describe("the idle compaction job", () => {
  it("admits system compaction with the owner's member quota occupied", async () => {
    const { orgId, conv, data } = await arm();
    await patchOrg(orgId, { memberRunConcurrency: 1 });
    const quota = k.app.get<OrgQuota>(RUN_QUOTA);
    const member = { accountId: ownerId, limit: 1 };
    expect(await quota.tryEnter(orgId, "busy/lease", 2, 60_000, member)).toBe(true);
    const enter = vi.spyOn(quota, "enter");
    const compaction = k.app.get(CompactionService);
    const force = compaction.force.bind(compaction);
    const observed: unknown[] = [];
    const probe = vi.spyOn(compaction, "force").mockImplementation(async (...args) => {
      const context = modelSchedulingForRun();
      observed.push({
        runId: context?.claim.runId,
        live: context?.live(),
        admission: context?.admission,
      });
      return force(...args);
    });
    try {
      expect(await fire(data)).toBe("started");
      const [attempt] = await waitFor(async () =>
        enter.mock.calls.length ? enter.mock.calls : null,
      );
      expect(attempt?.[4]).toBeUndefined();
      const runId = await idleRunCompleted(conv);
      expect(observed).toEqual([{ runId, live: true, admission: undefined }]);
    } finally {
      probe.mockRestore();
      enter.mockRestore();
      await quota.leave(orgId, "busy/lease", member);
    }
  });

  it("discards a queued run paired with a different conversation before quota admission", async () => {
    const { orgId, conv, agentId } = await seedCacheConversation();
    const other = await createConv(owner, orgId, agentId);
    const runId = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conv,
        trigger_account_id: ownerId,
        agent_version: 1,
        status: "queued",
        trigger_seq: 1,
      })
      .execute();
    const enter = vi.spyOn(k.app.get<OrgQuota>(RUN_QUOTA), "enter");
    try {
      const job = new Job(k.app.get(RunJobs).queue(), RUN_JOB, { conversationId: other, runId });
      await k.app.get(RunWorker).process(job, undefined);
      expect(enter).not.toHaveBeenCalled();
    } finally {
      enter.mockRestore();
    }
  });

  it("fails a compact run with no origin before logging its start or building a summary", async () => {
    const { orgId, conv } = await seedCacheConversation();
    const worker = k.app.get(RunsProcessor).worker;
    await worker.pause();
    let compactId: string;
    try {
      const result = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/compact`,
        payload: {},
      });
      expect(result.statusCode, result.body).toBe(202);
      compactId = result.json<{ runId: string }>().runId;
      const compact = await db
        .selectFrom("runs")
        .select(["compact", "compact_origin", "status"])
        .where("id", "=", compactId)
        .executeTakeFirstOrThrow();
      expect(compact).toEqual({ compact: true, compact_origin: "manual", status: "queued" });
      await db
        .updateTable("runs")
        .set({ compact_origin: null })
        .where("id", "=", compactId)
        .execute();
    } finally {
      await worker.resume();
    }
    const settled = await waitFor(
      () =>
        db
          .selectFrom("runs")
          .select("status")
          .where("id", "=", compactId)
          .where("status", "not in", ACTIVE_RUN_STATUSES)
          .executeTakeFirst(),
      15_000,
      `manual compact run ${compactId} to settle`,
    );
    expect(settled.status).toBe("failed");
    const events = ofRun(await eventsOf(db, conv), compactId);
    expect(events).toEqual([
      expect.objectContaining({
        type: "run_failed",
        payload: expect.objectContaining({
          error: { code: "run.internal", message: expect.any(String) },
        }),
      }),
    ]);
  });

  it("fires through the outbox and the maintenance processor: an idle compact run summarizes in context from the cache, as the owner", async () => {
    const { orgId, conv, data } = await arm({});
    await deliverIdleJob();
    const idleRunId = await idleRunCompleted(conv);

    const events = ofRun(await eventsOf(db, conv), idleRunId);
    const started = events.find((e) => e.type === "run_started");
    expect(started?.payload).toMatchObject({
      trigger: "compact",
      compactOrigin: "idle",
      triggerAccountId: ownerId,
    });
    const summary = events.find((e) => e.type === "compaction_summary");
    expect(summary?.payload).toMatchObject({ method: "in_context" });
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.payload).toMatchObject({ purpose: "compaction" });
    expect(usage?.type === "usage" && usage.payload.cacheReadTokens).toBeGreaterThan(0);
    expect(await lastModelRequest(orgId, "compaction")).toMatchObject({
      purpose: "compaction",
      conversationId: conv,
    });

    // a second delivery of the same job finds the first one's run: obsolete, no second run
    expect(await fire(data)).toBe("obsolete");
    expect(await idleRuns(conv)).toHaveLength(1);
  });

  it("is obsolete after a message; a run-less side-call usage does not make it stale (S1)", async () => {
    const first = await arm();
    await withOrgScope(first.orgId, () =>
      k.app.get(EventLog).append(first.conv, [
        {
          type: "usage",
          payload: {
            step: 0,
            provider: "model-fake",
            model: "fake-1",
            inputTokens: 10,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            purpose: "title",
          },
        },
      ]),
    );
    const { outcome, line } = await fireLogged(first.data);
    expect(outcome).toBe("started");
    const idleRunId = await idleRunCompleted(first.conv);
    // the job's one info line (spec §7)
    expect(line).toMatchObject({
      context: "IdleCompaction",
      outcome: "started",
      orgId: first.orgId,
      conversationId: first.conv,
      runId: first.data.runId,
      idleRunId,
      mode: "cache",
      ttl: 3600,
    });
    expect(line?.estimate).toBeGreaterThan(50_000);
    expect(typeof line?.lateMs).toBe("number");

    const second = await arm();
    await turn(second.orgId, second.conv, "echo:again");
    expect(await fire(second.data)).toBe("obsolete");
    expect(await idleRuns(second.conv)).toEqual([]);
  });

  it("reports the first failing check: a stale job that is also past its expiry is obsolete", async () => {
    const { orgId, conv, data } = await arm();
    await turn(orgId, conv, "echo:again");
    expect(await fire(data, data.expiresAt)).toBe("obsolete");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is busy with an active run", async () => {
    const { conv, data } = await arm();
    await db
      .insertInto("runs")
      .values({
        id: randomUUID(),
        conversation_id: conv,
        execution_id: null,
        trigger_account_id: ownerId,
        status: "waiting",
        agent_version: 1,
        trigger_seq: 0,
      })
      .execute();
    expect(await fire(data)).toBe("busy");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is busy with an unconsumed message below the armed seq (the arm raced the run's end)", async () => {
    const { conv, data } = await arm();
    await db
      .updateTable("conversations")
      .set({ consumed_seq: "0" })
      .where("id", "=", conv)
      .execute();
    expect(await fire(data)).toBe("busy");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is busy with a queue head", async () => {
    const { conv, data } = await arm();
    await db
      .insertInto("conversation_queue")
      .values({
        id: randomUUID(),
        conversation_id: conv,
        account_id: ownerId,
        position: "1",
        text: "later",
        content: JSON.stringify([]),
        client_message_id: randomUUID(),
      })
      .execute();
    expect(await fire(data)).toBe("busy");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is disabled after the org turns idle compaction off", async () => {
    const { orgId, conv, data } = await arm();
    await patchOrg(orgId, { compaction: { ...IDLE_SETTINGS, idleEnabled: false } });
    expect(await fire(data)).toBe("disabled");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is disabled when the owner turns idle compaction off in their preferences", async () => {
    const { conv, data } = await arm();
    const res = await owner({
      method: "PUT",
      url: "/api/v1/me/preferences",
      payload: { idleCompaction: "off" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await fire(data)).toBe("disabled");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is expired once it is 30 s before the cache expires", async () => {
    const { conv, data } = await arm();
    expect(await fire(data, data.expiresAt - 30_000)).toBe("expired");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is gone when the owner's account is disabled (the idle run runs as the owner)", async () => {
    const orgId = await createOrgWithProviders(k, owner, `Acme ${++orgCount}`);
    const agentId = await createAgent(owner, orgId, { provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    await patchOrg(orgId, { compaction: { ...IDLE_SETTINGS, idleEnabled: false } });
    const data: IdleCompactionJobData = {
      mode: "compaction_model",
      orgId,
      conversationId: conv,
      runId: randomUUID(),
      armedSeq: 0,
    };
    // A live owner passes the liveness check and reaches the settings check.
    expect(await fire(data)).toBe("disabled");
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", ownerId)
      .execute();
    expect(await fire(data)).toBe("gone");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is gone when the run's start under the lock refuses a conversation deleted after the checks", async () => {
    const { conv, data } = await arm();
    const queue = k.app.get(RunQueue);
    const job = new IdleCompactionJob(
      k.app.get(KernelDb),
      k.app.get(CompactionSettingsService),
      k.app.get(AccountsService),
      k.app.get(ProviderRegistry),
      k.app.get(ModelPurposesService),
      k.app.get(CompactionService),
      {
        // the conversation is deleted between the job's checks and the run's start
        startIdleCompaction: async (conversationId, armedSeq, mode) => {
          await db
            .updateTable("conversations")
            .set({ deleted_at: new Date() })
            .where("id", "=", conversationId)
            .execute();
          return queue.startIdleCompaction(conversationId, armedSeq, mode);
        },
      },
      QUIET,
    );
    expect(await withOrgScope(data.orgId, () => job.fire(data))).toBe("gone");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is no_model after the agent's version changes the model (no event in the conversation)", async () => {
    const { agentId, conv, data } = await arm();
    await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
      SELECT agent_id, version + 1,
        jsonb_set(definition, '{model}', '{"provider":"model-fake","model":"fake-nc"}'::jsonb),
        created_by
      FROM capybara.agent_versions WHERE agent_id = ${agentId}
      ORDER BY version DESC LIMIT 1`.execute(raw);
    await sql`UPDATE capybara.agents SET current_version = current_version + 1
      WHERE id = ${agentId}`.execute(raw);
    expect(await fire(data)).toBe("no_model");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is no_model after the org disables the armed call's model", async () => {
    const { orgId, conv, data } = await arm();
    const res = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"], enable: [] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await fire(data)).toBe("no_model");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is small when a summary already covers all but the latest turn", async () => {
    const { orgId, conv, data } = await arm();
    const armedSeq = await summarizeBeforeLatestTurn(orgId, conv);
    const { outcome, line } = await fireLogged({ ...data, armedSeq });
    expect(outcome).toBe("small");
    // the dry run answered (an unavailable model or storage would leave no estimate)
    expect(line?.estimate).toEqual(expect.any(Number));
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("is no_prefix when the armed call's request recorded a fit plan", async () => {
    const { orgId, conv } = await seedCacheConversation();
    // Seed a queued turn and drive it directly to record a real model request. This case tests
    // the idle decision on that recording and does not depend on delivering the arming turn.
    const [message] = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "user_message",
          payload: { content: [{ type: "text", text: "echo:ok" }], authorAccountId: ownerId },
        },
      ]),
    );
    if (!message) throw new Error("missing the arming turn's message");
    const runId = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conv,
        trigger_account_id: ownerId,
        agent_version: 1,
        status: "queued",
        trigger_seq: message.seq,
      })
      .execute();
    const job = new Job(k.app.get(RunJobs).queue(), RUN_JOB, { conversationId: conv, runId });
    await k.app.get(RunWorker).process(job, undefined);
    const data = await armedData(conv);
    expect(data.runId).toBe(runId);
    await sql`UPDATE capybara.conversation_events
      SET payload = jsonb_set(payload, '{request,fit}',
        '{"droppedMessageIndexes":[1],"truncated":[]}'::jsonb)
      WHERE conversation_id = ${conv} AND seq = ${data.cacheCallSeq}`.execute(raw);
    expect(await fire(data)).toBe("no_prefix");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("a policy hook denying the summary call fails the compaction, completes the run, and the next armed job is in backoff", async () => {
    const { orgId, conv, data } = await arm({ denyModelPurposes: ["compaction"] });
    expect(await fire(data)).toBe("started");
    const idleRunId = await idleRunCompleted(conv);
    const events = ofRun(await eventsOf(db, conv), idleRunId);
    expect(events.map((e) => e.type)).toContain("compaction_failed");
    expect(events.some((e) => e.type === "compaction_summary")).toBe(false);

    // The terminal row is visible while the worker still holds the conversation lock.
    // Wait for the job to release it before posting the independent next turn.
    await waitForRunJobDone(db, k.app.get(RunJobs).queue(), idleRunId);
    await turn(orgId, conv, "echo:again");
    const next = await armedData(conv);
    expect(next.runId).not.toBe(data.runId);
    expect(await fire(next)).toBe("backoff");
    expect(await idleRuns(conv)).toHaveLength(1);
  });
});

const FAKE_C = { provider: "model-fake", model: "fake-c" };

/** Maps the org's `compaction` purpose to `model` (null clears the org's mapping). */
async function mapCompaction(orgId: string, model: typeof FAKE_C | null): Promise<void> {
  const res = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/model-purposes/compaction`,
    payload: { target: model === null ? null : { model, params: {} } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** Disables `models` of model-fake in the org. */
async function disableModels(orgId: string, models: string[]): Promise<void> {
  const res = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/models/model-fake/disabled`,
    payload: { disable: models, enable: [] },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** The conversation's event count: a refused job writes nothing. */
const eventCount = async (conv: string) => (await eventsOf(db, conv)).length;

const idleModeOf = async (runId: string) =>
  (
    await db
      .selectFrom("runs")
      .select("idle_mode")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow()
  ).idle_mode;

/**
 * Compaction-model mode (compaction model spec §6.3): the org maps its `compaction` purpose to
 * fake-c (200k window, eligible) before the arming turn, so the run's finish owes a
 * `compaction_model` job (no expiry); the fire job requires C at fire time and the run summarizes
 * the transcript on it, never on the conversation model.
 */
describe("the idle compaction job on the compaction model", () => {
  async function armC(
    hooks?: Record<string, unknown>,
  ): Promise<Omit<Armed, "data"> & { data: IdleCompactionJobData }> {
    const orgId = await createOrgWithProviders(k, owner, `Acme ${++orgCount}`);
    // longTtl off: cache mode alone would arm nothing
    await patchOrg(orgId, { promptCache: { longTtl: false }, compaction: IDLE_SETTINGS });
    await mapCompaction(orgId, FAKE_C);
    if (hooks) await probeHooks(orgId, hooks);
    const agentId = await createAgent(owner, orgId, { provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    const [e] = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "user_message",
          payload: { content: [{ type: "text", text: LONG_TEXT }], authorAccountId: ownerId },
        },
      ]),
    );
    await db
      .updateTable("conversations")
      .set({ consumed_seq: String(e?.seq) })
      .where("id", "=", conv)
      .execute();
    await turn(orgId, conv, "echo:ok");
    await sideCallsSettled(conv);
    const data = (await armedData(conv)) as unknown as IdleCompactionJobData;
    expect(data.mode).toBe("compaction_model");
    expect(data).not.toHaveProperty("expiresAt");
    return { orgId, agentId, conv, data };
  }

  it("fires through the outbox and the maintenance processor: the idle run summarizes the transcript on the compaction model, as the owner", async () => {
    const { orgId, conv } = await armC({});
    await deliverIdleJob();
    const idleRunId = await idleRunCompleted(conv);
    expect(await idleModeOf(idleRunId)).toBe("compaction_model");

    const events = ofRun(await eventsOf(db, conv), idleRunId);
    expect(events.find((e) => e.type === "run_started")?.payload).toMatchObject({
      trigger: "compact",
      compactOrigin: "idle",
      triggerAccountId: ownerId,
    });
    expect(events.find((e) => e.type === "compaction_summary")?.payload).toMatchObject({
      method: "transcript",
      model: FAKE_C,
    });
    const usage = events.filter((e) => e.type === "usage");
    expect(usage.length).toBeGreaterThan(0);
    for (const u of usage) {
      expect(u.payload).toMatchObject({ purpose: "compaction", ...FAKE_C });
    }
    expect(await lastModelRequest(orgId, "compaction")).toMatchObject({
      purpose: "compaction",
      conversationId: conv,
      ...FAKE_C,
    });
  });

  it("still starts six hours late (no expiry in compaction-model mode); the log line carries the mode", async () => {
    const { conv, data } = await armC();
    const { outcome, line } = await fireLogged(data, Date.now() + 6 * 3_600_000);
    expect(outcome).toBe("started");
    const idleRunId = await idleRunCompleted(conv);
    expect(line).toMatchObject({
      context: "IdleCompaction",
      outcome: "started",
      mode: "compaction_model",
      idleRunId,
    });
    expect(line?.estimate).toBeGreaterThan(50_000);
    // the cache lifetime fields belong to cache mode only
    expect(line).not.toHaveProperty("ttl");
    expect(line).not.toHaveProperty("lateMs");
  });

  it("is no_model when the purpose was cleared after arming: no run, no call to the conversation model", async () => {
    const { orgId, conv, data } = await armC({});
    await mapCompaction(orgId, null);
    const before = await eventCount(conv);
    expect(await fire(data)).toBe("no_model");
    expect(await idleRuns(conv)).toEqual([]);
    expect(await eventCount(conv)).toBe(before);
    expect(await lastModelRequest(orgId, "compaction")).toBeUndefined();
  });

  it("is no_model when the compaction model is disabled in the org", async () => {
    const { orgId, conv, data } = await armC();
    await disableModels(orgId, ["fake-c"]);
    expect(await fire(data)).toBe("no_model");
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("still starts after the agent's model changed since arming, sized against the new model (C6)", async () => {
    const { agentId, conv, data } = await armC();
    await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
      SELECT agent_id, version + 1,
        jsonb_set(definition, '{model}', '{"provider":"model-fake","model":"fake-2"}'::jsonb),
        created_by
      FROM capybara.agent_versions WHERE agent_id = ${agentId}
      ORDER BY version DESC LIMIT 1`.execute(raw);
    await sql`UPDATE capybara.agents SET current_version = current_version + 1
      WHERE id = ${agentId}`.execute(raw);
    const service = k.app.get(CompactionService);
    const probes: Array<{ model: unknown; mode: string; window: number | undefined }> = [];
    const { outcome } = await fireLogged(data, undefined, {
      probeIdle: async (input, mode) => {
        const p = await service.probeIdle(input, mode);
        probes.push({ model: input.agent.model, mode, window: p?.window });
        return p;
      },
    });
    expect(outcome).toBe("started");
    expect(probes).toEqual([
      {
        model: { provider: "model-fake", model: "fake-2" },
        mode: "compaction_model",
        window: 300_000,
      },
    ]);
    const idleRunId = await idleRunCompleted(conv);
    const summary = ofRun(await eventsOf(db, conv), idleRunId).find(
      (e) => e.type === "compaction_summary",
    );
    expect(summary?.payload).toMatchObject({ method: "transcript", model: FAKE_C });
  });

  it("a cache-mode job after a compaction model was mapped is no_prefix and writes nothing (C3)", async () => {
    const { orgId, conv, data } = await arm();
    expect(data.mode).toBe("cache");
    await mapCompaction(orgId, FAKE_C);
    const before = await eventCount(conv);
    expect(await fire(data)).toBe("no_prefix");
    expect(await idleRuns(conv)).toEqual([]);
    expect(await eventCount(conv)).toBe(before);
  });

  it("is obsolete after a message, busy with an active run, disabled when idle compaction is off", async () => {
    const stale = await armC();
    await turn(stale.orgId, stale.conv, "echo:again");
    expect(await fire(stale.data)).toBe("obsolete");
    expect(await idleRuns(stale.conv)).toEqual([]);

    const busy = await armC();
    await db
      .insertInto("runs")
      .values({
        id: randomUUID(),
        conversation_id: busy.conv,
        execution_id: null,
        trigger_account_id: ownerId,
        status: "waiting",
        agent_version: 1,
        trigger_seq: 0,
      })
      .execute();
    expect(await fire(busy.data)).toBe("busy");
    expect(await idleRuns(busy.conv)).toEqual([]);

    const off = await armC();
    await patchOrg(off.orgId, { compaction: { ...IDLE_SETTINGS, idleEnabled: false } });
    expect(await fire(off.data)).toBe("disabled");
    expect(await idleRuns(off.conv)).toEqual([]);
  });

  it("is small when a summary already covers all but the latest turn", async () => {
    const { orgId, conv, data } = await armC();
    const armedSeq = await summarizeBeforeLatestTurn(orgId, conv);
    const { outcome, line } = await fireLogged({ ...data, armedSeq });
    expect(outcome).toBe("small");
    expect(line?.estimate).toEqual(expect.any(Number));
    expect(await idleRuns(conv)).toEqual([]);
  });

  it("a denied summary call fails the run's compaction; the next armed job is in backoff", async () => {
    const { orgId, conv, data } = await armC({ denyModelPurposes: ["compaction"] });
    expect(await fire(data)).toBe("started");
    const idleRunId = await idleRunCompleted(conv);
    const events = ofRun(await eventsOf(db, conv), idleRunId);
    expect(events.map((e) => e.type)).toContain("compaction_failed");
    expect(events.some((e) => e.type === "compaction_summary")).toBe(false);

    await turn(orgId, conv, "echo:again");
    const next = (await armedData(conv)) as unknown as IdleCompactionJobData;
    expect(next.runId).not.toBe(data.runId);
    expect(next.mode).toBe("compaction_model");
    expect(await fire(next)).toBe("backoff");
    expect(await idleRuns(conv)).toHaveLength(1);
  });

  it("a job row without a mode (owed by the previous release) is a cache-mode job (C5)", async () => {
    const { conv, data } = await arm();
    const { mode: _mode, ...legacy } = data;
    const { outcome, line } = await fireLogged(legacy);
    expect(outcome).toBe("started");
    expect(line).toMatchObject({ mode: "cache", ttl: 3600 });
    const idleRunId = await idleRunCompleted(conv);
    expect(await idleModeOf(idleRunId)).toBe("cache");
    const summary = ofRun(await eventsOf(db, conv), idleRunId).find(
      (e) => e.type === "compaction_summary",
    );
    expect(summary?.payload).toMatchObject({ method: "in_context" });
  });
});

const MIN = 60_000;

/**
 * The `idle_return` log's reader SQL (idle compaction spec S11) against real rows: each case arms
 * its own org and conversation (a finished model-fake run with a long context), then reads the log
 * through an `IdleReturn` built with a recording logger (the kernel logger is transient).
 */
describe("idle_return log", () => {
  /** The finish time of the armed conversation's one run. */
  async function finishedAt(runId: string): Promise<number> {
    const run = await db
      .selectFrom("runs")
      .select("finished_at")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    return (run.finished_at as Date).getTime();
  }

  async function record(
    a: Armed,
    now: number,
  ): Promise<Array<[string, Record<string, unknown> | undefined]>> {
    const lines: Array<[string, Record<string, unknown> | undefined]> = [];
    const service = new IdleReturn(
      k.app.get(KernelDb),
      k.app.get(CompactionSettingsService),
      k.app.get(ProviderRegistry),
      { info: (msg, fields) => lines.push([msg, fields]), debug: () => {} },
    );
    await withOrgScope(a.orgId, () =>
      service.record({ id: a.conv, org_id: a.orgId }, randomUUID(), now),
    );
    return lines.filter(([msg]) => msg === "idle_return");
  }

  it("logs the return with the previous run's context, even behind many side-call usages", async () => {
    const a = await arm();
    // more side-call usages than the reader once scanned, all after the step usage
    await withOrgScope(a.orgId, () =>
      k.app.get(EventLog).append(
        a.conv,
        Array.from({ length: 10 }, () => ({
          type: "usage" as const,
          runId: a.data.runId,
          payload: {
            step: 0,
            provider: "model-fake",
            model: "fake-1",
            inputTokens: 5,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            purpose: "title",
          },
        })),
      ),
    );
    const lines = await record(a, (await finishedAt(a.data.runId)) + 31 * MIN);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({
      context: "IdleCompaction",
      orgId: a.orgId,
      conversationId: a.conv,
      gapMs: 31 * MIN,
      threshold: 50_000,
      idleSummary: false,
    });
    expect(lines[0]?.[1]?.contextTokens).toBeGreaterThan(50_000);
    expect(lines[0]?.[1]).toHaveProperty("ttl");
  });

  it("reports an idle compact run's summary written after the previous run", async () => {
    const a = await arm();
    const idleRun = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: idleRun,
        conversation_id: a.conv,
        execution_id: null,
        trigger_account_id: ownerId,
        status: "completed",
        agent_version: 1,
        trigger_seq: 0,
        compact: true,
        compact_origin: "idle",
      })
      .execute();
    await withOrgScope(a.orgId, () =>
      k.app.get(EventLog).append(a.conv, [
        {
          type: "compaction_summary",
          runId: idleRun,
          payload: { coversUpToSeq: 1, text: "summary", savedTokens: 900, step: 0 },
        },
      ]),
    );
    await sql`UPDATE capybara.runs SET finished_at = now() WHERE id = ${idleRun}`.execute(raw);
    const lines = await record(a, (await finishedAt(a.data.runId)) + 31 * MIN);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[1]).toMatchObject({ idleSummary: true });
  });

  it("logs nothing within the 30-minute gap", async () => {
    const a = await arm();
    expect(await record(a, (await finishedAt(a.data.runId)) + 29 * MIN)).toEqual([]);
  });
});
