import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { type KernelEventMap, KernelEvents } from "../../src/infra/events/kernel-events.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import type { ApprovalRecord, ApprovalRequestInput } from "../../src/tools/approvals.service.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { eventLogFor, legacyDbFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar, sessionPrincipal } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { eventsOf, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { approvalsFor } from "../helpers/tools.js";

/**
 * 审批 HTTP。两个内核实例（各自的连接池与 HTTP 连接器，共用 PG / Redis）模拟两个副本，
 * 覆盖 Review Focus 1：同一审批在两个副本上被并发处理，恰好一个成功。
 */

let pgc: TestContainer;
let rd: TestContainer;
let ka: TestKernel;
let kb: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;
let tokens: ApiTokenService;

const PW = "correct horse battery";
const silent = () => createLogger("error", { write: () => {} });
const kernelConfig = () =>
  KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    roles: ["api"],
  });

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  ka = await startKernel(kernelConfig(), { env: {}, logger: silent() });
  kb = await startKernel(kernelConfig(), { env: {}, logger: silent() });
  raw = createDb(pgc.url, 5);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
  tokens = apiTokensFor(db);
});
afterAll(async () => {
  await kb?.close();
  await ka?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

type Req = ReturnType<typeof asUser>;
const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

let owner: Account;
let orgId: string;
let initiator: { account: Account; req: Req; reqB: Req };
let admin: { account: Account; req: Req; reqB: Req };
let other: { account: Account; req: Req; reqB: Req };
let agentId: string;
let conversationId: string;
let runId: string;
let connectorId: string;

/** 在两个副本上各持有一个会话（同一 Cookie 罐：登录后的 Cookie 两边都认）。 */
async function login(loginName: string): Promise<{ req: Req; reqB: Req }> {
  const jar = cookieJar();
  const req = asUser(ka.http, jar);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: loginName, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { req, reqB: asUser(kb.http, jar) };
}

async function member(loginName: string, role: "admin" | "member" | "guest") {
  const account = await accounts.createLocal({
    login: loginName,
    password: PW,
    displayName: loginName,
  });
  await members.add(orgId, account.id, role, owner.id);
  return { account, ...(await login(loginName)) };
}

const svc = () => ka.app.get(ApprovalsService);

function request(over: Partial<ApprovalRequestInput> = {}): Promise<ApprovalRecord> {
  return withOrgScope(over.orgId ?? orgId, () =>
    svc().request({
      orgId,
      conversationId,
      runId,
      step: 1,
      callId: `c-${randomUUID().slice(0, 8)}`,
      toolKey: "mcp__docs__create_doc",
      specHash: "hash-1",
      connectorId,
      input: { title: "Q3 plan" },
      requestedFor: initiator.account.id,
      approverRole: null,
      ...over,
    }),
  );
}

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  const o = await login("owner");
  const res = await o.req({ method: "POST", url: "/api/v1/orgs", payload: { name: "Acme" } });
  expect(res.statusCode).toBe(201);
  orgId = (res.json() as { org: { id: string } }).org.id;
  initiator = await member("ini", "member");
  admin = await member("adm", "admin");
  other = await member("oth", "member");

  agentId = randomUUID();
  conversationId = randomUUID();
  runId = randomUUID();
  connectorId = randomUUID();
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${initiator.account.id}, 'org', 1)`.execute(raw);
  await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
    VALUES (${agentId}, 1, ${JSON.stringify({ name: "Writer" })}::jsonb, ${initiator.account.id})`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
    VALUES (${conversationId}, ${orgId}, ${agentId}, ${initiator.account.id})`.execute(raw);
  await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
    VALUES (${runId}, ${conversationId}, 'running', 1, ${initiator.account.id}, 0)`.execute(raw);
  await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, created_by)
    VALUES (${connectorId}, ${orgId}, 'docs', 'Docs', 'test', ${owner.id})`.execute(raw);
});

const base = () => `/api/v1/orgs/${orgId}/approvals`;
const ids = (res: { json(): unknown }) =>
  (res.json() as { approvals: { id: string }[] }).approvals.map((a) => a.id).sort();

describe("列表与详情的可见性", () => {
  it("requested_for 审批只对被指定的人（发起人）可见", async () => {
    const a = await request();
    const mine = await initiator.req({ method: "GET", url: `${base()}?status=pending` });
    expect(mine.statusCode).toBe(200);
    expect(ids(mine)).toEqual([a.id]);
    for (const u of [admin, other]) {
      expect(ids(await u.req({ method: "GET", url: `${base()}?status=pending` }))).toEqual([]);
      const one = await u.req({ method: "GET", url: `${base()}/${a.id}` });
      expect(one.statusCode).toBe(404);
      expect(errCode(one)).toBe("approval.not_found");
    }
  });

  it("按角色升级的审批：对 admin / owner 可见，对发起人（即使已升为 admin）与角色不足者不可见（R2）", async () => {
    const a = await request({ requestedFor: null, approverRole: "admin" });
    expect(ids(await admin.req({ method: "GET", url: base() }))).toEqual([a.id]);
    const ownerSession = await login("owner");
    expect(ids(await ownerSession.req({ method: "GET", url: base() }))).toEqual([a.id]);
    expect(ids(await other.req({ method: "GET", url: base() }))).toEqual([]);
    await sql`UPDATE capybara.memberships SET role = 'admin'
      WHERE org_id = ${orgId} AND account_id = ${initiator.account.id}`.execute(raw);
    expect(ids(await initiator.req({ method: "GET", url: base() }))).toEqual([]);
    const own = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(own.statusCode).toBe(404);
    expect(errCode(own)).toBe("approval.not_found");
  });

  it("hides the reserved identity and refuses standing grants for direct approvals", async () => {
    await sql`UPDATE capybara.agents SET is_direct=true WHERE id=${agentId}`.execute(raw);
    const a = await request();
    const url = `${base()}/${a.id}`;
    const detail = await initiator.req({ method: "GET", url });
    expect(detail.json().approval).toMatchObject({
      agent: { id: "", name: "" },
      scopes: ["once", "session"],
    });
    expect(detail.body).not.toContain(agentId);
    const standing = await initiator.req({
      method: "POST",
      url: `${url}/decision`,
      payload: { decision: "approve", scope: "always" },
    });
    expect(errCode(standing)).toBe("approval.scope_not_allowed");
    const once = await initiator.req({
      method: "POST",
      url: `${url}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(once.statusCode, once.body).toBe(200);
    expect(once.body).not.toContain(agentId);
    const audits = await db
      .selectFrom("audit_events")
      .selectAll()
      .where("org_id", "=", orgId)
      .execute();
    expect(JSON.stringify(audits)).not.toContain(agentId);
  });

  it("详情：工具名、连接器、参数、agent、会话链接、过期时间", async () => {
    const a = await request();
    const res = await initiator.req({ method: "GET", url: `${base()}/${a.id}` });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { approval: unknown }).approval).toMatchObject({
      id: a.id,
      status: "pending",
      toolKey: "mcp__docs__create_doc",
      toolName: "create_doc",
      connector: { id: connectorId, name: "Docs", slug: "docs" },
      input: { title: "Q3 plan" },
      agent: { id: agentId, name: "Writer" },
      conversationId,
      conversationPath: `/chat/${conversationId}`,
      initiatorAccountId: initiator.account.id,
      requestedFor: initiator.account.id,
      approverRole: null,
      expiresAt: a.expiresAt,
    });
  });

  it("status 过滤：已处理的不出现在 pending 列表", async () => {
    const a = await request();
    const b = await request();
    await initiator.req({
      method: "POST",
      url: `${base()}/${b.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(ids(await initiator.req({ method: "GET", url: `${base()}?status=pending` }))).toEqual([
      a.id,
    ]);
    expect(ids(await initiator.req({ method: "GET", url: base() }))).toEqual([a.id, b.id].sort());
    const bad = await initiator.req({ method: "GET", url: `${base()}?status=nope` });
    expect(bad.statusCode).toBe(400);
  });

  it("pending 列表不含已到期（expires_at <= now()）但超时任务尚未处理的审批", async () => {
    const a = await request();
    const b = await request();
    await sql`UPDATE capybara.approvals SET expires_at = now() - interval '1 second'
      WHERE id = ${b.id}`.execute(raw);
    expect(ids(await initiator.req({ method: "GET", url: `${base()}?status=pending` }))).toEqual([
      a.id,
    ]);
  });
});

describe("decider person shape", () => {
  it("an approval decided by an admin carries decidedByPerson (list and detail)", async () => {
    const a = await request({ requestedFor: null, approverRole: "admin" });
    const pending = await admin.req({ method: "GET", url: `${base()}/${a.id}` });
    expect((pending.json() as { approval: { decidedByPerson: unknown } }).approval).toMatchObject({
      decidedByPerson: null,
    });
    const res = await admin.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(res.statusCode).toBe(200);
    const one = await admin.req({ method: "GET", url: `${base()}/${a.id}` });
    expect((one.json() as { approval: unknown }).approval).toMatchObject({
      decidedBy: admin.account.id,
      decidedByPerson: { id: admin.account.id, name: "adm", avatarUrl: null },
    });
    const list = await admin.req({ method: "GET", url: base() });
    expect(
      (
        list.json() as { approvals: { id: string; decidedByPerson: { name: string } }[] }
      ).approvals.find((x) => x.id === a.id)?.decidedByPerson.name,
    ).toBe("adm");
  });

  it("a guest gets decidedByPerson without org.members.read", async () => {
    const guest = await member("gst", "guest");
    const a = await request({ requestedFor: guest.account.id });
    const res = await guest.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(res.statusCode).toBe(200);
    const members = await guest.req({ method: "GET", url: `/api/v1/orgs/${orgId}/members` });
    expect(members.statusCode).toBe(403);
    const one = await guest.req({ method: "GET", url: `${base()}/${a.id}` });
    expect(one.statusCode).toBe(200);
    expect((one.json() as { approval: unknown }).approval).toMatchObject({
      decidedByPerson: { id: guest.account.id, name: "gst" },
    });
  });
});

describe("决定", () => {
  it("非发起人不能处理 requested_for 审批", async () => {
    const a = await request();
    for (const u of [admin, other]) {
      const res = await u.req({
        method: "POST",
        url: `${base()}/${a.id}/decision`,
        payload: { decision: "approve" },
      });
      expect(res.statusCode).toBe(404);
      expect(errCode(res)).toBe("approval.not_found");
    }
    const row = await db
      .selectFrom("approvals")
      .select("status")
      .where("id", "=", a.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("pending");
  });

  it("批准（本会话）→ approval_decided 事件 + 会话授权；再拒绝 → 409 approval.already_decided", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", scope: "session", note: "ok" },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { approval: unknown }).approval).toMatchObject({
      status: "approved",
      scope: "session",
      decidedBy: initiator.account.id,
    });
    const grants = await db.selectFrom("conversation_tool_grants").selectAll().execute();
    expect(grants).toEqual([
      {
        conversation_id: conversationId,
        tool_key: "mcp__docs__create_doc",
        spec_hash: "hash-1",
        connector_id: connectorId,
      },
    ]);
    const evs = (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_decided");
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      runId,
      payload: {
        approvalId: a.id,
        callId: a.callId,
        decision: "approved",
        scope: "session",
        byAccountId: initiator.account.id,
      },
    });
    const audit = await db
      .selectFrom("audit_events")
      .select(["action", "actor_account_id", "detail"])
      .where("action", "=", "approval.decided")
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toMatchObject({
      toolKey: "mcp__docs__create_doc",
      decision: "approved",
    });

    const again = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(again.statusCode).toBe(409);
    expect(errCode(again)).toBe("approval.already_decided");
  });

  it("an approval limited to once: the detail names its summary and scopes; session / always → 409 approval.scope_not_allowed", async () => {
    const a = await request({
      toolKey: "Platform:marketplaces.add",
      connectorId: null,
      specHash: "hash-p",
      input: { action: "call", operation: "marketplaces.add", params: { url: "https://m.test" } },
      summary: { zh: "添加市场源 https://m.test", en: "Add marketplace https://m.test" },
      scopes: ["once"],
    });
    const plain = await request();
    const detail = await initiator.req({ method: "GET", url: `${base()}/${a.id}` });
    expect((detail.json() as { approval: unknown }).approval).toMatchObject({
      toolKey: "Platform:marketplaces.add",
      summary: { zh: "添加市场源 https://m.test", en: "Add marketplace https://m.test" },
      scopes: ["once"],
    });
    const list = await initiator.req({ method: "GET", url: `${base()}?status=pending` });
    const listed = (list.json() as { approvals: { id: string; scopes: string[] }[] }).approvals;
    expect(listed.find((x) => x.id === plain.id)).toMatchObject({
      summary: null,
      scopes: ["once", "session", "always"],
    });
    for (const scope of ["always", "session"]) {
      const res = await initiator.req({
        method: "POST",
        url: `${base()}/${a.id}/decision`,
        payload: { decision: "approve", scope },
      });
      expect(res.statusCode).toBe(409);
      expect(errCode(res)).toBe("approval.scope_not_allowed");
    }
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("conversation_tool_grants").selectAll().execute()).toEqual([]);
    const once = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(once.statusCode).toBe(200);
    expect((once.json() as { approval: unknown }).approval).toMatchObject({
      status: "approved",
      scope: "once",
    });
  });

  it("以后都允许 → tool_grants；可在 /me/tool-grants 列出与撤销", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", scope: "always" },
    });
    expect(res.statusCode).toBe(200);
    const list = await initiator.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/me/tool-grants`,
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { grants: unknown[] }).grants).toEqual([
      expect.objectContaining({
        agentId,
        agentName: "Writer",
        toolKey: "mcp__docs__create_doc",
        specHash: "hash-1",
      }),
    ]);
    // 别人看不到、删不掉
    const others = await other.req({ method: "GET", url: `/api/v1/orgs/${orgId}/me/tool-grants` });
    expect((others.json() as { grants: unknown[] }).grants).toEqual([]);
    await other.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/me/tool-grants/${agentId}/mcp__docs__create_doc`,
    });
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toMatchObject([
      { tool_key: "mcp__docs__create_doc", spec_hash: "hash-1", connector_id: connectorId },
    ]);

    const del = await initiator.reqB({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/me/tool-grants/${agentId}/mcp__docs__create_doc`,
    });
    expect(del.statusCode).toBe(204);
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toEqual([]);
  });

  it("a remembered grant keyed Platform:<operation> is revoked over the URL-encoded key", async () => {
    const key = "Platform:agents.create";
    await db
      .insertInto("tool_grants")
      .values({
        org_id: orgId,
        account_id: initiator.account.id,
        agent_id: agentId,
        tool_key: key,
        spec_hash: "hash-p",
      })
      .execute();
    const url = `/api/v1/orgs/${orgId}/me/tool-grants/${agentId}/${encodeURIComponent(key)}`;
    const mine = await initiator.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/me/tool-grants`,
    });
    expect((mine.json() as { grants: { toolKey: string }[] }).grants).toEqual([
      expect.objectContaining({ toolKey: key }),
    ]);
    expect((await other.req({ method: "DELETE", url })).statusCode).toBe(204);
    expect(await db.selectFrom("tool_grants").select("tool_key").execute()).toEqual([
      { tool_key: key },
    ]);
    expect((await initiator.req({ method: "DELETE", url })).statusCode).toBe(204);
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toEqual([]);
  });

  it("拒绝：不写授权，scope 为空", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "deny", scope: "always" },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { approval: unknown }).approval).toMatchObject({
      status: "denied",
      scope: null,
    });
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toEqual([]);
    const ev = (await eventsOf(db, conversationId)).find((e) => e.type === "approval_decided");
    expect(ev?.payload).toEqual({
      approvalId: a.id,
      callId: a.callId,
      decision: "denied",
      byAccountId: initiator.account.id,
    });
  });

  it("a deny reason may span lines (newline and tab are kept)", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "deny", reason: "first\n\tsecond" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { approval: { denyReason: string } }).approval.denyReason).toBe(
      "first\n\tsecond",
    );
  });

  it("deny with a reason: on the event, the record and the list; approve with one → 400", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "deny", reason: "  too risky  " },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { approval: unknown }).approval).toMatchObject({
      status: "denied",
      denyReason: "too risky",
    });
    const ev = (await eventsOf(db, conversationId)).find((e) => e.type === "approval_decided");
    expect(ev?.payload).toEqual({
      approvalId: a.id,
      callId: a.callId,
      decision: "denied",
      byAccountId: initiator.account.id,
      reason: "too risky",
    });
    const list = await initiator.req({ method: "GET", url: `${base()}?status=denied` });
    expect((list.json() as { approvals: unknown[] }).approvals).toMatchObject([
      { id: a.id, denyReason: "too risky" },
    ]);
    expect((await withOrgScope(orgId, () => svc().forCall(runId, a.callId)))?.denyReason).toBe(
      "too risky",
    );

    const b = await request();
    for (const payload of [
      { decision: "approve", reason: "fine" },
      { decision: "deny", reason: "" },
      { decision: "deny", reason: "   " },
      { decision: "deny", reason: "x".repeat(501) },
      // control and format characters (final review m1): NUL, BEL, a bidi override
      { decision: "deny", reason: "a\u0000b" },
      { decision: "deny", reason: "a\u0007b" },
      { decision: "deny", reason: "\u202Eevil" },
    ]) {
      const bad = await initiator.req({
        method: "POST",
        url: `${base()}/${b.id}/decision`,
        payload,
      });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bad.json() as { error: { code: string } }).error.code).toBe("validation_failed");
    }
    // a deny without a reason keeps denyReason null and writes no reason
    const plain = await initiator.req({
      method: "POST",
      url: `${base()}/${b.id}/decision`,
      payload: { decision: "deny" },
    });
    expect((plain.json() as { approval: unknown }).approval).toMatchObject({ denyReason: null });
  });

  it("two approval requests for one conversation at once: no deadlock (40P01)", async () => {
    // The other request inserted its approval row (the foreign key check takes FOR KEY SHARE on
    // the conversation row) and is about to append (FOR UPDATE on that row) when this one starts
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let inserted!: () => void;
    const rowShared = new Promise<void>((r) => {
      inserted = r;
    });
    const first = raw.transaction().execute(async (t) => {
      await sql`INSERT INTO capybara.approvals (id, org_id, conversation_id, run_id, call_id, attempt,
          tool_key, spec_hash, connector_id, input, requested_for, expires_at)
        VALUES (${randomUUID()}, ${orgId}, ${conversationId}, ${runId}, 'c-first', 1,
          'mcp__docs__create_doc', 'hash-1', ${connectorId}, '{}'::jsonb, ${initiator.account.id},
          now() + interval '1 hour')`.execute(t);
      inserted();
      await released;
      await sql`SELECT id FROM capybara.conversations WHERE id = ${conversationId} FOR UPDATE`.execute(
        t,
      );
    });
    await rowShared;
    const second = request();
    await waitFor(
      async () => {
        const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%capybara%conversations%'`.execute(raw);
        return (r.rows[0]?.n ?? 0) > 0;
      },
      10_000,
      "the second request waits for the conversation row",
    );
    release();
    await expect(first).resolves.toBeUndefined();
    const rec = await second;
    expect(rec.status).toBe("pending");
    const evs = (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_requested");
    expect(evs.map((e) => (e.payload as { approvalId: string }).approvalId)).toEqual([rec.id]);
  });

  it("approval_requested carries the asking policy when given", async () => {
    const a = await request({ policy: "agent" });
    const b = await request({ requestedFor: null, approverRole: "admin", policy: "role" });
    const evs = (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_requested");
    expect(evs.map((e) => [(e.payload as { approvalId: string }).approvalId, e.payload])).toEqual([
      [a.id, expect.objectContaining({ policy: "agent" })],
      [b.id, expect.objectContaining({ policy: "role" })],
    ]);
  });

  it("approval_requested names who may decide: the assigned account, else the role", async () => {
    const a = await request();
    const b = await request({ requestedFor: null, approverRole: "admin" });
    const evs = (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_requested");
    expect(evs.map((e) => [(e.payload as { approvalId: string }).approvalId, e.payload])).toEqual([
      [a.id, expect.objectContaining({ requestedFor: a.requestedFor, approverRole: null })],
      [b.id, expect.objectContaining({ requestedFor: null, approverRole: "admin" })],
    ]);
    expect(a.requestedFor).not.toBeNull();
  });

  it("按角色升级的审批：admin 可批准（仅这一次）；session / always → 400", async () => {
    const a = await request({ requestedFor: null, approverRole: "admin" });
    const wide = await admin.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", scope: "always" },
    });
    expect(wide.statusCode).toBe(400);
    expect(errCode(wide)).toBe("validation_failed");
    const member = await other.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(member.statusCode).toBe(404);
    const ok = await admin.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { approval: unknown }).approval).toMatchObject({
      status: "approved",
      scope: "once",
      decidedBy: admin.account.id,
    });
  });

  it("已过期 → 409 approval.already_decided，不写事件", async () => {
    const a = await request();
    await sql`UPDATE capybara.approvals SET expires_at = now() - interval '1 minute' WHERE id = ${a.id}`.execute(
      raw,
    );
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(res.statusCode).toBe(409);
    expect(errCode(res)).toBe("approval.already_decided");
    expect(
      (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_decided"),
    ).toEqual([]);
  });

  it("鉴权与校验：未登录 401；服务令牌 403；非成员 404；请求体非法 400；不存在 404", async () => {
    const a = await request();
    expect((await ka.http.inject({ method: "GET", url: base() })).statusCode).toBe(401);
    const { token } = await tokens.createService(orgId, {
      name: "bot",
      role: "admin",
      createdBy: owner.id,
    });
    const sv = await ka.http.inject({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      headers: { authorization: `Bearer ${token}` },
      payload: { decision: "approve" },
    });
    expect(sv.statusCode).toBe(403);
    await accounts.createLocal({ login: "stranger", password: PW, displayName: "S" });
    const stranger = await login("stranger");
    const nm = await stranger.req({ method: "GET", url: base() });
    expect(nm.statusCode).toBe(404);
    expect(errCode(nm)).toBe("org.not_found");
    const bad = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "maybe" },
    });
    expect(bad.statusCode).toBe(400);
    expect(errCode(bad)).toBe("validation_failed");
    const missing = await initiator.req({
      method: "POST",
      url: `${base()}/nope/decision`,
      payload: { decision: "approve" },
    });
    expect(missing.statusCode).toBe(404);
    expect(errCode(missing)).toBe("approval.not_found");
  });
});

describe("Review Focus 1：两个副本并发处理同一审批", () => {
  it("一个批准、一个拒绝同时提交到不同副本：恰好一个成功、另一个 409；approval_decided 只有一条", async () => {
    for (let i = 0; i < 5; i++) {
      const a = await request();
      const [r1, r2] = await Promise.all([
        initiator.req({
          method: "POST",
          url: `${base()}/${a.id}/decision`,
          payload: { decision: "approve" },
        }),
        initiator.reqB({
          method: "POST",
          url: `${base()}/${a.id}/decision`,
          payload: { decision: "deny" },
        }),
      ]);
      const codes = [r1.statusCode, r2.statusCode].sort();
      expect(codes).toEqual([200, 409]);
      const loser = r1.statusCode === 409 ? r1 : r2;
      expect(errCode(loser)).toBe("approval.already_decided");
      const evs = (await eventsOf(db, conversationId)).filter(
        (e) =>
          e.type === "approval_decided" &&
          (e.payload as { approvalId: string }).approvalId === a.id,
      );
      expect(evs).toHaveLength(1);
      const winner = r1.statusCode === 200 ? "approved" : "denied";
      expect(evs[0]?.payload).toMatchObject({ decision: winner });
    }
  });

  it("refuses bare account IDs and tokens for every tool approval scope", async () => {
    const ask = await request();
    const pat = await tokens.createPersonal(initiator.account.id, { name: "cli" });
    for (const scope of ["once", "session", "always"] as const) {
      const body = { decision: "approve", scope } as const;
      const response = await ka.http.inject({
        method: "POST",
        url: `${base()}/${ask.id}/decision`,
        headers: { authorization: `Bearer ${pat.token}`, "x-capybara-csrf": "1" },
        payload: body,
      });
      expect(response.statusCode).toBe(403);
      expect(errCode(response)).toBe("auth.session_required");
      await expect(
        withOrgScope(orgId, () =>
          // A channel callback can supply a bound account ID but has no session principal.
          svc().decide(orgId, ask.id, initiator.account.id as never, body),
        ),
      ).rejects.toMatchObject({ code: "auth.session_required" });
    }
    expect(
      await withOrgScope(orgId, () => svc().get(orgId, ask.id, initiator.account.id)),
    ).toMatchObject({ status: "pending" });
  });

  it("approval.decided 在提交后恰好发布一次（两个服务实例并发决定）", async () => {
    const calls: KernelEventMap["approval.decided"][] = [];
    const events = new KernelEvents(createLogger("error", { write: () => {} }));
    events.on("approval.decided", (r) => {
      calls.push(r);
    });
    const mk = (k: TestKernel) =>
      approvalsFor(
        db,
        eventLogFor(db, k.app.get<ExtensionContext["bus"]>(KERNEL_BUS)),
        () => k.app.get(KernelConfigService).get(),
        events,
      );
    const [s1, s2] = [mk(ka), mk(kb)];
    const a = await request();
    const results = await withOrgScope(orgId, () =>
      Promise.allSettled([
        s1.decide(orgId, a.id, sessionPrincipal(initiator.account.id), { decision: "approve" }),
        s2.decide(orgId, a.id, sessionPrincipal(initiator.account.id), {
          decision: "approve",
          scope: "session",
        }),
      ]),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "approval.already_decided" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: a.id, status: "approved" });
  });
});

describe("network asks: only the device owner decides, in a signed-in session", () => {
  const KEPT = { content: "curl: (56) CONNECT tunnel failed, response 403", isError: true };

  /** A device of `accountId` in the org. */
  const deviceOf = async (accountId: string) => {
    const id = randomUUID();
    await withOrgScope(orgId, () =>
      ka.app
        .get(KernelDb)
        .db.insertInto("devices")
        .values({
          id,
          org_id: orgId,
          owner_kind: "personal",
          owner_account_id: accountId,
          name: `Box ${id.slice(0, 8)}`,
          provider: "device-fake",
        })
        .execute(),
    );
    return id;
  };

  /** Seed a pre-cutover public ask through the transactional history writer on replica A. */
  const ask = async (scopes: "once"[] = ["once"], deviceOwner: string = initiator.account.id) => {
    const deviceId = await deviceOf(deviceOwner);
    return withOrgScope(orgId, () =>
      svc()
        ["requestNetworkIn"]({
          orgId,
          conversationId,
          runId,
          step: 1,
          toolKey: "Bash",
          callId: `c-${randomUUID().slice(0, 8)}`,
          requestedFor: deviceOwner,
          detail: {
            deviceId,
            hosts: [
              { host: "files.slack.com", port: 443 },
              { host: "api.github.com", port: 443 },
            ],
            command: "curl https://files.slack.com/x",
            description: "Download the file",
            appliesAt: "next-command",
            result: KEPT,
          },
          scopes,
        })
        .then(({ record }) => record),
    );
  };

  const status = async (id: string) =>
    (
      await db
        .selectFrom("approvals")
        .select("status")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).status;

  it("the run's starter who does not own the device → 403 approval.not_yours naming the owner", async () => {
    // the conversation's run is the initiator's; the device is another member's
    const a = await ask(["once"], other.account.id);
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: {
        code: "approval.not_yours",
        message: "Only oth can allow network access on this device.",
      },
    });
    expect(await status(a.id)).toBe("pending");
  });

  it("any other member, an org admin and the org owner → 404 approval.not_found", async () => {
    const a = await ask();
    const ownerSession = await login("owner");
    for (const u of [other.req, admin.req, ownerSession.req]) {
      const res = await u({
        method: "POST",
        url: `${base()}/${a.id}/decision`,
        payload: { decision: "approve" },
      });
      expect(res.statusCode).toBe(404);
      expect(errCode(res)).toBe("approval.not_found");
    }
    expect(await status(a.id)).toBe("pending");
  });

  it("the device's owner now decides: after a transfer the asked account is refused", async () => {
    const a = await ask();
    await sql`UPDATE capybara.devices SET owner_account_id = ${other.account.id}
      WHERE id = ${a.detail?.deviceId}`.execute(raw);
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: {
        code: "approval.not_yours",
        message: "Only oth can allow network access on this device.",
      },
    });
    expect(await status(a.id)).toBe("pending");
  });

  it("an ask is only ever for the device's owner, of a live device of the org", async () => {
    const deviceId = await deviceOf(initiator.account.id);
    const base = {
      orgId,
      conversationId,
      runId,
      step: 1,
      toolKey: "Bash",
      detail: {
        deviceId,
        hosts: [{ host: "files.slack.com", port: 443 }],
        command: "curl x",
        description: null,
        appliesAt: "next-command" as const,
        result: KEPT,
      },
      scopes: ["once" as const],
    };
    await expect(
      withOrgScope(orgId, () =>
        svc().requestNetwork({
          ...base,
          callId: "c-not-owner",
          requestedFor: other.account.id,
        }),
      ),
    ).rejects.toThrow(/owner of a live device/);
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${deviceId}`.execute(raw);
    await expect(
      withOrgScope(orgId, () =>
        svc().requestNetwork({
          ...base,
          callId: "c-deleted",
          requestedFor: initiator.account.id,
        }),
      ),
    ).rejects.toThrow(/owner of a live device/);
    expect(
      await db.selectFrom("approvals").select("id").where("kind", "=", "network").execute(),
    ).toEqual([]);
  });

  it("the owner's personal access token → 403 auth.session_required; a service token → 403", async () => {
    const a = await ask();
    const pat = await tokens.createPersonal(initiator.account.id, { name: "cli" });
    const viaPat = await ka.http.inject({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      headers: { authorization: `Bearer ${pat.token}`, "x-capybara-csrf": "1" },
      payload: { decision: "approve" },
    });
    expect(viaPat.statusCode, viaPat.body).toBe(403);
    expect(errCode(viaPat)).toBe("auth.session_required");
    const { token } = await tokens.createService(orgId, {
      name: "bot",
      role: "admin",
      createdBy: owner.id,
    });
    const viaService = await ka.http.inject({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      headers: { authorization: `Bearer ${token}`, "x-capybara-csrf": "1" },
      payload: { decision: "approve" },
    });
    expect(viaService.statusCode).toBe(403);
    expect(await status(a.id)).toBe("pending");
  });

  it("hosts: a subset of those asked; another host → 400; with deny → 400; session → 409", async () => {
    const a = await ask();
    const decide = (payload: Record<string, unknown>) =>
      initiator.req({ method: "POST", url: `${base()}/${a.id}/decision`, payload });
    const unknown = await decide({ decision: "approve", hosts: ["evil.example.com"] });
    expect(unknown.statusCode).toBe(400);
    expect(errCode(unknown)).toBe("validation_failed");
    const withDeny = await decide({ decision: "deny", hosts: ["files.slack.com"] });
    expect(withDeny.statusCode).toBe(400);
    const session = await decide({ decision: "approve", scope: "session" });
    expect(session.statusCode).toBe(409);
    expect(errCode(session)).toBe("approval.scope_not_allowed");
    expect(await status(a.id)).toBe("pending");

    const rejected = await initiator.reqB({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", hosts: ["api.github.com"] },
    });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(errCode(rejected)).toBe("conflict");
    expect(await status(a.id)).toBe("pending");
    const unchanged = await initiator.req({ method: "GET", url: `${base()}/${a.id}` });
    expect(unchanged.statusCode, unchanged.body).toBe(200);
    expect(unchanged.json()).toMatchObject({ approval: { status: "pending", scope: null } });
    const persisted = await db
      .selectFrom("approvals")
      .select("detail")
      .where("id", "=", a.id)
      .executeTakeFirstOrThrow();
    expect(persisted.detail).not.toHaveProperty("grantedHosts");
  });

  it("reads a historical subset decision on replica B without exposing the stored result", async () => {
    const a = await ask();
    await sql`UPDATE capybara.approvals SET status='approved',scope='once',decided_at=now(),
      decided_by=${initiator.account.id},detail=detail || '{"grantedHosts":["api.github.com"],"outcome":"once"}'::jsonb
      WHERE id=${a.id}`.execute(raw);
    const ok = await initiator.reqB({ method: "GET", url: `${base()}/${a.id}` });
    expect(ok.statusCode, ok.body).toBe(200);
    const approval = (ok.json() as { approval: { detail: Record<string, unknown> } }).approval;
    expect(approval).toMatchObject({
      status: "approved",
      scope: "once",
      kind: "network",
      detail: { grantedHosts: ["api.github.com"], outcome: "once" },
    });
    expect(approval.detail).not.toHaveProperty("result");
  });

  it("a tool approval takes no hosts", async () => {
    const a = await request();
    const res = await initiator.req({
      method: "POST",
      url: `${base()}/${a.id}/decision`,
      payload: { decision: "approve", hosts: ["files.slack.com"] },
    });
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe("validation_failed");
  });

  it("list and detail show the owner the ask's kind and detail, never the kept command result", async () => {
    const a = await ask(["once"]);
    const list = await initiator.req({ method: "GET", url: `${base()}?status=pending` });
    const [item] = (list.json() as { approvals: Record<string, unknown>[] }).approvals;
    expect(item).toMatchObject({
      id: a.id,
      kind: "network",
      toolKey: "Bash",
      scopes: ["once"],
      detail: {
        deviceId: a.detail?.deviceId,
        hosts: [
          { host: "files.slack.com", port: 443 },
          { host: "api.github.com", port: 443 },
        ],
        command: "curl https://files.slack.com/x",
        description: "Download the file",
      },
    });
    expect(item?.detail).not.toHaveProperty("result");
    const one = await initiator.req({ method: "GET", url: `${base()}/${a.id}` });
    expect((one.json() as { approval: { detail: unknown } }).approval.detail).not.toHaveProperty(
      "result",
    );
    // a tool approval has no detail
    const t = await request();
    const tool = await initiator.req({ method: "GET", url: `${base()}/${t.id}` });
    expect((tool.json() as { approval: unknown }).approval).toMatchObject({
      kind: "tool",
      detail: null,
    });
    // nobody else sees it
    expect(ids(await other.req({ method: "GET", url: base() }))).toEqual([]);
    expect(ids(await admin.req({ method: "GET", url: base() }))).toEqual([]);
  });
});
