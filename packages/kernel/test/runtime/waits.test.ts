import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { RunAbort } from "../../src/runtime/abort.js";
import { ConversationLock } from "../../src/runtime/conversation-lock.js";
import { subagentsWaitId } from "../../src/runtime/loop.js";
import { loopConfirmation } from "../../src/runtime/loop-confirmation.js";
import { OrgQuota } from "../../src/runtime/quota.js";
import { RunDeletion } from "../../src/runtime/run-deletion.js";
import { RUN_QUEUE_NAME, runJobId } from "../../src/runtime/run-queue.js";
import { processDeliverToParent, processStopTree } from "../../src/runtime/subagents/tree-jobs.js";
import { MAINTENANCE_QUEUE_NAME, Waits, waitTimeoutJobId } from "../../src/runtime/waits.js";
import {
  APPROVAL_CANCELLED_TEXT,
  APPROVAL_DENIED_TEXT,
  approvalExpiredText,
  INPUT_CANCELLED_TEXT,
  TOO_MANY_INPUT_REQUESTS_TEXT,
} from "../../src/tools/pipeline.js";
import { QuestionsService } from "../../src/tools/questions.service.js";
import { memState } from "../fixtures/plugins/mem-connector/index.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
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
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * Task 9：运行等待人处理（审批 / 输入请求）时暂停，处理后从 LangGraph checkpoint 续跑。
 * 单副本端到端（model-fake 脚本工具调用 + mem-connector 的插件工具）；双副本见 waits-dual.test.ts。
 *
 * The last describe is the sub-agent jobs a run's end owes (transactional outbox spec §6): it
 * writes its runs, conversations and dispatch rows by hand and shares this kernel.
 */

const MEM_CONNECTOR = fileURLToPath(
  new URL("../fixtures/plugins/mem-connector/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let maint: Queue;
let runQueue: Queue;
/**
 * The clients the queues above use. A queue given a client does not close it, so afterAll quits
 * them before Redis stops: an open client without an error listener reports "[ioredis] Unhandled
 * error event" on every reconnect, which can land after Vitest tore the worker down.
 */
const redisClients: Redis[] = [];
const redisClient = (): Redis => {
  const c = new Redis(rd.url);
  redisClients.push(c);
  return c;
};

let req: Req;
let orgId: string;
let ownerId: string;
let agentId: string;

const ECHO = 'tool:plugin__mem-connector__echo:{"text":"hi"}';
const resultsOf = (evs: ConversationEvent[]) =>
  evs.flatMap((e) => (e.type === "tool_result" ? [e.payload] : []));
const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      // One slot lets the tests prove that a waiting run releases quota. Use the normal run
      // budget so a loaded worker can reach the human wait before any artificial deadline.
      { extensions: [MODEL_FAKE, MEM_CONNECTOR], runtime: { orgConcurrency: 1 } },
    ),
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  maint = new Queue(MAINTENANCE_QUEUE_NAME, { connection: redisClient() });
  runQueue = new Queue(RUN_QUEUE_NAME, { connection: redisClient() });
});

afterAll(async () => {
  await maint?.close();
  await runQueue?.close();
  await Promise.all(redisClients.splice(0).map((c) => c.quit()));
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  const owner = await accountsFor(db).createLocal({
    login: "owner",
    password: PW,
    displayName: "O",
  });
  ownerId = owner.id;
  const st = memState();
  st.echoCalls = 0;
  st.askCalls = [];
  req = await session(k, "owner");
  orgId = await createOrgWithProviders(k, req);
  const en = await req({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/mem-connector`,
    payload: { enabled: true },
  });
  expect(en.statusCode, en.body).toBe(200);
  agentId = await createToolAgent(req, orgId);
});

async function createToolAgent(r: Req, org: string): Promise<string> {
  const ag = await r({
    method: "POST",
    url: `/api/v1/orgs/${org}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([
          { kind: "plugin", plugin: "mem-connector", name: "echo" },
          { kind: "plugin", plugin: "mem-connector", name: "ask" },
        ]),
        // echo 需要审批；ask 默认放行（只请求用户输入）
        toolPolicies: { "plugin__mem-connector__echo": "ask" },
      },
      visibility: "org",
    },
  });
  expect(ag.statusCode, ag.body).toBe(201);
  return (ag.json() as { agent: { id: string } }).agent.id;
}

async function runStatus(runId: string): Promise<string> {
  const r = await db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  return r.status;
}

/** Posts a message and returns the waiting run and its persisted wait event. */
async function startAndWait(
  convId: string,
  text: string,
  type: "approval_requested" | "question_asked",
): Promise<{ runId: string; event: ConversationEvent }> {
  await postMessage(req, orgId, convId, text);
  const event = await waitFor(
    async () => {
      for (const event of await eventsOf(db, convId)) {
        if (event.type === type) return event;
        if (event.type === "run_finished") {
          throw new Error(`Run finished with ${event.payload.reason} before writing ${type}`);
        }
        if (event.type === "run_failed" || event.type === "run_aborted") {
          throw new Error(`Run recorded ${event.type} before writing ${type}`);
        }
      }
    },
    10_000,
    type,
  );
  const runId = event.runId as string;
  await waitFor(async () => (await runStatus(runId)) === "waiting", 10_000, "run waiting");
  // `waiting` is set at the start of suspend(); it then schedules the timeout and re-checks whether
  // the wait is already settled (resuming if so). suspend() runs inside the run job, so wait for the
  // job to finish: only then is the run idle in `waiting`, and a decision written directly to the
  // database stays un-resumed (otherwise suspend's re-check can resume it under CI load).
  await waitFor(async () => (await runQueue.getActiveCount()) === 0, 10_000, "run job finished");
  return { runId, event };
}

/**
 * Puts a waiting run back to `running`, the moment a worker has paused but not yet set `waiting`.
 * Credit time already spent waiting to `waited_ms`, as a resume would.
 */
async function backToRunning(runId: string): Promise<void> {
  await sql`UPDATE capybara.runs SET status = 'running',
      waited_ms = waited_ms + COALESCE(floor(extract(epoch FROM now() - waiting_since) * 1000), 0)::bigint,
      waiting_since = NULL
    WHERE id = ${runId}`.execute(raw);
}

const approvalIdOf = (e: ConversationEvent) =>
  (e as Extract<ConversationEvent, { type: "approval_requested" }>).payload.approvalId;
const questionIdOf = (e: ConversationEvent) =>
  (e as Extract<ConversationEvent, { type: "question_asked" }>).payload.questionId;

function decide(id: string, decision: "approve" | "deny", r: Req = req) {
  return r({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`,
    payload: { decision },
  });
}

async function checkpointCount(runId: string): Promise<number> {
  const r = await sql<{
    n: string;
  }>`SELECT count(*)::text AS n FROM capybara.lg_checkpoints WHERE thread_id = ${runId}`.execute(
    raw,
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** 让超时任务立即执行（把审批 / 输入请求的 expires_at 改到现在，再提前延迟任务）。 */
async function fireTimeout(table: "approvals" | "questions", id: string): Promise<void> {
  if (table === "approvals") {
    // 创建时间同时前移 24h：超时说明里的小时数按审批实际的等待时长计算
    await sql`UPDATE capybara.approvals SET expires_at = now(), created_at = now() - interval '24 hours'
      WHERE id = ${id}`.execute(raw);
  } else {
    await sql`UPDATE capybara.questions SET expires_at = now() WHERE id = ${id}`.execute(raw);
  }
  const job = await waitFor(() => maint.getJob(waitTimeoutJobId(id)), 5_000, "timeout job");
  await job.promote();
}

it("another member reaches the worker while a saturated member is deferred", async () => {
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ memberRunConcurrency: 1 }) })
    .where("id", "=", orgId)
    .execute();
  await db
    .insertInto("deployment_settings")
    .values({ key: "runConcurrencyOverrides", value: JSON.stringify({ [orgId]: 2 }) })
    .execute();
  const other = await accountsFor(db).createLocal({
    login: "other",
    password: PW,
    displayName: "Other",
  });
  await testMembers(db).add(orgId, other.id, "member", ownerId);
  const otherReq = await session(k, "other");
  const blocked = await createConv(req, orgId, agentId);
  const free = await createConv(otherReq, orgId, agentId);
  const quota = new OrgQuota(redis);
  const member = { accountId: ownerId, limit: 1 };
  expect(await quota.tryEnter(orgId, "busy/lease", 2, 60_000, member)).toBe(true);
  try {
    const seq = await postMessage(req, orgId, blocked, "echo:later");
    const jobId = runJobId(blocked, seq);
    await waitFor(
      async () => (await (await runQueue.getJob(jobId))?.getState()) === "delayed",
      10_000,
      "saturated member deferred",
    );
    await postMessage(otherReq, orgId, free, "echo:quick");
    await waitForTerminal(db, free, 1);
    expect(ofType(await eventsOf(db, blocked), "run_started")).toHaveLength(0);
  } finally {
    await quota.leave(orgId, "busy/lease", member);
    await db
      .deleteFrom("deployment_settings")
      .where("key", "=", "runConcurrencyOverrides")
      .execute();
  }
  await waitForTerminal(db, blocked, 1);
});

describe("审批等待", () => {
  it("ask → run 变 waiting，锁与配额已释放（满配额组织里另一会话可立刻运行），checkpoint 保留", async () => {
    const convA = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convA, ECHO, "approval_requested");
    // 暂停时不写 tool_call_started（尚未开始执行）
    const evs = await eventsOf(db, convA);
    expect(ofType(evs, "tool_call_started")).toEqual([]);
    expect(resultsOf(evs)).toEqual([]);
    expect(memState().echoCalls).toBe(0);
    expect(await k.app.get(ConversationLock).holder(convA)).toBeNull();
    expect(await checkpointCount(runId)).toBeGreaterThan(0);
    const approval = await db
      .selectFrom("approvals")
      .selectAll()
      .where("id", "=", approvalIdOf(event))
      .executeTakeFirstOrThrow();
    expect(approval).toMatchObject({ run_id: runId, status: "pending", requested_for: ownerId });
    // the timeout job is owed with the suspend (delayed to expires_at): the relay delivers it at
    // its next tick (a delayed row skips the fast path, ruling R20)
    const job = await waitFor(
      () => maint.getJob(waitTimeoutJobId(approval.id)),
      10_000,
      "the timeout job delivered",
    );
    expect(job).toBeTruthy();
    expect(await job?.isDelayed()).toBe(true);

    // 组织并发为 1：等待中的运行不占配额，另一会话立刻完成
    const convB = await createConv(req, orgId, agentId);
    await postMessage(req, orgId, convB, "echo:quick");
    await waitForTerminal(db, convB, 1, 5_000);
    expect(await runStatus(runId)).toBe("waiting");
  });

  it("resumes from the checkpoint after approval and credits the time spent waiting", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    // Model an approval that has been waiting for several seconds without sleeping.
    await db
      .updateTable("runs")
      .set({
        started_at: sql<Date>`started_at - interval '3500 milliseconds'`,
        waiting_since: sql<Date>`waiting_since - interval '3500 milliseconds'`,
      })
      .where("id", "=", runId)
      .execute();
    const res = await decide(approvalIdOf(event), "approve");
    expect(res.statusCode, res.body).toBe(200);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(memState().echoCalls).toBe(1);
    const order = evs
      .filter((e) =>
        ["approval_requested", "approval_decided", "tool_call_started", "tool_result"].includes(
          e.type,
        ),
      )
      .map((e) => e.type);
    expect(order).toEqual([
      "approval_requested",
      "approval_decided",
      "tool_call_started",
      "tool_result",
    ]);
    expect(resultsOf(evs)).toMatchObject([{ content: '{"text":"hi"}', isError: false }]);
    const fin = ofType(evs, "run_finished");
    expect(fin.map((e) => e.payload.reason)).toEqual(["completed"]);
    const last = ofType(evs, "assistant_message").at(-1);
    expect(last?.payload.content).toEqual([{ type: "text", text: 'Tool result: {"text":"hi"}' }]);
    expect(await runsOf(db, convId)).toEqual([{ id: runId, status: "completed" }]);
    expect(ofType(evs, "run_started")).toHaveLength(1);
    const { waited_ms, waiting_since } = await db
      .selectFrom("runs")
      .select(["waited_ms", "waiting_since"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(Number(waited_ms)).toBeGreaterThanOrEqual(3_500);
    expect(waiting_since).toBeNull();
    // The worker deletes the checkpoint after writing the terminal event.
    await waitFor(async () => (await checkpointCount(runId)) === 0, 5_000, "checkpoint deleted");
  });

  it("拒绝后模型拿到拒绝说明，工具不执行", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { event } = await startAndWait(convId, ECHO, "approval_requested");
    expect((await decide(approvalIdOf(event), "deny")).statusCode).toBe(200);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(memState().echoCalls).toBe(0);
    expect(ofType(evs, "tool_call_started")).toEqual([]);
    expect(resultsOf(evs)).toMatchObject([{ content: APPROVAL_DENIED_TEXT, isError: true }]);
    expect(APPROVAL_DENIED_TEXT).toBe("The user denied this tool call.");
    expect(ofType(evs, "assistant_message").at(-1)?.payload.content).toEqual([
      { type: "text", text: `Tool result: ${APPROVAL_DENIED_TEXT}` },
    ]);
  });

  it("超时按拒绝：超时任务把审批置 expired、写 approval_decided{expired}，续跑后模型拿到超时说明", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { event } = await startAndWait(convId, ECHO, "approval_requested");
    const id = approvalIdOf(event);
    await fireTimeout("approvals", id);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "approval_decided").map((e) => e.payload)).toEqual([
      { approvalId: id, callId: expect.any(String), decision: "expired", byAccountId: null },
    ]);
    expect(approvalExpiredText(24)).toBe("Approval timed out after 24h; treated as denied.");
    expect(resultsOf(evs)).toMatchObject([{ content: approvalExpiredText(24), isError: true }]);
    expect(memState().echoCalls).toBe(0);
    // 已过期的审批不能再处理
    const late = await decide(id, "approve");
    expect(late.statusCode).toBe(409);
  });

  it("等待期间发两条消息：不新建 run，续跑后都被吸收，只有一个 run", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    await postMessage(req, orgId, convId, "echo:first");
    const second = await postMessage(req, orgId, convId, "echo:second");
    await sleep(300);
    expect(await runsOf(db, convId)).toEqual([{ id: runId, status: "waiting" }]);
    expect((await decide(approvalIdOf(event), "approve")).statusCode).toBe(200);
    await waitForTerminal(db, convId, 1);
    await sleep(500);
    const evs = await eventsOf(db, convId);
    expect(await runsOf(db, convId)).toEqual([{ id: runId, status: "completed" }]);
    const fin = ofType(evs, "run_finished");
    expect(fin).toHaveLength(1);
    expect(fin[0]?.payload.consumedUpToSeq).toBeGreaterThanOrEqual(second);
    // 第二步请求吸收了两条插话
    const calls = ofType(evs, "model_call");
    expect(calls.at(-1)?.payload.request.absorbedUpToSeq).toBeGreaterThanOrEqual(second);
  });

  it("等待期间中止：审批置 cancelled、写 approval_decided 与取消说明的 tool_result，run aborted，checkpoint 删除", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    const id = approvalIdOf(event);
    const res = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${convId}/abort`,
    });
    expect(res.statusCode, res.body).toBe(202);
    expect((res.json() as { runId: string }).runId).toBe(runId);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "run_aborted").map((e) => e.payload)).toEqual([
      { byAccountId: ownerId, reason: "user" },
    ]);
    expect(ofType(evs, "approval_decided").map((e) => e.payload.decision)).toEqual(["cancelled"]);
    expect(resultsOf(evs)).toMatchObject([{ content: APPROVAL_CANCELLED_TEXT, isError: true }]);
    expect(APPROVAL_CANCELLED_TEXT).toBe("The run was stopped while waiting for approval.");
    expect(await runStatus(runId)).toBe("aborted");
    const row = await db
      .selectFrom("approvals")
      .select("status")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("cancelled");
    expect(await checkpointCount(runId)).toBe(0);
    // 已取消的审批不能再处理；超时任务到点也什么都不做
    expect((await decide(id, "approve")).statusCode).toBe(409);
    await fireTimeout("approvals", id);
    await sleep(500);
    expect(ofType(await eventsOf(db, convId), "approval_decided")).toHaveLength(1);
    expect(memState().echoCalls).toBe(0);
  });

  it("丢失唤醒：决定在置 waiting 之前提交（其续跑因运行仍是 running 而落空），suspend 复查后续跑，工具只执行一次", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    const id = approvalIdOf(event);
    // the moment a worker has paused but not yet set `waiting`: the run is back to running
    await backToRunning(runId);
    expect((await decide(id, "approve")).statusCode).toBe(200);
    await sleep(200);
    // 决定的续跑落空：运行仍是 running，没有续跑
    expect(await runStatus(runId)).toBe("running");
    expect(memState().echoCalls).toBe(0);
    await withOrgScope(orgId, () =>
      k.app.get(Waits).suspend(runId, convId, {
        kind: "approval",
        id,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(memState().echoCalls).toBe(1);
    expect(ofType(evs, "run_finished").map((e) => e.runId)).toEqual([runId]);
    expect(resultsOf(evs)).toMatchObject([{ content: '{"text":"hi"}', isError: false }]);
  });

  it("丢失唤醒（输入请求）：回答在置 waiting 之前提交，suspend 复查后续跑", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(
      convId,
      'tool:plugin__mem-connector__ask:{"rounds":1}',
      "question_asked",
    );
    const qid = questionIdOf(event);
    await backToRunning(runId);
    await withOrgScope(orgId, () =>
      k.app.get(QuestionsService).answer(qid, ownerId, { color: "blue" }),
    );
    await sleep(200);
    expect(await runStatus(runId)).toBe("running");
    expect(memState().askCalls).toHaveLength(1);
    await withOrgScope(orgId, () =>
      k.app.get(Waits).suspend(runId, convId, {
        kind: "input",
        id: qid,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
    await waitForTerminal(db, convId, 1);
    expect(memState().askCalls).toHaveLength(2);
    expect(resultsOf(await eventsOf(db, convId))).toMatchObject([
      { content: "color=blue after 1", isError: false },
    ]);
  });

  it("决定已提交、续跑尚未发生时中止：已决定的调用也写取消说明（不留给配对守卫补「结果未知」）", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    // 只提交决定、不续跑（模拟决定提交与续跑之间的窗口）
    await sql`UPDATE capybara.approvals SET status = 'approved', decided_at = now()
      WHERE id = ${approvalIdOf(event)}`.execute(raw);
    const res = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${convId}/abort`,
    });
    expect(res.statusCode).toBe(202);
    expect(await runStatus(runId)).toBe("aborted");
    const evs = await eventsOf(db, convId);
    expect(resultsOf(evs)).toMatchObject([{ content: APPROVAL_CANCELLED_TEXT, isError: true }]);
    expect(memState().echoCalls).toBe(0);
  });

  it("暂停到置 waiting 之间到达的中止（只留在中止标记里）：置 waiting 后补查并按等待中中止处理", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    // 构造「worker 刚暂停、尚未置 waiting」的时刻：运行退回 running，此时的中止没有订阅者
    await sql`UPDATE capybara.runs SET status = 'running' WHERE id = ${runId}`.execute(raw);
    await k.app.get(RunAbort).request(runId, ownerId);
    await withOrgScope(orgId, () =>
      k.app.get(Waits).suspend(runId, convId, {
        kind: "approval",
        id: approvalIdOf(event),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
    expect(await runStatus(runId)).toBe("aborted");
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "approval_decided").map((e) => e.payload.decision)).toEqual(["cancelled"]);
    expect(ofType(evs, "run_aborted").map((e) => e.payload.byAccountId)).toEqual([ownerId]);
  });

  it("同一审批多次续跑只有一次生效（条件更新 waiting → queued）", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(convId, ECHO, "approval_requested");
    const id = approvalIdOf(event);
    // 审批仍 pending：续跑不生效
    expect(await withOrgScope(orgId, () => k.app.get(Waits).resume(runId, id))).toBe(false);
    expect((await decide(id, "approve")).statusCode).toBe(200);
    await waitForTerminal(db, convId, 1);
    // 运行已结束：再续跑也不生效
    const again = await Promise.all(
      [1, 2, 3].map(() => withOrgScope(orgId, () => k.app.get(Waits).resume(runId, id))),
    );
    expect(again).toEqual([false, false, false]);
    expect(memState().echoCalls).toBe(1);
    expect(ofType(await eventsOf(db, convId), "run_finished")).toHaveLength(1);
  });
});

describe("输入请求等待", () => {
  it("工具返回 input_required → questions 行与 question_asked，run waiting；回答后用同一 input 与 ctx.resume 再调用", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(
      convId,
      'tool:plugin__mem-connector__ask:{"rounds":1}',
      "question_asked",
    );
    const qid = questionIdOf(event);
    const q = await db
      .selectFrom("questions")
      .selectAll()
      .where("id", "=", qid)
      .executeTakeFirstOrThrow();
    expect(q).toMatchObject({ run_id: runId, status: "pending" });
    expect(event.payload).toMatchObject({
      step: 1,
      questionId: qid,
      form: { title: "Pick a color" },
      expiresAt: expect.any(String),
    });
    expect(memState().askCalls).toHaveLength(1);

    // 校验：不合规的答案 → validation_failed；非发起人 → forbidden
    await expect(
      withOrgScope(orgId, () =>
        k.app.get(QuestionsService).answer(qid, ownerId, { color: "green" }),
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
    });
    const other = await accountsFor(db).createLocal({
      login: "other",
      password: PW,
      displayName: "X",
    });
    await testMembers(db).add(orgId, other.id, "member", ownerId);
    await expect(
      withOrgScope(orgId, () =>
        k.app.get(QuestionsService).answer(qid, other.id, { color: "red" }),
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
    });

    await withOrgScope(orgId, () =>
      k.app.get(QuestionsService).answer(qid, ownerId, { color: "red" }),
    );
    // 第二次回答 → 409
    const dup = await withOrgScope(orgId, () =>
      k.app.get(QuestionsService).answer(qid, ownerId, { color: "blue" }),
    ).catch((e) => e);
    expect(dup).toBeInstanceOf(ApiError);
    expect((dup as ApiError).code).toBe("question.already_answered");

    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(memState().askCalls).toEqual([
      { input: { rounds: 1 }, resume: null },
      {
        input: { rounds: 1 },
        resume: { state: { n: 1 }, answer: { color: "red" }, outcome: "answered" },
      },
    ]);
    expect(ofType(evs, "question_answered").map((e) => e.payload)).toEqual([
      {
        questionId: qid,
        callId: expect.any(String),
        answer: { color: "red" },
        byAccountId: ownerId,
        outcome: "answered",
      },
    ]);
    // 两次调用各写一次 tool_call_started
    expect(ofType(evs, "tool_call_started")).toHaveLength(2);
    expect(resultsOf(evs)).toMatchObject([{ content: "color=red after 1", isError: false }]);
    expect(await runsOf(db, convId)).toEqual([{ id: runId, status: "completed" }]);
  });

  it("输入请求超时 → ctx.resume.answer = null 再调用一次，由工具决定结果", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { event } = await startAndWait(
      convId,
      'tool:plugin__mem-connector__ask:{"rounds":1}',
      "question_asked",
    );
    const qid = questionIdOf(event);
    await fireTimeout("questions", qid);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "question_answered").map((e) => e.payload)).toEqual([
      {
        questionId: qid,
        callId: expect.any(String),
        answer: null,
        byAccountId: null,
        outcome: "expired",
      },
    ]);
    expect(memState().askCalls.at(-1)?.resume).toEqual({
      state: { n: 1 },
      answer: null,
      outcome: "expired",
    });
    expect(resultsOf(evs)).toMatchObject([{ content: "no answer", isError: false }]);
  });

  it("同一调用最多连续请求输入 3 次，第 4 次 → 工具错误", async () => {
    const convId = await createConv(req, orgId, agentId);
    await postMessage(req, orgId, convId, 'tool:plugin__mem-connector__ask:{"rounds":5}');
    for (let i = 1; i <= 3; i++) {
      const asked = await waitFor(
        async () => {
          const qs = ofType(await eventsOf(db, convId), "question_asked");
          return qs.length >= i ? qs[i - 1] : null;
        },
        10_000,
        `question ${i}`,
      );
      await waitFor(
        async () => (await runStatus(asked.runId as string)) === "waiting",
        10_000,
        "waiting",
      );
      await withOrgScope(orgId, () =>
        k.app.get(QuestionsService).answer(asked.payload.questionId, ownerId, { color: "blue" }),
      );
    }
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "question_asked")).toHaveLength(3);
    expect(memState().askCalls).toHaveLength(4);
    expect(TOO_MANY_INPUT_REQUESTS_TEXT).toBe("Tool requested user input too many times.");
    expect(resultsOf(evs)).toMatchObject([
      { content: TOO_MANY_INPUT_REQUESTS_TEXT, isError: true },
    ]);
  });

  it("不合规的表单 → 工具错误，不暂停", async () => {
    const convId = await createConv(req, orgId, agentId);
    await postMessage(req, orgId, convId, 'tool:plugin__mem-connector__ask:{"bad":true}');
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "question_asked")).toEqual([]);
    const [r] = resultsOf(evs);
    expect(r?.isError).toBe(true);
    expect(r?.content).toContain("invalid input form");
    expect(r?.content).toContain("form must have at least one field");
  });

  it("等待输入时中止：输入请求置 cancelled、写 question_answered{cancelled} 与取消说明，run aborted", async () => {
    const convId = await createConv(req, orgId, agentId);
    const { runId, event } = await startAndWait(
      convId,
      'tool:plugin__mem-connector__ask:{"rounds":1}',
      "question_asked",
    );
    const res = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${convId}/abort`,
    });
    expect(res.statusCode).toBe(202);
    await waitForTerminal(db, convId, 1);
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "question_answered").map((e) => e.payload)).toEqual([
      {
        questionId: questionIdOf(event),
        callId: expect.any(String),
        answer: null,
        byAccountId: null,
        outcome: "cancelled",
      },
    ]);
    expect(resultsOf(evs)).toMatchObject([{ content: INPUT_CANCELLED_TEXT, isError: true }]);
    expect(await runStatus(runId)).toBe("aborted");
    await expect(
      withOrgScope(orgId, () =>
        k.app.get(QuestionsService).answer(questionIdOf(event), ownerId, { color: "red" }),
      ),
    ).rejects.toMatchObject({ code: "question.already_answered" });
  });
});

/**
 * A parent run of a new conversation in `status`, one child conversation whose run is `running`
 * and the dispatch row between them (a fork invocation's with `forSkill`).
 */
async function dispatched(
  status: "completed" | "waiting",
  forSkill: boolean,
): Promise<{ convId: string; runId: string; childConv: string; childRun: string }> {
  const convId = await createConv(req, orgId, agentId);
  const runId = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: convId,
      status,
      agent_version: 1,
      trigger_account_id: ownerId,
      trigger_seq: 0,
      ...(status === "waiting"
        ? {
            waiting_since: sql<Date>`now() - interval '5 minutes'`,
            wait_expires_at: sql<Date>`now() - interval '1 minute'`,
          }
        : { finished_at: sql<Date>`now() - interval '5 minutes'` }),
    })
    .execute();
  const childConv = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id: childConv,
      org_id: orgId,
      agent_id: agentId,
      account_id: ownerId,
      title: "Child",
      kind: "subagent",
      source: "subagent",
      parent_conversation_id: convId,
      subagent_type: "general-purpose",
      subagent_depth: 1,
    })
    .execute();
  const childRun = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: childRun,
      conversation_id: childConv,
      status: "running",
      agent_version: 1,
      trigger_account_id: ownerId,
      trigger_seq: 0,
      budget_run_id: runId,
    })
    .execute();
  await db
    .insertInto("subagent_dispatches")
    .values({
      parent_run_id: runId,
      parent_call_id: forSkill ? "skill-1" : "call-1",
      parent_conversation_id: convId,
      step: forSkill ? 0 : 1,
      child_conversation_id: childConv,
      child_run_id: childRun,
      resumed: false,
      budget_run_id: runId,
      for_skill: forSkill,
    })
    .execute();
  return { convId, runId, childConv, childRun };
}

describe("the sub-agent jobs a run's end owes (agent map spec §5.4)", () => {
  it("a finished parent run's stop-tree job leaves its active background child alone", async () => {
    const d = await dispatched("completed", false);
    await withOrgScope(orgId, () =>
      processStopTree(k.app.get(Waits), { runId: d.runId }, k.app.get(RunDeletion)),
    );
    expect(await runStatus(d.childRun)).toBe("running");
    expect(ofType(await eventsOf(db, d.childConv), "run_aborted")).toEqual([]);
  });

  it("deliver-to-parent delivers a background child's finish its finisher never wrote, once", async () => {
    const d = await dispatched("completed", false);
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(d.childConv, [
        {
          type: "run_finished",
          runId: d.childRun,
          payload: { reason: "completed", consumedUpToSeq: 0 },
        },
      ]),
    );
    await db
      .updateTable("runs")
      .set({ status: "completed", finished_at: sql<Date>`now() - interval '5 minutes'` })
      .where("id", "=", d.childRun)
      .execute();
    // the finisher died after the child's terminal commit: the job that commit owed delivers it
    await withOrgScope(orgId, () =>
      processDeliverToParent(k.app.get(Waits), { childRunId: d.childRun }),
    );
    expect(ofType(await eventsOf(db, d.convId), "subagent_delivery")).toHaveLength(1);
    expect(ofType(await eventsOf(db, d.convId), "subagent_finished")).toHaveLength(1);
    // a second run of the job (a redelivery) writes nothing more
    await withOrgScope(orgId, () =>
      processDeliverToParent(k.app.get(Waits), { childRunId: d.childRun }),
    );
    expect(ofType(await eventsOf(db, d.convId), "subagent_delivery")).toHaveLength(1);
  });

  it("a fork dispatch's wait timeout stops its child as timed_out", async () => {
    const d = await dispatched("waiting", true);
    const r = await withOrgScope(orgId, () =>
      k.app
        .get(Waits)
        .expire("subagents", subagentsWaitId(d.runId, 0), { runId: d.runId, step: 0 }),
    );
    expect(r.acted).toBe(true);
    expect(await runStatus(d.childRun)).toBe("aborted");
    const aborted = ofType(await eventsOf(db, d.childConv), "run_aborted");
    expect(aborted.map((e) => e.payload.detail)).toEqual(["wait_timeout"]);
    const finished = ofType(await eventsOf(db, d.convId), "subagent_finished");
    expect(finished.map((e) => e.payload.status)).toEqual(["timed_out"]);
    // a fork's child is never delivered: its waiting run writes the report itself
    expect(ofType(await eventsOf(db, d.convId), "subagent_delivery")).toEqual([]);
  });
});

describe("Loop confirmation decisions", () => {
  it("reserves its own round, keeps the original deadline and accepts one starter decision", async () => {
    // Hold the worker on an independent approval while racing decisions at the service boundary.
    const conversationId = await createConv(req, orgId, agentId);
    const { runId } = await startAndWait(conversationId, ECHO, "approval_requested");
    const ctx = { orgId, conversationId, runId };
    const questions = k.app.get(QuestionsService);
    await withOrgScope(orgId, async () => {
      expect(await loopConfirmation(questions, ctx, 1, false)).toBeNull();
      const pending = await loopConfirmation(questions, ctx, 1, true);
      if (!pending || typeof pending === "string")
        throw new Error("Expected a pending confirmation");
      expect(await loopConfirmation(questions, ctx, 1, false)).toEqual(pending);
      expect(await loopConfirmation(questions, ctx, 1, true)).toEqual(pending);
      const q = await questions.get(orgId, pending.id, ownerId);
      expect(Date.parse(q.expiresAt) - Date.parse(q.createdAt)).toBe(30 * 60_000);
      expect(q.form.fields[0]?.choices?.map((c) => c.value)).toEqual([true, false]);
      await expect(questions.answer(q.id, randomUUID(), { continue: true })).rejects.toMatchObject({
        code: "forbidden",
      });
      const decisions = await Promise.allSettled([
        questions.answer(q.id, ownerId, { continue: true }),
        questions.answer(q.id, ownerId, { continue: false }),
      ]);
      const winners = decisions.flatMap((d) => (d.status === "fulfilled" ? [d.value] : []));
      expect(winners).toHaveLength(1);
      expect(await loopConfirmation(questions, ctx, 1, false)).toBe(
        winners[0]?.answer?.continue ? "continue" : "stop",
      );
      expect(await questions.forCall(runId, q.callId)).toEqual([]);
      expect(await questions.expire(q.id)).toMatchObject({ outcome: "settled" });
      const due = await loopConfirmation(questions, ctx, 2, true);
      if (!due || typeof due === "string") throw new Error("Expected a new confirmation");
      await sql`UPDATE capybara.questions SET expires_at = now() WHERE id = ${due.id}`.execute(raw);
      await expect(questions.answer(due.id, ownerId, { continue: true })).rejects.toMatchObject({
        code: "question.already_answered",
      });
      await questions.expire(due.id);
      expect(await loopConfirmation(questions, ctx, 2, false)).toBe("expired");
    });
    const res = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/abort`,
    });
    expect(res.statusCode).toBe(202);
    const events = await eventsOf(db, conversationId);
    expect(ofType(events, "question_asked")).toHaveLength(2);
    expect(ofType(events, "question_answered")).toHaveLength(2);
    expect(resultsOf(events)).toMatchObject([{ content: APPROVAL_CANCELLED_TEXT }]);
  });
});
