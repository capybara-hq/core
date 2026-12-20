import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelInbound } from "../../src/channels/inbound.js";
import { ChannelJobs } from "../../src/channels/jobs.js";
import { CHANNEL_QUEUE_NAME, idempotencyKey, inboundJobId } from "../../src/channels/outbound.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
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
} from "../helpers/runs.js";

const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);
const SOURCE = "chan-mini:t1";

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
let queue: Queue;
let sandboxRoot: string;
/**
 * The client the queue above uses. A queue given a client does not close it, so afterAll quits it
 * before Redis stops: an open client without an error listener reports "[ioredis] Unhandled error
 * event" on every reconnect, which can land after Vitest tore the worker down.
 */
const redisClients: Redis[] = [];
const redisClient = (): Redis => {
  const c = new Redis(rd.url);
  redisClients.push(c);
  return c;
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-inbound-env-"));
  im = await startFakeChannelServer({ dedupeSends: false });
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CHAN_MINI, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        // the phrases name the platform by platform.name
        platform: { name: "Acme Agents" },
        // one replica, no takeover: a lease long enough that a stalled event loop does not
        // lose it and drop the long connection (2 s did under load)
        channels: { scanIntervalMs: 100, leaseTtlMs: 10_000 },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  queue = new Queue(CHANNEL_QUEUE_NAME, { connection: redisClient() });
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" })).id;
  const outsider = await accounts.createLocal({ login: "out", password: PW, displayName: "Out" });
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  agentId = await createAgent(owner, orgId);
  // 外部身份：owner ↔ u-owner（成员），outsider ↔ u-out（不是该组织成员）
  for (const [ext, acct] of [
    ["u-owner", ownerId],
    ["u-out", outsider.id],
    ["u-race", ownerId],
    ["u-retry", ownerId],
    ["u-redeliver-pending", ownerId],
    ["u-redeliver-done", ownerId],
  ] as const) {
    await sql`INSERT INTO capybara.identities (source, external_id, account_id)
      VALUES (${SOURCE}, ${ext}, ${acct})`.execute(raw);
  }
  const en = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/chan-mini`,
    payload: { enabled: true },
  });
  expect(en.statusCode).toBe(200);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/channels`,
    payload: {
      plugin: "chan-mini",
      name: "Bot",
      agentId,
      config: { platformUrl: im.url, appId: "cli_1", appSecret: "app-secret-1234567" },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  connId = (res.json() as { channel: { id: string } }).channel.id;
  await waitFor(async () => im.active(connId).length === 1, 10_000, "long connection");
});

afterAll(async () => {
  await queue?.close();
  await Promise.all(redisClients.splice(0).map((c) => c.quit()));
  await k?.close();
  await im?.stop();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

interface ThreadRow {
  chat_id: string;
  thread_key: string;
  account_id: string | null;
  conversation_id: string;
  archived_at: Date | null;
}

const threads = async (): Promise<ThreadRow[]> =>
  (
    await sql<ThreadRow>`SELECT chat_id, thread_key, account_id, conversation_id, archived_at
      FROM capybara.channel_threads WHERE connection_id = ${connId} ORDER BY created_at`.execute(
      raw,
    )
  ).rows;

const userMessages = async (conversationId: string) =>
  (await eventsOf(db, conversationId)).filter((e) => e.type === "user_message");

/**
 * 等到机器人在第 n 条（从 0 计）之后发往 `chatId` 的第一条消息。按 chat 过滤：出站投递会把此前对话的模型回复
 * 异步投到别的 chat，不能假设下一条就是要等的那条。`pred` 进一步筛选（同一 chat 里也可能有迟到的模型回复）。
 */
const sentAfter = async (
  n: number,
  chatId: string,
  pred: (s: FakeChannelSent) => boolean = () => true,
) =>
  waitFor(
    async () => im.sent.slice(n).find((s) => s.target.chatId === chatId && pred(s)),
    10_000,
    `reply to ${chatId}`,
  );

/** 该消息的入站任务（Ruling A21：onEvent 只入队，worker 处理）已处理完。 */
const processed = async (messageId: string) =>
  (await queue.getJobState(inboundJobId(connId, messageId))) === "completed";

/**
 * 推送一条消息，等它被处理完：它之后再推一条哨兵（未绑定私聊 → 必回绑定卡片）并等哨兵的回复——插件逐条调用
 * onEvent，哨兵入队时前一条（含平台重投）的 onEvent 已返回；入站任务并发处理，所以还要等前一条的任务处理完。
 */
let sentinel = 0;
async function pushAndSettle(e: Parameters<FakeChannelServer["push"]>[1]): Promise<void> {
  expect(im.push(connId, e)).toBe(1);
  const before = im.sent.length;
  sentinel++;
  im.push(connId, dm(`sentinel-${sentinel}`, `nobody-${sentinel}`, "hi"));
  await waitFor(
    async () => im.sent.slice(before).some((s) => s.target.chatId === `dm-nobody-${sentinel}`),
    10_000,
    "sentinel reply",
  );
  const id = (e as { messageId: string }).messageId;
  await waitFor(() => processed(id), 10_000, `inbound job ${id}`);
}

describe("渠道入站", () => {
  it("未绑定的私聊 → 回绑定卡片（英文缺省），不建对话", async () => {
    const n = im.sent.length;
    im.push(connId, dm("m-unbound", "u-stranger", "hello"));
    const s = await sentAfter(n, "dm-u-stranger");
    expect(s?.target).toEqual({ chatId: "dm-u-stranger", chatType: "dm" });
    const card = s?.message.cards?.[0];
    expect(card?.kind).toBe("bind");
    expect(card && "url" in card && card.url).toMatch(/^https:\/\/cap\.example\/bind\/cap_bind_/);
    expect(s?.message.text).toMatch(/link your Acme Agents account/);
    // Ruling A22：组织语言随发送交给插件
    expect(s?.locale).toBe("en");
    // 入站回复带幂等键（任务重试不重复回复）：由 "<连接>-<消息 id>-reply" 哈希而来
    expect(s?.idempotencyKey).toBe(idempotencyKey(`${connId}-m-unbound-reply`));
    expect(await threads()).toEqual([]);
  });

  it("已绑定成员的私聊 → 建对话写入用户消息；平台重投同一条只写一次", async () => {
    await pushAndSettle(dm("m1", "u-owner", "first"));
    const [t] = await threads();
    expect(t).toMatchObject({
      chat_id: "dm-u-owner",
      thread_key: "dm:u-owner",
      account_id: ownerId,
    });
    const conv = t?.conversation_id as string;
    const conversation = await db
      .selectFrom("conversations")
      .select(["account_id", "agent_id", "org_id"])
      .where("id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(conversation).toEqual({ account_id: ownerId, agent_id: agentId, org_id: orgId });
    // 重投
    await pushAndSettle(dm("m1", "u-owner", "first"));
    await pushAndSettle(dm("m2", "u-owner", "second"));
    const msgs = await userMessages(conv);
    expect(msgs.map((m) => (m.payload as { clientMessageId?: string }).clientMessageId)).toEqual([
      `${connId}:m1`,
      `${connId}:m2`,
    ]);
    // run context spec §7: a bound person is named by their account, with the org's defaults
    // for zone and language (no browser in an IM)
    expect(msgs[0]?.payload).toMatchObject({
      sender: { name: "Owner", role: "owner" },
      timeZone: "UTC",
      locale: "en",
    });
    expect(await threads()).toHaveLength(1);
    const delivery = await sql<{ connection_id: string; target: unknown }>`
      SELECT connection_id, target FROM capybara.channel_deliveries WHERE conversation_id = ${conv}`.execute(
      raw,
    );
    expect(delivery.rows).toEqual([
      { connection_id: connId, target: { chatId: "dm-u-owner", chatType: "dm" } },
    ]);
  });

  it("群聊未 @ 机器人 → 忽略；@ 后按话题建对话，同一话题续用", async () => {
    const before = (await threads()).length;
    await pushAndSettle(group("g0", "u-owner", "chit-chat", { mentionsBot: false }));
    expect(await threads()).toHaveLength(before);
    await pushAndSettle(group("g1", "u-owner", "@bot help"));
    const t = (await threads()).find((r) => r.chat_id === "grp-1");
    expect(t).toMatchObject({ thread_key: "g1", account_id: ownerId });
    await pushAndSettle(group("g2", "u-owner", "@bot more", { threadId: "g1" }));
    expect((await threads()).filter((r) => r.chat_id === "grp-1")).toHaveLength(1);
    expect(await userMessages(t?.conversation_id as string)).toHaveLength(2);
  });

  it("私聊 /new → 归档当前对话并回「已开始新对话」（组织语言 zh）；下一条进新对话", async () => {
    const res = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { locale: "zh" },
    });
    expect(res.statusCode).toBe(200);
    const old = (await threads()).find((r) => r.thread_key === "dm:u-owner" && !r.archived_at);
    const n = im.sent.length;
    im.push(connId, dm("m-new", "u-owner", "/new"));
    const s = await sentAfter(
      n,
      "dm-u-owner",
      (x) => x.message.cards === undefined && x.message.text === "已开始新对话",
    );
    expect(s?.message.text).toBe("已开始新对话");
    expect(s?.locale).toBe("zh");
    await pushAndSettle(dm("m3", "u-owner", "fresh start"));
    const dmRows = (await threads()).filter((r) => r.thread_key === "dm:u-owner");
    expect(dmRows).toHaveLength(2);
    expect(
      dmRows.find((r) => r.conversation_id === old?.conversation_id)?.archived_at,
    ).not.toBeNull();
    const live = dmRows.find((r) => r.archived_at === null);
    expect(live?.conversation_id).not.toBe(old?.conversation_id);
    expect(await userMessages(live?.conversation_id as string)).toHaveLength(1);
    // 恢复英文
    await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { locale: "en" },
    });
  });

  it("群里未绑定的人 @ 机器人 → 只回「请私聊绑定」，群里不发卡片、不出现链接", async () => {
    const n = im.sent.length;
    im.push(connId, group("g-unbound", "u-grp-stranger", "@bot hi", { chatId: "grp-2" }));
    const s = await sentAfter(n, "grp-2");
    expect(s?.target).toEqual({ chatId: "grp-2", chatType: "group", threadId: "g-unbound" });
    expect(s?.message.text).toMatch(/direct message/);
    expect(s?.message.cards ?? []).toEqual([]);
    expect(JSON.stringify(s)).not.toMatch(/https?:\/\//);
    expect((await threads()).filter((r) => r.chat_id === "grp-2")).toEqual([]);
  });

  it("同一话题的首条消息并发到达 → 只有一条话题行，没有遗留的空会话", async () => {
    const convCount = async () =>
      (
        await db
          .selectFrom("conversations")
          .select("id")
          .where("account_id", "=", ownerId)
          .execute()
      ).length;
    const before = await convCount();
    await Promise.all(
      ["race-1", "race-2", "race-3"].map((m) =>
        k.app.get(ChannelInbound).handle(connId, dm(m, "u-race", `hello ${m}`)),
      ),
    );
    const rows = (await threads()).filter((r) => r.chat_id === "dm-u-race");
    expect(rows).toHaveLength(1);
    expect(await convCount()).toBe(before + 1);
    expect(await userMessages(rows[0]?.conversation_id as string)).toHaveLength(3);
  });

  it("已绑定但不是成员（bind 策略）→ 回提示，不借用任何人的身份", async () => {
    const n = im.sent.length;
    im.push(connId, dm("m-out", "u-out", "let me in"));
    const s = await sentAfter(n, "dm-u-out");
    expect(s?.message.text).toMatch(/not a member/);
    expect(s?.message.cards ?? []).toEqual([]);
    expect((await threads()).filter((r) => r.chat_id === "dm-u-out")).toEqual([]);
  });

  it("匿名策略：agent 全组织可见 → 用该组织唯一的匿名访客（guest 成员）；否则回提示", async () => {
    const p = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/channels/${connId}`,
      payload: { unboundPolicy: "anonymous" },
    });
    expect(p.statusCode).toBe(200);
    await pushAndSettleAnon(dm("a1", "anon-1", "hi", "t1", { displayName: "  张三 " }));
    await pushAndSettleAnon(dm("a2", "anon-2", "hi"));
    const rows = (await threads()).filter((r) => r.chat_id.startsWith("dm-anon-"));
    expect(rows).toHaveLength(2);
    // run context spec §7: an anonymous guest is named by their IM profile name, else generically
    const senders = await Promise.all(
      ["dm-anon-1", "dm-anon-2"].map(async (chat) => {
        const row = rows.find((r) => r.chat_id === chat);
        const [first] = await userMessages(row?.conversation_id as string);
        return (first?.payload as { sender?: unknown } | undefined)?.sender;
      }),
    );
    expect(senders).toEqual([
      { name: "张三", role: "guest", anonymous: true },
      { name: "Anonymous guest", role: "guest", anonymous: true },
    ]);
    expect(rows.every((r) => r.account_id === null)).toBe(true);
    const owners = await db
      .selectFrom("conversations")
      .select("account_id")
      .where(
        "id",
        "in",
        rows.map((r) => r.conversation_id),
      )
      .execute();
    const anonIds = [...new Set(owners.map((o) => o.account_id))];
    expect(anonIds).toHaveLength(1);
    const anon = anonIds[0] as string;
    expect(anon).not.toBe(ownerId);
    const m = await db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", anon)
      .executeTakeFirst();
    expect(m?.role).toBe("guest");
    const acct = await db
      .selectFrom("accounts")
      .select("status")
      .where("id", "=", anon)
      .executeTakeFirst();
    expect(acct?.status).toBe("active");
    const logins = await db
      .selectFrom("identities")
      .select("source")
      .where("account_id", "=", anon)
      .execute();
    expect(logins).toEqual([]);

    // agent 改为私有 → 匿名访客不可用
    const priv = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
      payload: { visibility: "private" },
    });
    expect(priv.statusCode, priv.body).toBe(200);
    const n = im.sent.length;
    im.push(connId, dm("a3", "anon-3", "hi"));
    const s = await sentAfter(n, "dm-anon-3");
    expect(s?.message.text).toMatch(/anonymous/i);
    expect((await threads()).filter((r) => r.chat_id === "dm-anon-3")).toEqual([]);
    await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
      payload: { visibility: "org" },
    });
  });
});

describe("入站持久化（Ruling A21）", () => {
  it("处理中途失败（用户消息已写入之后）→ 入站任务由队列重试，消息只写一次、投递目标补上", async () => {
    // 注入一次失败：话题 dm-u-retry 的第一次投递目标写入抛错（序列不随事务回滚，只失败一次）
    await sql`CREATE SEQUENCE public.w2_inbound_fail`.execute(raw);
    // The trigger runs as the serving login, which needs usage of this test-only sequence.
    await sql`DO $$ BEGIN
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'capybara_runtime') THEN
        GRANT USAGE ON SEQUENCE public.w2_inbound_fail TO capybara_runtime;
      END IF;
    END $$`.execute(raw);
    await sql
      .raw(
        `CREATE OR REPLACE FUNCTION public.w2_inbound_fail() RETURNS trigger AS $$
        BEGIN
          IF NEW.target->>'chatId' = 'dm-u-retry' AND nextval('public.w2_inbound_fail') = 1 THEN
            RAISE EXCEPTION 'injected failure';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`,
      )
      .execute(raw);
    await sql
      .raw(
        `CREATE TRIGGER w2_inbound_fail BEFORE INSERT ON capybara.channel_deliveries
        FOR EACH ROW EXECUTE FUNCTION public.w2_inbound_fail()`,
      )
      .execute(raw);
    try {
      expect(im.push(connId, dm("retry-1", "u-retry", "please retry"))).toBe(1);
      const conv = await waitFor(
        async () =>
          (
            await sql<{ conversation_id: string }>`SELECT d.conversation_id
              FROM capybara.channel_deliveries d WHERE d.target->>'chatId' = 'dm-u-retry'`.execute(
              raw,
            )
          ).rows[0]?.conversation_id,
        20_000,
        "delivery target after retry",
      );
      const tries = await sql<{ last_value: string }>`SELECT last_value
        FROM public.w2_inbound_fail`.execute(raw);
      expect(Number(tries.rows[0]?.last_value)).toBeGreaterThanOrEqual(2);
      await waitFor(() => processed("retry-1"), 10_000, "retry job completed");
      const msgs = await userMessages(conv);
      expect(msgs.map((m) => (m.payload as { clientMessageId?: string }).clientMessageId)).toEqual([
        `${connId}:retry-1`,
      ]);
      expect((await threads()).filter((r) => r.chat_id === "dm-u-retry")).toHaveLength(1);
    } finally {
      await sql
        .raw(`DROP TRIGGER IF EXISTS w2_inbound_fail ON capybara.channel_deliveries`)
        .execute(raw);
      await sql`DROP FUNCTION public.w2_inbound_fail()`.execute(raw);
      await sql`DROP SEQUENCE public.w2_inbound_fail`.execute(raw);
    }
  });

  it("回复时插件报不可重试的 target_gone → 入站任务直接失败，不重试", async () => {
    // 未绑定策略为 bind：未绑定的私聊必回绑定卡片（前面的用例可能留下了 anonymous）
    const p = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/channels/${connId}`,
      payload: { unboundPolicy: "bind" },
    });
    expect(p.statusCode).toBe(200);
    // Only the reply to this chat fails: a delivery of an earlier test's model reply may still be
    // on its way, and an unscoped failure would hit it instead (the reply then goes out, the job
    // completes and this wait never sees "failed").
    im.failNext("/send", 403, 1, undefined, "target_gone", undefined, "dm-u-gone");
    expect(im.push(connId, dm("gone-1", "u-gone", "hi"))).toBe(1);
    await waitFor(
      async () => (await queue.getJobState(inboundJobId(connId, "gone-1"))) === "failed",
      8_000,
      "job failed without retry",
    );
    const job = await queue.getJob(inboundJobId(connId, "gone-1"));
    expect(job?.attemptsMade).toBe(1);
    await sleep(1500);
    expect(im.sent.filter((x) => x.target.chatId === "dm-u-gone")).toEqual([]);
  });

  it("onEvent 只去重并入队：平台重投同一条消息只排一个任务、只写一次", async () => {
    await k.app.get(ChannelInbound).onEvent(connId, dm("enq-1", "u-race", "hello"));
    await k.app.get(ChannelInbound).onEvent(connId, dm("enq-1", "u-race", "hello"));
    await waitFor(() => processed("enq-1"), 10_000, "job completed");
    await sleep(300);
    const r = await sql`SELECT 1 FROM capybara.conversation_events
      WHERE payload->>'clientMessageId' = ${`${connId}:enq-1`}`.execute(raw);
    expect(r.rows).toHaveLength(1);
  });
});

describe("发言人资料与外部租户（Ruling A22）", () => {
  const setPolicy = async (unboundPolicy: "bind" | "anonymous") => {
    const p = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/channels/${connId}`,
      payload: { unboundPolicy },
    });
    expect(p.statusCode).toBe(200);
  };
  const bindTokenOf = (s: FakeChannelSent | undefined) => {
    const card = s?.message.cards?.[0];
    const url = card && "url" in card ? String(card.url) : "";
    return url.slice(url.indexOf("/bind/") + "/bind/".length);
  };

  it("绑定确认页显示平台给的显示名；没有显示名时回落到 externalId", async () => {
    await setPolicy("bind");
    let n = im.sent.length;
    im.push(connId, dm("dn-1", "u-named", "hi", "t1", { displayName: "Named Person" }));
    const named = await sentAfter(n, "dm-u-named");
    const peek = await owner({ method: "GET", url: `/api/v1/bind/${bindTokenOf(named)}` });
    expect(peek.statusCode, peek.body).toBe(200);
    expect((peek.json() as { binding: { displayName: string } }).binding.displayName).toBe(
      "Named Person",
    );
    n = im.sent.length;
    im.push(connId, dm("dn-2", "u-plain", "hi"));
    const plain = await sentAfter(n, "dm-u-plain");
    const peek2 = await owner({ method: "GET", url: `/api/v1/bind/${bindTokenOf(plain)}` });
    expect((peek2.json() as { binding: { displayName: string } }).binding.displayName).toBe(
      "u-plain",
    );
  });

  it("匿名策略下，租户与连接不同的发言人（外部联系人）只能绑定，不按匿名访客处理", async () => {
    await setPolicy("anonymous");
    try {
      const n = im.sent.length;
      im.push(connId, dm("ext-1", "u-ext", "hi", "t2"));
      const s = await sentAfter(n, "dm-u-ext");
      expect(s?.message.cards?.[0]?.kind).toBe("bind");
      await waitFor(() => processed("ext-1"), 10_000, "ext job");
      expect((await threads()).filter((r) => r.chat_id === "dm-u-ext")).toEqual([]);
    } finally {
      await setPolicy("bind");
    }
  });
});

/** 匿名策略下没有「必回」的哨兵：等该消息出现在某个对话里。 */
async function pushAndSettleAnon(e: Parameters<FakeChannelServer["push"]>[1]): Promise<void> {
  expect(im.push(connId, e)).toBe(1);
  const id = (e as { messageId: string }).messageId;
  await waitFor(
    async () => {
      const r = await sql`SELECT 1 FROM capybara.conversation_events
        WHERE payload->>'clientMessageId' = ${`${connId}:${id}`}`.execute(raw);
      return r.rows.length > 0;
    },
    10_000,
    `message ${id}`,
  );
}

describe("/device: the IM default device", () => {
  /**
   * Sends a direct message and returns the bot's reply to it, matched by the reply's idempotency
   * key: model replies of earlier conversations are delivered to the same chat asynchronously and
   * may land first, which would hand back the wrong text before the command took effect.
   */
  const sendDm = async (id: string, text: string): Promise<string> => {
    const n = im.sent.length;
    const key = idempotencyKey(`${connId}-${id}-reply`);
    im.push(connId, dm(id, "u-owner", text));
    const s = await sentAfter(n, "dm-u-owner", (x) => x.idempotencyKey === key);
    return s.message.text ?? "";
  };
  const newDevice = async (name: string): Promise<string> => {
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/devices`,
      payload: { name },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { device: { id: string } }).device.id;
  };
  const liveConversation = async () =>
    (await threads()).filter((r) => r.thread_key === "dm:u-owner" && r.archived_at === null)[0]
      ?.conversation_id as string;
  const deviceOf = async (conversationId: string) =>
    (
      await db
        .selectFrom("conversations")
        .select("device_id")
        .where("id", "=", conversationId)
        .executeTakeFirstOrThrow()
    ).device_id;
  const defaultDevice = async () =>
    (
      await db
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", orgId)
        .where("owner_account_id", "=", ownerId)
        .where("is_default", "=", true)
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;

  let lab: string;
  beforeAll(async () => {
    lab = await newDevice("Lab");
  });
  beforeEach(async () => {
    await db.deleteFrom("device_defaults").where("account_id", "=", ownerId).execute();
  });

  it("/device lists devices in a direct message", async () => {
    const text = await sendDm("env-1", "/device");
    expect(text).toContain("Your devices:");
    expect(text).toContain("- Personal (current)");
    expect(text).toContain("- Lab");
    expect(text).not.toContain("- Lab (current)");
  });

  it("/device <name> sets the IM default for the next thread", async () => {
    expect(await sendDm("env-2", "/device lab")).toBe(
      "Your next new conversation will use the device \u201cLab\u201d; send /new to start one.",
    );
    const row = await db
      .selectFrom("device_defaults")
      .select("device_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", ownerId)
      .executeTakeFirstOrThrow();
    expect(row.device_id).toBe(lab);
    expect(await sendDm("env-3", "/device")).toContain("- Lab (current)");
    // the unknown name lists what exists and changes nothing
    expect(await sendDm("env-4", "/device nope")).toContain("No device named \u201cnope\u201d");
    // a new IM thread is bound to the IM default
    await sendDm("env-5", "/new");
    await pushAndSettle(dm("env-6", "u-owner", "hello"));
    expect(await deviceOf(await liveConversation())).toBe(lab);
    // the default device answers to its display name
    await sendDm("env-7", "/device Personal");
    await sendDm("env-8", "/new");
    await pushAndSettle(dm("env-9", "u-owner", "again"));
    expect(await deviceOf(await liveConversation())).toBe(await defaultDevice());
  });

  it("a device named Personal wins over the default's alias", async () => {
    const named = await newDevice("Personal");
    try {
      await sendDm("env-10", "/device personal");
      const row = await db
        .selectFrom("device_defaults")
        .select("device_id")
        .where("account_id", "=", ownerId)
        .executeTakeFirstOrThrow();
      expect(row.device_id).toBe(named);
    } finally {
      await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}/devices/${named}` });
    }
  });

  it("/device <name> for an unavailable device says so", async () => {
    const old = await newDevice("Old");
    try {
      // its files are kept by a provider that is not the current one
      await sql`INSERT INTO capybara.device_instances
          (device_id, org_id, provider, fs_handle, fs_status)
        VALUES (${old}, ${orgId}, 'sandbox-old', '{"id":"fs-old"}'::jsonb, 'ready')`.execute(raw);
      const text = await sendDm("env-11", "/device old");
      expect(text).toContain("The device \u201cOld\u201d is unavailable");
      expect(text).toContain("- Lab");
      expect(text).not.toContain("- Old");
      const row = await db
        .selectFrom("device_defaults")
        .select("device_id")
        .where("account_id", "=", ownerId)
        .executeTakeFirst();
      expect(row).toBeUndefined();
    } finally {
      await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}/devices/${old}` });
    }
  });

  it("/device in a group is posted as a normal message", async () => {
    const before = (await threads()).length;
    const sent = im.sent.length;
    await pushAndSettle(group("g-env", "u-owner", "@bot /device lab"));
    const t = (await threads()).find((r) => r.thread_key === "g-env");
    expect((await threads()).length).toBe(before + 1);
    const messages = await userMessages(t?.conversation_id as string);
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages[0])).toContain("/device lab");
    expect(
      im.sent
        .slice(sent)
        .some((x) => /Your devices|Your next new conversation/.test(x.message.text ?? "")),
    ).toBe(false);
    expect(await db.selectFrom("device_defaults").selectAll().execute()).toHaveLength(0);
  });
});

describe("IM sender time zone and language (run context spec §3.4)", () => {
  /** The latest user message of the owner's live direct-message thread. */
  const lastDmMessage = async () => {
    const t = (await threads()).find((r) => r.thread_key === "dm:u-owner" && !r.archived_at);
    const msgs = await userMessages(t?.conversation_id as string);
    return msgs[msgs.length - 1]?.payload as { timeZone?: string; locale?: string };
  };

  it("what the platform gives for the sender is recorded on the message, normalized", async () => {
    await pushAndSettle(
      dm("tz-1", "u-owner", "hi", "t1", { timeZone: "Asia/Shanghai", locale: "zh-CN" }),
    );
    expect(await lastDmMessage()).toMatchObject({ timeZone: "Asia/Shanghai", locale: "zh" });
    // an unknown zone is ignored; any other language tag is English
    await pushAndSettle(
      dm("tz-2", "u-owner", "hi", "t1", { timeZone: "Mars/Olympus", locale: "fr-FR" }),
    );
    expect(await lastDmMessage()).toMatchObject({ timeZone: "UTC", locale: "en" });
  });

  it("without platform values: the account's zone and the latest web language, else the org's", async () => {
    // nothing anywhere: the org defaults
    await pushAndSettle(dm("tz-3", "u-owner", "hi"));
    expect(await lastDmMessage()).toMatchObject({ timeZone: "UTC", locale: "en" });
    const pref = await owner({
      method: "PUT",
      url: "/api/v1/me/preferences",
      payload: { timeZone: "Europe/Berlin" },
    });
    expect(pref.statusCode, pref.body).toBe(200);
    try {
      const web = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations`,
        payload: {
          agentId,
          message: { text: "from the web", clientMessageId: "web-tz-1", locale: "zh" },
        },
      });
      expect(web.statusCode, web.body).toBe(201);
      await pushAndSettle(dm("tz-4", "u-owner", "hi"));
      expect(await lastDmMessage()).toMatchObject({ timeZone: "Europe/Berlin", locale: "zh" });
      // the platform's values win over both
      await pushAndSettle(
        dm("tz-5", "u-owner", "hi", "t1", { timeZone: "Asia/Tokyo", locale: "en-US" }),
      );
      expect(await lastDmMessage()).toMatchObject({ timeZone: "Asia/Tokyo", locale: "en" });
    } finally {
      await owner({ method: "PUT", url: "/api/v1/me/preferences", payload: { timeZone: null } });
    }
  });
});

describe("kernel IM text in the person's language (run context spec §3.4)", () => {
  /** Sends a direct message (optionally with a platform language) and returns the bot's reply. */
  const sendDm = async (id: string, text: string, locale?: string): Promise<FakeChannelSent> => {
    const n = im.sent.length;
    const key = idempotencyKey(`${connId}-${id}-reply`);
    im.push(connId, dm(id, "u-owner", text, "t1", locale === undefined ? undefined : { locale }));
    return sentAfter(n, "dm-u-owner", (x) => x.idempotencyKey === key);
  };

  it("/device replies: IM language, else the latest web message's, else the org's", async () => {
    await db.deleteFrom("device_defaults").where("account_id", "=", ownerId).execute();
    // nothing known (the owner's web conversations hidden): the org's language (en)
    await sql`UPDATE capybara.conversations SET deleted_at = now()
      WHERE org_id = ${orgId} AND account_id = ${ownerId} AND kind = 'chat' AND deleted_at IS NULL
        AND id NOT IN (SELECT conversation_id FROM capybara.channel_threads)`.execute(raw);
    const plain = await sendDm("loc-1", "/device");
    expect(plain.message.text).toContain("Your devices:");
    expect(plain.locale).toBe("en");
    // the person's latest web message is in Chinese: replies in Chinese, org still en
    const web = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations`,
      payload: {
        agentId,
        message: { text: "from the web", clientMessageId: "web-loc-1", locale: "zh" },
      },
    });
    expect(web.statusCode, web.body).toBe(201);
    const zh = await sendDm("loc-2", "/device");
    expect(zh.message.text).toContain("你的设备：");
    expect(zh.message.text).toContain("（当前）");
    expect(zh.locale).toBe("zh");
    expect((await sendDm("loc-3", "/device lab")).message.text).toBe(
      "下一个新对话将使用设备「Lab」，发送 /new 开始。",
    );
    expect((await sendDm("loc-4", "/new")).message.text).toBe("已开始新对话");
    // the IM platform's language wins over the web one
    const en = await sendDm("loc-5", "/device", "en-US");
    expect(en.message.text).toContain("Your devices:");
    expect(en.locale).toBe("en");
    await db.deleteFrom("device_defaults").where("account_id", "=", ownerId).execute();
  });

  it("an unbound sender's bind prompt follows the IM language, else the org's", async () => {
    const n = im.sent.length;
    im.push(connId, dm("loc-6", "nobody-zh", "hi", "t1", { locale: "zh-CN" }));
    const s = await sentAfter(n, "dm-nobody-zh");
    expect(s.message.text).toBe("请先绑定你的 Acme Agents 账号，再与我对话。");
    expect(s.locale).toBe("zh");
  });
});

/**
 * A platform redelivers an event the kernel already admitted before the plugin's offset or ack
 * write happened (Telegram refetches an unconfirmed update after a gateway takeover, core#1519):
 * the same connection and event id reaches `onEvent` again. Whether the first admission is still
 * enqueueing (its dedupe key `pending`) or finished (`done`), one inbound job is queued and the
 * conversation gets one user message, one run and one reply. The job count is the inbound guards'
 * own evidence: the event log's user-message idempotency key would still hide a second job from
 * the conversation counts.
 */
describe("a redelivered inbound event is admitted once", () => {
  const conversationOf = async (chatId: string) =>
    (await threads()).find((r) => r.chat_id === chatId)?.conversation_id;

  /** The inbound jobs queued for `messageId` on this connection, whatever their state. */
  const inboundJobs = async (messageId: string) =>
    (
      await queue.getJobs(["waiting", "active", "delayed", "completed", "failed", "prioritized"])
    ).filter(
      (j) =>
        (j.data as { connectionId?: string; event?: { messageId?: string } }).connectionId ===
          connId && (j.data as { event?: { messageId?: string } }).event?.messageId === messageId,
    ).length;

  /** Waits for the reply, then for the run to end; returns the job and conversation counts. */
  async function settle(chatId: string, messageId: string, reply: string) {
    await waitFor(
      async () => im.sent.some((s) => s.target.chatId === chatId && s.message.text === reply),
      15_000,
      `reply in ${chatId}`,
    );
    const conv = (await conversationOf(chatId)) as string;
    await waitFor(
      async () => (await eventsOf(db, conv)).some((e) => e.type === "run_finished"),
      15_000,
      "run finished",
    );
    // Barrier: a later message in the same chat; once it is answered, a second job of the
    // redelivered event (queued before it) has run too
    const inbound = k.app.get(ChannelInbound);
    await inbound.onEvent(connId, dm(`${chatId}-barrier`, chatId.slice(3), "echo:barrier"));
    await waitFor(
      async () => im.sent.some((s) => s.target.chatId === chatId && s.message.text === "barrier"),
      15_000,
      "barrier reply",
    );
    await waitFor(
      async () =>
        (await eventsOf(db, conv)).filter((e) => e.type === "run_finished").length >= 2 ||
        undefined,
      15_000,
      "barrier run finished",
    );
    const events = await eventsOf(db, conv);
    const count = (type: string) => events.filter((e) => e.type === type).length;
    return {
      inboundJobs: await inboundJobs(messageId),
      userMessages: count("user_message") - 1,
      runs: count("run_started") - 1,
      replies: im.sent.filter((s) => s.target.chatId === chatId && s.message.text === reply).length,
    };
  }

  it("while the first admission is still enqueueing (pending)", async () => {
    const jobs = k.app.get(ChannelJobs);
    const inbound = k.app.get(ChannelInbound);
    const event = dm("redeliver-pending", "u-redeliver-pending", "echo:once while pending");
    // the first admission's enqueue waits until the redelivery has been acked
    let releaseFirst!: () => void;
    const held = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const original = jobs.enqueueInbound.bind(jobs);
    let calls = 0;
    const spy = vi.spyOn(jobs, "enqueueInbound").mockImplementation(async (...args) => {
      calls++;
      if (calls === 1) await held;
      return original(...args);
    });
    try {
      const first = inbound.onEvent(connId, event);
      await waitFor(async () => calls === 1 || undefined, 5_000, "the first enqueue started");
      // the redelivery sees `pending` and is acked only once its own enqueue is done
      await inbound.onEvent(connId, event);
      releaseFirst();
      await first;
    } finally {
      releaseFirst();
      spy.mockRestore();
    }
    expect(
      await settle("dm-u-redeliver-pending", "redeliver-pending", "once while pending"),
    ).toEqual({
      inboundJobs: 1,
      userMessages: 1,
      runs: 1,
      replies: 1,
    });
  });

  it("after the first admission is done", async () => {
    const inbound = k.app.get(ChannelInbound);
    const event = dm("redeliver-done", "u-redeliver-done", "echo:once when done");
    await inbound.onEvent(connId, event);
    await inbound.onEvent(connId, event);
    expect(await settle("dm-u-redeliver-done", "redeliver-done", "once when done")).toEqual({
      inboundJobs: 1,
      userMessages: 1,
      runs: 1,
      replies: 1,
    });
  });
});
