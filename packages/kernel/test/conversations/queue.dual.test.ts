import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { directDefinition } from "../../src/agents/direct.js";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { newTaskId } from "../../src/background/launch.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import {
  PROMPT_SUGGESTION_QUEUE,
  PromptSuggestionQueue,
} from "../../src/conversations/prompt-suggestions.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { SUBAGENT_RUN_QUEUE_NAME } from "../../src/runtime/run-jobs.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { SubagentMessages } from "../../src/runtime/subagents/messages.js";
import { SubagentsService } from "../../src/runtime/subagents/subagents.service.js";
import { seedAcknowledgedTaskWithIntent } from "../helpers/background-reservation.js";
import { seedQueued } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  runsOf,
  session,
  sleep,
  startKernel,
  type TestKernel,
  waitFor,
  waitForEvent,
  waitForTerminal,
} from "../helpers/runs.js";
import { webCaller } from "../helpers/step-context.js";

/**
 * UI refresh B Task 9 on two replicas: the queue is PG state dispatched inside `ensureRun` under the
 * conversation row lock, so concurrent `ensureRun` calls on both replicas send every item exactly
 * once and in order, and "send now" racing the dispatcher posts the item once.
 */

let pgc: TestContainer;
let rd: TestContainer;
let rawA: ReturnType<typeof createDb>;
let rawB: ReturnType<typeof createDb>;
let dbA: KernelSchemaDb;
let a: TestKernel;
let b: TestKernel;
let ownerA: Req;
let ownerB: Req;
let orgId: string;
let agentId: string;
let ownerId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  rawA = createDb(pgc.url, 3);
  rawB = createDb(pgc.url, 3);
  dbA = kernelDb(rawA);
  const cfg = runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api", "worker"] });
  a = await startKernel(cfg);
  b = await startKernel(cfg);
  ownerId = (await accountsFor(dbA).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  ownerA = await session(a, "owner");
  ownerB = await session(b, "owner");
  orgId = await createOrgWithProviders(a, ownerA);
  agentId = await createAgent(ownerA, orgId);
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([rawA?.destroy(), rawB?.destroy()]);
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const base = (conv: string) => `/api/v1/orgs/${orgId}/conversations/${conv}/queue`;
const userTexts = async (conv: string) =>
  (await eventsOf(dbA, conv))
    .filter((e) => e.type === "user_message")
    .map((e) => {
      const c = (e as Extract<ConversationEvent, { type: "user_message" }>).payload.content[0];
      return c?.type === "text" ? c.text : "";
    });
const queueLen = async (conv: string) =>
  Number(
    (
      await dbA
        .selectFrom("conversation_queue")
        .select((eb) => eb.fn.countAll().as("n"))
        .where("conversation_id", "=", conv)
        .executeTakeFirstOrThrow()
    ).n,
  );

describe("queued messages on two replicas", () => {
  it("concurrent ensureRun on both replicas sends each item once, in order", async () => {
    const conv = await createConv(ownerA, orgId, agentId);
    await postMessage(ownerA, orgId, conv, "stall");
    await waitFor(async () => (await runsOf(dbA, conv)).some((r) => r.status === "running"));
    const texts = ["echo:q1", "echo:q2", "echo:q3", "echo:q4"];
    for (const [i, t] of texts.entries()) {
      const r = await seedQueued(i % 2 === 0 ? a.app : b.app, orgId, conv, ownerId, {
        text: t,
        clientMessageId: randomUUID(),
      });
      expect(r.statusCode, r.body).toBe(201);
    }
    await ownerB({ method: "POST", url: `/api/v1/orgs/${orgId}/conversations/${conv}/abort` });
    await waitForTerminal(dbA, conv, 1, 20_000);
    // resume through one replica while both replicas hammer ensureRun
    const resumed = ownerA({ method: "POST", url: `${base(conv)}/resume` });
    const kicks = Array.from({ length: 20 }, (_, i) =>
      withOrgScope(orgId, () => (i % 2 === 0 ? a : b).app.get(RunQueue).ensureRun(conv)).catch(
        () => null,
      ),
    );
    await Promise.all([resumed, ...kicks]);
    // later kicks while runs finish on either replica
    const stop = Date.now() + 15_000;
    while ((await userTexts(conv)).length < 5 && Date.now() < stop) {
      await withOrgScope(orgId, () =>
        Promise.all([a.app.get(RunQueue).ensureRun(conv), b.app.get(RunQueue).ensureRun(conv)]),
      );
      await sleep(20);
    }
    await waitForTerminal(dbA, conv, 5, 30_000);
    await sleep(300);
    expect(await userTexts(conv)).toEqual(["stall", ...texts]);
    expect(await runsOf(dbA, conv)).toHaveLength(5);
    expect(await queueLen(conv)).toBe(0);
  });

  it("send now racing the dispatcher posts the item once", async () => {
    for (let round = 0; round < 5; round++) {
      const conv = await createConv(ownerA, orgId, agentId);
      await postMessage(ownerA, orgId, conv, "stall");
      await waitFor(async () => (await runsOf(dbA, conv)).some((r) => r.status === "running"));
      const r = await seedQueued(a.app, orgId, conv, ownerId, {
        text: "echo:race",
        clientMessageId: randomUUID(),
      });
      const item = (r.json() as { item: { id: string } }).item;
      await ownerA({ method: "POST", url: `/api/v1/orgs/${orgId}/conversations/${conv}/abort` });
      await waitForTerminal(dbA, conv, 1, 20_000);
      // the queue is paused now; resume on A while B sends the same item now
      const [, sent] = await Promise.all([
        ownerA({ method: "POST", url: `${base(conv)}/resume` }),
        ownerB({ method: "POST", url: `${base(conv)}/${item.id}/send` }),
      ]);
      expect([202, 404]).toContain(sent.statusCode);
      await waitForTerminal(dbA, conv, 2, 20_000);
      await sleep(200);
      expect(await userTexts(conv)).toEqual(["stall", "echo:race"]);
      expect(await queueLen(conv)).toBe(0);
    }
  });
});

function enableDirectChat() {
  const spies = [a, b].map((replica) => {
    const config = replica.app.get(KernelConfigService);
    const enabled = { ...config.get(), directChat: true };
    return vi.spyOn(config, "get").mockReturnValue(enabled);
  });
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

async function openDirect(text: string) {
  const result = await ownerA({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/first-message`,
    payload: {
      direct: true,
      devicePolicy: "none",
      permission: { profile: "request-approval" },
      message: { text, clientMessageId: randomUUID() },
    },
  });
  expect(result.statusCode, result.body).toBe(201);
  return result.json().conversation.id as string;
}

it.each(["startup", "dispatch"])(
  "holds queued direct messages at %s until explicit resume",
  async (phase) => {
    const question = {
      question: "Which fruit?",
      header: "Fruit",
      multiSelect: false,
      options: ["Apple", "Pear"].map((label) => ({ label, description: label })),
    };
    const text = `tool:AskUserQuestion:${JSON.stringify({ questions: [question] })}`;
    const disable = enableDirectChat();
    const start = async () => {
      const id = await openDirect(text);
      const ask = await waitForEvent(dbA, id, (e) => e.type === "question_asked");
      if (ask.type !== "question_asked") throw new Error("Expected a pending question");
      await waitFor(async () => (await runsOf(dbA, id)).some((r) => r.status === "waiting"));
      const queued = await seedQueued(b.app, orgId, id, ownerId, {
        text: "echo:queued",
        clientMessageId: randomUUID(),
      });
      expect(queued.statusCode, queued.body).toBe(201);
      return { id, item: queued.json().item.id, questionId: ask.payload.questionId };
    };
    const { id, item, questionId } = await start().finally(disable);
    const queue = base(id);
    const ensure = () =>
      Promise.all(
        [a, b].map((replica) => withOrgScope(orgId, () => replica.app.get(RunQueue).ensureRun(id))),
      );
    if (phase === "startup") {
      await Promise.all(
        [a, b].map((replica) =>
          asPlatform("simulate concurrent worker startup", () =>
            replica.app.get(RunQueue).holdDirectQueues(),
          ),
        ),
      );
      expect((await ownerA({ method: "GET", url: queue })).json()).toMatchObject({
        paused: true,
        pauseReason: "direct_disabled",
      });
    }
    const response = await ownerB({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/questions/${questionId}/answer`,
      payload: { answer: { q0: "Apple" } },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect((await waitForTerminal(dbA, id))[0]?.type).toBe("run_finished");
    await ensure();
    await waitFor(
      async () =>
        (await ownerA({ method: "GET", url: queue })).json().pauseReason === "direct_disabled",
    );
    for (const result of [
      await ownerA({ method: "POST", url: `${queue}/resume` }),
      await ownerB({ method: "POST", url: `${queue}/${item}/send` }),
      await ownerB({ method: "PATCH", url: `${queue}/${item}`, payload: { text: "edit" } }),
      await ownerA({ method: "DELETE", url: `${queue}/${item}` }),
      await seedQueued(a.app, orgId, id, ownerId, { text: "more", clientMessageId: randomUUID() }),
    ]) {
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().error.code).toBe("conversation.direct_disabled");
    }
    const rollback = enableDirectChat();
    try {
      await ensure();
      expect(await userTexts(id)).toEqual([text]);
      expect(await queueLen(id)).toBe(1);
      expect((await ownerB({ method: "POST", url: `${queue}/resume` })).statusCode).toBe(202);
      await waitForTerminal(dbA, id, 2);
      expect(await userTexts(id)).toEqual([text, "echo:queued"]);
      expect(await queueLen(id)).toBe(0);
    } finally {
      rollback();
    }
  },
);

it("can stop a direct run on the other replica after rollback", async () => {
  const disable = enableDirectChat();
  const id = await openDirect("stall")
    .then(async (conv) => {
      await waitFor(async () => (await runsOf(dbA, conv)).some((r) => r.status === "running"));
      return conv;
    })
    .finally(disable);
  const stop = await ownerB({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${id}/abort`,
  });
  expect(stop.statusCode, stop.body).toBe(202);
  expect((await waitForTerminal(dbA, id))[0]?.type).toBe("run_aborted");
});

// Keep the child jobs in Redis. Move the first run across its last absorption
// boundary explicitly so neither worker can consume a follow-up early.
async function directTree() {
  await a.app.get<Queue>(getQueueToken(SUBAGENT_RUN_QUEUE_NAME)).pause();
  const disable = enableDirectChat();
  const root = await openDirect("echo:hello").finally(disable);
  await waitForTerminal(dbA, root);
  const agent = await dbA
    .selectFrom("agents")
    .select("id")
    .where("org_id", "=", orgId)
    .where("is_direct", "=", true)
    .executeTakeFirstOrThrow();
  const runId = randomUUID();
  await dbA
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: root,
      status: "running",
      agent_version: 1,
      trigger_account_id: ownerId,
      trigger_seq: 0,
    })
    .execute();
  const ctx = {
    orgId,
    conversationId: root,
    runId,
    step: 1,
    agentId: agent.id,
    agentVersion: 1,
    agent: directDefinition({ provider: "model-fake", model: "fake-1" }),
    accountId: ownerId,
    ...webCaller(ownerId),
    signal: new AbortController().signal,
  };
  const out = await withOrgScope(orgId, () =>
    a.app.get(SubagentsService).dispatch({
      ctx,
      callId: "dispatch",
      input: { description: "Helper", prompt: "do the task" },
    }),
  );
  if (out.kind !== "dispatched") throw new Error(out.content);
  const child = out.childConversationId;
  await dbA
    .updateTable("conversations")
    .set((eb) => ({ consumed_seq: eb.ref("last_seq") }))
    .where("id", "=", child)
    .execute();
  await dbA
    .updateTable("runs")
    .set({ status: "running" })
    .where("id", "=", out.childRunId)
    .execute();
  const finish = () =>
    dbA
      .updateTable("runs")
      .set({ status: "completed", finished_at: new Date() })
      .where("id", "=", out.childRunId)
      .execute();
  const send = () =>
    withOrgScope(orgId, () =>
      b.app.get(SubagentMessages).toChild(ctx, randomUUID(), child, "follow-up"),
    );
  const wake = (replica: TestKernel) =>
    withOrgScope(orgId, () => replica.app.get(RunQueue).ensureRun(child));
  return { root, runId, child, childRunId: out.childRunId, send, finish, wake };
}

it.each(["running", "waiting", "queued"] as const)(
  "wakes a child once while the disabled direct root is %s",
  async (status) => {
    const { root, runId, child, send, finish, wake } = await directTree();
    expect((await send()).isError).toBe(false);
    await finish();
    await dbA.updateTable("runs").set({ status }).where("id", "=", runId).execute();
    await dbA
      .updateTable("conversations")
      .set({ queue_paused: true, queue_pause_reason: "direct_disabled" })
      .where("id", "=", root)
      .execute();
    expect((await Promise.all([wake(a), wake(b)])).filter(Boolean)).toHaveLength(1);
    expect(await runsOf(dbA, child)).toHaveLength(2);
  },
);

it("allows an idle follow-up and a child task result while holding the direct queue", async () => {
  const { root, child, childRunId, send, finish, wake } = await directTree();
  await finish();
  const id = newTaskId();
  await seedAcknowledgedTaskWithIntent(rawA, {
    id,
    orgId,
    conversationId: child,
    sandboxConversationId: root,
    runId: childRunId,
    triggerAccountId: ownerId,
  });
  await dbA
    .updateTable("conversations")
    .set({ queue_paused: true, queue_pause_reason: "direct_disabled" })
    .where("id", "=", root)
    .execute();
  await withOrgScope(orgId, async () => {
    const task = await a.app.get(BackgroundTaskStore).get(id);
    if (!task) throw new Error("Missing task");
    await a.app
      .get(BackgroundTaskFinisher)
      .finish(task, { status: "completed", exitCode: 0 }, "out", false);
  });
  await wake(b);
  expect(await runsOf(dbA, child)).toHaveLength(2);
  await dbA
    .updateTable("runs")
    .set({ status: "completed", finished_at: new Date() })
    .where("conversation_id", "=", child)
    .execute();
  expect((await send()).isError).toBe(false);
  expect(await runsOf(dbA, child)).toHaveLength(3);
});

it("refuses both active and idle follow-ups after a person stops a direct tree", async () => {
  const { root, send, finish, child, wake } = await directTree();
  await dbA
    .updateTable("conversations")
    .set({ tree_stopped_at: new Date() })
    .where("id", "=", root)
    .execute();
  expect((await send()).isError).toBe(true);
  await finish();
  expect((await send()).isError).toBe(true);
  expect(await wake(b)).toBeNull();
  expect(await userTexts(child)).toHaveLength(1);
});

it("serializes a child wake with the direct root's terminal write", async () => {
  const { root, runId, send, finish, wake, child } = await directTree();
  expect((await send()).isError).toBe(false);
  await finish();
  let waking: Promise<string | null> | undefined;
  await dbA.transaction().execute(async (trx) => {
    const { pid } = await trx
      .selectFrom("conversations")
      .select(sql<number>`pg_backend_pid()`.as("pid"))
      .where("id", "=", root)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("runs")
      .set({ status: "completed", finished_at: new Date() })
      .where("id", "=", runId)
      .execute();
    waking = wake(b);
    let done = false;
    void waking.then(() => {
      done = true;
    });
    await waitFor(
      async () =>
        done ||
        (
          await sql`select 1 from pg_stat_activity where datname=current_database() and ${pid}::int=any(pg_blocking_pids(pid))`.execute(
            rawB,
          )
        ).rows.length > 0,
    );
    expect(done).toBe(false);
  });
  expect(await waking).toBeNull();
  expect((await send()).isError).toBe(true);
  expect(await runsOf(dbA, child)).toHaveLength(1);
});

it("skips suggestion jobs when a direct turn finishes after shutdown", async () => {
  const { root, runId } = await directTree();
  const adds = vi.spyOn(a.app.get<Queue>(getQueueToken(PROMPT_SUGGESTION_QUEUE)), "add");
  try {
    await withOrgScope(orgId, () =>
      a.app.get(PromptSuggestionQueue).maybeEnqueue(root, runId, "completed"),
    );
    expect(adds.mock.calls.some(([, data]) => data.runId === runId)).toBe(false);
  } finally {
    adds.mockRestore();
  }
});

async function seedDirectQueues(root: string, ids: string[], db = rawA) {
  await sql`WITH chats AS (
    INSERT INTO capybara.conversations(id,org_id,agent_id,account_id,source,device_policy)
    SELECT unnest(${ids}::text[]),org_id,agent_id,account_id,source,device_policy
    FROM capybara.conversations WHERE id=${root}
    RETURNING id,account_id
  )
  INSERT INTO capybara.conversation_queue(id,conversation_id,account_id,position,text,content,client_message_id)
  SELECT id,id,account_id,1,'held','[]',id FROM chats`.execute(db);
}

it("holds direct queues in bounded transactions across concurrent worker starts", async () => {
  const disable = enableDirectChat();
  const root = await openDirect("echo:seed").finally(disable);
  await waitForTerminal(dbA, root);
  const ids = Array.from({ length: 205 }, () => randomUUID());
  await seedDirectQueues(root, ids);
  await Promise.all([a, b].map((replica) => replica.app.get(RunQueue).holdDirectQueues()));
  const rows = await dbA
    .selectFrom("conversations")
    .select(sql<string>`xmin::text`.as("tx"))
    .where("id", "in", ids)
    .where("queue_paused", "=", true)
    .where("queue_pause_reason", "=", "direct_disabled")
    .orderBy("id")
    .execute();
  expect(rows).toHaveLength(ids.length);
  // Each batch commits separately and takes a contiguous slice of the id order.
  const txs = rows.map((r) => r.tx);
  const batches = new Set(txs);
  expect(batches.size).toBeGreaterThan(1);
  expect(txs.filter((tx, i) => tx !== txs[i - 1])).toHaveLength(batches.size);
});

it("holds a queued direct conversation with a smaller id inserted between batches", async () => {
  const disable = enableDirectChat();
  const root = await openDirect("echo:seed").finally(disable);
  await waitForTerminal(dbA, root);
  const smaller = `0${randomUUID().slice(1)}`;
  const firstPage = Array.from({ length: 100 }, () => `f${randomUUID().slice(1)}`).sort();
  await seedDirectQueues(root, firstPage);

  // Let the first transaction commit, then add a queue on the other replica
  // before the next transaction chooses its rows.
  const worker = a.app.get(RunQueue);
  const batches = worker as unknown as { holdDirectBatch(...args: unknown[]): Promise<unknown> };
  const batch = batches.holdDirectBatch.bind(worker);
  const first = vi.spyOn(batches, "holdDirectBatch").mockImplementationOnce(async (...args) => {
    const result = await batch(...args);
    await seedDirectQueues(root, [smaller], rawB);
    return result;
  });
  try {
    await worker.holdDirectQueues();
    // Continue beyond the committed prefix before wrapping for late inserts.
    expect(first.mock.calls[1]?.[0]).toBe(firstPage.at(-1));
  } finally {
    first.mockRestore();
  }
  const row = await dbA
    .selectFrom("conversations")
    .select(["queue_paused", "queue_pause_reason"])
    .where("id", "=", smaller)
    .executeTakeFirstOrThrow();
  expect(row).toEqual({ queue_paused: true, queue_pause_reason: "direct_disabled" });
});
