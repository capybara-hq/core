import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ChannelCard, ChannelTarget } from "@capybara-hq/plugin-sdk";
import {
  fakeCardAction as cardAction,
  fakeDm as dm,
  type FakeChannelSent,
  type FakeChannelServer,
  fakeGroupMessage as group,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CHANNEL_QUEUE_NAME,
  idempotencyKey,
  POISON_FAILURES,
} from "../../src/channels/outbound.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { COLOR_FORM } from "../fixtures/plugins/mem-connector/index.js";
import { builtinsOff, onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  cardRecorded,
  createOrgWithProviders,
  eventsOf,
  PW,
  type Req,
  runConfig,
  session,
  sleep,
  startKernel,
  type TestKernel,
  waitFor,
  waitForEvent,
} from "../helpers/runs.js";
import { reviewId, reviewLink } from "./review-link.js";

/**
 * Task 11：出站投递（流式草稿、定稿、卡片与卡片操作、发送失败分类）。单副本；崩溃续投见 outbound.dual.test.ts。
 */

const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const CHAN_NOEDIT = fileURLToPath(
  new URL("../fixtures/plugins/chan-noedit/index.ts", import.meta.url),
);
const CHAN_PLAIN = fileURLToPath(
  new URL("../fixtures/plugins/chan-plain/index.ts", import.meta.url),
);
const CHAN_SLOWEDIT = fileURLToPath(
  new URL("../fixtures/plugins/chan-slowedit/index.ts", import.meta.url),
);
const MEM_CONNECTOR = fileURLToPath(
  new URL("../fixtures/plugins/mem-connector/index.ts", import.meta.url),
);
const ECHO =
  'tool:plugin__mem-connector__echo:{"text":"hi","apiKey":"sk-live-0123456789abcdef","max_tokens":42,"note":"app-secret-1234567"}';
const ASK = "tool:plugin__mem-connector__ask:{}";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let im: FakeChannelServer;
let owner: Req;
let ownerId: string;
let orgId: string;
let agentId: string;
let connId: string;
let noEditId: string;
let failId: string;
let anonId: string;
let slowId: string;
let plainId: string;
let redis: Redis;
/** The channel queue, to watch a conversation's delivery jobs (see `deliverySettled`). */
let channelQueue: Queue<{ conversationId?: string }>;
/** 出站投递任务空闲多久结束（测试缩短到 1s）。 */
const IDLE_MS = 1000;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  im = await startFakeChannelServer({ dedupeSends: false });
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CHAN_MINI, CHAN_NOEDIT, CHAN_SLOWEDIT, CHAN_PLAIN, MEM_CONNECTOR],
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        // one replica, no takeover: a lease long enough that a stalled event loop does not
        // lose it and drop the long connection (2 s did under load)
        channels: { scanIntervalMs: 100, leaseTtlMs: 10_000, deliveryIdleMs: IDLE_MS },
        // fake-idle：流式输出停顿 400ms 即判超时（构造流式中途失败的运行）
        extensionConfig: {
          "model-fake": {
            models: [{ id: "fake-1" }, { id: "fake-idle", streamIdleTimeoutMs: 400 }],
          },
        },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  channelQueue = new Queue(CHANNEL_QUEUE_NAME, { connection: new Redis(rd.url) });
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" })).id;
  const member = await accounts.createLocal({ login: "mem", password: PW, displayName: "Mem" });
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, member.id, "member", ownerId);
  for (const plugin of [
    "chan-mini",
    "chan-noedit",
    "chan-slowedit",
    "chan-plain",
    "mem-connector",
  ]) {
    const en = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/${plugin}`,
      payload: { enabled: true },
    });
    expect(en.statusCode, en.body).toBe(200);
  }
  const ag = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([
          { kind: "plugin", plugin: "mem-connector", name: "echo" },
          { kind: "plugin", plugin: "mem-connector", name: "ask" },
        ]),
        toolPolicies: { "plugin__mem-connector__echo": "ask" },
      },
      visibility: "org",
    },
  });
  expect(ag.statusCode, ag.body).toBe(201);
  agentId = (ag.json() as { agent: { id: string } }).agent.id;
  for (const [source, ext, acct] of [
    ["chan-mini:t1", "u-owner", ownerId],
    ["chan-mini:t1", "u-member", member.id],
    ["chan-noedit:t1", "u-owner", ownerId],
    ["chan-slowedit:t1", "u-owner", ownerId],
    ["chan-plain:t1", "u-owner", ownerId],
  ] as const) {
    await sql`INSERT INTO capybara.identities (source, external_id, account_id)
      VALUES (${source}, ${ext}, ${acct})`.execute(raw);
  }
  const flaky = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Flaky",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-idle" },
        disabledTools: builtinsOff(),
      },
      visibility: "org",
    },
  });
  expect(flaky.statusCode, flaky.body).toBe(201);
  const flakyId = (flaky.json() as { agent: { id: string } }).agent.id;
  const mk = async (
    plugin: string,
    appId: string,
    agent = agentId,
    unboundPolicy: "bind" | "anonymous" = "bind",
  ) => {
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/channels`,
      payload: {
        plugin,
        name: plugin,
        agentId: agent,
        unboundPolicy,
        // this file covers the streaming draft path; the progress card is outbound-progress.test.ts
        processDisplay: "off",
        config: { platformUrl: im.url, appId, appSecret: "app-secret-1234567" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { channel: { id: string } }).channel.id;
    await waitFor(async () => im.active(id).length === 1, 10_000, `${plugin} long connection`);
    return id;
  };
  connId = await mk("chan-mini", "cli_out");
  noEditId = await mk("chan-noedit", "cli_noedit");
  failId = await mk("chan-mini", "cli_fail", flakyId);
  anonId = await mk("chan-mini", "cli_anon", agentId, "anonymous");
  slowId = await mk("chan-slowedit", "cli_slow");
  plainId = await mk("chan-plain", "cli_plain");
});

afterAll(async () => {
  await channelQueue?.close();
  redis?.disconnect();
  await k?.close();
  await im?.stop();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/**
 * The platform received each message of `edits` at least `interval` ms after the one before:
 * the kernel counts the interval from the completion of the previous send or edit, so this holds
 * whatever the latency (both clocks are this process's `Date.now`).
 */
function expectEditGaps(edits: readonly FakeChannelSent[], interval: number): void {
  for (let i = 1; i < edits.length; i++) {
    expect((edits[i]?.at as number) - (edits[i - 1]?.at as number)).toBeGreaterThanOrEqual(
      interval,
    );
  }
}
const chatOf = (s: FakeChannelSent) => s.target.chatId;
const sentTo = (app: string, chatId: string) =>
  im.sent.filter((s) => s.appId === app && chatOf(s) === chatId);
const updatesOf = (messageId: string) => im.updated.filter((u) => u.messageId === messageId);
const cardOf = (s: FakeChannelSent | undefined) => s?.message.cards?.[0];
/** 消息最终显示的文本：有更新取最后一次更新，否则为发出时的文本。 */
const finalText = (s: FakeChannelSent) =>
  updatesOf(s.messageId).at(-1)?.message.text ?? s.message.text;

/** 话题行 → 会话 id。 */
async function convOf(conn: string, chatId: string): Promise<string> {
  return waitFor(
    async () => {
      const r = await sql<{ conversation_id: string }>`SELECT conversation_id
        FROM capybara.channel_threads WHERE connection_id = ${conn} AND chat_id = ${chatId}
          AND archived_at IS NULL`.execute(raw);
      return r.rows[0]?.conversation_id;
    },
    10_000,
    "conversation",
  );
}

async function delivery(conversationId: string) {
  return db
    .selectFrom("channel_deliveries")
    .select(["last_seq", "draft_message_id"])
    .where("conversation_id", "=", conversationId)
    .executeTakeFirst();
}

async function lastSeq(conversationId: string): Promise<number> {
  const r = await db
    .selectFrom("conversations")
    .select("last_seq")
    .where("id", "=", conversationId)
    .executeTakeFirstOrThrow();
  return Number(r.last_seq);
}

/** 投递进度追上会话日志且没有草稿。 */
async function settled(conversationId: string): Promise<void> {
  await waitFor(
    async () => {
      const d = await delivery(conversationId);
      if (!d) return false;
      const runs = await db
        .selectFrom("runs")
        .select("status")
        .where("conversation_id", "=", conversationId)
        .where("status", "in", ["queued", "running"])
        .execute();
      return (
        runs.length === 0 &&
        Number(d.last_seq) === (await lastSeq(conversationId)) &&
        d.draft_message_id === null
      );
    },
    15_000,
    "delivery settled",
  );
}

/**
 * The conversation's delivery is over for good: `settled`, and no job of the conversation left in
 * the channel queue. A delivery job records a non-retryable failure on the connection
 * (`last_error`, `fail_count`) only after it releases the conversation lock, so the delivery row
 * can look settled while that write is still to come — an assertion right after `settled` reads
 * the state without it (or, on a shared connection, reads a previous test's error). The job stays
 * `active` until `process` returns, after the write.
 */
async function deliverySettled(conversationId: string): Promise<void> {
  await settled(conversationId);
  await waitFor(
    async () => {
      const jobs = await channelQueue.getJobs(["active", "waiting", "prioritized", "delayed"]);
      return jobs.every(
        (j) => (j.data as { conversationId?: string }).conversationId !== conversationId,
      );
    },
    15_000,
    "no delivery job of the conversation left",
  );
}

/**
 * What a delivery test needs to explain a timeout: the conversation's log (seq, type, text, time),
 * its runs, its delivery row, its jobs left in the channel queue and what the fake IM received.
 */
async function deliveryState(conversationId: string, chatId: string): Promise<string> {
  const events = await sql<{ seq: string; type: string; payload: unknown; created_at: Date }>`
    SELECT seq, type, payload, created_at FROM capybara.conversation_events
    WHERE conversation_id = ${conversationId} ORDER BY seq`.execute(raw);
  const textOf = (payload: unknown) =>
    (payload as { content?: { text?: string }[] } | null)?.content?.[0]?.text;
  const runs = await db
    .selectFrom("runs")
    .select(["status", "trigger_seq"])
    .where("conversation_id", "=", conversationId)
    .execute();
  const jobs = await channelQueue.getJobs([
    "active",
    "waiting",
    "prioritized",
    "delayed",
    "failed",
  ]);
  const state = {
    events: events.rows.map((e) => [
      Number(e.seq),
      e.type,
      textOf(e.payload),
      e.created_at.toISOString().slice(11, 23),
    ]),
    runs,
    delivery: await db
      .selectFrom("channel_deliveries")
      .select(["last_seq", "fail_seq", "fail_count", "draft_message_id"])
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst(),
    jobs: await Promise.all(
      jobs
        .filter((j) => (j.data as { conversationId?: string }).conversationId === conversationId)
        .map(async (j) => [j.id, await j.getState(), j.attemptsMade, j.failedReason]),
    ),
    sent: im.sent
      .filter((x) => chatOf(x) === chatId)
      .map((x) => [x.message.text, new Date(x.at).toISOString().slice(11, 23)]),
  };
  return JSON.stringify(state);
}

async function failCountOf(conversationId: string): Promise<number> {
  const r = await db
    .selectFrom("channel_deliveries")
    .select("fail_count")
    .where("conversation_id", "=", conversationId)
    .executeTakeFirst();
  return Number(r?.fail_count ?? 0);
}

async function lastError(connectionId: string): Promise<string | null> {
  const r = await db
    .selectFrom("channel_connections")
    .select("last_error")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  return r.last_error;
}

async function approvalStatus(id: string): Promise<string> {
  const r = await db
    .selectFrom("approvals")
    .select("status")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return r.status;
}

const LONG = "The quick brown fox jumps over the lazy dog while streaming tokens to IM. ".repeat(2);

describe("出站投递：流式回复", () => {
  it("首个增量发草稿，之后至多每秒更新一次，定稿为完整文本；不发 thinking；进度推进且清草稿", async () => {
    const chat = "dm-u-owner";
    im.push(connId, dm("s1", "u-owner", `slow:60:${LONG}`));
    const conv = await convOf(connId, chat);
    await settled(conv);
    const msgs = sentTo("cli_out", chat);
    // 只发了一条消息（草稿），其余都是更新
    expect(msgs).toHaveLength(1);
    const draft = msgs[0] as FakeChannelSent;
    expect(LONG.startsWith(draft.message.text)).toBe(true);
    expect(draft.message.text.length).toBeLessThan(LONG.length);
    const ups = updatesOf(draft.messageId);
    expect(ups.length).toBeGreaterThanOrEqual(2);
    expect(ups.at(-1)?.message.text).toBe(LONG);
    // throttled: apart from the final edit, the platform receives consecutive edits (and the draft)
    // at least 1 s apart; the interval counts from when the previous one completed
    expectEditGaps([draft, ...ups.slice(0, -1)], 1000);
    for (const u of ups.slice(0, -1)) expect(LONG.startsWith(u.message.text)).toBe(true);
    expect((await delivery(conv))?.draft_message_id).toBeNull();
  });

  it("a draft that reaches the platform late still gets the full interval before the next edit", async () => {
    const chat = "dm-u-owner";
    // the draft arrives 400 ms after the kernel sent it (load, a slow link)
    im.delayNext("/send", 400, { beforeRecord: true });
    im.push(connId, dm("late1", "u-owner", `slow:60:${LONG}`));
    const conv = await convOf(connId, chat);
    await settled(conv);
    const [draft] = sentTo("cli_out", chat);
    if (!draft) throw new Error("Expected a draft");
    const ups = updatesOf(draft.messageId);
    expect(ups.at(-1)?.message.text).toBe(LONG);
    expect(ups.length).toBeGreaterThanOrEqual(2);
    expectEditGaps([draft, ...ups.slice(0, -1)], 1000);
  });

  it("Ruling A22：features.minEditIntervalMs 放慢草稿更新（间隔取 max(1000, minEditIntervalMs)）", async () => {
    const chat = "dm-u-owner";
    im.push(slowId, dm("se1", "u-owner", `slow:200:${LONG}`));
    const conv = await convOf(slowId, chat);
    await settled(conv);
    const msgs = sentTo("cli_slow", chat);
    expect(msgs).toHaveLength(1);
    const draft = msgs[0] as FakeChannelSent;
    const ups = updatesOf(draft.messageId);
    expect(ups.at(-1)?.message.text).toBe(LONG);
    expect(ups.length).toBeGreaterThanOrEqual(2);
    expectEditGaps([draft, ...ups.slice(0, -1)], 2500);
    // 组织语言（Ruling A22）随每次发送 / 更新交给插件
    expect(draft.locale).toBe("en");
    expect(ups.every((u) => u.locale === "en")).toBe(true);
  });

  it("features.edit = false 的渠道不发草稿、不更新，只在定稿时发一条完整消息", async () => {
    const chat = "dm-u-owner";
    im.push(noEditId, dm("n1", "u-owner", `slow:30:${LONG}`));
    const conv = await convOf(noEditId, chat);
    await settled(conv);
    const msgs = sentTo("cli_noedit", chat);
    expect(msgs.map((m) => m.message.text)).toEqual([LONG]);
    expect(im.updated.filter((u) => u.appId === "cli_noedit")).toEqual([]);
    // Ruling A15：普通消息的幂等键由 "<会话>-<事件 seq>" 稳定哈希而来，32 个 [A-Za-z0-9_-] 字符
    const final = (await eventsOf(db, conv)).filter((e) => e.type === "assistant_message").at(-1);
    expect(msgs[0]?.idempotencyKey).toBe(idempotencyKey(`${conv}-${final?.seq}`));
    expect(msgs[0]?.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("I1：流式中途运行失败 → 草稿收尾为「已有文本 + 失败说明」并清除；下一条回复是新消息，不改旧草稿", async () => {
    const chat = "dm-u-owner";
    im.push(failId, dm("f1", "u-owner", "slow:2000:Partial answer that never finishes"));
    const conv = await convOf(failId, chat);
    await waitForEvent(db, conv, (e) => e.type === "run_failed", 15_000, "run_failed");
    const draft = await waitFor(async () => sentTo("cli_fail", chat)[0], 10_000, "draft");
    await waitFor(
      async () => finalText(draft).includes("Sorry, something went wrong"),
      10_000,
      "draft closed with the failure marker",
    );
    // 已有文本（本任务从头收到时）+ 失败说明；中途接手、不知道已有文本时只有说明
    expect(finalText(draft)).toMatch(/(^Part[\s\S]*\n\n|^)Sorry, something went wrong/);
    await settled(conv);
    const updatesBefore = updatesOf(draft.messageId).length;
    im.push(failId, dm("f2", "u-owner", "echo:next reply"));
    await waitFor(
      async () => sentTo("cli_fail", chat).some((s) => finalText(s) === "next reply"),
      15_000,
      "next reply as a new message",
    );
    await settled(conv);
    expect(updatesOf(draft.messageId)).toHaveLength(updatesBefore);
    expect(sentTo("cli_fail", chat).filter((s) => s.message.text.startsWith("Sorry"))).toEqual([]);
  });

  it("I2：投递锁丢失 → 任务推迟后重试（不是直接结束），回复照常定稿", async () => {
    const chat = "grp-lease";
    const connection = new Redis(rd.url);
    const q = new Queue(CHANNEL_QUEUE_NAME, { connection });
    try {
      im.push(connId, group("l1", "u-owner", `slow:100:${LONG}`, { chatId: chat }));
      const conv = await convOf(connId, chat);
      const draft = await waitFor(async () => sentTo("cli_out", chat)[0], 10_000, "draft");
      // 别人抢走了投递锁
      await redis.set(`capk:channel-deliver:${conv}`, "intruder", "PX", 1500);
      await waitFor(
        async () =>
          (await q.getJobs(["delayed", "waiting", "active"])).some(
            (j) => (j.data as { conversationId?: string }).conversationId === conv,
          ),
        5_000,
        "requeued delivery job",
      );
      await waitFor(async () => finalText(draft) === LONG, 20_000, "final text");
      await settled(conv);
      expect(sentTo("cli_out", chat)).toHaveLength(1);
    } finally {
      await q.close();
      await connection.quit();
    }
  });

  it("I3：追上后空闲即结束（不占并发槽）；之后的输出由下一个事件触发的新任务投递", async () => {
    const chat = "grp-idle";
    im.push(connId, group("i1", "u-owner", "slow:2500:abcdefgh", { chatId: chat }));
    const conv = await convOf(connId, chat);
    const draft = await waitFor(async () => sentTo("cli_out", chat)[0], 10_000, "draft");
    expect(draft.message.text).toBe("abcd");
    // 第二块要 2.5s 后才来：空闲 1s 后任务结束、释放投递锁
    await waitFor(
      async () => (await redis.get(`capk:channel-deliver:${conv}`)) === null,
      2_200,
      "idle delivery job exited",
    );
    const runs = await db
      .selectFrom("runs")
      .select("status")
      .where("conversation_id", "=", conv)
      .execute();
    expect(runs.map((r) => r.status)).toContain("running");
    await waitFor(async () => finalText(draft) === "abcdefgh", 15_000, "final text");
    await settled(conv);
    expect(sentTo("cli_out", chat)).toHaveLength(1);
  });
});

describe("出站投递：卡片与卡片操作", () => {
  let target: ChannelTarget;
  let conv: string;

  it("only an owner session can approve the linked call and resume delivery", async () => {
    const chat = "dm-u-owner";
    const before = sentTo("cli_out", chat).length;
    im.push(connId, dm("a1", "u-owner", ECHO));
    conv = await convOf(connId, chat);
    const req = await waitForEvent(db, conv, (e) => e.type === "approval_requested");
    const approvalId = (req.payload as { approvalId: string }).approvalId;
    const cardMsg = await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(before)
          .find((s) => reviewLink(s)?.kind === "approval"),
      10_000,
      "approval card",
    );
    target = cardMsg.target;
    expect(cardOf(cardMsg)).toMatchObject({
      kind: "bind",
      purpose: "review",
      url: `https://cap.example/chat/${conv}?approval=${approvalId}`,
    });
    expect(JSON.stringify(cardMsg.message)).not.toContain("sk-live-0123456789abcdef");
    // The card is recorded as pending before the send; its message id is filled in, and the row
    // marked sent, in the transaction that advances last_seq after the send
    const rows = await waitFor(
      async () => {
        const r = await sql<{ message_id: string; status: string }>`SELECT message_id, status
          FROM capybara.channel_card_messages WHERE conversation_id = ${conv}
            AND card_kind = 'approval' AND card_id = ${approvalId}`.execute(raw);
        return r.rows[0]?.status === "sent"
          ? r.rows.map((x) => ({ message_id: x.message_id }))
          : null;
      },
      10_000,
      "card message row",
    );
    expect(rows).toEqual([{ message_id: cardMsg.messageId }]);

    const n = sentTo("cli_out", chat).length;
    im.push(
      connId,
      cardAction(
        "a1-act",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve", scope: "once" },
        target,
      ),
    );
    await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(n)
          .some((s) => s.message.text === "You can't handle this request."),
      10000,
      "callback refused",
    );
    expect(await approvalStatus(approvalId)).toBe("pending");
    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "approve" },
        })
      ).statusCode,
    ).toBe(200);
    await waitFor(
      async () => (await approvalStatus(approvalId)) === "approved",
      10_000,
      "approved",
    );
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "approved",
        ),
      10_000,
      "card updated",
    );
    expect(cardOf(up)).toMatchObject({ kind: "approval", state: "approved", decidedBy: "Owner" });
    // 续跑后的回复继续投递
    await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(n)
          .some((s) => finalText(s).startsWith("Tool result:")),
      15_000,
      "reply after approval",
    );
    await settled(conv);
  });

  it("Review Focus 2：非审批人点击无效且收到一句说明；未绑定的人在卡片所在私聊得到绑定卡片；卡片 id 在别的会话被点只回「不能处理」", async () => {
    const chat = "dm-u-owner";
    const approvals = async () =>
      (await eventsOf(db, conv)).filter((e) => e.type === "approval_requested");
    const known = (await approvals()).length;
    im.push(connId, dm("a2", "u-owner", ECHO));
    const evs = await waitFor(
      async () => {
        const a = await approvals();
        return a.length > known ? a : null;
      },
      10_000,
      "second approval",
    );
    const approvalId = (evs[evs.length - 1]?.payload as { approvalId: string } | undefined)
      ?.approvalId as string;
    const cardMsg = await waitFor(
      async () => sentTo("cli_out", chat).find((s) => reviewLink(s)?.id === approvalId),
      10_000,
      "second approval card",
    );
    await cardRecorded(db, cardMsg);
    const updatesBefore = updatesOf(cardMsg.messageId).length;

    // 组织里的另一个成员（不是审批人）点了批准
    const n = im.sent.length;
    im.push(
      connId,
      cardAction(
        "a2-x",
        "u-member",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        target,
      ),
    );
    const reply = await waitFor(async () => im.sent.slice(n)[0], 10_000, "explanation");
    expect(reply.target).toEqual(target);
    expect(reply.message.text).toBe("You can't handle this request.");
    expect(reply.message.cards).toBeUndefined();

    // 未绑定的人在卡片所在的私聊里点卡片 → 绑定卡片（会话类型取发卡片时记下的）
    const n2 = im.sent.length;
    im.push(
      connId,
      cardAction(
        "a2-g",
        "u-ghost",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        { chatId: target.chatId, chatType: "group" },
      ),
    );
    const bind = await waitFor(async () => im.sent.slice(n2)[0], 10_000, "bind prompt");
    expect(bind.target).toEqual(target);
    expect(cardOf(bind)?.kind).toBe("bind");
    expect(cardOf(bind)).not.toHaveProperty("purpose");

    // 私聊卡片的 id 在群里被点（转发 / 重放）：不解析发言人、不发绑定链接，只回「不能处理」（按群处理）
    // ——插件给的会话类型只是参考，声称是私聊也一样
    for (const [id, claimed] of [
      ["a2-h", { chatId: "grp-9", chatType: "group", threadId: "t9" }],
      ["a2-i", { chatId: "grp-9", chatType: "dm" }],
    ] as const) {
      const n3 = im.sent.length;
      im.push(
        connId,
        cardAction(
          id,
          "u-ghost",
          { cardKind: "approval", cardId: approvalId, action: "deny" },
          claimed,
        ),
      );
      const refusal = await waitFor(async () => im.sent.slice(n3)[0], 10_000, "cross-chat refusal");
      expect(refusal.target).toEqual(
        "threadId" in claimed
          ? { chatId: "grp-9", chatType: "group", threadId: "t9" }
          : { chatId: "grp-9", chatType: "group" },
      );
      expect(refusal.message.cards).toBeUndefined();
      expect(refusal.message.text).toBe("You can't handle this request.");
      expect(JSON.stringify(refusal.message)).not.toMatch(/https?:|bind/);
      await sleep(200);
      expect(im.sent.slice(n3)).toHaveLength(1);
    }

    // Ruling A13：伪造的卡片——审批人本人，但这张卡片并没有发在这个会话里 → 不处理
    const forged: ChannelTarget = { chatId: "grp-forge", chatType: "group", threadId: "x" };
    const n4 = im.sent.length;
    im.push(
      connId,
      cardAction(
        "a2-f",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        forged,
      ),
    );
    const refused = await waitFor(async () => im.sent.slice(n4)[0], 10_000, "forged refusal");
    expect(refused.target).toEqual(forged);
    expect(refused.message.text).toBe("You can't handle this request.");

    await sleep(300);
    expect(await approvalStatus(approvalId)).toBe("pending");
    expect(updatesOf(cardMsg.messageId)).toHaveLength(updatesBefore);

    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "deny" },
        })
      ).statusCode,
    ).toBe(200);
    await waitFor(async () => (await approvalStatus(approvalId)) === "denied", 10_000, "denied");
    await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).some(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "denied",
        ),
      10_000,
      "card denied",
    );
    await settled(conv);
  });

  it("the starter answers an ordinary question inline and the run resumes", async () => {
    const chat = "dm-u-owner";
    const before = sentTo("cli_out", chat).length;
    im.push(connId, dm("q1", "u-owner", ASK));
    const cardMsg = await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(before)
          .find((s) => cardOf(s)?.kind === "question"),
      10_000,
      "question card",
    );
    await cardRecorded(db, cardMsg);
    const card = cardOf(cardMsg) as Extract<ChannelCard, { kind: "question" }>;
    expect(card).toMatchObject({
      kind: "question",
      state: "pending",
      form: COLOR_FORM,
      webUrl: `https://cap.example/chat/${conv}`,
      // a DM: any reply reaches the agent (reply-while-question spec §10.2)
      textReply: "plain",
    });
    const n = sentTo("cli_out", chat).length;
    im.push(
      connId,
      cardAction(
        "q1-a",
        "u-owner",
        { cardKind: "question", cardId: card.id, action: "answer", answer: { color: "blue" } },
        cardMsg.target,
      ),
    );
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "answered",
        ),
      20_000,
      "question card answered",
    );
    expect(cardOf(up)).toMatchObject({
      kind: "question",
      state: "answered",
      answerSummary: "blue",
    });
    await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(n)
          .some((s) => finalText(s).includes("color=blue")),
      15_000,
      "reply after answer",
    );
    await settled(conv);
  });

  it("a stale callback cannot grant always permission", async () => {
    const chat = "dm-u-owner";
    const known = (await eventsOf(db, conv)).filter((e) => e.type === "approval_requested").length;
    im.push(connId, dm("scope-1", "u-owner", ECHO));
    const evs = await waitFor(
      async () => {
        const a = (await eventsOf(db, conv)).filter((e) => e.type === "approval_requested");
        return a.length > known ? a : null;
      },
      10_000,
      "approval for the scope test",
    );
    const approvalId = (evs[evs.length - 1]?.payload as { approvalId: string } | undefined)
      ?.approvalId as string;
    const cardMsg = await waitFor(
      async () => sentTo("cli_out", chat).find((s) => reviewLink(s)?.id === approvalId),
      10_000,
      "approval card for the scope test",
    );
    await cardRecorded(db, cardMsg);
    // as a Platform org operation is stored: once only
    await db
      .updateTable("approvals")
      .set({ scopes: ["once"] })
      .where("id", "=", approvalId)
      .execute();
    const n = im.sent.length;
    im.push(
      connId,
      cardAction(
        "scope-x",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve", scope: "always" },
        cardMsg.target,
      ),
    );
    const reply = await waitFor(async () => im.sent.slice(n)[0], 10_000, "invalid-action reply");
    expect(reply.message.text).toBe("You can't handle this request.");
    await sleep(300);
    expect(await approvalStatus(approvalId)).toBe("pending");
    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "deny" },
        })
      ).statusCode,
    ).toBe(200);
    await waitFor(async () => (await approvalStatus(approvalId)) === "denied", 10_000, "denied");
  });

  it("anonymous guests cannot decide requests even in their own thread", async () => {
    const chat = "grp-anon";
    im.push(anonId, group("an1", "u-anon-a", ECHO, { chatId: chat }));
    const cardMsg = await waitFor(
      async () =>
        im.sent.find(
          (s) => s.appId === "cli_anon" && chatOf(s) === chat && reviewLink(s)?.kind === "approval",
        ),
      15_000,
      "anonymous approval card",
    );
    const approvalId = reviewId(cardMsg);
    expect(cardMsg.target).toEqual({ chatId: chat, chatType: "group", threadId: "an1" });
    await cardRecorded(db, cardMsg);
    // 另一个匿名访客（同一个共享访客账号）在别的话题里点了这张卡片
    const other: ChannelTarget = { chatId: chat, chatType: "group", threadId: "an-b" };
    const n = im.sent.length;
    im.push(
      anonId,
      cardAction(
        "an-b",
        "u-anon-b",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        other,
      ),
    );
    const refused = await waitFor(async () => im.sent.slice(n)[0], 10_000, "refusal");
    expect(refused.message.text).toBe("You can't handle this request.");
    await sleep(300);
    expect(await approvalStatus(approvalId)).toBe("pending");
    const beforeOwn = im.sent.length;
    im.push(
      anonId,
      cardAction(
        "an-a",
        "u-anon-a",
        { cardKind: "approval", cardId: approvalId, action: "approve", scope: "always" },
        cardMsg.target,
      ),
    );
    await waitFor(
      async () =>
        im.sent.slice(beforeOwn).some((s) => s.message.text === "You can't handle this request."),
      10000,
      "callback refused",
    );
    expect(await approvalStatus(approvalId)).toBe("pending");
    const a = await db
      .selectFrom("approvals")
      .select("scope")
      .where("id", "=", approvalId)
      .executeTakeFirstOrThrow();
    expect(a.scope).toBeNull();
  });

  it("a DM reply while the question waits skips it: the card turns skipped, the run's reply follows, a late click is already handled", async () => {
    const chat = "dm-u-owner";
    const before = sentTo("cli_out", chat).length;
    im.push(connId, dm("qs1", "u-owner", ASK));
    const cardMsg = await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(before)
          .find((s) => cardOf(s)?.kind === "question"),
      10_000,
      "question card",
    );
    await cardRecorded(db, cardMsg);
    const card = cardOf(cardMsg) as Extract<ChannelCard, { kind: "question" }>;
    expect(card.textReply).toBe("plain");
    const n = sentTo("cli_out", chat).length;
    im.push(connId, dm("qs2", "u-owner", "echo:changed my mind"));
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "skipped",
        ),
      20_000,
      "question card skipped",
    );
    const skipped = cardOf(up) as Extract<ChannelCard, { kind: "question" }>;
    expect(skipped).toMatchObject({ kind: "question", id: card.id, state: "skipped" });
    expect(skipped.answerSummary).toBeUndefined();
    expect(skipped.textReply).toBeUndefined();
    await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(n)
          .some((s) => finalText(s).includes("changed my mind")),
      15_000,
      "reply after the skip",
    );
    const m = im.sent.length;
    im.push(
      connId,
      cardAction(
        "qs3",
        "u-owner",
        { cardKind: "question", cardId: card.id, action: "answer", answer: { color: "blue" } },
        cardMsg.target,
      ),
    );
    await waitFor(
      async () =>
        im.sent.slice(m).some((s) => s.message.text === "This request has already been handled."),
      10_000,
      "already handled",
    );
    await settled(conv);
  });

  it("in a group thread the card asks for a mention; a reply mentioning the bot skips the question", async () => {
    const chat = "grp-qskip";
    im.push(connId, group("gq1", "u-owner", ASK, { chatId: chat }));
    const cardMsg = await waitFor(
      async () => sentTo("cli_out", chat).find((s) => cardOf(s)?.kind === "question"),
      15_000,
      "group question card",
    );
    await cardRecorded(db, cardMsg);
    const card = cardOf(cardMsg) as Extract<ChannelCard, { kind: "question" }>;
    expect(card.textReply).toBe("mention");
    im.push(
      connId,
      group("gq2", "u-owner", "echo:in the thread", { chatId: chat, threadId: "gq1" }),
    );
    await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).some(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "skipped",
        ),
      20_000,
      "group card skipped",
    );
    const q = await db
      .selectFrom("questions")
      .select("status")
      .where("id", "=", card.id)
      .executeTakeFirstOrThrow();
    expect(q.status).toBe("skipped");
    await settled(await convOf(connId, chat));
  });

  it("anonymous guests share the guest account: another guest's reply in the thread skips the question, as they could answer it", async () => {
    const chat = "grp-anon-q";
    im.push(anonId, group("ga1", "u-anon-a", ASK, { chatId: chat }));
    const cardMsg = await waitFor(
      async () =>
        im.sent.find(
          (s) => s.appId === "cli_anon" && chatOf(s) === chat && cardOf(s)?.kind === "question",
        ),
      15_000,
      "guest question card",
    );
    await cardRecorded(db, cardMsg);
    const card = cardOf(cardMsg) as Extract<ChannelCard, { kind: "question" }>;
    expect(card.textReply).toBe("mention");
    im.push(
      anonId,
      group("ga2", "u-anon-b", "echo:guest reply", { chatId: chat, threadId: "ga1" }),
    );
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("questions")
            .select("status")
            .where("id", "=", card.id)
            .executeTakeFirstOrThrow()
        ).status === "skipped",
      20_000,
      "guest question skipped",
    );
    await settled(await convOf(anonId, chat));
  });
});

describe("network asks in IM (network ask-to-allow spec §6.4, §6.5)", () => {
  /**
   * A network ask on a run that waits on an echo approval (the echo keeps the run waiting while
   * the ask is decided), for the device owner `requestedFor`. Returns the ask's card message.
   */
  async function networkAsk(
    conn: string,
    app: string,
    chat: string,
    msg: ReturnType<typeof group>,
    /** The device owner; `starter`: the run's starter (the shared guest account for a guest). */
    requestedFor: string,
    hosts: string[],
  ) {
    im.push(conn, msg);
    const conversationId = await convOf(conn, chat);
    const echo = await waitForEvent(db, conversationId, (e) => e.type === "approval_requested");
    const echoId = (echo.payload as { approvalId: string }).approvalId;
    await waitFor(
      async () => sentTo(app, chat).find((s) => reviewLink(s)?.id === echoId),
      10_000,
      "echo approval card",
    );
    const runId = echo.runId as string;
    const owner =
      requestedFor === "starter"
        ? ((
            await db
              .selectFrom("runs")
              .select("trigger_account_id")
              .where("id", "=", runId)
              .executeTakeFirstOrThrow()
          ).trigger_account_id as string)
        : requestedFor;
    // a network ask is for the owner of a live device of the org
    const deviceId = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: owner,
        name: `Laptop ${deviceId.slice(0, 4)}`,
        provider: "local",
      })
      .execute();
    // Restore a pre-cutover pending ask and its actual delivery event. New public asks are refused.
    const ask = await withOrgScope(orgId, async () => {
      const { record, toSeq } = await k.app.get(ApprovalsService)["requestNetworkIn"]({
        orgId,
        conversationId,
        runId,
        step: 1,
        toolKey: "Bash",
        callId: `net-${randomUUID().slice(0, 8)}`,
        requestedFor: owner,
        detail: {
          deviceId,
          hosts: hosts.map((host) => ({ host, port: 443 })),
          command: "curl -fsSL https://files.slack.com/x -H 'Authorization: app-secret-1234567'",
          description: "Download the file",
          appliesAt: "next-command",
          result: { content: "curl: (56) CONNECT tunnel failed, response 403", isError: true },
        },
        scopes: ["once"],
      });
      if (toSeq !== null) await k.app.get(EventLog).notify(conversationId, toSeq);
      return record;
    });
    const cardMsg = await waitFor(
      async () => sentTo(app, chat).find((s) => reviewLink(s)?.id === ask.id),
      10_000,
      "network ask card",
    );
    await cardRecorded(db, cardMsg);
    return { conversationId, echoId, askId: ask.id, owner, cardMsg };
  }

  async function finish(echoId: string) {
    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${echoId}/decision`,
          payload: { decision: "deny" },
        })
      ).statusCode,
    ).toBe(200);
  }

  it("network requests expose only the review link and require a web decision", async () => {
    const chat = "grp-net-1";
    const { conversationId, echoId, askId, cardMsg } = await networkAsk(
      connId,
      "cli_out",
      chat,
      group("net1", "u-owner", ECHO, { chatId: chat }),
      ownerId,
      ["files.slack.com", "slack-edge.com"],
    );
    expect(reviewId(cardMsg)).toBe(askId);
    expect(JSON.stringify(cardMsg.message)).not.toContain("app-secret-1234567");

    // another member of the org clicks: only the device owner decides a network ask
    const updatesBefore = updatesOf(cardMsg.messageId).length;
    const n = im.sent.length;
    im.push(
      connId,
      cardAction(
        "net1-x",
        "u-member",
        { cardKind: "approval", cardId: askId, action: "approve", scope: "once" },
        cardMsg.target,
      ),
    );
    const reply = await waitFor(async () => im.sent.slice(n)[0], 10_000, "explanation");
    expect(reply.message.text).toBe("You can't handle this request.");
    expect(await approvalStatus(askId)).toBe("pending");
    expect(updatesOf(cardMsg.messageId)).toHaveLength(updatesBefore);

    const url = `/api/v1/orgs/${orgId}/approvals/${askId}/decision`;
    const stale = await owner({ method: "POST", url, payload: { decision: "approve" } });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "conflict" } });
    expect(await approvalStatus(askId)).toBe("pending");
    expect(updatesOf(cardMsg.messageId)).toHaveLength(updatesBefore);
    const denied = await owner({ method: "POST", url, payload: { decision: "deny" } });
    expect(denied.statusCode, denied.body).toBe(200);
    expect(await approvalStatus(askId)).toBe("denied");
    const decisions = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("action", "in", ["device.network_allowed", "device.network_denied"])
      .where(sql<boolean>`detail->>'approvalId' = ${askId}`)
      .execute();
    expect(decisions).toMatchObject([
      {
        action: "device.network_denied",
        detail: {
          via: "web",
          by: ownerId,
          scope: null,
          outcome: "denied",
          hosts: ["files.slack.com", "slack-edge.com"],
        },
      },
    ]);
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "denied",
        ),
      10_000,
      "card denied",
    );
    expect(cardOf(up)).toMatchObject({ id: askId, state: "denied", decidedBy: "Owner" });
    expect(JSON.stringify(up.message)).not.toContain("app-secret-1234567");
    await finish(echoId);
    await settled(conversationId);
  });

  it("renders a recorded public approval without making a new decision", async () => {
    const chat = "grp-net-history";
    const { conversationId, echoId, askId, cardMsg } = await networkAsk(
      connId,
      "cli_out",
      chat,
      group("net-history", "u-owner", ECHO, { chatId: chat }),
      ownerId,
      ["files.slack.com", "slack-edge.com"],
    );
    // Replay the historical row and event through the outbound worker.
    const recorded = await db
      .updateTable("approvals")
      .set({
        status: "approved",
        scope: "once",
        decided_by: ownerId,
        decided_at: new Date(),
        detail: sql`detail || '{"grantedHosts":["files.slack.com","slack-edge.com"],"outcome":"once"}'::jsonb`,
      })
      .where("org_id", "=", orgId)
      .where("id", "=", askId)
      .returning(["run_id", "call_id"])
      .executeTakeFirstOrThrow();
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conversationId, [
        {
          type: "approval_decided",
          runId: recorded.run_id,
          idemKey: `approval_decided:${askId}`,
          payload: {
            approvalId: askId,
            callId: recorded.call_id,
            decision: "approved",
            scope: "once",
            byAccountId: ownerId,
          },
        },
      ]),
    );
    const a = await db
      .selectFrom("approvals")
      .select(["scope", "detail"])
      .where("id", "=", askId)
      .executeTakeFirstOrThrow();
    expect(a.scope).toBe("once");
    expect(a.detail).toMatchObject({
      grantedHosts: ["files.slack.com", "slack-edge.com"],
      outcome: "once",
    });
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "approved",
        ),
      10_000,
      "card approved",
    );
    expect(cardOf(up)).toMatchObject({ id: askId, state: "approved", decidedBy: "Owner" });
    await finish(echoId);
    await settled(conversationId);
  });

  it("a reply from the run's starter skips the ask and the card turns skipped", async () => {
    const chat = "grp-net-2";
    const { conversationId, echoId, askId, cardMsg } = await networkAsk(
      connId,
      "cli_out",
      chat,
      group("net2", "u-owner", ECHO, { chatId: chat }),
      ownerId,
      ["files.slack.com"],
    );
    expect(reviewId(cardMsg)).toBe(askId);
    im.push(
      connId,
      group("net2-r", "u-owner", "echo:never mind", { chatId: chat, threadId: "net2" }),
    );
    await waitFor(async () => (await approvalStatus(askId)) === "skipped", 20_000, "skipped");
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "skipped",
        ),
      20_000,
      "card skipped",
    );
    expect(cardOf(up)).toMatchObject({ kind: "approval", id: askId, state: "skipped" });
    await finish(echoId);
    await settled(conversationId);
  });

  it("an anonymous guest never decides a network ask, even in their own thread for the guest account's device", async () => {
    const chat = "grp-net-anon";
    // the worst case: the ask is the shared guest account's own (a guest cannot own a device,
    // but the IM refuses before the owner check)
    const { askId, cardMsg } = await networkAsk(
      anonId,
      "cli_anon",
      chat,
      group("net3", "u-anon-a", ECHO, { chatId: chat }),
      "starter",
      ["files.slack.com"],
    );
    const n = im.sent.length;
    im.push(
      anonId,
      cardAction(
        "net3-a",
        "u-anon-a",
        { cardKind: "approval", cardId: askId, action: "approve", scope: "once" },
        cardMsg.target,
      ),
    );
    const refused = await waitFor(async () => im.sent.slice(n)[0], 10_000, "refusal");
    expect(refused.message.text).toBe("You can't handle this request.");
    expect(await approvalStatus(askId)).toBe("pending");
  });
});

describe("cards speak the requester's language (run context spec §3.4)", () => {
  it("a person whose latest web message is Chinese gets a Chinese approval card in an en org", async () => {
    const mem = await session(k, "mem");
    const web = await mem({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations`,
      payload: {
        agentId,
        message: { text: "from the web", clientMessageId: "web-zh-1", locale: "zh" },
      },
    });
    expect(web.statusCode, web.body).toBe(201);
    const chat = "dm-u-member";
    const before = sentTo("cli_out", chat).length;
    im.push(connId, dm("zh-1", "u-member", ECHO));
    const cardMsg = await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(before)
          .find((s) => reviewLink(s)?.kind === "approval"),
      10_000,
      "approval card",
    );
    expect(cardMsg.locale).toBe("zh");
    expect(cardMsg.message.text).toBe("需要你的批准");
    const card = { id: reviewId(cardMsg) };
    expect(cardOf(cardMsg)).toMatchObject({
      kind: "bind",
      purpose: "review",
      text: "需要你的批准",
    });
    await cardRecorded(db, cardMsg);
    expect(
      (
        await mem({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${card.id}/decision`,
          payload: { decision: "deny" },
        })
      ).statusCode,
    ).toBe(200);
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "denied",
        ),
      10_000,
      "card denied",
    );
    expect(up.locale).toBe("zh");
    expect((cardOf(up) as { title: string }).title).toBe("需要你的批准");
    await settled(await convOf(connId, chat));
  });
});

describe("T5a: cards are recorded before they are sent", () => {
  const cardRow = async (approvalId: string) =>
    (
      await sql<{ message_id: string | null; status: string }>`SELECT message_id, status
        FROM capybara.channel_card_messages
        WHERE connection_id = ${connId} AND card_kind = 'approval' AND card_id = ${approvalId}`.execute(
        raw,
      )
    ).rows[0];

  it("an immediate web decision waits for message_id before updating the review link", async () => {
    const chat = "dm-u-owner";
    const before = sentTo("cli_out", chat).length;
    // The platform shows the card at once but answers the send call 1 s later
    im.delayNext("/send", 1000, { onlyCards: true });
    im.push(connId, dm("t5a-1", "u-owner", ECHO));
    const cardMsg = await waitFor(
      async () =>
        sentTo("cli_out", chat)
          .slice(before)
          .find((s) => reviewLink(s)?.kind === "approval"),
      10_000,
      "approval card",
    );
    const approvalId = reviewId(cardMsg);
    // Recorded before the send: the row exists while the platform has not answered yet
    expect(await cardRow(approvalId)).toEqual({ message_id: null, status: "pending" });
    const sentBefore = im.sent.length;
    // A13 unchanged: the same card clicked in another chat, or through another connection, is refused
    const elsewhere: ChannelTarget = { chatId: "grp-t5a", chatType: "group" };
    im.push(
      connId,
      cardAction(
        "t5a-x",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        elsewhere,
      ),
    );
    im.push(
      noEditId,
      cardAction(
        "t5a-y",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        cardMsg.target,
      ),
    );
    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "approve" },
        })
      ).statusCode,
    ).toBe(200);
    await waitFor(
      async () => (await approvalStatus(approvalId)) === "approved",
      10_000,
      "approved",
    );
    const refusals = await waitFor(
      async () => {
        const r = im.sent
          .slice(sentBefore)
          .filter((s) => s.message.text === "You can't handle this request.");
        return r.length >= 2 ? r : null;
      },
      10_000,
      "refusals",
    );
    // Refusals are sent as to a group (the chat type in the click is not trusted)
    expect(refusals.map((s) => ({ appId: s.appId, target: s.target }))).toHaveLength(2);
    expect(refusals.map((s) => ({ appId: s.appId, target: s.target }))).toEqual(
      expect.arrayContaining([
        { appId: "cli_noedit", target: { chatId: chat, chatType: "group" } },
        { appId: "cli_out", target: elsewhere },
      ]),
    );
    // The card update lands on the card's message once message_id is known, never on nothing
    const up = await waitFor(
      async () =>
        updatesOf(cardMsg.messageId).find(
          (u) => (cardOf(u) as { state?: string } | undefined)?.state === "approved",
        ),
      10_000,
      "card updated",
    );
    expect(up.at - cardMsg.at).toBeGreaterThanOrEqual(900);
    const known = new Set(im.sent.map((s) => s.messageId));
    expect(im.updated.every((u) => known.has(u.messageId))).toBe(true);
    await settled(await convOf(connId, chat));
    expect(await cardRow(approvalId)).toEqual({ message_id: cardMsg.messageId, status: "sent" });
    // The approver got no refusal
    expect(
      im.sent
        .slice(sentBefore)
        .filter(
          (s) =>
            s.appId === "cli_out" &&
            chatOf(s) === chat &&
            s.message.text === "You can't handle this request.",
        ),
    ).toHaveLength(0);
    expect(sentTo("cli_out", chat).filter((s) => reviewLink(s)?.id === approvalId)).toHaveLength(1);
  });
});

describe("卡片操作：eventId 去重与缺 threadId（Ruling A26）", () => {
  it("a redelivered callback is refused once per event ID", async () => {
    const chat = "grp-evt";
    im.push(connId, group("ev1", "u-owner", ECHO, { chatId: chat }));
    const cardMsg = await waitFor(
      async () => sentTo("cli_out", chat).find((s) => reviewLink(s)?.kind === "approval"),
      15_000,
      "approval card",
    );
    const approvalId = reviewId(cardMsg);
    await cardRecorded(db, cardMsg);
    // 未绑定的人在卡片所在的群里点卡片，插件声称是私聊 → 仍按记下的群处理：只提示去私聊，不含链接
    const n0 = im.sent.length;
    im.push(
      connId,
      cardAction(
        "ev1-ghost",
        "u-ghost",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        { chatId: chat, chatType: "dm" },
      ),
    );
    const hint = await waitFor(async () => im.sent.slice(n0)[0], 10_000, "dm hint");
    expect(hint.target).toEqual(cardMsg.target);
    expect(hint.message.cards).toBeUndefined();
    expect(hint.message.text).not.toMatch(/https?:/);
    expect(hint.message.text).toMatch(/direct message/);
    const n = im.sent.length;
    const tap = {
      ...cardAction(
        "ev1-card",
        "u-owner",
        { cardKind: "approval", cardId: approvalId, action: "approve", scope: "once" },
        cardMsg.target,
      ),
      eventId: "evt-dup-1",
    } as const;
    im.push(connId, tap);
    im.push(connId, tap);
    await waitFor(
      async () => im.sent.slice(n).some((s) => s.message.text === "You can't handle this request."),
      10000,
      "callback refused",
    );
    expect(await approvalStatus(approvalId)).toBe("pending");
    expect(
      (
        await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
          payload: { decision: "approve" },
        })
      ).statusCode,
    ).toBe(200);
    await settled(await convOf(connId, chat));
    expect(
      im.sent.slice(n).filter((s) => s.message.text === "You can't handle this request."),
    ).toHaveLength(1);
  });

  it("a callback missing its thread cannot decide a guest request", async () => {
    const chat = "grp-anon-nothread";
    im.push(anonId, group("nt1", "u-anon-c", ECHO, { chatId: chat }));
    const cardMsg = await waitFor(
      async () =>
        im.sent.find(
          (s) => s.appId === "cli_anon" && chatOf(s) === chat && reviewLink(s)?.kind === "approval",
        ),
      15_000,
      "anonymous approval card",
    );
    const approvalId = reviewId(cardMsg);
    await cardRecorded(db, cardMsg);
    const n = im.sent.length;
    im.push(
      anonId,
      cardAction(
        cardMsg.messageId,
        "u-anon-c",
        { cardKind: "approval", cardId: approvalId, action: "approve" },
        { chatId: chat, chatType: "group" },
      ),
    );
    await waitFor(
      async () => im.sent.slice(n).some((s) => s.message.text === "You can't handle this request."),
      10000,
      "callback refused",
    );
    expect(await approvalStatus(approvalId)).toBe("pending");
  });
});

describe("features.cards / threads = false 的渠道（Ruling A33）", () => {
  it("卡片按 renderCardAsText 拼进正文、不传 cards；群聊回复与卡片的目标都不带 threadId", async () => {
    const chat = "grp-plain";
    im.push(plainId, group("pl1", "u-owner", ECHO, { chatId: chat }));
    const cardMsg = await waitFor(
      async () => sentTo("cli_plain", chat).find((s) => s.message.text.includes("?approval=")),
      15_000,
      "approval as text",
    );
    expect(cardMsg.message.cards).toBeUndefined();
    expect(cardMsg.message.text).toContain("https://cap.example/chat/");
    expect(sentTo("cli_plain", chat).every((s) => s.message.cards === undefined)).toBe(true);
    expect(sentTo("cli_plain", chat).every((s) => s.target.threadId === undefined)).toBe(true);
    expect(cardMsg.target).toEqual({ chatId: chat, chatType: "group" });
  });

  it("未绑定的人私聊：绑定卡片退回为文本（含绑定链接）", async () => {
    im.push(plainId, dm("pl2", "u-stranger-plain", "hello"));
    const msg = await waitFor(
      async () => sentTo("cli_plain", "dm-u-stranger-plain")[0],
      10_000,
      "bind text",
    );
    expect(msg.message.cards).toBeUndefined();
    expect(msg.message.text).toMatch(/https:\/\/cap\.example\/bind\//);
  });
});

describe("出站投递：发送失败", () => {
  // The tests below share the two connections; a failing test must not leave its `last_error`
  // behind for the next one (the reset inside each test only runs when its assertions pass).
  afterEach(async () => {
    await db
      .updateTable("channel_connections")
      .set({ last_error: null })
      .where("id", "in", [noEditId, connId])
      .execute();
  });

  it("Ruling A14：同一事件不可重试地失败 3 次 → 跳过它并提示去网页查看，之后的回复照常投递", async () => {
    const chat = "grp-poison";
    im.failNext("/send", 400, 3, undefined, undefined, undefined, chat);
    const failCount = async (c: string) =>
      Number(
        (
          await db
            .selectFrom("channel_deliveries")
            .select("fail_count")
            .where("conversation_id", "=", c)
            .executeTakeFirst()
        )?.fail_count ?? 0,
      );
    // Each push must reach the live long connection: a push while it is down is lost, and the test
    // would only time out waiting for a reply that was never asked for.
    const push = (e: Parameters<typeof im.push>[1]) =>
      expect(im.push(noEditId, e), "pushes reached a live long connection").toBe(1);
    push(group("p1", "u-owner", "echo:poison one", { chatId: chat }));
    const conv = await convOf(noEditId, chat);
    const phraseSent = () =>
      sentTo("cli_noedit", chat).some((s) => s.message.text.startsWith("A request is waiting"));
    // Each new message pulls another delivery (a retry of the stuck event) until the third
    // failure skips it. The skip is decided when that failure is counted and its notice is sent
    // just after, so a count at POISON_FAILURES already means skipped: one more message then
    // (#382) could land in the same run as "after skip", and the echo answers only the last one.
    const skipped = async () => phraseSent() || (await failCount(conv)) >= POISON_FAILURES;
    let i = 2;
    while (!(await skipped()) && i <= 5) {
      await waitFor(async () => (await failCount(conv)) >= i - 1 || phraseSent(), 15_000, "fail");
      if (await skipped()) break;
      push(group(`p${i}`, "u-owner", `echo:reply ${i}`, { chatId: chat, threadId: "p1" }));
      i++;
      // The new message pulls the next retry of the stuck event: wait for that attempt to fail
      // before pushing the next message (one failure per message).
      await waitFor(async () => (await failCount(conv)) >= i - 1 || phraseSent(), 15_000, "fail");
    }
    await waitFor(async () => phraseSent(), 15_000, "skip notice");
    // "after skip" must be the last message of whichever run answers it: wait until every earlier
    // push is in the log, since inbound events of one chat are not ordered across the queue.
    await waitFor(
      async () => {
        const r = await sql<{ n: string }>`
          SELECT count(*) AS n FROM capybara.conversation_events
          WHERE conversation_id = ${conv} AND type = 'user_message'`.execute(raw);
        return Number(r.rows[0]?.n ?? 0) >= i - 1;
      },
      15_000,
      "earlier messages logged",
    );
    push(group("p-after", "u-owner", "echo:after skip", { chatId: chat, threadId: "p1" }));
    // On a timeout the error carries the conversation's state for the next diagnosis (#382)
    await waitFor(
      async () => sentTo("cli_noedit", chat).some((s) => s.message.text === "after skip"),
      15_000,
      "later reply delivered",
    ).catch(async (err: unknown) => {
      throw new Error(`${String(err)}; pushes ${i - 1}; ${await deliveryState(conv, chat)}`);
    });
    await deliverySettled(conv);
    expect(sentTo("cli_noedit", chat).some((s) => s.message.text === "poison one")).toBe(false);
    expect(await failCount(conv)).toBe(0);
    await db
      .updateTable("channel_connections")
      .set({ last_error: null })
      .where("id", "=", noEditId)
      .execute();
  });

  it("限流（可重试）→ BullMQ 退避后重试，恰好投递一次", async () => {
    const chat = "grp-rl";
    im.failNext("/send", 429, 2, 100, undefined, undefined, chat);
    im.push(connId, group("r1", "u-owner", "echo:rate limited reply", { chatId: chat }));
    const conv = await convOf(connId, chat);
    await deliverySettled(conv);
    const msgs = sentTo("cli_out", chat).filter((s) => finalText(s) === "rate limited reply");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.target.threadId).toBe("r1");
    const c = await db
      .selectFrom("channel_connections")
      .select("last_error")
      .where("id", "=", connId)
      .executeTakeFirstOrThrow();
    expect(c.last_error).toBeNull();
  });

  it("Ruling A22：定稿时编辑草稿被平台拒绝 → 改发一条完整的新消息，不计毒事件、不记 last_error", async () => {
    const chat = "grp-edit-rejected";
    // 草稿只发一次、流式 < 1s 不会有中间更新：第一次更新就是定稿
    im.failNext("/update", 400, 1, undefined, undefined, undefined, chat);
    im.push(connId, group("er1", "u-owner", "slow:50:Draft then rejected", { chatId: chat }));
    const conv = await convOf(connId, chat);
    await deliverySettled(conv);
    const msgs = sentTo("cli_out", chat);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.message.text).toBe("Draft then rejected");
    expect(updatesOf(msgs[0]?.messageId as string)).toEqual([]);
    expect(await failCountOf(conv)).toBe(0);
    expect(await lastError(connId)).toBeNull();
  });

  it("流式中途编辑草稿被拒 → 不再编辑它，定稿时改发一条完整的新消息（不计毒事件）", async () => {
    const chat = "grp-mid-rejected";
    // 草稿之后的第一次编辑（流式中途，约 1s 后）被拒
    im.failNext("/update", 400, 1, undefined, undefined, undefined, chat);
    im.push(connId, group("mr1", "u-owner", `slow:150:${LONG}`, { chatId: chat }));
    const conv = await convOf(connId, chat);
    await deliverySettled(conv);
    const msgs = sentTo("cli_out", chat);
    expect(msgs).toHaveLength(2);
    expect(LONG.startsWith(msgs[0]?.message.text as string)).toBe(true);
    expect(updatesOf(msgs[0]?.messageId as string)).toEqual([]);
    expect(msgs[1]?.message.text).toBe(LONG);
    expect(await failCountOf(conv)).toBe(0);
    expect(await lastError(connId)).toBeNull();
  });

  it("草稿已不能编辑时运行失败 → 失败说明作为新消息发出（不静默跳过）", async () => {
    const chat = "grp-broken-fail";
    // 草稿之后的第一次编辑（流式中途）被拒；随后模型报错、运行失败（没有 assistant_message）
    im.failNext("/update", 400, 1, undefined, undefined, undefined, chat);
    im.push(
      connId,
      group("bf1", "u-owner", "slowfail:400:abcdefghijklmnopqrstuvwx", { chatId: chat }),
    );
    const conv = await convOf(connId, chat);
    await waitForEvent(db, conv, (e) => e.type === "run_failed", 15_000, "run_failed");
    await waitFor(
      async () =>
        sentTo("cli_out", chat).some((s) =>
          s.message.text.startsWith("Sorry, something went wrong"),
        ),
      15_000,
      "failure marker as a new message",
    );
    await deliverySettled(conv);
    const msgs = sentTo("cli_out", chat);
    expect(msgs).toHaveLength(2);
    expect(updatesOf(msgs[0]?.messageId as string)).toEqual([]);
  });

  it("N4：草稿编辑与改发的新消息都被拒绝 → 同一事件第 3 次失败时跳过，跳过前尽力收尾草稿（失败说明）", async () => {
    const chat = "grp-poison-draft";
    im.push(connId, group("pd1", "u-owner", "slow:50:Poisoned draft text", { chatId: chat }));
    const draft = await waitFor(async () => sentTo("cli_out", chat)[0], 10_000, "draft");
    // 之后 3 次定稿（编辑草稿 + 改发新消息）都被平台拒绝；第 4 次编辑（收尾草稿）与提示放行
    im.failNext("/update", 400, 3, undefined, undefined, undefined, chat);
    im.failNext("/send", 400, 3, undefined, undefined, undefined, chat);
    const conv = await convOf(connId, chat);
    const notice = () =>
      sentTo("cli_out", chat).some((s) => s.message.text.startsWith("A request is waiting"));
    let n = 2;
    while (!notice() && n <= 5) {
      // Each rejection of the stuck event is counted in fail_count; wait for the previous
      // attempt before pushing the next message (the skip notice ends the round).
      await waitFor(
        async () => notice() || (await failCountOf(conv)) >= n - 1,
        15_000,
        "rejected finalization",
      );
      if (notice()) break;
      im.push(
        connId,
        group(`pd${n}`, "u-owner", `echo:more ${n}`, { chatId: chat, threadId: "pd1" }),
      );
      n++;
    }
    await waitFor(async () => notice(), 15_000, "skip notice");
    await waitFor(
      async () => finalText(draft).includes("Sorry, something went wrong"),
      10_000,
      "draft closed before the skip",
    );
    await deliverySettled(conv);
    expect(sentTo("cli_out", chat).some((s) => s.message.text === "Poisoned draft text")).toBe(
      false,
    );
    await db
      .updateTable("channel_connections")
      .set({ last_error: null })
      .where("id", "=", connId)
      .execute();
  });

  it("Ruling A22：reason = auth → 记连接 last_error、停止本轮，不计毒事件（连续失败也不跳过）；凭据恢复后照常投递", async () => {
    const chat = "grp-auth";
    im.failNext("/send", 403, 3, undefined, "auth", undefined, chat);
    im.push(noEditId, group("au1", "u-owner", "echo:after auth", { chatId: chat }));
    const conv = await convOf(noEditId, chat);
    // The connection is shared with the other delivery tests: wait for the error this test causes,
    // not for any error the connection may still carry from an earlier exchange.
    const err = await waitFor(
      async () => {
        const e = await lastError(noEditId);
        return e?.includes("403") ? e : undefined;
      },
      15_000,
      "last_error 403",
    );
    expect(err).toMatch(/403/);
    const delivered = () => sentTo("cli_noedit", chat).some((s) => s.message.text === "after auth");
    // Each new message pulls one retry of the stuck event; auth stops the round without a poison
    // count, so the marker is the message itself reaching the conversation log.
    const logged = async (text: string) =>
      (await eventsOf(db, conv)).some((e) => {
        if (e.type !== "user_message") return false;
        const block = e.payload.content[0];
        return block?.type === "text" && block.text === text;
      });
    // 每条新消息触发一次续投；按毒事件计数的话第 3 次失败就会跳过它
    let n = 2;
    while (!delivered() && n <= 6) {
      const text = `echo:auth more ${n}`;
      im.push(noEditId, group(`au${n}`, "u-owner", text, { chatId: chat, threadId: "au1" }));
      n++;
      await waitFor(async () => logged(text), 15_000, "message logged");
    }
    await waitFor(async () => delivered(), 15_000, "delivered after the credentials recovered");
    await deliverySettled(conv);
    expect(
      sentTo("cli_noedit", chat).some((s) => s.message.text.startsWith("A request is waiting")),
    ).toBe(false);
    expect(await failCountOf(conv)).toBe(0);
    await db
      .updateTable("channel_connections")
      .set({ last_error: null })
      .where("id", "=", noEditId)
      .execute();
  });

  it("Ruling A22：reason = target_gone（机器人被移出群）→ 停止本轮，不计毒事件、不记 last_error", async () => {
    const chat = "grp-gone";
    im.failNext("/send", 403, 1, undefined, "target_gone", undefined, chat);
    im.push(noEditId, group("tg1", "u-owner", "echo:bot was removed", { chatId: chat }));
    const conv = await convOf(noEditId, chat);
    // 同一运行之后的事件触发新任务重投（平台这次放行）：恰好投递一次
    await waitFor(
      async () => sentTo("cli_noedit", chat).some((s) => s.message.text === "bot was removed"),
      15_000,
      "delivered on a later job",
    );
    await deliverySettled(conv);
    expect(
      sentTo("cli_noedit", chat).filter((s) => s.message.text === "bot was removed"),
    ).toHaveLength(1);
    expect(await failCountOf(conv)).toBe(0);
    expect(await lastError(noEditId)).toBeNull();
  });

  it("target_gone 的失败请求很慢：同一运行的后续事件在它持锁期间到达（其任务直接结束），结束时复核补投", async () => {
    const chat = "grp-gone-slow";
    // 失败响应推迟 2 秒：运行在此期间跑完，后续事件的投递任务都见锁被占直接结束（CI 负载下的时序）
    im.failNext("/send", 403, 1, undefined, "target_gone", 2000, chat);
    im.push(noEditId, group("tgs1", "u-owner", "echo:removed while slow", { chatId: chat }));
    const conv = await convOf(noEditId, chat);
    await waitFor(
      async () => sentTo("cli_noedit", chat).some((s) => s.message.text === "removed while slow"),
      15_000,
      "delivered by the follow-up after the stopped job",
    );
    await deliverySettled(conv);
    expect(
      sentTo("cli_noedit", chat).filter((s) => s.message.text === "removed while slow"),
    ).toHaveLength(1);
    expect(await failCountOf(conv)).toBe(0);
    expect(await lastError(noEditId)).toBeNull();
  });

  it("不可重试 → 记连接 last_error，停止本轮；会话后续事件触发续投，消息恰好投递一次", async () => {
    const chat = "grp-fatal";
    im.failNext("/send", 400, 1, undefined, undefined, undefined, chat);
    im.push(connId, group("f1", "u-owner", "echo:delivered later", { chatId: chat }));
    const conv = await convOf(connId, chat);
    // The shared connection may still carry an earlier exchange's error: wait for this one's 400.
    const err = await waitFor(
      async () => {
        const e = await lastError(connId);
        return e?.includes("400") ? e : undefined;
      },
      15_000,
      "last_error 400",
    );
    expect(err).toMatch(/400/);
    // 不需要等下一条消息：同一运行之后写入的事件就会触发新任务从 last_seq 续投
    await waitFor(
      async () => sentTo("cli_out", chat).some((s) => finalText(s) === "delivered later"),
      15_000,
      "delivered on a later job",
    );
    await deliverySettled(conv);
    expect(sentTo("cli_out", chat).filter((s) => finalText(s) === "delivered later")).toHaveLength(
      1,
    );
    await db
      .updateTable("channel_connections")
      .set({ last_error: null })
      .where("id", "=", connId)
      .execute();
  });
});
