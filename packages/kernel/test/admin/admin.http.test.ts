import { EventEmitter, once } from "node:events";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ErasureRequests } from "../../src/erasure/requests.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { SessionService } from "../../src/identity/sessions.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { MembersService } from "../../src/orgs/members.service.js";
import type { OrgsService } from "../../src/orgs/orgs.service.js";
import { OrgQuota, orgRunLimit } from "../../src/runtime/quota.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";
import { HTML_CDN_ALLOWLIST_DEFAULT } from "../../src/shares/settings.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar, setCookies } from "../helpers/http.js";
import {
  accountsFor,
  apiTokensFor,
  externalFor,
  orgsFor,
  settingsFor,
} from "../helpers/identity.js";
import {
  ageSessionAuthentication,
  reauthenticate,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let tokens: ApiTokenService;
let orgs: OrgsService;

const PW = "correct horse battery";
const SETUP_TOKEN = "setup-token-0123456789";

const config = (over: Record<string, unknown> = {}): KernelConfig =>
  KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    ...over,
  });

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(config({ auth: { setupToken: SETUP_TOKEN } }), {
    env: {},
    logger: createLogger("error", { write: () => {} }),
  });
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  tokens = apiTokensFor(db);
  orgs = orgsFor(db, settingsFor(db), tokens);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.deployment_settings, capybara.audit_events",
  );
  await redis.flushdb();
});

/** The platform's auto-mode switch when neither the startup config nor the admin console sets it. */
const DEFAULT_OUTSIDE = { permission: "allowed", source: "default" };
const DEFAULT_NETWORK = {
  default: "open",
  ceiling: "open",
  sources: { default: "default", ceiling: "default" },
};

const DEFAULT_ALLOWED_PROFILES = {
  value: ["request-approval", "approve-for-me", "full-access"],
  source: "default",
};
const DEFAULT_PROJECT_REACH = { ceiling: "machine", source: { ceiling: "default" } };

/** The platform's default device provider when neither the startup config nor the console sets it. */
const DEFAULT_DEVICE_PROVIDER = { provider: null, source: "default" };

/** The platform's attribution defaults when neither the startup config nor the admin console sets them. */
const DEFAULT_ATTRIBUTION = {
  commit: "Co-Authored-By: Capybara <noreply@capybarahq.com>",
  pr: "🤖 Generated with [Capybara](https://github.com/capybara-hq/core)",
  sessionUrl: false,
  sources: { commit: "default", pr: "default", sessionUrl: "default" },
};

/** The sharing settings with no startup config or stored choice (file sharing spec §8). */
const DEFAULT_SHARING = {
  externalSharing: { value: "deny", source: "default" },
  shareMaxExpiryDays: { value: 30, source: "default" },
  htmlRenderCdnAllowlist: [...HTML_CDN_ALLOWLIST_DEFAULT],
  promptSuggestions: "on",
};

/** The compaction settings with no stored platform value or org override (spec §4.8). */
const DEFAULT_COMPACTION = {
  enabled: true,
  threshold: 0.8,
  keepRecentTurns: 4,
  reserveTokens: 8000,
  maxOutputTokens: 20_000,
  idleEnabled: true,
  idleMinTokensFloor: 200_000,
  idleMinWindowRatio: 0.3,
  idleDelayMinutes: 30,
};

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

type Req = ReturnType<typeof asUser>;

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

const setupBody = (over: Record<string, unknown> = {}) => ({
  login: "root",
  password: PW,
  displayName: "Root",
  ...over,
});

describe("初始化向导（配置了 auth.setupToken）", () => {
  it("会话行与账号 / 组织同一事务：会话写入后失败 → 整体回滚、不设 Cookie，部署仍需初始化，重试成功", async () => {
    const anon = asUser(k.http, cookieJar());
    await sql`CREATE OR REPLACE FUNCTION capybara.t18_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`.execute(
      raw,
    );
    await sql`CREATE TRIGGER t18_fail AFTER INSERT ON capybara.sessions FOR EACH ROW EXECUTE FUNCTION capybara.t18_fail()`.execute(
      raw,
    );
    try {
      const res = await anon({
        method: "POST",
        url: "/api/v1/setup",
        payload: setupBody({ setupToken: SETUP_TOKEN, orgName: "Acme" }),
      });
      expect(res.statusCode).toBe(500);
      expect(setCookies(res)).toEqual([]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS t18_fail ON capybara.sessions`.execute(raw);
      await sql`DROP FUNCTION IF EXISTS capybara.t18_fail()`.execute(raw);
    }
    expect(await db.selectFrom("accounts").select("id").execute()).toEqual([]);
    expect(await db.selectFrom("orgs").select("id").execute()).toEqual([]);
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "deployment.setup_completed")
        .execute(),
    ).toEqual([]);
    expect((await anon({ method: "GET", url: "/api/v1/setup" })).json()).toEqual({
      needsSetup: true,
    });
    const ok = await anon({
      method: "POST",
      url: "/api/v1/setup",
      payload: setupBody({ setupToken: SETUP_TOKEN, orgName: "Acme" }),
    });
    expect(ok.statusCode).toBe(201);
    expect(setCookies(ok).length).toBeGreaterThan(0);
  });

  it("缺 / 错 token → 403 setup.token_invalid 且仍需初始化；正确 token → 201 带会话 Cookie，/me 为超级管理员", async () => {
    const anon = asUser(k.http, cookieJar());
    const status = await anon({ method: "GET", url: "/api/v1/setup" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ needsSetup: true });

    const missing = await anon({ method: "POST", url: "/api/v1/setup", payload: setupBody() });
    expect(missing.statusCode).toBe(403);
    expect(errCode(missing)).toBe("setup.token_invalid");
    for (const setupToken of ["wrong", `${SETUP_TOKEN}x`, ""]) {
      const wrong = await anon({
        method: "POST",
        url: "/api/v1/setup",
        payload: setupBody({ setupToken }),
      });
      expect(wrong.statusCode).toBe(403);
      expect(errCode(wrong)).toBe("setup.token_invalid");
    }
    expect((await anon({ method: "GET", url: "/api/v1/setup" })).json()).toEqual({
      needsSetup: true,
    });

    const jar = cookieJar();
    const req = asUser(k.http, jar);
    const ok = await req({
      method: "POST",
      url: "/api/v1/setup",
      payload: setupBody({ setupToken: SETUP_TOKEN, orgName: "Acme" }),
    });
    expect(ok.statusCode).toBe(201);
    const body = ok.json() as { account: Account; org?: { id: string; name: string } };
    expect(body.account.isSuperAdmin).toBe(true);
    expect(body.org?.name).toBe("Acme");
    expect(
      await db
        .selectFrom("audit_events")
        .select(["org_id", "actor_account_id"])
        .where("action", "=", "deployment.setup_completed")
        .execute(),
    ).toEqual([{ org_id: body.org?.id, actor_account_id: body.account.id }]);
    expect(setCookies(ok).map((c) => c.name)).toEqual(expect.arrayContaining(["cap_at", "cap_rt"]));
    const me = await req({ method: "GET", url: "/api/v1/me" });
    expect(me.statusCode).toBe(200);
    const meBody = me.json() as {
      account: Account;
      memberships: { orgId: string; role: string }[];
      currentOrgId: string | null;
    };
    expect(meBody.account.isSuperAdmin).toBe(true);
    expect(meBody.memberships.map((m) => m.role)).toEqual(["owner"]);
    // the org named at setup is the session's current org at once
    expect(meBody.currentOrgId).toBe(meBody.memberships[0]?.orgId);

    expect((await anon({ method: "GET", url: "/api/v1/setup" })).json()).toEqual({
      needsSetup: false,
    });
    const again = await anon({
      method: "POST",
      url: "/api/v1/setup",
      payload: setupBody({ login: "root2", setupToken: SETUP_TOKEN }),
    });
    expect(again.statusCode).toBe(409);
    expect(errCode(again)).toBe("setup.already_completed");
  });

  it("配置了 setupToken 时，错误令牌 20 次 → 429 auth.rate_limited", async () => {
    const codes: string[] = [];
    for (let i = 0; i < 20; i++) {
      const res = await asUser(
        k.http,
        cookieJar(),
      )({
        method: "POST",
        url: "/api/v1/setup",
        payload: setupBody({ setupToken: `wrong-${i}` }),
      });
      codes.push(errCode(res) ?? String(res.statusCode));
    }
    expect(codes.slice(0, 10).every((c) => c === "setup.token_invalid")).toBe(true);
    expect(codes.at(-1)).toBe("auth.rate_limited");
    // 超限后正确令牌同样被拒（窗口内）
    const ok = await asUser(
      k.http,
      cookieJar(),
    )({
      method: "POST",
      url: "/api/v1/setup",
      payload: setupBody({ setupToken: SETUP_TOKEN }),
    });
    expect(ok.statusCode).toBe(429);
  });

  it("POST /setup 缺 CSRF 头 → 403 auth.csrf", async () => {
    const res = await k.http.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: setupBody({ setupToken: SETUP_TOKEN }),
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("auth.csrf");
  });

  it("连接池只有 2 个连接时并发 POST /setup（带 orgName）：一个 201、其余 409，不会耗尽连接池卡死", async () => {
    const k2 = await startKernel(config({ db: { url: pgc.url, poolMax: 2 } }), {
      env: {},
      logger: createLogger("error", { write: () => {} }),
    });
    try {
      const run = Promise.all(
        [0, 1, 2, 3].map((i) =>
          asUser(
            k2.http,
            cookieJar(),
          )({
            method: "POST",
            url: "/api/v1/setup",
            payload: setupBody({ login: `root${i}`, orgName: `Acme ${i}` }),
          }),
        ),
      );
      const timeout = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("concurrent setup timed out")), 8000),
      );
      const results = await Promise.race([run, timeout]);
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes).toEqual([201, 409, 409, 409]);
    } finally {
      await k2.close();
    }
  });
});

describe("超级管理员端点", () => {
  let admin: Account;
  let user: Account;

  beforeEach(async () => {
    admin = await accounts.createLocal({
      login: "admin",
      password: PW,
      displayName: "Admin",
      superAdmin: true,
    });
    user = await accounts.createLocal({ login: "user", password: PW, displayName: "User" });
  });

  const ADMIN_ROUTES = [
    { method: "GET", url: "/api/v1/admin/accounts" },
    { method: "POST", url: "/api/v1/admin/accounts" },
    { method: "PATCH", url: "/api/v1/admin/accounts/00000000-0000-0000-0000-000000000000" },
    { method: "GET", url: "/api/v1/admin/orgs" },
    { method: "GET", url: "/api/v1/admin/settings" },
    { method: "PUT", url: "/api/v1/admin/settings" },
    { method: "GET", url: "/api/v1/admin/overview" },
    { method: "GET", url: "/api/v1/admin/overview/attention" },
    { method: "GET", url: "/api/v1/admin/overview/health" },
    { method: "GET", url: "/api/v1/admin/overview/usage?tz=UTC" },
    { method: "GET", url: "/api/v1/admin/overview/extension-usage" },
    { method: "GET", url: "/api/v1/admin/audit" },
    { method: "GET", url: "/api/v1/admin/models" },
  ] as const;

  it("普通用户访问 /admin/* → 403 forbidden", async () => {
    const req = await session("user");
    for (const r of ADMIN_ROUTES) {
      const res = await req({ ...r, payload: {} });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(errCode(res)).toBe("forbidden");
    }
  });

  it("service 令牌访问 /admin/* → 403；超级管理员的 PAT 可以访问", async () => {
    const org = await orgs.create({ name: "Svc Org" }, admin);
    const { token } = await tokens.createService(org.id, {
      name: "svc",
      role: "admin",
      createdBy: admin.id,
    });
    for (const r of ADMIN_ROUTES) {
      const res = await k.http.inject({
        ...r,
        payload: {},
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(errCode(res)).toBe("forbidden");
    }
    const pat = await tokens.createPersonal(admin.id, { name: "automation" });
    const res = await k.http.inject({
      method: "GET",
      url: "/api/v1/admin/accounts",
      headers: { authorization: `Bearer ${pat.token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("POST /admin/accounts creates an account (a taken login → 409); GET /admin/accounts lists it", async () => {
    const req = await session("admin");
    const created = await req({
      method: "POST",
      url: "/api/v1/admin/accounts",
      payload: {
        login: "carol",
        password: PW,
        displayName: "Carol",
        email: "carol@example.com",
        superAdmin: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const carol = (created.json() as { account: Account }).account;
    expect(carol.isSuperAdmin).toBe(true);
    expect(carol.email).toBe("carol@example.com");
    const dup = await req({
      method: "POST",
      url: "/api/v1/admin/accounts",
      payload: { login: "Carol", password: PW, displayName: "C2" },
    });
    expect(dup.statusCode).toBe(409);
    expect(errCode(dup)).toBe("account.login_taken");

    const list = await req({ method: "GET", url: "/api/v1/admin/accounts" });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { items: Account[]; total: number };
    // newest first: carol was created last
    expect(body.items[0]?.id).toBe(carol.id);
    expect(body.items.map((a) => a.id).sort()).toEqual([admin.id, user.id, carol.id].sort());
    expect(body.total).toBe(3);
  });

  it("GET /admin/accounts reads by page number, newest first, with a total and no snapshot", async () => {
    const req = await session("admin");
    // 23 more accounts, one created per minute, so that the order is known
    await sql`INSERT INTO capybara.accounts (id, display_name, created_at)
      SELECT 'acc-' || lpad(i::text, 2, '0'), 'A' || i, now() + i * interval '1 minute'
      FROM generate_series(1, 23) i`.execute(raw);
    const newest = Array.from({ length: 23 }, (_, i) => `acc-${String(23 - i).padStart(2, "0")}`);

    const p1 = await req({ method: "GET", url: "/api/v1/admin/accounts" });
    expect(p1.statusCode).toBe(200);
    const b1 = p1.json() as Record<string, unknown> & { items: Account[] };
    expect(b1).toMatchObject({ page: 1, size: 20, total: 25, totalCapped: false });
    expect(b1).not.toHaveProperty("asOf");
    expect(b1).not.toHaveProperty("newer");
    expect(b1).not.toHaveProperty("next");
    expect(b1.items.map((a) => a.id)).toEqual(newest.slice(0, 20));

    const p2 = await req({ method: "GET", url: "/api/v1/admin/accounts?page=2&size=20" });
    const b2 = p2.json() as { items: Account[]; page: number };
    expect(b2.page).toBe(2);
    const ids2 = b2.items.map((a) => a.id);
    expect(ids2.slice(0, 3)).toEqual(newest.slice(20));
    expect(ids2.slice(3).sort()).toEqual([admin.id, user.id].sort());
    expect(new Set([...b1.items, ...b2.items].map((a) => a.id)).size).toBe(25);

    const p3 = await req({ method: "GET", url: "/api/v1/admin/accounts?page=3" });
    expect((p3.json() as { items: Account[] }).items).toEqual([]);

    for (const url of [
      "/api/v1/admin/accounts?size=10",
      "/api/v1/admin/accounts?size=200",
      "/api/v1/admin/accounts?page=0",
      // past the count cap: 10,000 rows at 20 per page end at page 500
      "/api/v1/admin/accounts?page=501",
    ]) {
      const bad = await req({ method: "GET", url });
      expect(bad.statusCode, url).toBe(400);
      expect(errCode(bad), url).toBe("validation_failed");
    }
  });

  it("GET /admin/accounts caps the total at 10000", async () => {
    const req = await session("admin");
    await sql`INSERT INTO capybara.accounts (id, display_name)
      SELECT 'bulk-' || i, 'B' || i FROM generate_series(1, 10001) i`.execute(raw);
    const p = await req({ method: "GET", url: "/api/v1/admin/accounts?page=100&size=100" });
    expect(p.statusCode).toBe(200);
    const b = p.json() as { items: Account[]; total: number; totalCapped: boolean };
    expect(b).toMatchObject({ total: 10_000, totalCapped: true });
    expect(b.items).toHaveLength(100);
  });

  it("停用账号：鉴权实时读状态，未吊销的 cap_at 与 PAT 均立即 403 auth.account_disabled", async () => {
    const userReq = await session("user");
    const pat = await tokens.createPersonal(user.id, { name: "cli" });
    // 绕过服务直接改库里的状态（不吊销凭据），只验证守卫每请求实时读账号状态
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", user.id)
      .execute();
    const viaCookie = await userReq({ method: "GET", url: "/api/v1/me" });
    expect(viaCookie.statusCode).toBe(403);
    expect(errCode(viaCookie)).toBe("auth.account_disabled");
    const viaPat = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${pat.token}` },
    });
    expect(viaPat.statusCode).toBe(403);
    expect(errCode(viaPat)).toBe("auth.account_disabled");
  });

  it("requires recent authentication to disable an account and revokes its credentials on success", async () => {
    const adminReq = await session("admin");
    const userReq = await session("user");
    const pat = await tokens.createPersonal(user.id, { name: "cli" });
    const patGet = () =>
      k.http.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { authorization: `Bearer ${pat.token}` },
      });
    expect((await userReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
    expect((await patGet()).statusCode).toBe(200);

    const disable = () =>
      adminReq({
        method: "PATCH",
        url: `/api/v1/admin/accounts/${user.id}`,
        payload: { status: "disabled" },
      });
    await ageSessionAuthentication(db, admin.id);
    const stale = await disable();
    expect(stale.statusCode, stale.body).toBe(403);
    expect(errCode(stale)).toBe("auth.reauth_required");
    expect((await userReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
    expect((await patGet()).statusCode).toBe(200);
    await reauthenticate(adminReq);

    const off = await disable();
    expect(off.statusCode).toBe(200);
    expect((off.json() as { account: Account }).account.status).toBe("disabled");

    // Credential revocation is checked before the account state, so these return 401.
    const viaCookie = await userReq({ method: "GET", url: "/api/v1/me" });
    expect(viaCookie.statusCode).toBe(401);
    expect(errCode(viaCookie)).toBe("auth.session_revoked");
    const viaPat = await patGet();
    expect(viaPat.statusCode).toBe(401);
    expect(errCode(viaPat)).toBe("auth.required");

    const on = await adminReq({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${user.id}`,
      payload: { status: "active" },
    });
    expect(on.statusCode).toBe(200);
    expect((await userReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
    expect((await patGet()).statusCode).toBe(401);

    const adminPat = await tokens.createPersonal(admin.id, { name: "incident response" });
    await ageSessionAuthentication(db, admin.id);
    const patDisable = await k.http.inject({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${user.id}`,
      payload: { status: "disabled" },
      headers: { authorization: `Bearer ${adminPat.token}` },
    });
    expect(patDisable.statusCode, patDisable.body).toBe(200);
    expect(patDisable.json().account.status).toBe("disabled");
  });

  it("停用与吊销在同一事务：吊销个人令牌失败 → 整体回滚，账号仍 active、会话未吊销", async () => {
    const adminReq = await session("admin");
    const userReq = await session("user");
    await tokens.createPersonal(user.id, { name: "cli" });
    await sql`CREATE OR REPLACE FUNCTION capybara.t18_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`.execute(
      raw,
    );
    await sql`CREATE TRIGGER t18_fail BEFORE UPDATE ON capybara.api_tokens FOR EACH ROW EXECUTE FUNCTION capybara.t18_fail()`.execute(
      raw,
    );
    try {
      const off = await adminReq({
        method: "PATCH",
        url: `/api/v1/admin/accounts/${user.id}`,
        payload: { status: "disabled" },
      });
      expect(off.statusCode).toBe(500);
    } finally {
      await sql`DROP TRIGGER IF EXISTS t18_fail ON capybara.api_tokens`.execute(raw);
      await sql`DROP FUNCTION IF EXISTS capybara.t18_fail()`.execute(raw);
    }
    const row = await db
      .selectFrom("accounts")
      .select("status")
      .where("id", "=", user.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("active");
    const live = await db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", user.id)
      .where("revoked_at", "is", null)
      .execute();
    expect(live).toHaveLength(1);
    expect((await userReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
  });

  it("停用后写 Redis 吊销标记失败：请求仍成功，会话已在 PG 吊销、立即失效（标记只是快速路径）", async () => {
    const adminReq = await session("admin");
    const userReq = await session("user");
    const spy = vi
      .spyOn(SessionService.prototype, "markRevoked")
      .mockRejectedValueOnce(new Error("redis down"));
    try {
      const off = await adminReq({
        method: "PATCH",
        url: `/api/v1/admin/accounts/${user.id}`,
        payload: { status: "disabled" },
      });
      expect(off.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await redis.keys("capk:revoked-sid:*")).toEqual([]);
    const viaCookie = await userReq({ method: "GET", url: "/api/v1/me" });
    expect(viaCookie.statusCode).toBe(401);
    expect(errCode(viaCookie)).toBe("auth.session_revoked");
  });

  it("把唯一超级管理员降级 → 409 account.last_super_admin", async () => {
    const req = await session("admin");
    const res = await req({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${admin.id}`,
      payload: { isSuperAdmin: false },
    });
    expect(res.statusCode).toBe(409);
    expect(errCode(res)).toBe("account.last_super_admin");
    const missing = await req({
      method: "PATCH",
      url: "/api/v1/admin/accounts/00000000-0000-0000-0000-000000000000",
      payload: { displayName: "X" },
    });
    expect(missing.statusCode).toBe(404);
    expect(errCode(missing)).toBe("account.not_found");
  });

  it("PUT /admin/settings { orgCreation: super_admin } 后普通用户 POST /orgs → 403 org.creation_disabled", async () => {
    const adminReq = await session("admin");
    const userReq = await session("user");
    const canCreate = async (req: typeof userReq) =>
      ((await req({ method: "GET", url: "/api/v1/me" })).json() as { canCreateOrg: boolean })
        .canCreateOrg;
    expect(await canCreate(userReq)).toBe(true);
    expect((await adminReq({ method: "GET", url: "/api/v1/admin/settings" })).json()).toEqual({
      orgCreation: "anyone",
      runConcurrencyOverrides: {},
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      officialPublisherProof: "require",
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      devicesOutsideSandbox: DEFAULT_OUTSIDE,
      devicesAllowedProfiles: DEFAULT_ALLOWED_PROFILES,
      devicesProjectReach: DEFAULT_PROJECT_REACH,
      devicesNetwork: DEFAULT_NETWORK,
      devicesDefaultProvider: DEFAULT_DEVICE_PROVIDER,
      attribution: DEFAULT_ATTRIBUTION,
      compaction: DEFAULT_COMPACTION,
      promptCache: { longTtl: false },
      ...DEFAULT_SHARING,
    });
    const put = await adminReq({
      method: "PUT",
      url: "/api/v1/admin/settings",
      payload: { orgCreation: "super_admin" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({
      orgCreation: "super_admin",
      runConcurrencyOverrides: {},
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      officialPublisherProof: "require",
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      devicesOutsideSandbox: DEFAULT_OUTSIDE,
      devicesAllowedProfiles: DEFAULT_ALLOWED_PROFILES,
      devicesProjectReach: DEFAULT_PROJECT_REACH,
      devicesNetwork: DEFAULT_NETWORK,
      devicesDefaultProvider: DEFAULT_DEVICE_PROVIDER,
      attribution: DEFAULT_ATTRIBUTION,
      compaction: DEFAULT_COMPACTION,
      promptCache: { longTtl: false },
      ...DEFAULT_SHARING,
    });
    const bad = await adminReq({
      method: "PUT",
      url: "/api/v1/admin/settings",
      payload: { orgCreation: "nobody" },
    });
    expect(bad.statusCode).toBe(400);
    // /me tells the web app whether to offer "create an organization"
    expect(await canCreate(userReq)).toBe(false);
    expect(await canCreate(adminReq)).toBe(true);
    const denied = await userReq({ method: "POST", url: "/api/v1/orgs", payload: { name: "X" } });
    expect(denied.statusCode).toBe(403);
    expect(errCode(denied)).toBe("org.creation_disabled");
    const allowed = await adminReq({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Y" },
    });
    expect(allowed.statusCode).toBe(201);
  });

  it("PUT /admin/settings runConcurrencyOverrides：按组织合并，null 删除；配额按覆盖值生效", async () => {
    const adminReq = await session("admin");
    const put = async (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    const r1 = await put({ runConcurrencyOverrides: { orgA: 1, orgB: 5 } });
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toEqual({
      orgCreation: "anyone",
      runConcurrencyOverrides: { orgA: 1, orgB: 5 },
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      officialPublisherProof: "require",
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      devicesOutsideSandbox: DEFAULT_OUTSIDE,
      devicesAllowedProfiles: DEFAULT_ALLOWED_PROFILES,
      devicesProjectReach: DEFAULT_PROJECT_REACH,
      devicesNetwork: DEFAULT_NETWORK,
      devicesDefaultProvider: DEFAULT_DEVICE_PROVIDER,
      attribution: DEFAULT_ATTRIBUTION,
      compaction: DEFAULT_COMPACTION,
      promptCache: { longTtl: false },
      ...DEFAULT_SHARING,
    });

    // 配额读取部署设置：orgA 上限 1，第二个运行进不去；未覆盖的组织用 runtime.orgConcurrency
    const settings = settingsFor(db);
    const limit = (org: string) =>
      orgRunLimit(settings, { get: () => k.app.get(KernelConfigService).get() }, org);
    expect(await limit("orgA")).toBe(1);
    expect(await limit("orgC")).toBe(k.app.get(KernelConfigService).get().runtime.orgConcurrency);
    const quota = new OrgQuota(redis);
    expect(await quota.tryEnter("orgA", "r1", await limit("orgA"))).toBe(true);
    expect(await quota.tryEnter("orgA", "r2", await limit("orgA"))).toBe(false);

    // 合并：只改列出的组织；null 删除覆盖；其他键不受影响
    const r2 = await put({ runConcurrencyOverrides: { orgA: null, orgC: 2 } });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual({
      orgCreation: "anyone",
      runConcurrencyOverrides: { orgB: 5, orgC: 2 },
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      officialPublisherProof: "require",
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      devicesOutsideSandbox: DEFAULT_OUTSIDE,
      devicesAllowedProfiles: DEFAULT_ALLOWED_PROFILES,
      devicesProjectReach: DEFAULT_PROJECT_REACH,
      devicesNetwork: DEFAULT_NETWORK,
      devicesDefaultProvider: DEFAULT_DEVICE_PROVIDER,
      attribution: DEFAULT_ATTRIBUTION,
      compaction: DEFAULT_COMPACTION,
      promptCache: { longTtl: false },
      ...DEFAULT_SHARING,
    });
    expect(await limit("orgA")).toBe(k.app.get(KernelConfigService).get().runtime.orgConcurrency);
    expect(await quota.tryEnter("orgA", "r2", await limit("orgA"))).toBe(true);

    // 校验：非正整数 / 未知键 / 空 body → 400
    for (const payload of [
      { runConcurrencyOverrides: { orgA: 0 } },
      { runConcurrencyOverrides: { orgA: 1.5 } },
      { runConcurrencyOverrides: { orgA: "3" } },
      { unknown: true },
      {},
    ]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    expect((await adminReq({ method: "GET", url: "/api/v1/admin/settings" })).json()).toEqual({
      orgCreation: "anyone",
      runConcurrencyOverrides: { orgB: 5, orgC: 2 },
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      officialPublisherProof: "require",
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      devicesOutsideSandbox: DEFAULT_OUTSIDE,
      devicesAllowedProfiles: DEFAULT_ALLOWED_PROFILES,
      devicesProjectReach: DEFAULT_PROJECT_REACH,
      devicesNetwork: DEFAULT_NETWORK,
      devicesDefaultProvider: DEFAULT_DEVICE_PROVIDER,
      attribution: DEFAULT_ATTRIBUTION,
      compaction: DEFAULT_COMPACTION,
      promptCache: { longTtl: false },
      ...DEFAULT_SHARING,
    });
  });

  it("PUT /admin/settings compaction: a partial merges into the stored platform settings; out of range or unknown fields → 400", async () => {
    const adminReq = await session("admin");
    const put = (compaction: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload: { compaction } });
    const read = async () =>
      (
        (await adminReq({ method: "GET", url: "/api/v1/admin/settings" })).json() as {
          compaction: unknown;
        }
      ).compaction;

    const ok = await put({ threshold: 0.7 });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { compaction: unknown }).compaction).toEqual({
      ...DEFAULT_COMPACTION,
      threshold: 0.7,
    });
    expect(await read()).toEqual({ ...DEFAULT_COMPACTION, threshold: 0.7 });
    // a second partial keeps what the first set and changes only its own field
    const second = await put({ keepRecentTurns: 2 });
    expect(second.statusCode).toBe(200);
    expect(await read()).toEqual({
      ...DEFAULT_COMPACTION,
      threshold: 0.7,
      keepRecentTurns: 2,
    });

    // an idle field merges like any other and leaves the rest unchanged
    const idle = await put({ idleEnabled: false });
    expect(idle.statusCode).toBe(200);
    expect(await read()).toEqual({
      ...DEFAULT_COMPACTION,
      threshold: 0.7,
      keepRecentTurns: 2,
      idleEnabled: false,
    });
    expect((await put({ idleEnabled: true })).statusCode).toBe(200);

    // the idle delay is stored and read back with the other fields unchanged
    expect((await put({ idleDelayMinutes: 60 })).statusCode).toBe(200);
    expect(await read()).toEqual({
      ...DEFAULT_COMPACTION,
      threshold: 0.7,
      keepRecentTurns: 2,
      idleDelayMinutes: 60,
    });
    expect((await put({ idleDelayMinutes: 30 })).statusCode).toBe(200);

    for (const compaction of [
      { idleMinTokensFloor: 49_999 },
      { idleMinTokensFloor: 2_000_001 },
      { idleMinWindowRatio: 0.95 },
      { idleDelayMinutes: 4 },
      { idleDelayMinutes: 1441 },
      { idleDelayMinutes: 30.5 },
      { idleEnable: false },
      { threshold: 0.49 },
      { threshold: 0.96 },
      { keepRecentTurns: 21 },
      { keepRecentTurns: 1.5 },
      { reserveTokens: -1 },
      { reserveTokens: 50_001 },
      { maxOutputTokens: 1023 },
      { maxOutputTokens: 32_001 },
      { enabled: "yes" },
      { treshold: 0.6 },
    ]) {
      const res = await put(compaction);
      expect(res.statusCode, JSON.stringify(compaction)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    // the refused writes changed nothing
    expect(await read()).toEqual({
      ...DEFAULT_COMPACTION,
      threshold: 0.7,
      keepRecentTurns: 2,
    });

    // an org's settings answer carries the stored platform values, so its page can show what
    // following the platform means after the admin changed them
    const org = await orgs.create({ name: "Compaction Org" }, admin);
    const orgRead = await adminReq({ method: "GET", url: `/api/v1/orgs/${org.id}/settings` });
    expect(orgRead.statusCode).toBe(200);
    expect(
      (orgRead.json() as { deployment: { compaction: unknown } }).deployment.compaction,
    ).toEqual({ ...DEFAULT_COMPACTION, threshold: 0.7, keepRecentTurns: 2 });
  });

  it("PUT /admin/settings sandboxLimitOverrides：合并后可读回；cpu / memoryMb 越界 → 400", async () => {
    const adminReq = await session("admin");
    const put = async (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    const ok = await put({
      sandboxLimitOverrides: { orgA: { cpu: 1.5, memoryMb: 2048 } },
      customConnectors: "deny",
      customSkills: "deny",
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      sandboxLimitOverrides: { orgA: { cpu: 1.5, memoryMb: 2048 } },
      customConnectors: "deny",
      customSkills: "deny",
    });
    for (const payload of [
      { sandboxLimitOverrides: { orgA: { cpu: 0.1 } } },
      { sandboxLimitOverrides: { orgA: { cpu: 65 } } },
      { sandboxLimitOverrides: { orgA: { memoryMb: 100 } } },
      { sandboxLimitOverrides: { orgA: { memoryMb: 1024.5 } } },
      { customConnectors: "sometimes" },
    ]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    const removed = await put({ sandboxLimitOverrides: { orgA: null } });
    expect((removed.json() as { sandboxLimitOverrides: unknown }).sandboxLimitOverrides).toEqual(
      {},
    );
  });

  it("PUT /admin/settings devicesOutsideSandbox: audited; null clears it; the old name devicesAutoMode is refused", async () => {
    const adminReq = await session("admin");
    const put = (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    for (const payload of [
      { devicesAutoMode: { mode: "off" } },
      { devicesAutoMode: { mode: null } },
      { devicesOutsideSandbox: { permission: "off", extra: 1 } },
    ]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    const off = await put({ devicesOutsideSandbox: { permission: "off" } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().devicesOutsideSandbox).toEqual({ permission: "off", source: "db" });
    const audit = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("action", "=", "deployment.settings.updated")
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({
      devicesOutsideSandbox: { permission: "off" },
      deviceSandboxEffective: {
        before: { outsideSandbox: DEFAULT_OUTSIDE, network: DEFAULT_NETWORK },
        after: { outsideSandbox: { permission: "off", source: "db" }, network: DEFAULT_NETWORK },
      },
    });
    // null clears it back to the default
    const cleared = await put({ devicesOutsideSandbox: { permission: null } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().devicesOutsideSandbox).toEqual(DEFAULT_OUTSIDE);
  });

  it("PUT /admin/settings devicesOutsideSandbox: validated, read back with its source, never with the old name", async () => {
    const adminReq = await session("admin");
    const put = (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    for (const payload of [
      { devicesOutsideSandbox: {} },
      { devicesOutsideSandbox: { permission: "wide" } },
      { devicesOutsideSandbox: { mode: "off" } },
      { devicesOutsideSandbox: { permission: "off" }, devicesAutoMode: { mode: "off" } },
    ]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    const off = await put({ devicesOutsideSandbox: { permission: "off" } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({
      devicesOutsideSandbox: { permission: "off", source: "db" },
    });
    expect(off.json()).not.toHaveProperty("devicesAutoMode");
    const cleared = await put({ devicesOutsideSandbox: { permission: null } });
    expect(cleared.json().devicesOutsideSandbox).toEqual(DEFAULT_OUTSIDE);
  });

  it("PUT /admin/settings devicesOutsideSandbox through a personal access token may only turn it off", async () => {
    const pat = await tokens.createPersonal(admin.id, { name: "automation" });
    const viaToken = (payload: Record<string, unknown>) =>
      k.http.inject({
        method: "PUT",
        url: "/api/v1/admin/settings",
        headers: { authorization: `Bearer ${pat.token}` },
        payload,
      });
    // from allowed, off narrows
    const off = await viaToken({ devicesOutsideSandbox: { permission: "off" } });
    expect(off.statusCode, off.body).toBe(200);
    expect((off.json() as { devicesOutsideSandbox: unknown }).devicesOutsideSandbox).toEqual({
      permission: "off",
      source: "db",
    });
    // turning it back on widens: refused for a token, allowed for a person in a session
    const widened = await viaToken({ devicesOutsideSandbox: { permission: "allowed" } });
    expect(widened.statusCode).toBe(400);
    expect(errCode(widened)).toBe("deployment.outside_sandbox_not_allowed");
    const adminReq = await session("admin");
    const on = await adminReq({
      method: "PUT",
      url: "/api/v1/admin/settings",
      payload: { devicesOutsideSandbox: { permission: "allowed" } },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().devicesOutsideSandbox).toEqual({ permission: "allowed", source: "db" });
  });

  it("PUT /admin/settings devicesNetwork: a token may only narrow; a default above the ceiling is refused", async () => {
    const pat = await tokens.createPersonal(admin.id, { name: "network-automation" });
    const viaToken = (payload: Record<string, unknown>) =>
      k.http.inject({
        method: "PUT",
        url: "/api/v1/admin/settings",
        headers: { authorization: `Bearer ${pat.token}` },
        payload,
      });
    const adminReq = await session("admin");
    const put = (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    for (const payload of [{ devicesNetwork: {} }, { devicesNetwork: { ceiling: "public" } }]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    const narrowed = await viaToken({ devicesNetwork: { ceiling: "allowlist" } });
    expect(narrowed.statusCode, narrowed.body).toBe(200);
    expect(narrowed.json().devicesNetwork).toEqual({
      default: "allowlist",
      ceiling: "allowlist",
      sources: { default: "default", ceiling: "db" },
    });
    const opened = await viaToken({ devicesNetwork: { ceiling: "open" } });
    expect(opened.statusCode).toBe(400);
    expect(errCode(opened)).toBe("deployment.network_not_allowed");
    const above = await put({ devicesNetwork: { default: "open" } });
    expect(above.statusCode).toBe(400);
    expect(errCode(above)).toBe("deployment.network_not_allowed");
    // a person opens it again
    const back = await put({ devicesNetwork: { ceiling: null } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().devicesNetwork).toEqual(DEFAULT_NETWORK);
  });

  it("PUT /admin/settings devicesOutsideSandbox: a value set in the startup config is read-only and wins", async () => {
    const service = k.app.get(KernelConfigService);
    const rawConfig = (fullAccess?: "allowed" | "off") => ({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      auth: { setupToken: SETUP_TOKEN },
      devices: { outsideSandbox: fullAccess },
    });
    const adminReq = await session("admin");
    const put = (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    expect((await put({ devicesOutsideSandbox: { permission: "allowed" } })).statusCode).toBe(200);
    // a hot change of the Full switch publishes durably first (B1 / 6c), as the lifecycle does
    const publication = k.app.get(PermissionConfigPublication);
    const publish = (before: KernelConfig, next: KernelConfig) => publication.publish(before, next);
    await service.apply(rawConfig("off"), publish);
    try {
      const view = await adminReq({ method: "GET", url: "/api/v1/admin/settings" });
      // the startup config wins over the stored allowed and reports itself read-only
      expect(view.json().devicesOutsideSandbox).toEqual({ permission: "off", source: "file" });
      const locked = await put({ devicesOutsideSandbox: { permission: "allowed" } });
      expect(locked.statusCode).toBe(409);
      expect(errCode(locked)).toBe("deployment.setting_readonly");
      expect(locked.json().error.details).toEqual([
        { path: "devicesOutsideSandbox.permission", source: "file" },
      ]);
    } finally {
      await service.apply(rawConfig(undefined), publish);
    }
    // with the startup config silent again, the stored choice applies
    const back = await adminReq({ method: "GET", url: "/api/v1/admin/settings" });
    expect(back.json().devicesOutsideSandbox).toEqual({ permission: "allowed", source: "db" });
  });

  it('PUT /admin/settings attribution: saved, read back with sources, "" turns a line off, null clears, a startup-config field is read-only', async () => {
    const adminReq = await session("admin");
    const put = (payload: Record<string, unknown>) =>
      adminReq({ method: "PUT", url: "/api/v1/admin/settings", payload });
    const get = () => adminReq({ method: "GET", url: "/api/v1/admin/settings" });
    expect((await get()).json().attribution).toEqual(DEFAULT_ATTRIBUTION);

    const saved = await put({ attribution: { commit: "DB trailer", sessionUrl: true } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().attribution).toEqual({
      ...DEFAULT_ATTRIBUTION,
      commit: "DB trailer",
      sessionUrl: true,
      sources: { commit: "db", pr: "default", sessionUrl: "db" },
    });
    expect((await get()).json().attribution).toEqual(saved.json().attribution);

    // an empty string is stored as "that line is off", not cleared
    const off = await put({ attribution: { pr: "" } });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().attribution).toMatchObject({ pr: "", sources: { pr: "db" } });

    // null clears a field back to the default
    const cleared = await put({ attribution: { commit: null, sessionUrl: null } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().attribution).toEqual({
      ...DEFAULT_ATTRIBUTION,
      pr: "",
      sources: { ...DEFAULT_ATTRIBUTION.sources, pr: "db" },
    });
    const row = await db
      .selectFrom("deployment_settings")
      .select("value")
      .where("key", "=", "attribution")
      .executeTakeFirstOrThrow();
    expect(row.value).toEqual({ pr: "" });

    // invalid patches are refused
    for (const payload of [
      { attribution: {} },
      { attribution: { other: 1 } },
      { attribution: { commit: "a\nb" } },
    ]) {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }

    // a field set in the startup config is read-only and wins
    const service = k.app.get(KernelConfigService);
    const rawConfig = (attribution: Record<string, unknown>) => ({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      auth: { setupToken: SETUP_TOKEN },
      attribution,
    });
    service.apply(rawConfig({ commit: "Env trailer" }));
    try {
      const view = await get();
      expect(view.json().attribution).toEqual({
        ...DEFAULT_ATTRIBUTION,
        commit: "Env trailer",
        pr: "",
        sources: { commit: "file", pr: "db", sessionUrl: "default" },
      });
      const locked = await put({ attribution: { commit: "Mine" } });
      expect(locked.statusCode).toBe(409);
      expect(errCode(locked)).toBe("deployment.setting_readonly");
      expect(locked.json().error.details).toEqual([{ path: "attribution.commit", source: "file" }]);
      // the other fields stay editable
      expect((await put({ attribution: { pr: "Mine" } })).statusCode).toBe(200);
    } finally {
      service.apply(rawConfig({}));
    }
  });

  it("GET /admin/overview: orgs, accounts and attentionTotal only", async () => {
    await orgs.create({ name: "One" }, user);
    await orgs.create({ name: "Two" }, admin);
    const req = await session("admin");
    const res = await req({ method: "GET", url: "/api/v1/admin/overview" });
    expect(res.statusCode).toBe(200);
    // no extension, provider or inbox item in this deployment: nothing waits
    expect(res.json()).toEqual({ accounts: 2, orgs: 2, attentionTotal: 0, partial: false });
    // reading the overview is not audited (decision D5)
    const before = await db.selectFrom("audit_events").select("id").execute();
    await req({ method: "GET", url: "/api/v1/admin/overview/attention" });
    await req({ method: "GET", url: "/api/v1/admin/audit" });
    expect(await db.selectFrom("audit_events").select("id").execute()).toEqual(before);
  });

  it("old routes are gone: the plugin / directory / catalogs / app-installs paths are 404", async () => {
    const org = await orgs.create({ name: "Routes" }, admin);
    const req = await session("admin");
    for (const url of [
      "/api/v1/admin/plugins",
      "/api/v1/admin/directory/items",
      "/api/v1/admin/directory/requests",
      "/api/v1/admin/catalogs",
      `/api/v1/orgs/${org.id}/directory`,
      `/api/v1/orgs/${org.id}/app-installs`,
      `/api/v1/orgs/${org.id}/plugins`,
    ]) {
      const res = await req({ method: "GET", url });
      expect(res.statusCode, url).toBe(404);
    }
    for (const url of [
      "/api/v1/admin/extensions",
      "/api/v1/admin/catalog/items",
      "/api/v1/admin/catalog/requests",
      "/api/v1/admin/marketplaces",
      `/api/v1/orgs/${org.id}/catalog`,
      `/api/v1/orgs/${org.id}/plugin-installs`,
      `/api/v1/orgs/${org.id}/extensions`,
    ]) {
      const res = await req({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
    }
  });

  it("GET /admin/orgs carries the deployment's defaults of the per-org limits", async () => {
    const req = await session("admin");
    const res = await req({ method: "GET", url: "/api/v1/admin/orgs" });
    expect(res.statusCode).toBe(200);
    const cfg = k.app.get(KernelConfigService).get();
    expect((res.json() as { limitDefaults: unknown }).limitDefaults).toEqual({
      runConcurrency: cfg.runtime.orgConcurrency,
      sandbox: { cpu: cfg.sandbox.limits.cpu, memoryMb: cfg.sandbox.limits.memoryMb },
      subagents: {
        maxDepth: 3,
        maxConcurrentPerConversation: 4,
        maxDispatchesPerRun: 50,
        maxTokensPerRun: 0,
      },
    });
  });

  it("GET /admin/orgs: the orgs with member counts", async () => {
    const o1 = await orgs.create({ name: "One" }, user);
    const req = await session("admin");
    const res = await req({ method: "GET", url: "/api/v1/admin/orgs" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: { id: string; memberCount: number }[]; total: number };
    expect(body.items.map((o) => [o.id, o.memberCount])).toEqual([[o1.id, 1]]);
    expect(body.total).toBe(1);
  });

  it("GET /admin/orgs pages by number, newest first, with a total and a search", async () => {
    const req = await session("admin");
    // 22 orgs, one created per minute; the even ones with "team" in the slug
    await sql`INSERT INTO capybara.orgs (id, name, slug, created_at)
      SELECT 'org-' || lpad(i::text, 2, '0'), 'Org ' || i,
        CASE WHEN i % 2 = 0 THEN 'team-' || i ELSE 'o-' || i END,
        now() + i * interval '1 minute'
      FROM generate_series(1, 22) i`.execute(raw);
    await sql`UPDATE capybara.orgs SET deleted_at = now() WHERE id = 'org-22'`.execute(raw);
    type Page = { items: { id: string }[]; total: number; totalCapped: boolean };
    const ids = (p: Page) => p.items.map((o) => o.id);
    const newest = Array.from({ length: 21 }, (_, i) => `org-${String(21 - i).padStart(2, "0")}`);
    const p1 = (await req({ method: "GET", url: "/api/v1/admin/orgs" })).json() as Page &
      Record<string, unknown>;
    expect(p1).toMatchObject({ page: 1, size: 20, total: 21, totalCapped: false });
    expect(p1).not.toHaveProperty("asOf");
    expect(p1).toHaveProperty("limitDefaults");
    expect(ids(p1)).toEqual(newest.slice(0, 20));
    const p2 = (await req({ method: "GET", url: "/api/v1/admin/orgs?page=2" })).json() as Page;
    expect(ids(p2)).toEqual(newest.slice(20));
    // q matches the name or the slug, case-insensitively, wildcards literally
    const team = (await req({ method: "GET", url: "/api/v1/admin/orgs?q=TEAM" })).json() as Page;
    expect(team.total).toBe(10);
    const named = (
      await req({ method: "GET", url: "/api/v1/admin/orgs?q=org%201" })
    ).json() as Page;
    expect(ids(named)).toEqual([
      "org-19",
      "org-18",
      "org-17",
      "org-16",
      "org-15",
      "org-14",
      "org-13",
      "org-12",
      "org-11",
      "org-10",
      "org-01",
    ]);
    const pct = (await req({ method: "GET", url: "/api/v1/admin/orgs?q=%25" })).json() as Page;
    expect(pct.total).toBe(0);
    // an empty or blank search is no search
    for (const q of ["q=", "q=%20%20"]) {
      const res = await req({ method: "GET", url: `/api/v1/admin/orgs?${q}` });
      expect(res.statusCode, q).toBe(200);
      expect((res.json() as Page).total, q).toBe(21);
    }
    for (const q of ["size=10", "page=0", "page=501"]) {
      const bad = await req({ method: "GET", url: `/api/v1/admin/orgs?${q}` });
      expect(bad.statusCode, q).toBe(400);
    }
    // the total stops at 10,000
    await sql`INSERT INTO capybara.orgs (id, name, slug)
      SELECT 'bulk-' || i, 'Bulk ' || i, 'bulk-' || i FROM generate_series(1, 10000) i`.execute(
      raw,
    );
    const capped = (
      await req({ method: "GET", url: "/api/v1/admin/orgs?page=100&size=100" })
    ).json() as Page;
    expect(capped).toMatchObject({ total: 10_000, totalCapped: true });
    expect(capped.items).toHaveLength(100);
  });

  it("GET /admin/orgs/directory gives every live org at once, compact, oldest first", async () => {
    // 120 orgs (more than one page of the largest size), one created per minute; one deleted
    await sql`INSERT INTO capybara.orgs (id, name, slug, created_at)
      SELECT 'org-' || lpad(i::text, 3, '0'), 'Org ' || i, 'o-' || i, now() + i * interval '1 minute'
      FROM generate_series(1, 121) i`.execute(raw);
    await sql`UPDATE capybara.orgs SET deleted_at = now() WHERE id = 'org-121'`.execute(raw);
    const url = "/api/v1/admin/orgs/directory";
    const res = await (await session("admin"))({ method: "GET", url });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { orgs: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(["orgs"]);
    expect(body.orgs).toHaveLength(120);
    expect(body.orgs[0]).toEqual({ id: "org-001", slug: "o-1", name: "Org 1" });
    expect(body.orgs.map((o) => o.id)).toEqual(
      Array.from({ length: 120 }, (_, i) => `org-${String(i + 1).padStart(3, "0")}`),
    );
    // super admins only, as GET /admin/orgs
    const refused = await (await session("user"))({ method: "GET", url });
    expect(refused.statusCode).toBe(403);
  });
});

describe("启动提示", () => {
  it("未初始化时启动日志含 warn（deployment is not set up）；初始化后再启动不出现；未配置 setupToken 时无需 token", async () => {
    const start = async () => {
      const lines: { level: string; msg: string }[] = [];
      const kk = await startKernel(config(), {
        env: {},
        logger: createLogger("info", { write: (l) => lines.push(JSON.parse(l)) }),
      });
      return { kk, lines };
    };
    const notice = (lines: { level: string; msg: string }[]) =>
      lines.filter((l) => l.level === "warn" && l.msg.includes("deployment is not set up"));

    const first = await start();
    try {
      expect(notice(first.lines)).toHaveLength(1);
      const res = await asUser(
        first.kk.http,
        cookieJar(),
      )({
        method: "POST",
        url: "/api/v1/setup",
        payload: setupBody(),
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await first.kk.close();
    }

    const second = await start();
    try {
      expect(notice(second.lines)).toEqual([]);
    } finally {
      await second.kk.close();
    }
  });
});

describe("account erasure admission", () => {
  function enableErasure() {
    const service = k.app.get(KernelConfigService);
    const cfg = service.get();
    return vi.spyOn(service, "get").mockReturnValue({
      ...cfg,
      retention: { ...cfg.retention, destructiveEnabled: true, erasureEnabled: true },
    });
  }

  it("requires a confirmed human admin session, deduplicates admission, and permanently fences credentials", async () => {
    const admin = await accounts.createLocal({ ...setupBody(), superAdmin: true });
    const target = await accounts.createLocal({
      login: "target",
      password: PW,
      displayName: "Private name",
    });
    const req = await session("root");
    const memberReq = await session("target");
    const adminPat = await tokens.createPersonal(admin.id, { name: "automation" });
    const targetPat = await tokens.createPersonal(target.id, { name: "personal" });
    const url = `/api/v1/admin/accounts/${target.id}/erasure`;
    const gate = enableErasure();
    try {
      expect((await req({ method: "POST", url, payload: {} })).statusCode).toBe(400);
      expect(
        (await memberReq({ method: "POST", url, payload: { confirm: true } })).statusCode,
      ).toBe(403);
      const pat = await k.http.inject({
        method: "POST",
        url,
        payload: { confirm: true },
        headers: { authorization: `Bearer ${adminPat.token}` },
      });
      expect(errCode(pat)).toBe("auth.session_required");
      const admit = () => req({ method: "POST", url, payload: { confirm: true } });
      await ageSessionAuthentication(db, admin.id);
      const stale = await admit();
      expect(stale.statusCode, stale.body).toBe(403);
      expect(errCode(stale)).toBe("auth.reauth_required");
      expect((await memberReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
      expect(
        (
          await k.http.inject({
            method: "GET",
            url: "/api/v1/me",
            headers: { authorization: `Bearer ${targetPat.token}` },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        await db
          .selectFrom("data_erasure_requests")
          .select("id")
          .where("kind", "=", "account")
          .where("target_id", "=", target.id)
          .execute(),
      ).toEqual([]);
      await reauthenticate(req);
      const result = await Promise.all([admit(), admit()]);
      expect(result.map((r) => r.statusCode)).toEqual([202, 202]);
      const targetSession = await db
        .selectFrom("sessions")
        .select("id")
        .where("account_id", "=", target.id)
        .executeTakeFirstOrThrow();
      expect(await redis.get(`capk:revoked-sid:${targetSession.id}`)).toBe("1");
      const receipt = result[0].json();
      expect(result[1].json().id).toBe(receipt.id);
      expect(Object.keys(receipt).sort()).toEqual([
        "blockedReason",
        "completedAt",
        "dueAt",
        "id",
        "kind",
        "scopeBoundaries",
        "stage",
      ]);
      const status = await req({
        method: "GET",
        url: `/api/v1/admin/account-erasures/${receipt.id}`,
      });
      expect(status.json().id).toBe(receipt.id);
      expect((await memberReq({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
      expect(
        (
          await k.http.inject({
            method: "GET",
            url: "/api/v1/me",
            headers: { authorization: `Bearer ${targetPat.token}` },
          })
        ).statusCode,
      ).toBe(401);
      await expect(tokens.createPersonal(target.id, { name: "late" })).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(
        accounts.updateAccount(target.id, { status: "active" }, admin.id),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      gate.mockRestore();
    }
  });

  it("a bind waiting on erasure admission rechecks the committed account fence", async () => {
    await accounts.createLocal({ ...setupBody(), superAdmin: true });
    const target = await accounts.createLocal({
      login: "target",
      password: PW,
      displayName: "Target",
    });
    const admin = await session("root");
    const gate = enableErasure();
    const events = new EventEmitter();
    const entered = once(events, "entered");
    const release = once(events, "release");
    const enqueue = ErasureRequests.prototype.enqueue;
    const paused = vi
      .spyOn(ErasureRequests.prototype, "enqueue")
      .mockImplementation(async function (this: ErasureRequests, kind, id) {
        events.emit("entered");
        await release;
        return enqueue.call(this, kind, id);
      });
    const admission = admin({
      method: "POST",
      url: `/api/v1/admin/accounts/${target.id}/erasure`,
      payload: { confirm: true },
    });
    try {
      await Promise.race([
        entered,
        admission.then(() => {
          throw new Error("Admission did not reach the request transaction");
        }),
      ]);
      const link = externalFor(db).link(target.id, {
        source: "example:tenant",
        tenantId: "tenant",
        externalId: "late",
        displayName: "Late",
        emailVerified: false,
      });
      const rejection = expect(link).rejects.toMatchObject({ code: "conflict" });
      await waitFor(async () => {
        const r = await sql<{
          waiting: boolean;
        }>`select exists (select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike '%erasure_requested%for share%') as waiting`.execute(
          raw,
        );
        return r.rows[0]?.waiting;
      });
      events.emit("release");
      expect((await admission).statusCode).toBe(202);
      await rejection;
      expect(await externalFor(db).findAccount("example:tenant", "late")).toBeUndefined();
    } finally {
      events.emit("release");
      paused.mockRestore();
      gate.mockRestore();
    }
  });

  it("serializes the erasure of two owners and preserves the last active super admin", async () => {
    const admin = await accounts.createLocal({ ...setupBody(), superAdmin: true });
    const req = await session("root");
    const owner = (login: string) =>
      accounts.createLocal({ login, password: PW, displayName: login });
    const owners = await Promise.all([owner("one"), owner("two")]);
    const org = await orgs.create({ name: "Surviving org" }, owners[0]);
    await db
      .insertInto("memberships")
      .values({ org_id: org.id, account_id: owners[1].id, role: "owner" })
      .execute();
    const gate = enableErasure();
    try {
      const admit = (id: string) =>
        req({
          method: "POST",
          url: `/api/v1/admin/accounts/${id}/erasure`,
          payload: { confirm: true },
        });
      expect(errCode(await admit(admin.id))).toBe("account.last_super_admin");
      const results = await Promise.all(owners.map((a) => admit(a.id)));
      expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
      expect(results.filter((r) => r.statusCode === 409).map(errCode)).toEqual(["org.last_owner"]);
      const [erasing, remaining] =
        results[0]?.statusCode === 202 ? owners : ([owners[1], owners[0]] as const);
      const members = k.app.get(MembersService);
      await expect(
        withOrgScope(org.id, () => members.transferOwnership(org.id, remaining.id, erasing.id)),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        withOrgScope(org.id, () => members.changeRole(org.id, remaining.id, "admin", remaining.id)),
      ).rejects.toMatchObject({ code: "org.last_owner" });
      await expect(orgs.create({ name: "Late org" }, erasing)).rejects.toMatchObject({
        code: "conflict",
      });
    } finally {
      gate.mockRestore();
    }
  });

  it("refuses acceptance until the rollout gate opens", async () => {
    const admin = await accounts.createLocal({ ...setupBody(), superAdmin: true });
    const req = await session("root");
    const res = await req({
      method: "POST",
      url: `/api/v1/admin/accounts/${admin.id}/erasure`,
      payload: { confirm: true },
    });
    expect(res.statusCode).toBe(409);
    expect((await accounts.get(admin.id))?.status).toBe("active");
  });
});

describe("erasure evidence", () => {
  it("requires a super-admin session and releases only the exact blocker with an audit", async () => {
    const admin = await accounts.createLocal({ ...setupBody(), superAdmin: true });
    const member = await accounts.createLocal({
      login: "operator-fixture",
      password: PW,
      displayName: "Member",
    });
    const adminReq = await session("root");
    const memberReq = await session("operator-fixture");
    const token = await tokens.createPersonal(admin.id, { name: "fixture PAT" });
    const org = await orgs.create({ name: "Awaiting cleanup" }, member);
    await db.updateTable("orgs").set({ deleted_at: sql`now()` }).where("id", "=", org.id).execute();
    const work = await db
      .insertInto("data_erasure_requests")
      .values({
        kind: "org",
        org_id: org.id,
        target_id: org.id,
        stage: "pending",
        blocked_reason: "catalog-or-tool-ownership-unverified",
        due_at: sql`now() + interval '1 day'`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const status = `/api/v1/admin/erasure-requests/${work.id}`;
    const url = `${status}/external-disposition`;
    const payload = {
      blocker: "catalog-or-tool-ownership-unverified",
      reason: "Checked shared tool and catalog references",
      evidence: "operator-review-278",
    };
    expect((await adminReq({ method: "GET", url: status })).json()).toMatchObject({
      id: work.id,
      kind: "org",
      stage: "pending",
      blockedReason: payload.blocker,
    });
    expect((await memberReq({ method: "POST", url, payload })).statusCode).toBe(403);
    expect(
      errCode(
        await k.http.inject({
          method: "POST",
          url,
          payload,
          headers: { authorization: `Bearer ${token.token}` },
        }),
      ),
    ).toBe("auth.session_required");
    expect(
      (
        await adminReq({
          method: "POST",
          url,
          payload: { ...payload, blocker: "external-cleanup-unverified" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await adminReq({
          method: "POST",
          url,
          payload: { ...payload, evidence: " " },
        })
      ).statusCode,
    ).toBe(400);
    const results = await Promise.all([1, 2].map(() => adminReq({ method: "POST", url, payload })));
    expect(results.map((response) => response.statusCode).sort()).toEqual([204, 409]);
    const audit = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "org_id", "target", "detail"])
      .where("action", "=", "data_erasure.external_verified")
      .execute();
    expect(audit).toEqual([
      {
        actor_account_id: admin.id,
        org_id: null,
        target: work.id,
        detail: payload,
      },
    ]);
    expect(
      await db
        .selectFrom("data_erasure_requests")
        .select(["stage", "generation", "blocked_reason"])
        .where("id", "=", work.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ stage: "pending", generation: 1, blocked_reason: null });
  });
});
