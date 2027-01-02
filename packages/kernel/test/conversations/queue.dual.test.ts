import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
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
