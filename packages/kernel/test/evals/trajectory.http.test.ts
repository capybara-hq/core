import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EventLog } from "../../src/conversations/event-log.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { TrajectoryRun } from "../../src/evals/trajectory.js";
import type { TrajectoryListItem } from "../../src/evals/trajectory.service.js";
import { eventLogFor, legacyDbFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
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

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let eventLog: EventLog;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  eventLog = eventLogFor(db, { publish: async () => {} });
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api"] }));
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let owner: Req;
let alice: Req;
let bob: Req;
let ea: Req;
let guest: Req;
let ownerId: string;
let aliceId: string;
let bobId: string;
let orgId: string;
let agentA: string;
let agentO: string;
let convAlice: string;
let convBob: string;
let convOwner: string;

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

const USAGE = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** 一次完成的运行：一次模型调用、一段文本。 */
async function seedRun(
  convId: string,
  runId: string,
  triggerAccountId: string,
  createdAt = new Date(),
): Promise<void> {
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: convId,
      status: "completed",
      agent_version: 1,
      trigger_account_id: triggerAccountId,
      created_at: createdAt,
      started_at: createdAt,
      finished_at: createdAt,
    })
    .execute();
  await eventLog.append(convId, [
    {
      type: "run_started",
      runId,
      payload: {
        agentVersion: 1,
        model: { provider: "model-fake", model: "fake-1" },
        triggerAccountId,
      },
    },
    {
      type: "model_call",
      runId,
      payload: {
        step: 0,
        attempt: 0,
        provider: "model-fake",
        model: "fake-1",
        fallback: false,
        request: {
          fromSeq: 1,
          toSeq: 1,
          summarySeq: null,
          systemHash: "h",
          reminderSeqs: [],
          maxOutputTokens: 4096,
          params: {},
          absorbedUpToSeq: 1,
          tools: [],
        },
      },
    },
    {
      type: "assistant_message",
      runId,
      payload: { step: 0, content: [{ type: "text", text: "hello" }], stopReason: "end_turn" },
    },
    {
      type: "usage",
      runId,
      payload: { step: 0, provider: "model-fake", model: "fake-1", ...USAGE },
    },
    { type: "run_finished", runId, payload: { reason: "completed", consumedUpToSeq: 0 } },
  ]);
}

beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.model_prices, capybara.conversation_events, capybara.runs, capybara.conversations, capybara.agent_versions, capybara.agent_members, capybara.agents, capybara.audit_events, capybara.memberships, capybara.orgs, capybara.deployment_settings, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
  const accounts = accountsFor(db);
  const mk = async (login: string, superAdmin = false) =>
    (await accounts.createLocal({ login, password: PW, displayName: login, superAdmin })).id;
  ownerId = await mk("owner");
  aliceId = await mk("alice");
  bobId = await mk("bob");
  await mk("entadmin", true);
  const guestId = await mk("guest");
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  const members = testMembers(db);
  await members.add(orgId, aliceId, "member", ownerId);
  await members.add(orgId, bobId, "member", ownerId);
  await members.add(orgId, guestId, "guest", ownerId);
  alice = await session(k, "alice");
  bob = await session(k, "bob");
  ea = await session(k, "entadmin");
  guest = await session(k, "guest");

  agentA = await createAgent(alice, orgId); // alice 负责
  agentO = await createAgent(owner, orgId); // owner 负责
  convAlice = await createConv(alice, orgId, agentA);
  convBob = await createConv(bob, orgId, agentA);
  convOwner = await createConv(owner, orgId, agentO);
  await db
    .insertInto("model_prices")
    .values({
      provider: "model-fake",
      model: "fake-1",
      input_per_mtok: "2",
      output_per_mtok: "10",
      cache_read_per_mtok: null,
      cache_write_per_mtok: null,
      updated_by: ownerId,
    })
    .execute();
  await seedRun(convAlice, "run-a", aliceId);
  await seedRun(convBob, "run-b", bobId);
});

const viewedCount = async () =>
  (
    await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "org_id"])
      .where("action", "=", "trajectory.viewed")
      .execute()
  ).length;

const detail = (req: Req, convId: string) =>
  req({ method: "GET", url: `/api/v1/orgs/${orgId}/trajectories/${convId}` });

interface Detail {
  conversation: {
    id: string;
    agentId: string;
    accountId: string;
    title: string | null;
    kind: string;
  };
  runs: TrajectoryRun[];
  people: Record<string, { id: string; name: string; avatarUrl: string | null }>;
}

describe("GET /orgs/:orgId/trajectories/:conversationId", () => {
  it("负责人 200；非负责人成员 404；非成员的超级管理员 404；admin 200；每次 200 记一条审计", async () => {
    const before = await viewedCount();
    const a = await detail(alice, convBob);
    expect(a.statusCode, a.body).toBe(200);
    const body = a.json() as Detail;
    expect(body.conversation).toEqual({
      id: convBob,
      agentId: agentA,
      accountId: bobId,
      title: null,
      kind: "chat",
    });
    expect(body.runs).toHaveLength(1);
    const run = body.runs[0];
    expect(run?.runId).toBe("run-b");
    expect(run?.steps[0]?.text).toBe("hello");
    expect(run?.totals.usage).toEqual(USAGE);
    expect(run?.totals.cost.amounts.USD).toBe("0.003");
    expect(await viewedCount()).toBe(before + 1);

    const b = await detail(bob, convBob);
    expect(b.statusCode).toBe(404);
    expect(errCode(b)).toBe("trajectory.not_found");

    const e = await detail(ea, convBob);
    expect(e.statusCode).toBe(404);

    const g = await detail(guest, convBob);
    expect(g.statusCode).toBe(403);

    const o = await detail(owner, convAlice);
    expect(o.statusCode).toBe(200);
    expect(await viewedCount()).toBe(before + 2);

    const audit = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "org_id", "detail"])
      .where("action", "=", "trajectory.viewed")
      .orderBy("id")
      .execute();
    expect(audit.map((r) => [r.actor_account_id, r.target, r.org_id])).toEqual([
      [aliceId, convBob, orgId],
      [ownerId, convAlice, orgId],
    ]);
    expect(audit[0]?.detail).toMatchObject({ agentId: agentA });
  });

  it("carries a people sidecar for the trigger account and the conversation owner", async () => {
    const res = await detail(alice, convAlice);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as Detail;
    expect(body.runs[0]?.triggerAccountId).toBe(aliceId);
    expect(body.people).toEqual({ [aliceId]: { id: aliceId, name: "alice", avatarUrl: null } });
  });

  it("不存在的对话 404；负责人变更后实时生效", async () => {
    const missing = await detail(owner, "nope");
    expect(missing.statusCode).toBe(404);
    expect(errCode(missing)).toBe("trajectory.not_found");
    // 负责人改为 bob：bob 立刻能看，alice 立刻不能看
    await db
      .updateTable("agents")
      .set({ owner_account_id: bobId })
      .where("id", "=", agentA)
      .execute();
    expect((await detail(bob, convAlice)).statusCode).toBe(200);
    expect((await detail(alice, convAlice)).statusCode).toBe(404);
    expect(await viewedCount()).toBe(1);
  });

  it("未登录 401", async () => {
    const res = await k.http.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/trajectories/${convAlice}`,
    });
    expect(res.statusCode).toBe(401);
  });

  describe("运行窗口（runId / before + limit）", () => {
    type Windowed = Detail & { next: string | null };
    const windowed = (req: Req, convId: string, query: string) =>
      req({ method: "GET", url: `/api/v1/orgs/${orgId}/trajectories/${convId}${query}` });
    const t0 = Date.now() - 60_000;

    beforeEach(async () => {
      // convAlice 共三次开始了的运行（run-a 最早）与一次还在排队、从未开始的运行
      await db
        .updateTable("runs")
        .set({ created_at: new Date(t0) })
        .where("id", "=", "run-a")
        .execute();
      await seedRun(convAlice, "run-a2", aliceId, new Date(t0 + 1000));
      await seedRun(convAlice, "run-a3", aliceId, new Date(t0 + 2000));
      await db
        .insertInto("runs")
        .values({
          id: "run-q",
          conversation_id: convAlice,
          status: "queued",
          agent_version: 1,
          trigger_account_id: aliceId,
          created_at: new Date(t0 + 3000),
        })
        .execute();
    });

    it("不带窗口：形状不变（没有 next），返回全部开始了的运行", async () => {
      const res = await detail(alice, convAlice);
      expect(res.statusCode).toBe(200);
      const body = res.json() as Windowed;
      expect("next" in body).toBe(false);
      expect(body.runs.map((r) => r.runId)).toEqual(["run-a", "run-a2", "run-a3"]);
    });

    it("limit：最新的 N 次运行按时间正序，next 是本页最早的运行；before 往前翻到底", async () => {
      const before = await viewedCount();
      const p1 = await windowed(alice, convAlice, "?limit=2");
      expect(p1.statusCode, p1.body).toBe(200);
      const b1 = p1.json() as Windowed;
      expect(b1.runs.map((r) => r.runId)).toEqual(["run-a2", "run-a3"]);
      // 只建这两次运行：别的运行的事件不进来
      expect(b1.runs[0]?.steps[0]?.text).toBe("hello");
      expect(b1.runs[0]?.totals.cost).toEqual({
        amounts: { USD: "0.003" },
        unpricedTokens: 0,
        historicalUnknownTokens: 0,
      });
      expect(b1.next).toBe("run-a2");
      expect(b1.conversation.id).toBe(convAlice);

      const p2 = (await windowed(alice, convAlice, "?limit=2&before=run-a2")).json() as Windowed;
      expect(p2.runs.map((r) => r.runId)).toEqual(["run-a"]);
      expect(p2.next).toBeNull();

      // 每次 200 都记审计
      expect(await viewedCount()).toBe(before + 2);
    });

    it("runId：只取这一次运行；不属于该对话或不存在的 runId / before → 404，不记审计", async () => {
      const one = (await windowed(owner, convAlice, "?runId=run-a2")).json() as Windowed;
      expect(one.runs.map((r) => r.runId)).toEqual(["run-a2"]);
      expect(one.next).toBeNull();
      expect(await viewedCount()).toBe(1);
      for (const q of ["?runId=run-b", "?runId=nope", "?before=run-b", "?limit=2&before=nope"]) {
        const res = await windowed(owner, convAlice, q);
        expect(res.statusCode, q).toBe(404);
        expect(errCode(res)).toBe("trajectory.not_found");
      }
      // 还没开始的运行同样不在窗口里
      expect((await windowed(owner, convAlice, "?runId=run-q")).statusCode).toBe(404);
      expect(await viewedCount()).toBe(1);
    });

    it("参数校验；无权仍是 404 且不记审计", async () => {
      for (const q of [
        "?runId=run-a&limit=2",
        "?runId=run-a&before=run-a2",
        "?limit=0",
        "?limit=51",
      ]) {
        const res = await windowed(owner, convAlice, q);
        expect(res.statusCode, q).toBe(400);
        expect(errCode(res)).toBe("validation_failed");
      }
      // before 单独给时按缺省页大小
      const b = (await windowed(owner, convAlice, "?before=run-a3")).json() as Windowed;
      expect(b.runs.map((r) => r.runId)).toEqual(["run-a", "run-a2"]);
      expect(b.next).toBeNull();
      const denied = await windowed(bob, convAlice, "?limit=1");
      expect(denied.statusCode).toBe(404);
      expect(await viewedCount()).toBe(1);
    });
  });
});

describe("GET /orgs/:orgId/trajectories", () => {
  const list = (req: Req, query = "") =>
    req({ method: "GET", url: `/api/v1/orgs/${orgId}/trajectories${query}` });
  type Page = {
    items: TrajectoryListItem[];
    page: number;
    size: number;
    total: number;
    totalCapped: boolean;
    asOf: string;
    newer: number;
  };

  it("admin 看全部，负责人只看自己负责的 agent，其他成员为空", async () => {
    const o = await list(owner);
    expect(o.statusCode, o.body).toBe(200);
    const all = o.json() as Page;
    expect(all.items.map((i) => i.conversationId).sort()).toEqual(
      [convAlice, convBob, convOwner].sort(),
    );
    expect(all).toMatchObject({ page: 1, size: 20, total: 3, totalCapped: false, newer: 0 });
    const bobItem = all.items.find((i) => i.conversationId === convBob);
    expect(bobItem).toMatchObject({
      agentId: agentA,
      agentName: "Helper",
      accountId: bobId,
      title: null,
      lastRun: { runId: "run-b", status: "completed" },
    });
    expect(typeof bobItem?.updatedAt).toBe("string");
    expect(all.items.find((i) => i.conversationId === convOwner)?.lastRun).toBeNull();

    const a = (await list(alice)).json() as Page;
    expect(a.items.map((i) => i.conversationId).sort()).toEqual([convAlice, convBob].sort());
    const b = await list(bob);
    expect(b.statusCode).toBe(200);
    expect((b.json() as Page).items).toEqual([]);

    // 按最近一次运行的状态过滤
    const done = (await list(owner, "?status=completed")).json() as Page;
    expect(done.items.map((i) => i.conversationId).sort()).toEqual([convAlice, convBob].sort());
    await db.updateTable("runs").set({ status: "failed" }).where("id", "=", "run-b").execute();
    const failed = (await list(owner, "?status=failed")).json() as Page;
    expect(failed.items.map((i) => i.conversationId)).toEqual([convBob]);
    expect(((await list(owner, "?status=running")).json() as Page).items).toEqual([]);
    expect((await list(owner, "?status=bogus")).statusCode).toBe(400);

    // agentId 过滤
    const filtered = (await list(owner, `?agentId=${agentO}`)).json() as Page;
    expect(filtered.items.map((i) => i.conversationId)).toEqual([convOwner]);
    // 列表不写审计（不含对话内容）
    expect(await viewedCount()).toBe(0);
  });

  it("pages by number, last active first, on a snapshot of last activity", async () => {
    // 21 more conversations of the owner's agent, one active per minute in the past
    const extra = Array.from(
      { length: 21 },
      (_, i) => `conv-page-${String(i + 1).padStart(2, "0")}`,
    );
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, source, created_at, updated_at)
      SELECT x.id, ${orgId}, ${agentO}, ${ownerId}, 'chat', 'web',
        now() - interval '1 day', now() - (22 - x.i) * interval '1 minute'
      FROM unnest(${extra}::text[]) WITH ORDINALITY AS x(id, i)`.execute(raw);
    // the seeded ones were active at the seed (after every extra one)
    const seeded = ((await list(owner)).json() as Page).items
      .slice(0, 3)
      .map((x) => x.conversationId);
    expect(seeded.sort()).toEqual([convAlice, convBob, convOwner].sort());
    const newest = [...extra].reverse();

    const p1 = (await list(owner, `?agentId=${agentO}`)).json() as Page;
    expect(p1).toMatchObject({ page: 1, size: 20, total: 22, totalCapped: false, newer: 0 });
    expect(p1.asOf).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(p1.items.map((x) => x.conversationId)).toEqual([convOwner, ...newest.slice(0, 19)]);

    // a conversation used after the snapshot leaves it (it moves up) and counts as newer; a new
    // one counts as newer too; page 2 of the snapshot is what is left of it
    await db
      .updateTable("conversations")
      .set({ updated_at: sql`now()` })
      .where("id", "=", newest[0] as string)
      .execute();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, source, updated_at)
      VALUES ('conv-late', ${orgId}, ${agentO}, ${ownerId}, 'chat', 'web', now())`.execute(raw);
    const asOf = encodeURIComponent(p1.asOf);
    const p2 = (await list(owner, `?agentId=${agentO}&page=2&asOf=${asOf}`)).json() as Page;
    expect(p2).toMatchObject({ page: 2, total: 21, newer: 2, asOf: p1.asOf });
    expect(p2.items.map((x) => x.conversationId)).toEqual(newest.slice(20));
    // the same page 1 again, without the conversation that moved up
    const again = (await list(owner, `?agentId=${agentO}&asOf=${asOf}`)).json() as Page;
    expect(again.items.map((x) => x.conversationId)).toEqual([convOwner, ...newest.slice(1, 20)]);
    // newer follows the filters
    const failed = (await list(owner, `?status=failed&asOf=${asOf}`)).json() as Page;
    expect(failed.newer).toBe(0);
    // a fresh snapshot sees them first
    const fresh = (await list(owner, `?agentId=${agentO}`)).json() as Page;
    expect(fresh.items.slice(0, 2).map((x) => x.conversationId)).toEqual(["conv-late", newest[0]]);
    expect(fresh.total).toBe(23);
    expect(fresh.asOf > p1.asOf).toBe(true);
    // a member without the agents sees an empty page that still carries a snapshot
    const none = (await list(bob)).json() as Page;
    expect(none).toMatchObject({ items: [], total: 0, totalCapped: false, newer: 0 });
    expect(typeof none.asOf).toBe("string");

    for (const q of [
      "?size=10",
      "?size=200",
      "?page=0",
      "?page=501",
      "?page=101&size=100",
      "?asOf=yesterday",
      "?kind=other",
    ]) {
      const res = await list(owner, q);
      expect(res.statusCode, q).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    // the seeded conversations are all chat; eval conversations are listed in sets.http.test.ts
    const chat = (await list(owner, "?kind=chat")).json() as Page;
    expect(chat.total).toBe(25);
    const evals = await list(owner, "?kind=eval");
    expect(evals.statusCode).toBe(200);
    expect((evals.json() as Page).items).toEqual([]);
    expect((await list(ea)).statusCode).toBe(404);
    expect((await list(guest)).statusCode).toBe(403);
  });

  it("caps the total at 10000", async () => {
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, source, updated_at)
      SELECT 'bulk-' || i, ${orgId}, ${agentO}, ${ownerId}, 'chat', 'web',
        now() - interval '1 hour'
      FROM generate_series(1, 10001) i`.execute(raw);
    const p = (await list(owner, "?page=100&size=100")).json() as Page;
    expect(p).toMatchObject({ total: 10_000, totalCapped: true });
    expect(p.items).toHaveLength(100);
  });
});

describe("评测对话只给组织管理员（Ruling S1-c）", () => {
  it("非管理员的 agent 负责人列不出、看不到（404，不记审计）；管理员照常", async () => {
    // alice 负责的 agentA 上的一个评测回放对话（含管理员的候选指令）
    const convEval = "conv-eval-1";
    await db
      .insertInto("conversations")
      .values({
        id: convEval,
        org_id: orgId,
        agent_id: agentA,
        account_id: ownerId,
        kind: "eval",
        source: "web",
      })
      .execute();
    await seedRun(convEval, "run-eval-1", ownerId);
    const url = `/api/v1/orgs/${orgId}/trajectories`;
    type Page = { items: TrajectoryListItem[] };

    const ownerList = (await owner({ method: "GET", url: `${url}?kind=eval` })).json() as Page;
    expect(ownerList.items.map((i) => i.conversationId)).toEqual([convEval]);
    const aliceList = await alice({ method: "GET", url: `${url}?kind=eval` });
    expect(aliceList.statusCode).toBe(200);
    expect((aliceList.json() as Page).items).toEqual([]);
    const filtered = await alice({ method: "GET", url: `${url}?kind=eval&agentId=${agentA}` });
    expect((filtered.json() as Page).items).toEqual([]);

    for (const q of ["", "?limit=1", "?runId=run-eval-1"]) {
      const res = await alice({ method: "GET", url: `${url}/${convEval}${q}` });
      expect(res.statusCode, q).toBe(404);
      expect(errCode(res)).toBe("trajectory.not_found");
    }
    expect(await viewedCount()).toBe(0);
    const ok = await owner({ method: "GET", url: `${url}/${convEval}` });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json() as Detail).conversation.kind).toBe("eval");
    expect(await viewedCount()).toBe(1);
    // 负责人自己的 chat 对话照常
    expect((await detail(alice, convAlice)).statusCode).toBe(200);
  });
});
