import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { audit } from "../../src/identity/audit.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;
let tokens: ApiTokenService;
let owner: Account;
let other: Account;

const PW = "correct horse battery";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
  tokens = apiTokensFor(db);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  other = await accounts.createLocal({ login: "other", password: PW, displayName: "Other" });
});

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

type Req = ReturnType<typeof asUser>;

/** 登录并返回该用户的请求函数。 */
async function session(login: string): Promise<Req> {
  const req = asUser(k.http, cookieJar());
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return req;
}

/** 新建一个账号，以给定角色加入组织，并登录。 */
async function memberAs(orgId: string, role: OrgRole, login: string) {
  const acc = await accounts.createLocal({ login, password: PW, displayName: login });
  await members.add(orgId, acc.id, role, owner.id);
  return { acc, req: await session(login) };
}

async function createOrg(req: Req, name = "Acme", slug = "acme"): Promise<string> {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name, slug } });
  expect(res.statusCode).toBe(201);
  const body = res.json() as { org: { id: string; slug: string }; role: string };
  expect(body.role).toBe("owner");
  expect(body.org.slug).toBe(slug);
  return body.org.id;
}

describe("组织 HTTP", () => {
  it("POST /orgs → 201；GET /orgs 列出所属组织与角色；GET /me 带 memberships", async () => {
    const req = await session("owner");
    const id = await createOrg(req);
    const list = await req({ method: "GET", url: "/api/v1/orgs" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      orgs: [{ id, slug: "acme", name: "Acme", role: "owner" }],
    });
    const me = await req({ method: "GET", url: "/api/v1/me" });
    expect(me.json()).toMatchObject({
      memberships: [{ orgId: id, slug: "acme", name: "Acme", role: "owner" }],
    });
  });

  it("lets an admin configure a member budget and hides individual limits from other members", async () => {
    const id = await createOrg(await session("owner"));
    const admin = await memberAs(id, "admin", "budgetadmin");
    const member = await memberAs(id, "member", "budgetmember");
    // The CI failure was a joinedAt timestamp containing the spend amount.
    const joinedAt = "2026-12-30T17:29:20.185Z";
    await db
      .updateTable("memberships")
      .set({ created_at: new Date(joinedAt) })
      .where("org_id", "=", id)
      .where("account_id", "=", member.acc.id)
      .execute();
    const url = `/api/v1/orgs/${id}/members/${owner.id}/model-budget`;
    const budget = { tokens: 7, spend: { amount: "0.185", currency: "USD" } };
    expect((await admin.req({ method: "PATCH", url, payload: { budget } })).json()).toEqual({
      budget,
      effective: budget,
    });
    const read = await admin.req({ method: "GET", url });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      budget,
      effective: budget,
      modelBudgetUsage: { member: { tokens: "0" } },
    });
    expect((await member.req({ method: "GET", url })).statusCode).toBe(403);
    expect((await member.req({ method: "PATCH", url, payload: { budget: null } })).statusCode).toBe(
      403,
    );
    const settings = await member.req({ method: "GET", url: `/api/v1/orgs/${id}/settings` });
    expect(settings.statusCode).toBe(200);
    function expectNoIndividualLimit(value: unknown) {
      if (value && typeof value === "object") {
        expect(value).not.toHaveProperty("memberModelBudgets");
        for (const field of Object.values(value)) expectNoIndividualLimit(field);
        return;
      }
      expect(value).not.toBe(budget.spend.amount);
      expect(value).not.toBe(Number(budget.spend.amount));
    }
    expectNoIndividualLimit(settings.json());
    const list = await member.req({ method: "GET", url: `/api/v1/orgs/${id}/members` });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toContainEqual(expect.objectContaining({ joinedAt }));
    expectNoIndividualLimit(list.json());
  });

  it("guest 能 GET /orgs/:id、不能 GET /members（403 forbidden）", async () => {
    const id = await createOrg(await session("owner"));
    const { req } = await memberAs(id, "guest", "gina");
    const get = await req({ method: "GET", url: `/api/v1/orgs/${id}` });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ org: { id }, role: "guest" });
    const mem = await req({ method: "GET", url: `/api/v1/orgs/${id}/members` });
    expect(mem.statusCode).toBe(403);
    expect(errCode(mem)).toBe("forbidden");
  });

  it("PATCH /orgs/:id/settings compaction: a partial override merges, null clears it, an unknown field → 400", async () => {
    const req = await session("owner");
    const id = await createOrg(req);
    const url = `/api/v1/orgs/${id}/settings`;
    const patch = (payload: Record<string, unknown>) => req({ method: "PATCH", url, payload });
    const read = async () =>
      (await req({ method: "GET", url })).json() as {
        settings: { compaction?: unknown };
        deployment: { compaction: unknown };
      };

    // no override: the org follows the platform, whose values the page shows
    const initial = await read();
    expect(initial.settings.compaction).toBeUndefined();
    expect(initial.deployment.compaction).toEqual({
      enabled: true,
      threshold: 0.8,
      keepRecentTurns: 4,
      reserveTokens: 8000,
      maxOutputTokens: 20_000,
      idleEnabled: true,
      idleMinTokensFloor: 200_000,
      idleMinWindowRatio: 0.3,
      idleDelayMinutes: 30,
    });

    const set = await patch({ compaction: { threshold: 0.6 } });
    expect(set.statusCode).toBe(200);
    expect((set.json() as { settings: { compaction: unknown } }).settings.compaction).toEqual({
      threshold: 0.6,
    });
    expect((await read()).settings.compaction).toEqual({ threshold: 0.6 });

    // a typo is refused, not silently stripped (the patch schema is strict)
    const typo = await patch({ compaction: { treshold: 0.6 } });
    expect(typo.statusCode).toBe(400);
    expect(errCode(typo)).toBe("validation_failed");

    // a second partial merges into the stored override
    const merged = await patch({ compaction: { keepRecentTurns: 2 } });
    expect(merged.statusCode).toBe(200);
    expect((await read()).settings.compaction).toEqual({ threshold: 0.6, keepRecentTurns: 2 });

    // the idle fields merge the same way, then null follows the platform again
    const idle = await patch({ compaction: { idleMinTokensFloor: 300_000 } });
    expect(idle.statusCode).toBe(200);
    expect((await read()).settings.compaction).toEqual({
      threshold: 0.6,
      keepRecentTurns: 2,
      idleMinTokensFloor: 300_000,
    });
    const delay = await patch({ compaction: { idleDelayMinutes: 120 } });
    expect(delay.statusCode).toBe(200);
    expect((await read()).settings.compaction).toEqual({
      threshold: 0.6,
      keepRecentTurns: 2,
      idleMinTokensFloor: 300_000,
      idleDelayMinutes: 120,
    });
    for (const bad of [
      { idleMinTokensFloor: 49_999 },
      { idleMinWindowRatio: 0.95 },
      { idleDelayMinutes: 4 },
      { idleDelayMinutes: 1441 },
      { idleDelayMinutes: 30.5 },
      { idleEnable: false },
    ]) {
      const res = await patch({ compaction: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }

    // null clears the whole override: the org follows the platform again
    const clear = await patch({ compaction: null });
    expect(clear.statusCode).toBe(200);
    expect((await read()).settings.compaction).toBeUndefined();
  });

  it("PATCH /orgs/:id/settings promptCache: an override sets longTtl, null follows the platform, a typo → 400", async () => {
    const req = await session("owner");
    const id = await createOrg(req);
    const url = `/api/v1/orgs/${id}/settings`;
    const patch = (payload: Record<string, unknown>) => req({ method: "PATCH", url, payload });
    const read = async () =>
      (await req({ method: "GET", url })).json() as {
        settings: { promptCache?: unknown };
        deployment: { promptCache: unknown };
      };

    const initial = await read();
    expect(initial.settings.promptCache).toBeUndefined();
    expect(initial.deployment.promptCache).toEqual({ longTtl: false });

    const set = await patch({ promptCache: { longTtl: true } });
    expect(set.statusCode).toBe(200);
    expect((await read()).settings.promptCache).toEqual({ longTtl: true });

    const typo = await patch({ promptCache: { longTTL: true } });
    expect(typo.statusCode).toBe(400);
    expect(errCode(typo)).toBe("validation_failed");

    const clear = await patch({ promptCache: null });
    expect(clear.statusCode).toBe(200);
    expect((await read()).settings.promptCache).toBeUndefined();
  });

  it("GET /members pages by join time with a total and a search, only the org's members", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const other = await createOrg(ownerReq, "Other", "other");
    // 22 more members, one joined per minute after the owner; the even ones at example.org
    await sql`INSERT INTO capybara.accounts (id, display_name, email)
      SELECT 'acc-' || lpad(i::text, 2, '0'), 'Person ' || i,
        CASE WHEN i % 2 = 0 THEN 'p' || i || '@example.org' END
      FROM generate_series(1, 22) i`.execute(raw);
    await sql`INSERT INTO capybara.memberships (org_id, account_id, role, created_at)
      SELECT ${id}, 'acc-' || lpad(i::text, 2, '0'), 'member', now() + i * interval '1 minute'
      FROM generate_series(1, 22) i`.execute(raw);
    await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
      VALUES (${other}, 'acc-01', 'member')`.execute(raw);
    const url = `/api/v1/orgs/${id}/members`;
    type Page = { items: { account: { id: string } }[]; total: number };
    const ids = (p: Page) => p.items.map((m) => m.account.id);
    const p1 = (await ownerReq({ method: "GET", url })).json() as Page & Record<string, unknown>;
    expect(p1).toMatchObject({ page: 1, size: 20, total: 23, totalCapped: false });
    expect(p1).not.toHaveProperty("asOf");
    const joined = Array.from({ length: 22 }, (_, i) => `acc-${String(i + 1).padStart(2, "0")}`);
    expect(ids(p1).slice(1)).toEqual(joined.slice(0, 19));
    const p2 = (await ownerReq({ method: "GET", url: `${url}?page=2` })).json() as Page;
    expect(ids(p2)).toEqual(joined.slice(19));
    // q matches the display name or the email, case-insensitively, LIKE wildcards literally
    const named = (await ownerReq({ method: "GET", url: `${url}?q=person%201` })).json() as Page;
    expect(ids(named)).toEqual(["acc-01", ...joined.slice(9, 19)]);
    const mail = (await ownerReq({ method: "GET", url: `${url}?q=EXAMPLE.ORG` })).json() as Page;
    expect(mail.total).toBe(11);
    expect(((await ownerReq({ method: "GET", url: `${url}?q=%25` })).json() as Page).total).toBe(0);
    const otherList = (
      await ownerReq({ method: "GET", url: `/api/v1/orgs/${other}/members` })
    ).json() as Page;
    expect(otherList.total).toBe(2);
    // an empty or blank search is no search
    for (const q of ["q=", "q=%20%20"]) {
      const res = await ownerReq({ method: "GET", url: `${url}?${q}` });
      expect(res.statusCode, q).toBe(200);
      expect((res.json() as Page).total, q).toBe(23);
    }
    for (const q of ["size=10", "page=0", "page=501"]) {
      expect((await ownerReq({ method: "GET", url: `${url}?${q}` })).statusCode, q).toBe(400);
    }
  });

  it("GET /members/directory gives every member at once, compact, by join time, only the org's", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const other = await createOrg(ownerReq, "Other", "other");
    // 120 more members (more than one page of the largest size), one joined per minute
    await sql`INSERT INTO capybara.accounts (id, display_name, email)
      SELECT 'acc-' || lpad(i::text, 3, '0'), 'Person ' || i, 'p' || i || '@example.org'
      FROM generate_series(1, 120) i`.execute(raw);
    await sql`INSERT INTO capybara.memberships (org_id, account_id, role, created_at)
      SELECT ${id}, 'acc-' || lpad(i::text, 3, '0'), 'member', now() + i * interval '1 minute'
      FROM generate_series(1, 120) i`.execute(raw);
    await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('elsewhere', 'Elsewhere')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
      VALUES (${other}, 'elsewhere', 'member')`.execute(raw);
    // a removed member is gone from the directory as from the list
    await sql`DELETE FROM capybara.memberships WHERE org_id = ${id} AND account_id = 'acc-120'`.execute(
      raw,
    );
    const url = `/api/v1/orgs/${id}/members/directory`;
    const res = await ownerReq({ method: "GET", url });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { members: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(["members"]);
    expect(body.members).toHaveLength(120);
    expect(body.members[0]).toEqual({
      accountId: owner.id,
      displayName: "Owner",
      email: null,
      avatarUrl: null,
      role: "owner",
      anonymous: false,
    });
    expect(body.members[1]).toEqual({
      accountId: "acc-001",
      displayName: "Person 1",
      email: "p1@example.org",
      avatarUrl: null,
      role: "member",
      anonymous: false,
    });
    expect(body.members.map((m) => m.accountId).slice(1)).toEqual(
      Array.from({ length: 119 }, (_, i) => `acc-${String(i + 1).padStart(3, "0")}`),
    );
    expect(body.members.some((m) => m.accountId === "elsewhere")).toBe(false);

    // the list's rule: a member reads it, a guest gets 403, a non-member the org's 404
    const { req: member } = await memberAs(id, "member", "mia");
    expect((await member({ method: "GET", url })).statusCode).toBe(200);
    const { req: guest } = await memberAs(id, "guest", "gus");
    const refused = await guest({ method: "GET", url });
    expect(refused.statusCode).toBe(403);
    const outsider = await session("other");
    const hidden = await outsider({ method: "GET", url });
    expect(hidden.statusCode).toBe(404);
    expect(errCode(hidden)).toBe("org.not_found");
  });

  it("member 能看成员、不能改角色（403）；owner 能改", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req, acc } = await memberAs(id, "member", "mia");
    const mem = await req({ method: "GET", url: `/api/v1/orgs/${id}/members` });
    expect(mem.statusCode).toBe(200);
    expect((mem.json() as { items: unknown[]; total: number }).items.length).toBe(2);
    const patch = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${id}/members/${acc.id}`,
      payload: { role: "admin" },
    });
    expect(patch.statusCode).toBe(403);
    expect(errCode(patch)).toBe("forbidden");
    const ok = await ownerReq({
      method: "PATCH",
      url: `/api/v1/orgs/${id}/members/${acc.id}`,
      payload: { role: "admin" },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("非成员访问 → 404 org.not_found，与不存在的组织 ID 响应体相同", async () => {
    const id = await createOrg(await session("owner"));
    const req = await session("other");
    const a = await req({ method: "GET", url: `/api/v1/orgs/${id}` });
    const b = await req({ method: "GET", url: `/api/v1/orgs/${ZERO_UUID}` });
    expect(a.statusCode).toBe(404);
    expect(errCode(a)).toBe("org.not_found");
    expect(a.body).toBe(b.body);
    expect(b.statusCode).toBe(404);
  });

  it("软删除的组织 → 404；DELETE 需要 owner", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req: adminReq } = await memberAs(id, "admin", "adam");
    const denied = await adminReq({ method: "DELETE", url: `/api/v1/orgs/${id}` });
    expect(denied.statusCode).toBe(403);
    const del = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${id}` });
    expect(del.statusCode).toBe(204);
    const get = await ownerReq({ method: "GET", url: `/api/v1/orgs/${id}` });
    expect(get.statusCode).toBe(404);
    expect(errCode(get)).toBe("org.not_found");
  });

  it("a new sign-in starts in the org last chosen, else the only one, else none", async () => {
    const current = async (req: Req) =>
      ((await req({ method: "GET", url: "/api/v1/me" })).json() as { currentOrgId: string | null })
        .currentOrgId;
    // no org: none
    expect(await current(await session("owner"))).toBeNull();
    const first = await createOrg(await session("owner"), "Acme", "acme");
    // exactly one org: a new session starts in it
    expect(await current(await session("owner"))).toBe(first);
    const second = await createOrg(await session("owner"), "Beta", "beta");
    // two orgs, never chosen: none
    expect(await current(await session("owner"))).toBeNull();
    // choosing one remembers it for the next sign-in
    const req = await session("owner");
    const put = await req({
      method: "PUT",
      url: "/api/v1/me/current-org",
      payload: { orgId: second },
    });
    expect(put.statusCode).toBe(204);
    expect(await current(await session("owner"))).toBe(second);
    // clearing the session's org keeps the remembered one
    await req({ method: "PUT", url: "/api/v1/me/current-org", payload: { orgId: null } });
    expect(await current(await session("owner"))).toBe(second);
  });

  it("a remembered org the account has left is not used; a deleted one neither", async () => {
    const current = async (req: Req) =>
      ((await req({ method: "GET", url: "/api/v1/me" })).json() as { currentOrgId: string | null })
        .currentOrgId;
    const ownerReq = await session("owner");
    const a = await createOrg(ownerReq, "Acme", "acme");
    const b = await createOrg(ownerReq, "Beta", "beta");
    await members.add(a, other.id, "member", owner.id);
    await members.add(b, other.id, "member", owner.id);
    const otherReq = await session("other");
    await otherReq({ method: "PUT", url: "/api/v1/me/current-org", payload: { orgId: a } });
    const rm = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${a}/members/${other.id}` });
    expect(rm.statusCode).toBe(204);
    // only Beta is left: the remembered Acme is skipped, the only org is used
    expect(await current(await session("other"))).toBe(b);
    // remember Beta, then Beta is deleted: no org
    const again = await session("other");
    await again({ method: "PUT", url: "/api/v1/me/current-org", payload: { orgId: b } });
    await db.updateTable("orgs").set({ deleted_at: new Date() }).where("id", "=", b).execute();
    expect(await current(await session("other"))).toBeNull();
  });

  it("PUT /me/current-org：成员组织 → 204 并反映在 GET /me；非成员组织 → 404；null 清空", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const set = await ownerReq({
      method: "PUT",
      url: "/api/v1/me/current-org",
      payload: { orgId: id },
    });
    expect(set.statusCode).toBe(204);
    expect((await ownerReq({ method: "GET", url: "/api/v1/me" })).json()).toMatchObject({
      currentOrgId: id,
    });
    const otherReq = await session("other");
    const bad = await otherReq({
      method: "PUT",
      url: "/api/v1/me/current-org",
      payload: { orgId: id },
    });
    expect(bad.statusCode).toBe(404);
    expect(errCode(bad)).toBe("org.not_found");
    const clear = await ownerReq({
      method: "PUT",
      url: "/api/v1/me/current-org",
      payload: { orgId: null },
    });
    expect(clear.statusCode).toBe(204);
    expect((await ownerReq({ method: "GET", url: "/api/v1/me" })).json()).toMatchObject({
      currentOrgId: null,
    });
  });

  it("被移出组织后其 current_org_id 为 null，且 GET /orgs/:id 立即 404（每请求实时判定）", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req, acc } = await memberAs(id, "member", "mia");
    await req({ method: "PUT", url: "/api/v1/me/current-org", payload: { orgId: id } });
    expect((await req({ method: "GET", url: `/api/v1/orgs/${id}` })).statusCode).toBe(200);
    const rm = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${id}/members/${acc.id}` });
    expect(rm.statusCode).toBe(204);
    const sessions = await db
      .selectFrom("sessions")
      .select(["current_org_id", "revoked_at"])
      .where("account_id", "=", acc.id)
      .execute();
    expect(sessions.map((s) => s.current_org_id)).toEqual([null]);
    // 移出走离职处理：该账号的会话一并吊销（账号级，按保守处理）
    expect(sessions[0]?.revoked_at).not.toBeNull();
    const get = await req({ method: "GET", url: `/api/v1/orgs/${id}` });
    expect(get.statusCode).toBe(401);
    expect(errCode(get)).toBe("auth.session_revoked");
  });

  // 50 rounds of real DB writes plus an HTTP request each (about 3 s alone, no sleeps), so it
  // relies on the integration project's bound rather than a per-test one.
  it("current-org 与并发移出成员 50 轮：会话的 current_org_id 不指向已移出的组织", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req, acc } = await memberAs(id, "member", "racer");
    const sess = await db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", acc.id)
      .executeTakeFirstOrThrow();
    const poolB = createDb(pgc.url, 3);
    try {
      const membersB = testMembers(kernelDb(poolB));
      for (let i = 0; i < 50; i++) {
        await db
          .deleteFrom("memberships")
          .where("org_id", "=", id)
          .where("account_id", "=", acc.id)
          .execute();
        await members.add(id, acc.id, "member", owner.id);
        // 移出会吊销该账号的会话（离职处理）；每轮复活会话，只考察 current_org_id 的竞态
        await db
          .updateTable("sessions")
          .set({ current_org_id: null, revoked_at: null })
          .where("id", "=", sess.id)
          .execute();
        const [, set] = await Promise.all([
          membersB.remove(id, acc.id, owner.id),
          req({ method: "PUT", url: "/api/v1/me/current-org", payload: { orgId: id } }),
        ]);
        // 204：先切换后移出；404：移出已提交、成员关系不在；401：移出已提交、会话已吊销
        expect([204, 401, 404]).toContain(set.statusCode);
        const row = await db
          .selectFrom("sessions")
          .select("current_org_id")
          .where("id", "=", sess.id)
          .executeTakeFirstOrThrow();
        expect(row.current_org_id).toBeNull();
      }
    } finally {
      await poolB.destroy();
    }
  });

  it("服务令牌（member）对另一组织调用 HUMAN_ONLY 路由 → 404 org.not_found", async () => {
    const ownerReq = await session("owner");
    const a = await createOrg(ownerReq);
    const b = await createOrg(ownerReq, "Beta", "beta");
    const { token } = await tokens.createService(a, {
      name: "ci",
      role: "member",
      createdBy: owner.id,
    });
    const res = await k.http.inject({
      method: "PATCH",
      url: `/api/v1/orgs/${b}/members/x`,
      headers: { authorization: `Bearer ${token}` },
      payload: { role: "guest" },
    });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe("org.not_found");
  });

  it("已软删除组织与不存在组织的 404 响应逐字节相同", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    expect((await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${id}` })).statusCode).toBe(204);
    const gone = await ownerReq({ method: "GET", url: `/api/v1/orgs/${id}` });
    const none = await ownerReq({ method: "GET", url: `/api/v1/orgs/${ZERO_UUID}` });
    expect(gone.statusCode).toBe(404);
    expect(gone.body).toBe(none.body);
    expect(gone.headers["content-length"]).toBe(none.headers["content-length"]);
  });

  it("admin 自降为 member 成功，审计里有记录", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req, acc } = await memberAs(id, "admin", "adam");
    const res = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${id}/members/${acc.id}`,
      payload: { role: "member" },
    });
    expect(res.statusCode).toBe(200);
    const row = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "detail"])
      .where("action", "=", "org.member.role_changed")
      .where("target", "=", acc.id)
      .executeTakeFirstOrThrow();
    expect(row.actor_account_id).toBe(acc.id);
    expect(row.detail).toMatchObject({ from: "admin", to: "member" });
    const get = await req({ method: "GET", url: `/api/v1/orgs/${id}` });
    expect(get.json()).toMatchObject({ role: "member" });
  });

  it("leave 与 transfer", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const { req, acc } = await memberAs(id, "member", "mia");
    const last = await ownerReq({ method: "POST", url: `/api/v1/orgs/${id}/leave` });
    expect(last.statusCode).toBe(409);
    expect(errCode(last)).toBe("org.last_owner");
    const tr = await ownerReq({
      method: "POST",
      url: `/api/v1/orgs/${id}/transfer`,
      payload: { toAccountId: acc.id },
    });
    expect(tr.statusCode).toBe(204);
    expect((await req({ method: "GET", url: `/api/v1/orgs/${id}` })).json()).toMatchObject({
      role: "owner",
    });
    const left = await ownerReq({ method: "POST", url: `/api/v1/orgs/${id}/leave` });
    expect(left.statusCode).toBe(204);
  });

  it("leave by role: guest, member and admin leave (204); the sign-in stays, the org is gone", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    for (const role of ["guest", "member", "admin"] as const) {
      const { req } = await memberAs(id, role, `leaver-${role}`);
      const left = await req({ method: "POST", url: `/api/v1/orgs/${id}/leave` });
      expect(left.statusCode).toBe(204);
      // leaving keeps the session; access to the org ends with the membership
      const me = await req({ method: "GET", url: "/api/v1/me" });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ currentOrgId: null });
      expect((await req({ method: "GET", url: `/api/v1/orgs/${id}` })).statusCode).toBe(404);
    }
    // one of two owners may leave; the last one may not
    const { req: second } = await memberAs(id, "owner", "second-owner");
    expect((await second({ method: "POST", url: `/api/v1/orgs/${id}/leave` })).statusCode).toBe(
      204,
    );
    const last = await ownerReq({ method: "POST", url: `/api/v1/orgs/${id}/leave` });
    expect(errCode(last)).toBe("org.last_owner");
  });

  it("DELETE /orgs/:id by role: guest, member and admin 403 (nothing deleted); owner 204", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    for (const role of ["guest", "member", "admin"] as const) {
      const { req } = await memberAs(id, role, `deleter-${role}`);
      const denied = await req({ method: "DELETE", url: `/api/v1/orgs/${id}` });
      expect(denied.statusCode).toBe(403);
      expect((await req({ method: "GET", url: `/api/v1/orgs/${id}` })).statusCode).toBe(200);
    }
    expect((await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${id}` })).statusCode).toBe(204);
  });

  it("服务令牌：本组织 org.read 可用；HUMAN_ONLY → 403；他组织 → 404；POST /orgs → 403", async () => {
    const ownerReq = await session("owner");
    const id = await createOrg(ownerReq);
    const id2 = await createOrg(ownerReq, "Beta", "beta");
    const { token } = await tokens.createService(id, {
      name: "ci",
      role: "admin",
      createdBy: owner.id,
    });
    const headers = { authorization: `Bearer ${token}` };
    const get = await k.http.inject({ method: "GET", url: `/api/v1/orgs/${id}`, headers });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ role: "admin" });
    const mem = await k.http.inject({ method: "GET", url: `/api/v1/orgs/${id}/members`, headers });
    expect(mem.statusCode).toBe(200);
    const patch = await k.http.inject({
      method: "PATCH",
      url: `/api/v1/orgs/${id}`,
      headers,
      payload: { name: "X" },
    });
    expect(patch.statusCode).toBe(403);
    expect(errCode(patch)).toBe("forbidden");
    const foreign = await k.http.inject({ method: "GET", url: `/api/v1/orgs/${id2}`, headers });
    expect(foreign.statusCode).toBe(404);
    expect(errCode(foreign)).toBe("org.not_found");
    const create = await k.http.inject({
      method: "POST",
      url: "/api/v1/orgs",
      headers,
      payload: { name: "Z" },
    });
    expect(create.statusCode).toBe(403);
    expect(errCode(create)).toBe("forbidden");
  });

  it("PATCH /orgs/:id 改名（admin）", async () => {
    const id = await createOrg(await session("owner"));
    const { req } = await memberAs(id, "admin", "adam");
    const res = await req({ method: "PATCH", url: `/api/v1/orgs/${id}`, payload: { name: "New" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ org: { id, name: "New", slug: "acme" } });
  });

  it("个人令牌发起的组织写操作在审计里记 actor_token_id；Web 会话发起的为 null", async () => {
    const req = await session("owner");
    const id = await createOrg(req);
    const { token, record } = await tokens.createPersonal(owner.id, { name: "cli" });
    const res = await k.http.inject({
      method: "PATCH",
      url: `/api/v1/orgs/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "Via PAT" },
    });
    expect(res.statusCode).toBe(200);
    expect(
      (await req({ method: "PATCH", url: `/api/v1/orgs/${id}`, payload: { name: "Via web" } }))
        .statusCode,
    ).toBe(200);
    const ev = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "actor_token_id", "detail"])
      .where("org_id", "=", id)
      .where("action", "=", "org.updated")
      .orderBy("id")
      .execute();
    expect(ev.map((e) => [e.actor_account_id, e.actor_token_id])).toEqual([
      [owner.id, record.id],
      [owner.id, null],
    ]);
  });

  it("不相关的用户不能通过任何组织路由改动别人的组织", async () => {
    const id = await createOrg(await session("owner"));
    const req = await session("other");
    const res = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${id}/members/${owner.id}`,
      payload: { role: "guest" },
    });
    expect(res.statusCode).toBe(404);
    expect(other.id).toBeDefined();
  });
});

// The org audit log over HTTP (`GET /api/v1/orgs/:orgId/audit`) and the super admin's `orgId`
// filter on `GET /api/v1/admin/audit`: scoping (an org admin reads only their org; members are
// refused, non-members get 404), page numbers on a snapshot (table pagination spec §2.3), the
// filters, never `detail`; and the actor options (`…/audit/actors`).

type Page = {
  items: {
    id: string;
    action: string;
    target: string | null;
    targetLabel: string | null;
    targetDeleted: boolean;
    actor: unknown;
  }[];
  page: number;
  size: number;
  total: number;
  totalCapped: boolean;
  asOf: string;
  newer: number;
};

/** Two orgs, A (owned by `owner`) and B (owned by `bob`), each with its own audited rows. */
async function twoOrgs() {
  const a = await session("owner");
  const orgA = await createOrg(a, "org-a", "org-a");
  await accounts.createLocal({ login: "bob", password: PW, displayName: "Bob" });
  const b = await session("bob");
  const orgB = await createOrg(b, "org-b", "org-b");
  for (let i = 0; i < 5; i++) {
    await audit(db, {
      actorAccountId: owner.id,
      orgId: orgA,
      action: "org.settings_updated",
      target: `a-${i}`,
      detail: { fields: ["secretField"] },
    });
  }
  await audit(db, { orgId: orgB, action: "org.settings_updated", target: "b-only" });
  return { a, b, orgA, orgB };
}

describe("GET /api/v1/orgs/:orgId/audit", () => {
  it("an org admin reads only their org, newest first, paged on a snapshot, never detail", async () => {
    const { orgA } = await twoOrgs();
    const { req: admin } = await memberAs(orgA, "admin", "ada");
    const all = (
      await admin({ method: "GET", url: `/api/v1/orgs/${orgA}/audit?size=100` })
    ).json() as Page;
    const targets = all.items.map((e) => e.target);
    expect(targets).not.toContain("b-only");
    // the seeded rows, newest first, among the org's own (org.created, the admin's membership)
    expect(targets.filter((x) => x?.startsWith("a-"))).toEqual(["a-4", "a-3", "a-2", "a-1", "a-0"]);
    expect(all).toMatchObject({ page: 1, size: 100, total: all.items.length, newer: 0 });
    expect(JSON.stringify(all)).not.toMatch(/secretField|"detail"/);
    // the org's own name labels org.created; its creator's name labels the membership
    expect(all.items.find((e) => e.action === "org.created")).toMatchObject({
      targetLabel: "org-a",
      targetDeleted: false,
    });
    // page numbers on the snapshot give the same rows, while a new row arrives
    await audit(db, { orgId: orgA, action: "org.settings_updated", target: "a-new" });
    const seen: string[] = [];
    for (let page = 1; seen.length < all.total; page++) {
      const res = await admin({
        method: "GET",
        url: `/api/v1/orgs/${orgA}/audit?size=20&page=${page}&asOf=${all.asOf}`,
      });
      expect(res.statusCode).toBe(200);
      const p = res.json() as Page;
      expect(p).toMatchObject({ total: all.total, asOf: all.asOf, newer: 1 });
      seen.push(...p.items.map((e) => e.id));
      if (p.items.length < 20) break;
    }
    expect(seen).toEqual(all.items.map((e) => e.id));
    // the action prefix and the target filter
    const filtered = (
      await admin({ method: "GET", url: `/api/v1/orgs/${orgA}/audit?action=org.settings_` })
    ).json() as Page;
    expect(filtered.items.map((e) => e.target)).toEqual([
      "a-new",
      "a-4",
      "a-3",
      "a-2",
      "a-1",
      "a-0",
    ]);
    const byTarget = (
      await admin({ method: "GET", url: `/api/v1/orgs/${orgA}/audit?q=a-3` })
    ).json() as Page;
    expect(byTarget.items.map((e) => e.target)).toEqual(["a-3"]);
    // the actor options: the owner and the admin's own membership by the owner
    const actors = (
      await admin({ method: "GET", url: `/api/v1/orgs/${orgA}/audit/actors` })
    ).json() as { accounts: { id: string; name: string | null }[]; tokens: unknown[] };
    expect(actors.accounts.map((x) => x.id)).toContain(owner.id);
    expect(actors.tokens).toEqual([]);
  });

  it("org A's admin cannot read org B (404); a member or guest is refused (403)", async () => {
    const { a, orgA, orgB } = await twoOrgs();
    const res = await a({ method: "GET", url: `/api/v1/orgs/${orgB}/audit` });
    expect(res.statusCode).toBe(404);
    expect(errCode(res)).toBe("org.not_found");
    for (const role of ["member", "guest"] as const) {
      const { req } = await memberAs(orgA, role, `m-${role}`);
      const r = await req({ method: "GET", url: `/api/v1/orgs/${orgA}/audit` });
      expect(r.statusCode, role).toBe(403);
      expect(errCode(r)).toBe("forbidden");
    }
  });

  it("a service token is refused even as admin (org.update is human-only)", async () => {
    const { orgA } = await twoOrgs();
    const { token } = await tokens.createService(orgA, {
      name: "ci",
      role: "admin",
      createdBy: owner.id,
    });
    const res = await k.http.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgA}/audit`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("forbidden");
    expect((res.json() as { error: { message: string } }).error.message).toMatch(/Service tokens/);
  });

  it("a bad snapshot, action, size or page is 400", async () => {
    const { a, orgA } = await twoOrgs();
    for (const q of [
      "asOf=abc",
      "action=Org%25",
      "size=0",
      "size=30",
      "page=0",
      "page=101&size=100",
      "from=yesterday",
      "actor=a%20b",
    ]) {
      const res = await a({ method: "GET", url: `/api/v1/orgs/${orgA}/audit?${q}` });
      expect(res.statusCode, q).toBe(400);
      expect(errCode(res), q).toBe("validation_failed");
    }
    const past = await a({ method: "GET", url: `/api/v1/orgs/${orgA}/audit?page=101&size=100` });
    expect((past.json() as { error: { message: string } }).error.message).toMatch(
      /narrow the filters/,
    );
  });

  it("the actor options are for org admins only", async () => {
    const { a, orgA, orgB } = await twoOrgs();
    expect((await a({ method: "GET", url: `/api/v1/orgs/${orgB}/audit/actors` })).statusCode).toBe(
      404,
    );
    const { req } = await memberAs(orgA, "member", "m-actors");
    expect(
      (await req({ method: "GET", url: `/api/v1/orgs/${orgA}/audit/actors` })).statusCode,
    ).toBe(403);
  });
});

describe("GET /api/v1/admin/audit?orgId=", () => {
  it("the super admin reads one org's log with orgId, the platform's without", async () => {
    const { orgA, orgB } = await twoOrgs();
    await audit(db, { actorAccountId: owner.id, action: "account.created", target: "acc-new" });
    await accounts.createLocal({
      login: "root",
      password: PW,
      displayName: "Root",
      superAdmin: true,
    });
    const root = await session("root");
    const ofB = (
      await root({ method: "GET", url: `/api/v1/admin/audit?orgId=${orgB}` })
    ).json() as Page;
    expect(ofB.items.map((e) => e.target)).toEqual(["b-only", orgB]);
    const ofA = (
      await root({ method: "GET", url: `/api/v1/admin/audit?orgId=${orgA}&action=org.settings_` })
    ).json() as Page;
    expect(ofA.items.map((e) => e.target)).toEqual(["a-4", "a-3", "a-2", "a-1", "a-0"]);
    const platform = (await root({ method: "GET", url: "/api/v1/admin/audit" })).json() as Page;
    expect(platform.items.map((e) => e.target)).not.toContain("b-only");
    expect(platform.items.map((e) => e.action)).toContain("account.created");
    // the actor options of one org, and of the platform
    const actorsA = (
      await root({ method: "GET", url: `/api/v1/admin/audit/actors?orgId=${orgA}` })
    ).json() as { accounts: { id: string }[] };
    expect(actorsA.accounts.map((x) => x.id)).toContain(owner.id);
    const actorsB = (
      await root({ method: "GET", url: `/api/v1/admin/audit/actors?orgId=${orgB}` })
    ).json() as { accounts: { id: string }[] };
    expect(actorsB.accounts.map((x) => x.id)).not.toContain(owner.id);
    expect((await root({ method: "GET", url: "/api/v1/admin/audit/actors" })).statusCode).toBe(200);
    // not for an org admin
    const a = await session("owner");
    const res = await a({ method: "GET", url: `/api/v1/admin/audit?orgId=${orgA}` });
    expect(res.statusCode).toBe(403);
    expect((await a({ method: "GET", url: "/api/v1/admin/audit/actors" })).statusCode).toBe(403);
  });
});

it("cloud cleanup counts reservations and rejects a changed set even at the same count", async () => {
  const req = await session("owner");
  const id = await createOrg(req);
  const url = `/api/v1/orgs/${id}`;
  const preview = { method: "GET", url: `${url}/deletion-preview` } as const;
  expect((await (await memberAs(id, "admin", "adam")).req(preview)).statusCode).toBe(403);
  const reserve = () =>
    sql`INSERT INTO capybara.device_provider_allocations
    (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin)
    VALUES (${id},gen_random_uuid(),'device','device-docker',gen_random_uuid(),gen_random_uuid(),repeat('a',64),'instance',gen_random_uuid(),9,'keyless')`.execute(
      db,
    );
  await reserve();
  const original = (await req(preview)).json();
  expect(original).toEqual({ count: 1, revision: expect.any(String) });
  expect((await req({ method: "DELETE", url })).statusCode).toBe(409);
  await reserve();
  const stale = () => req({ method: "DELETE", url, payload: original });
  expect((await stale()).statusCode).toBe(409);
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE org_id=${id}
    AND allocation_id=(SELECT allocation_id FROM capybara.device_provider_allocations WHERE org_id=${id} ORDER BY created_at LIMIT 1)`.execute(
    db,
  );
  expect((await stale()).statusCode).toBe(409);
  const refreshed = (await req(preview)).json();
  expect(refreshed.count).toBe(1);
  expect(refreshed.revision).not.toBe(original.revision);
  expect((await req({ method: "DELETE", url, payload: refreshed })).statusCode).toBe(204);
});

it("cloud cleanup counts the same request once before and after account detachment", async () => {
  const req = await session("owner");
  const id = await createOrg(req);
  const url = `/api/v1/orgs/${id}/deletion-preview`;
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES
    (gen_random_uuid(),'device-docker',gen_random_uuid(),gen_random_uuid(),repeat('a',32)::bytea,'keyless')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_provider_allocations
    (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin)
    SELECT ${id},gen_random_uuid(),'device',provider,deployment_id,engine_id,repeat('a',64),'instance',gen_random_uuid(),9,'keyless'
    FROM capybara.device_cleanup_routes WHERE credential_origin='keyless' LIMIT 1`.execute(db);
  await sql`INSERT INTO capybara.device_create_intents
    (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
     route_version,credential_origin,request_digest,dispatch_lease,dispatch_until)
    SELECT org_id,allocation_id,allocation_id,a.provider,r.deployment_id,r.engine_id,instance_generation,resource_role,created_at,
      fence,r.route_version,r.credential_origin,repeat('b',32)::bytea,gen_random_uuid(),now()+interval '1 hour'
    FROM capybara.device_provider_allocations a JOIN capybara.device_cleanup_routes r ON a.engine_id=r.engine_id::text
    WHERE a.org_id=${id}`.execute(db);
  const read = async () => (await req({ method: "GET", url })).json();
  expect(await read()).toMatchObject({ count: 1 });
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE org_id=${id}`.execute(
    db,
  );
  await sql`UPDATE capybara.device_create_intents SET source_id=NULL WHERE org_id=${id}`.execute(
    db,
  );
  await sql`DELETE FROM capybara.device_provider_allocations WHERE org_id=${id}`.execute(db);
  expect(await read()).toMatchObject({ count: 1 });
  await sql`UPDATE capybara.device_create_intents SET phase='no_effect' WHERE org_id=${id}`.execute(
    db,
  );
  expect(await read()).toMatchObject({ count: 0 });
});

it("orphan candidates expose their fields only to super admins, excluding expired rows", async () => {
  await accounts.createLocal({
    login: "root",
    password: PW,
    displayName: "Root",
    superAdmin: true,
  });
  const root = await session("root");
  const query = { method: "GET", url: "/api/v1/admin/audit/orphan-candidates" } as const;
  expect((await (await session("owner"))(query)).statusCode).toBe(403);
  await sql`INSERT INTO capybara.device_orphan_expiry (orphan_id, abandoned_at)
    VALUES (gen_random_uuid(),now()),(gen_random_uuid(),now()-interval '31 days')`.execute(db);
  await sql`INSERT INTO capybara.device_orphan_records
    (orphan_id,allocation_id,reason,provider,deployment_id,engine_id,instance_generation,resource_role,created_at)
    SELECT orphan_id,gen_random_uuid(),'key_revoked','device-e2b',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'instance',now()
    FROM capybara.device_orphan_expiry`.execute(db);
  const response = await root(query);
  expect(response.json()).toEqual({
    items: [
      {
        orphanId: expect.any(String),
        allocationId: expect.any(String),
        resourceId: null,
        reason: "key_revoked",
        provider: "device-e2b",
        deploymentId: expect.any(String),
        engineId: expect.any(String),
        generation: expect.any(String),
        role: "instance",
        createdAt: expect.any(String),
        abandonedAt: expect.any(String),
        // No marker secret here: E2B markers cannot be told, so none is shown.
        marker: null,
      },
    ],
    more: false,
  });
});
