import { randomUUID } from "node:crypto";
import { ToolError } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AutomationsService } from "../../src/automations/automations.service.js";
import { AutomationStore } from "../../src/automations/store.js";
import type { Automation } from "../../src/automations/types.js";
import { UNATTENDED_FIXED_ASK_ERROR } from "../../src/automations/unattended.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { AUTOMATION_TOOL_NAMES } from "../../src/tools/builtin-names.js";
import {
  cardChangedText,
  NOT_A_MEMBER_TEXT,
  notYoursText,
  scheduleWords,
} from "../../src/tools/builtins/automations.js";
import { BuiltinTools } from "../../src/tools/builtins/builtin-tools.js";
import { createDecidePolicy } from "../../src/tools/policy.js";
import {
  type BuiltinCallContext,
  type BuiltinTool,
  type CallPolicy,
  type ResolvedTool,
  ToolRegistry,
} from "../../src/tools/registry.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrg,
  createOrgWithProviders,
  enableExtensions,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * The automation builtins (scheduled tasks spec §11): `AutomationCreate` / `AutomationUpdate` are fixed
 * asks whose kernel-rendered card shows the whole task and whose result is exactly the approved
 * input; `here` targets this conversation or its IM direct chat; an unattended run can never
 * create or widen a task; `AutomationList` / `AutomationDelete` touch only the person's own tasks.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
const store = new AutomationStore();

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, fakeExtensionEntry("fake-trigger-source")],
      },
    ),
  );
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let orgId: string;
let ownerId: string;
let aliceId: string;
let bobId: string;
let owner: Req;
let alice: Req;
let agentId: string;
let definition: AgentDefinition;

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.deployment_settings");
  const accounts = accountsFor(db);
  const mk = async (login: string) =>
    (await accounts.createLocal({ login, password: PW, displayName: login })).id;
  ownerId = await mk("owner");
  aliceId = await mk("alice");
  bobId = await mk("bob");
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, aliceId, "member", ownerId);
  await testMembers(db).add(orgId, bobId, "member", ownerId);
  alice = await session(k, "alice");
  definition = {
    name: "Helper",
    avatarUrl: null,
    instructions: "Be helpful.",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
    modelParams: {},
    fallbackParams: {},
    disabledSkills: [],
    disabledTools: builtinsOff(...AUTOMATION_TOOL_NAMES, "CurrentTime"),
    toolPolicies: {},
  };
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: definition.name,
        instructions: definition.instructions,
        model: definition.model,
        disabledTools: definition.disabledTools,
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

const svc = () => k.app.get(AutomationsService);
const tool = (name: string): BuiltinTool => {
  const t = k.app
    .get(BuiltinTools)
    .list()
    .find((x) => x.spec.name === name);
  if (!t) throw new Error(`no builtin ${name}`);
  return t;
};
const callCtx = (accountId: string, conversationId: string): BuiltinCallContext => ({
  orgId,
  accountId,
  agentId,
  conversationId,
  rootConversationId: conversationId,
  callId: randomUUID(),
  approvalId: randomUUID(),
  personallyConfirmed: true,
  signal: new AbortController().signal,
});
const runTool = (name: string, input: unknown, ctx: BuiltinCallContext) =>
  withOrgScope(ctx.orgId, () => tool(name).run(input, ctx));
const policyOf = async (name: string, input: unknown, accountId: string, conv: string) =>
  (await withOrgScope(orgId, () =>
    tool(name).callPolicy?.(input, {
      orgId,
      accountId,
      agentId,
      conversationId: conv,
      runId: null,
    }),
  )) as CallPolicy;
const textOf = (r: Awaited<ReturnType<BuiltinTool["run"]>>) =>
  "content" in r ? r.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e.message;
    throw e;
  }
  throw new Error("expected a tool error");
}
const tasksOf = (accountId: string) => store.listForAccount(db, orgId, accountId);
const grantsOf = async (taskId: string) =>
  (await store.listGrants(db, taskId)).map((g) => g.toolKey).sort();

type Ev<T extends ConversationEvent["type"]> = Extract<ConversationEvent, { type: T }>;
const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], t: T) =>
  evs.filter((e): e is Ev<T> => e.type === t);

/** A direct chat of `accountId` on a connection of the agent, bound to `conv` and delivered. */
async function seedDm(conv: string, accountId: string): Promise<string> {
  // a connection exists only on an extension the org has enabled: targets and create ask for it
  await enableExtensions(raw, orgId, "fake-im");
  const connectionId = randomUUID();
  await sql`INSERT INTO capybara.channel_connections (id, org_id, plugin, name, agent_id, created_by)
    VALUES (${connectionId}, ${orgId}, 'fake-im', 'Team bot', ${agentId}, ${ownerId})`.execute(raw);
  await sql`INSERT INTO capybara.channel_threads
      (id, connection_id, chat_id, thread_key, account_id, conversation_id)
    VALUES (${randomUUID()}, ${connectionId}, 'chat-dm-1', ${`dm:ext-${accountId.slice(0, 8)}`},
      ${accountId}, ${conv})`.execute(raw);
  await sql`INSERT INTO capybara.channel_deliveries (conversation_id, connection_id, target, last_seq, updated_at)
    VALUES (${conv}, ${connectionId}, ${JSON.stringify({ chatId: "chat-dm-1", chatType: "dm" })}::jsonb,
      0, now())`.execute(raw);
  return connectionId;
}

const dailyTask = (accountId: string, name = "Digest"): Promise<Automation> =>
  withOrgScope(orgId, () =>
    svc().create(
      orgId,
      accountId,
      { caller: { kind: "web" }, approvedBy: "session" },
      {
        agentId,
        name,
        prompt: "Summarize yesterday.",
        trigger: { kind: "cron", expr: "0 9 * * *" },
        timeZone: "UTC",
        mode: "new",
        grants: [{ toolKey: "CurrentTime" }],
      },
    ),
  );

describe("automation tools (spec §11)", () => {
  it("a review model decision or an approval id alone cannot pre-approve automation tools", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const { personallyConfirmed: _confirmed, approvalId: _id, ...ctx } = callCtx(aliceId, conv);
    const input = {
      name: "Nightly",
      prompt: "Summarize",
      cron: "0 9 * * *",
      mode: "new",
      approvedTools: ["CurrentTime"],
    };
    for (const evidence of [
      { decision: { source: "review-model" as const } },
      { approvalId: randomUUID() },
      {},
    ]) {
      expect(await refusal(runTool("AutomationCreate", input, { ...ctx, ...evidence }))).toContain(
        "web session",
      );
    }
    expect(await db.selectFrom("automation_grants").selectAll().execute()).toEqual([]);
  });

  it("AutomationCreate asks and the created task matches the approved input", async () => {
    await db
      .updateTable("accounts")
      .set({ time_zone: "Asia/Shanghai" })
      .where("id", "=", aliceId)
      .execute();
    const conv = await createConv(alice, orgId, agentId);
    const input = {
      name: "Morning brief",
      prompt: "Summarize the news for me.",
      cron: "0 9 * * 1-5",
      mode: "new",
      approvedTools: ["CurrentTime"],
    };
    await postMessage(alice, orgId, conv, `tool:AutomationCreate:${JSON.stringify(input)}`);
    const asked = await waitFor(
      async () => ofType(await eventsOf(db, conv), "approval_requested")[0],
      20_000,
      "approval_requested",
    );
    expect(asked.payload.toolKey).toBe("AutomationCreate");
    const res = await alice({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/approvals/${asked.payload.approvalId}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    const approval = (res.json() as { approval: Record<string, unknown> }).approval;
    // only "once", a fixed ask, and the kernel's card: name, schedule with zone, target, tools
    expect(approval.scopes).toEqual(["once"]);
    expect(asked.payload.policy).toBe("fixed");
    expect(approval.summary).toEqual({
      zh:
        "创建自动化「Morning brief」：每个工作日 09:00（Asia/Shanghai）；" +
        "运行位置：每次运行新建对话；预先批准的工具：CurrentTime",
      en:
        'Create the automation "Morning brief": every weekday at 09:00 (Asia/Shanghai); ' +
        "runs in a new conversation for every run; approved tools: CurrentTime",
    });
    expect(await tasksOf(aliceId)).toEqual([]);
    const ok = await alice({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${asked.payload.approvalId}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const result = ofType(await eventsOf(db, conv), "tool_result").at(-1)?.payload;
    expect(result).toMatchObject({ toolKey: "AutomationCreate", isError: false });
    const [task] = await tasksOf(aliceId);
    expect(task).toMatchObject({
      accountId: aliceId,
      agentId,
      name: "Morning brief",
      prompt: "Summarize the news for me.",
      trigger: { kind: "cron", expr: "0 9 * * 1-5", timeZone: "Asia/Shanghai" },
      mode: "new",
      conversationId: null,
      chat: null,
      status: "active",
    });
    expect(await grantsOf(task?.id ?? "")).toEqual(["CurrentTime"]);
    expect(result?.content).toContain(`id ${task?.id}`);
  });

  it("AutomationCreate takes an event trigger: the card shows its filter, mode subject, unattendedAsk", async () => {
    await enableExtensions(raw, orgId, "fake-trigger-source");
    const conv = await createConv(alice, orgId, agentId);
    const input = {
      name: "Triage",
      prompt: "Triage the item.",
      trigger: {
        kind: "event",
        source: "fake-trigger-source",
        types: ["item.created"],
        filter: [{ fact: "status", op: "eq", value: "open" }],
      },
      mode: "subject",
      unattendedAsk: "wait",
    };
    const p = await policyOf("AutomationCreate", input, aliceId, conv);
    expect(p).toMatchObject({ policy: "ask", remember: false });
    expect(p.summary?.en).toContain("on fake-trigger-source events (item.created)");
    expect(p.summary?.en).toContain('filter: status eq "open"');
    expect(p.summary?.en).toContain("one conversation per event subject");
    expect(p.summary?.en).toContain("waits for the user");
    expect(p.summary?.zh).toContain("每个事项一条会话");
    const r = await runTool("AutomationCreate", input, callCtx(aliceId, conv));
    expect(textOf(r)).toContain('Created automation "Triage"');
    const [task] = await tasksOf(aliceId);
    expect(task).toMatchObject({
      mode: "subject",
      nextRunAt: null,
      unattendedAsk: "wait",
      trigger: { kind: "event", source: "fake-trigger-source", types: ["item.created"] },
    });
  });

  it("AutomationCreate needs exactly one of cron, runAt and trigger, and says why a bad filter fails", async () => {
    await enableExtensions(raw, orgId, "fake-trigger-source");
    const conv = await createConv(alice, orgId, agentId);
    const event = { kind: "event", source: "fake-trigger-source", types: ["item.created"] };
    const both = { name: "N", prompt: "p", cron: "0 9 * * *", trigger: event, mode: "new" };
    expect(await policyOf("AutomationCreate", both, aliceId, conv)).toMatchObject({
      policy: "deny",
      denyReason: expect.stringContaining("exactly one of cron"),
    });
    const filtered = {
      name: "N",
      prompt: "p",
      trigger: { ...event, filter: [{ fact: "internalNote", op: "eq", value: "x" }] },
      mode: "new",
    };
    const msg = await refusal(runTool("AutomationCreate", filtered, callCtx(aliceId, conv)));
    expect(msg).toContain("cannot be filtered on");
    expect(msg).toContain("filterable facts");
    // chat mode is a time automation's
    const chat = {
      name: "N",
      prompt: "p",
      trigger: event,
      mode: "chat",
      chat: { connectionId: "c", chatId: "x" },
    };
    expect(await refusal(runTool("AutomationCreate", chat, callCtx(aliceId, conv)))).toContain(
      "cannot post into an IM chat",
    );
  });

  it("here in an IM DM creates a chat task", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    const input = {
      name: "Check",
      prompt: "Check the build.",
      runAt: "2099-01-01T15:00",
      mode: "here",
    };
    const p = await policyOf("AutomationCreate", input, aliceId, conv);
    expect(p.summary?.en).toContain("runs in the direct chat on Team bot");
    expect(p.summary?.zh).toContain("运行位置：Team bot 的私聊");
    const r = await runTool("AutomationCreate", input, callCtx(aliceId, conv));
    expect(textOf(r)).toContain("the direct chat on Team bot");
    const [task] = await tasksOf(aliceId);
    expect(task).toMatchObject({
      mode: "chat",
      conversationId: null,
      chat: { connectionId, chatId: "chat-dm-1", chatType: "dm" },
      trigger: { kind: "once", at: "2099-01-01T15:00" },
    });
  });

  it("chat mode posts into the named chat as the connection's agent", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    const input = {
      name: "DM brief",
      prompt: "Summarize the build.",
      cron: "0 9 * * *",
      mode: "chat",
      chat: { connectionId, chatId: "chat-dm-1", agentId },
    };
    const p = await policyOf("AutomationCreate", input, aliceId, conv);
    expect(p).toMatchObject({ key: "AutomationCreate", policy: "ask", remember: false });
    expect(p.summary?.en).toContain("runs in the direct chat on Team bot");
    const r = await runTool("AutomationCreate", input, callCtx(aliceId, conv));
    expect(textOf(r)).toContain("the direct chat on Team bot");
    const [task] = await tasksOf(aliceId);
    expect(task).toMatchObject({
      accountId: aliceId,
      agentId,
      mode: "chat",
      conversationId: null,
      chat: { connectionId, chatId: "chat-dm-1", chatType: "dm" },
    });
  });

  it("a chat card never shows the name of another org's connection (issue #115)", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const otherOrg = await createOrg(owner, "Other");
    await enableExtensions(raw, otherOrg, "fake-im");
    const foreign = randomUUID();
    await sql`INSERT INTO capybara.channel_connections (id, org_id, plugin, name, agent_id, created_by)
      VALUES (${foreign}, ${otherOrg}, 'fake-im', 'Other org bot', ${agentId}, ${ownerId})`.execute(
      raw,
    );
    const input = {
      name: "DM brief",
      prompt: "Summarize the build.",
      cron: "0 9 * * *",
      mode: "chat",
      chat: { connectionId: foreign, chatId: "chat-dm-1", agentId },
    };
    const p = await policyOf("AutomationCreate", input, aliceId, conv);
    expect(p.summary?.en).not.toContain("Other org bot");
    expect(p.summary?.en).toContain(`the direct chat on ${foreign}`);
    expect(await refusal(runTool("AutomationCreate", input, callCtx(aliceId, conv)))).toBeTruthy();
    expect(await tasksOf(aliceId)).toEqual([]);
  });

  it("agentId is a chat property; the old top-level form is rejected", async () => {
    type Schema = { properties: Record<string, { properties?: Record<string, unknown> }> };
    const create = tool("AutomationCreate").spec.inputSchema as Schema;
    expect(create.properties.agentId).toBeUndefined();
    expect(create.properties.chat?.properties?.agentId).toBeDefined();
    const update = tool("AutomationUpdate").spec.inputSchema as Schema;
    expect(update.properties.agentId).toBeUndefined();
    expect(update.properties.chat?.properties?.agentId).toBeDefined();
    // a direct call parses with the tool's strict schema: the former top-level form no longer does
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    const old = {
      name: "Old shape",
      prompt: "Say hi.",
      cron: "0 9 * * *",
      mode: "chat",
      chat: { connectionId, chatId: "chat-dm-1" },
      agentId,
    };
    expect(await refusal(runTool("AutomationCreate", old, callCtx(aliceId, conv)))).toContain(
      "Invalid input",
    );
    const task = await dailyTask(aliceId);
    expect(
      await refusal(runTool("AutomationUpdate", { id: task.id, agentId }, callCtx(aliceId, conv))),
    ).toContain("Invalid input");
    expect((await tasksOf(aliceId)).map((t) => t.id)).toEqual([task.id]);
  });

  it("a chat task for another agent is refused", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: { name: "Other", instructions: "Be helpful.", model: definition.model },
        visibility: "org",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const otherAgentId = (res.json() as { agent: { id: string } }).agent.id;
    const input = {
      name: "Wrong agent",
      prompt: "Say hi.",
      cron: "0 9 * * *",
      mode: "chat",
      chat: { connectionId, chatId: "chat-dm-1", agentId: otherAgentId },
    };
    expect(await refusal(runTool("AutomationCreate", input, callCtx(aliceId, conv)))).toContain(
      "The chat belongs to another agent",
    );
    expect(await tasksOf(aliceId)).toEqual([]);
  });

  it("AutomationTargets lists the user's chats, the same data as the service", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    // a group on a channel without threads, and another member's DM, are not offered
    await sql`INSERT INTO capybara.channel_threads
        (id, connection_id, chat_id, thread_key, account_id, conversation_id)
      VALUES (${randomUUID()}, ${connectionId}, 'g-1', 'm-root-1', ${aliceId}, ${conv})`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.channel_threads
        (id, connection_id, chat_id, thread_key, account_id, conversation_id)
      VALUES (${randomUUID()}, ${connectionId}, 'chat-dm-bob', 'dm:ext-bob', ${bobId}, ${conv})`.execute(
      raw,
    );
    const expected = await withOrgScope(orgId, () => svc().chatTargets(orgId, aliceId));
    expect(expected.map((t) => t.chatId)).toEqual(["chat-dm-1"]);
    const r = await runTool("AutomationTargets", {}, callCtx(aliceId, conv));
    const text = textOf(r);
    expect(text).toContain(`connectionId=${connectionId}`);
    expect(text).toContain("chatId=chat-dm-1");
    expect(text).toContain("chatType=dm");
    expect(text).toContain(`agentId=${agentId}`);
    expect(text).not.toContain("chat-dm-bob");
    expect(text).not.toContain("g-1");
    expect("display" in r ? r.display : undefined).toEqual({
      summary: { zh: "可送达的聊天（1 个）", en: "Listed 1 delivery chats" },
    });
  });

  it("a chat on a channel plugin disabled in the org is hidden and refused at create", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    await sql`UPDATE capybara.component_org_switches SET enabled = false
      WHERE kind = 'extension' AND org_id = ${orgId} AND component_id = 'fake-im'`.execute(raw);
    const listed = textOf(await runTool("AutomationTargets", {}, callCtx(aliceId, conv)));
    expect(listed).toContain("no IM chats");
    const input = {
      name: "Hidden",
      prompt: "Say hi.",
      cron: "0 9 * * *",
      mode: "chat",
      chat: { connectionId, chatId: "chat-dm-1" },
    };
    expect(await refusal(runTool("AutomationCreate", input, callCtx(aliceId, conv)))).toContain(
      "extension is disabled in this organization",
    );
    expect(await tasksOf(aliceId)).toEqual([]);
  });

  it("AutomationUpdate moves a task into a chat", async () => {
    const task = await dailyTask(aliceId);
    const conv = await createConv(alice, orgId, agentId);
    const connectionId = await seedDm(conv, aliceId);
    const input = {
      id: task.id,
      mode: "chat" as const,
      chat: { connectionId, chatId: "chat-dm-1", agentId },
    };
    const p = await policyOf("AutomationUpdate", input, aliceId, conv);
    expect(p.summary?.en).toContain(
      "runs in a new conversation for every run → the direct chat on Team bot",
    );
    await runTool("AutomationUpdate", input, callCtx(aliceId, conv));
    expect(await store.getTask(db, orgId, task.id)).toMatchObject({
      mode: "chat",
      conversationId: null,
      chat: { connectionId, chatId: "chat-dm-1", chatType: "dm" },
    });
  });

  it("here in a web conversation creates a conversation task", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const input = {
      name: "Again",
      prompt: "Look at this again.",
      runAt: "2099-01-01T15:00",
      mode: "here",
    };
    const p = await policyOf("AutomationCreate", input, aliceId, conv);
    expect(p.summary?.en).toContain("runs in this conversation");
    await runTool("AutomationCreate", input, callCtx(aliceId, conv));
    const [task] = await tasksOf(aliceId);
    expect(task).toMatchObject({ mode: "conversation", conversationId: conv, chat: null });
    // no run_context yet: the org's zone, else UTC
    expect(task?.trigger).toMatchObject({ timeZone: "UTC" });
  });

  it("an unattended run cannot create a task", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const { tools } = await withOrgScope(orgId, () =>
      k.app.get(ToolRegistry).forAgent(orgId, { ...definition, source: "web" }),
    );
    const create = tools.find((t) => t.key === "AutomationCreate") as ResolvedTool;
    const update = tools.find((t) => t.key === "AutomationUpdate") as ResolvedTool;
    expect(create).toBeDefined();
    // even a task grant for it does not let it through
    const task = await dailyTask(aliceId);
    await store.addGrant(db, task.id, {
      toolKey: "AutomationCreate",
      specHash: create.specHash,
      connectorId: null,
    });
    const input = { name: "X", prompt: "Y", cron: "0 9 * * *", mode: "new" };
    const decidePolicy = createDecidePolicy(db);
    const decide: typeof decidePolicy = (...args) =>
      withOrgScope(orgId, () => decidePolicy(...args));
    const ctx = async (t: ResolvedTool, unattendedAsk: "fail" | "wait" | null) => ({
      orgId,
      accountId: aliceId,
      agentId,
      conversationId: conv,
      runId: randomUUID(),
      callPolicy: await policyOf(t.key, input, aliceId, conv),
      ...(unattendedAsk !== null && {
        unattended: {
          taskId: task.id,
          taskRunId: randomUUID(),
          trial: false,
          unattendedAsk,
        },
      }),
    });
    expect(await decide(create, definition, await ctx(create, "fail"))).toEqual({
      refused: UNATTENDED_FIXED_ASK_ERROR("AutomationCreate"),
    });
    // wait mode and attended runs: a fixed ask, never a grant
    expect(await decide(create, definition, await ctx(create, "wait"))).toMatchObject({
      ask: { toolKey: "AutomationCreate", policy: "fixed" },
    });
    expect(await decide(create, definition, await ctx(create, null))).toMatchObject({
      ask: { toolKey: "AutomationCreate", policy: "fixed" },
    });
    // the update of an own task is refused the same way
    const upd = { id: task.id, approvedTools: ["CurrentTime", "AutomationList"] };
    const updCtx = {
      ...(await ctx(update, "fail")),
      callPolicy: await policyOf("AutomationUpdate", upd, aliceId, conv),
    };
    expect(await decide(update, definition, updCtx)).toEqual({
      refused: UNATTENDED_FIXED_ASK_ERROR("AutomationUpdate"),
    });
  });

  it("AutomationDelete refuses another member's task", async () => {
    const bobs = await dailyTask(bobId, "Bob's digest");
    const mine = await dailyTask(aliceId, "Alice's digest");
    const conv = await createConv(owner, orgId, agentId);
    // the owner is an org admin, and still cannot delete bob's task through the tool
    expect(
      await refusal(runTool("AutomationDelete", { id: bobs.id }, callCtx(ownerId, conv))),
    ).toBe(notYoursText(bobs.id));
    expect(await store.getTask(db, orgId, bobs.id)).not.toBeNull();
    const aliceConv = await createConv(alice, orgId, agentId);
    expect(
      await refusal(runTool("AutomationDelete", { id: bobs.id }, callCtx(aliceId, aliceConv))),
    ).toBe(notYoursText(bobs.id));
    const r = await runTool("AutomationDelete", { id: mine.id }, callCtx(aliceId, aliceConv));
    expect(textOf(r)).toContain('Deleted automation "Alice\'s digest"');
    expect(await store.getTask(db, orgId, mine.id)).toBeNull();
  });

  it("AutomationUpdate shows the diff and grants exactly the approved list", async () => {
    const task = await dailyTask(aliceId);
    const conv = await createConv(alice, orgId, agentId);
    const input = { id: task.id, cron: "0 10 * * 1", approvedTools: ["AutomationList"] };
    const p = await policyOf("AutomationUpdate", input, aliceId, conv);
    expect(p).toMatchObject({ key: "AutomationUpdate", policy: "ask", remember: false });
    expect(p.summary?.en).toBe(
      'Change the automation "Digest": schedule every day at 09:00 (UTC) → every Monday at ' +
        "10:00 (UTC); approved tools: AutomationList (adds AutomationList; removes CurrentTime)",
    );
    expect(p.summary?.zh).toBe(
      "修改自动化「Digest」：时间 每天 09:00（UTC） → 每周一 10:00（UTC）；" +
        "预先批准的工具：AutomationList（新增 AutomationList；移除 CurrentTime）",
    );
    await runTool("AutomationUpdate", input, callCtx(aliceId, conv));
    expect(await grantsOf(task.id)).toEqual(["AutomationList"]);
    expect((await store.getTask(db, orgId, task.id))?.trigger).toEqual({
      kind: "cron",
      expr: "0 10 * * 1",
      timeZone: "UTC",
    });
    // a refused grant rolls the whole change back
    const bad = { id: task.id, name: "Renamed", approvedTools: ["AutomationCreate"] };
    expect(await refusal(runTool("AutomationUpdate", bad, callCtx(aliceId, conv)))).toContain(
      "Remove it from approvedTools",
    );
    expect((await store.getTask(db, orgId, task.id))?.name).toBe("Digest");
    expect(await grantsOf(task.id)).toEqual(["AutomationList"]);
    // another member's task is denied before anyone is asked
    const bobs = await dailyTask(bobId);
    expect(
      await policyOf("AutomationUpdate", { id: bobs.id, name: "Mine" }, aliceId, conv),
    ).toEqual({
      key: "AutomationUpdate",
      policy: "deny",
      remember: false,
      denyReason: notYoursText(bobs.id),
    });
  });

  it("a target that changed after the approval refuses the call", async () => {
    const conv = await createConv(alice, orgId, agentId);
    const input = { name: "Later", prompt: "Look again.", runAt: "2099-01-01T15:00", mode: "here" };
    await postMessage(alice, orgId, conv, `tool:AutomationCreate:${JSON.stringify(input)}`);
    const asked = await waitFor(
      async () => ofType(await eventsOf(db, conv), "approval_requested")[0],
      20_000,
      "approval_requested",
    );
    // the card said "this conversation"; the conversation becomes a DM thread before approval
    await seedDm(conv, aliceId);
    const ok = await alice({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${asked.payload.approvalId}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const result = ofType(await eventsOf(db, conv), "tool_result").at(-1)?.payload;
    expect(result).toMatchObject({
      toolKey: "AutomationCreate",
      isError: true,
      content: cardChangedText("AutomationCreate"),
    });
    expect(await tasksOf(aliceId)).toEqual([]);
  });

  it("the update card shows the new prompt and the kept tools", async () => {
    const task = await dailyTask(aliceId);
    const conv = await createConv(alice, orgId, agentId);
    const p = await policyOf(
      "AutomationUpdate",
      { id: task.id, prompt: "Only the headlines." },
      aliceId,
      conv,
    );
    expect(p.summary).toEqual({
      zh: "修改自动化「Digest」：新提示词「Only the headlines.」；预先批准的工具：CurrentTime（不变）",
      en: 'Change the automation "Digest": new prompt "Only the headlines."; approved tools: CurrentTime (unchanged)',
    });
    const long = "x".repeat(400);
    const q = await policyOf("AutomationUpdate", { id: task.id, prompt: long }, aliceId, conv);
    expect(q.summary?.en).toContain(`new prompt "${"x".repeat(299)}…"`);
  });

  it("a person who left the org cannot list or delete", async () => {
    const task = await dailyTask(aliceId);
    const conv = await createConv(alice, orgId, agentId);
    await sql`DELETE FROM capybara.memberships WHERE org_id = ${orgId} AND account_id = ${aliceId}`.execute(
      raw,
    );
    expect(await refusal(runTool("AutomationList", {}, callCtx(aliceId, conv)))).toBe(
      NOT_A_MEMBER_TEXT,
    );
    expect(
      await refusal(runTool("AutomationDelete", { id: task.id }, callCtx(aliceId, conv))),
    ).toBe(NOT_A_MEMBER_TEXT);
    expect(await store.getTask(db, orgId, task.id)).not.toBeNull();
  });

  it("AutomationList lists only the person's own tasks", async () => {
    const mine = await dailyTask(aliceId, "Alice's digest");
    await dailyTask(bobId, "Bob's digest");
    const conv = await createConv(alice, orgId, agentId);
    const text = textOf(await runTool("AutomationList", {}, callCtx(aliceId, conv)));
    expect(text).toContain(`- ${mine.id}: "Alice's digest", every day at 09:00 (UTC), active`);
    expect(text).not.toContain("Bob's digest");
  });

  it("the tools are hidden while the org has automations turned off", async () => {
    const before = await withOrgScope(orgId, () =>
      k.app.get(ToolRegistry).forAgent(orgId, { ...definition, source: "web" }),
    );
    expect(before.tools.map((t) => t.key)).toEqual(
      expect.arrayContaining([...AUTOMATION_TOOL_NAMES]),
    );
    await withOrgScope(orgId, () =>
      k.app.get(OrgSettingsService).update(orgId, { automations: { enabled: false } }, ownerId),
    );
    const after = await withOrgScope(orgId, () =>
      k.app.get(ToolRegistry).forAgent(orgId, { ...definition, source: "web" }),
    );
    for (const n of AUTOMATION_TOOL_NAMES) expect(after.tools.map((t) => t.key)).not.toContain(n);
    expect(after.unavailable).toEqual([]);
  });

  it("schedules read in words, an unusual cron as its expression", () => {
    expect(scheduleWords({ kind: "cron", expr: "15 * * * *", timeZone: "UTC" }).en).toBe(
      "every hour at minute 15 (UTC)",
    );
    expect(scheduleWords({ kind: "cron", expr: "0 8 1 * *", timeZone: "UTC" }).zh).toBe(
      "每月 1 日 08:00（UTC）",
    );
    expect(scheduleWords({ kind: "cron", expr: "0 8,20 * * *", timeZone: "UTC" }).en).toBe(
      'on the cron schedule "0 8,20 * * *" (UTC)',
    );
  });
});

it("AutomationCreate inherits none from its trusted root", async () => {
  const conv = await createConv(alice, orgId, agentId, "none");
  await runTool(
    "AutomationCreate",
    { name: "Morning", prompt: "Remind me", cron: "0 9 * * *", mode: "new" },
    callCtx(aliceId, conv),
  );
  expect(await tasksOf(aliceId)).toMatchObject([{ noComputer: true, deviceId: null }]);
});

it("AutomationUpdate refuses changes and new grants before asking from none", async () => {
  const t = await dailyTask(aliceId);
  const conv = await createConv(alice, orgId, agentId, "none");
  const input = { id: t.id, prompt: "Changed", approvedTools: ["Bash"] };
  await postMessage(alice, orgId, conv, `tool:AutomationUpdate:${JSON.stringify(input)}`);
  const events = await waitFor(async () => {
    const all = await eventsOf(db, conv);
    return ofType(all, "approval_requested").length || ofType(all, "tool_result").length
      ? all
      : undefined;
  });
  expect(ofType(events, "approval_requested")).toHaveLength(0);
  expect(ofType(events, "tool_result")[0]?.payload.deviceRefusal?.reason).toBe(
    "device_policy_none",
  );
  await expect(runTool("AutomationUpdate", input, callCtx(aliceId, conv))).rejects.toThrow(
    /computer/,
  );
  expect((await store.getTask(db, orgId, t.id))?.prompt).toBe(t.prompt);
  expect(await grantsOf(t.id)).toEqual(["CurrentTime"]);
});

it("AutomationUpdate allows a pure revocation but refuses a replacement grant from none", async () => {
  const task = await dailyTask(aliceId);
  const conv = await createConv(alice, orgId, agentId, "none");
  const replace = (approvedTools: string[]) =>
    runTool("AutomationUpdate", { id: task.id, approvedTools }, callCtx(aliceId, conv));
  await expect(replace(["Bash"])).rejects.toThrow(/computer/);
  expect(await grantsOf(task.id)).toEqual(["CurrentTime"]);
  await replace([]);
  expect(await grantsOf(task.id)).toEqual([]);
});
