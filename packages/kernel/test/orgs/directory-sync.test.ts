import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Directory } from "@capybara-hq/plugin-sdk";
import {
  type FakeChannelServer,
  fakeDirectoryMember as person,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { SchedulerRegistry } from "@nestjs/schedule";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { Agent, buildConnector } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXTENSION_NET_SEAMS } from "../../src/ctx/net.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { asPlatform, currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import {
  DIRECTORY_MAX_PAGES,
  DIRECTORY_SCAN_JOB,
  DIRECTORY_SYNC_LOCK_TTL_MS,
  DirectorySync,
  directorySyncDirtyKey,
  directorySyncJobId,
  directorySyncLockKey,
  hourBucket,
  minuteBucket,
} from "../../src/orgs/directory-sync.js";
import {
  DirectorySyncStates,
  type DirectorySyncTrigger,
} from "../../src/orgs/directory-sync-state.js";
import { OrgNetworkAllowances } from "../../src/orgs/network-allowances.service.js";
import type { OffboardResult } from "../../src/orgs/offboarding.js";
import { Offboarding } from "../../src/orgs/offboarding.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { Credentials } from "../../src/tools/credentials.js";
import { anonymousGuestsFor } from "../helpers/channels.js";
import { accountsFor, apiTokensFor, directorySyncFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * Task 12 通讯录同步（Review Focus 4）：只撤销由该通讯录同步加入的成员关系；离职在一个事务内吊销会话与令牌、
 * 删除其在该组织的个人凭据、转交其 agent；手动加入的成员不被同步删除；中途失败不删人。
 */

const DIR_MINI = fileURLToPath(new URL("../fixtures/plugins/dir-mini/index.ts", import.meta.url));
const DIR_OPT = fileURLToPath(new URL("../fixtures/plugins/dir-opt/index.ts", import.meta.url));
const SOURCE = "dir-mini:t1";
/**
 * A name the fake DNS of ctx.net (the `EXTENSION_NET_SEAMS` seam) resolves to a private address;
 * connections the kernel pins to that address go to the loopback fake channel server.
 */
const INTERNAL = "directory.internal";
const INTERNAL_IP = "10.0.0.7";
const DIR_SOURCE = "directory:dir-mini";
/** dir-mini's platform `botToken`: a failed listing of an org without its own token echoes it. */
const PLATFORM_TOKEN = "xoxb-platform-5d1c0a77e2";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let fd: FakeChannelServer;
let accounts: AccountsService;
let owner: Account;
let ownerReq: Req;
let queue: Queue;
/**
 * The client the queue above uses. A queue given a client does not close it, so afterAll quits it
 * before Redis stops: an open client without an error listener reports "[ioredis] Unhandled error
 * event" on every reconnect, which can land after Vitest tore the worker down.
 */
let queueConn: Redis | undefined;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  fd = await startFakeChannelServer();
  const connect = buildConnector({});
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, DIR_MINI, DIR_OPT],
        auth: { cookieSecure: false },
        // the platform's overridable secret, which an org with its own copy runs without
        extensionConfig: { "dir-mini": { botToken: PLATFORM_TOKEN } },
      },
    ),
    {
      overrides: [
        {
          provide: EXTENSION_NET_SEAMS,
          useValue: {
            lookup: async (host: string) => {
              if (host !== INTERNAL) throw new Error(`no such host ${host}`);
              return [{ address: INTERNAL_IP, family: 4 }];
            },
            dispatcherFor: (ips: string[]) =>
              new Agent({
                connect: (opts, cb) =>
                  connect(ips[0] === INTERNAL_IP ? { ...opts, hostname: "127.0.0.1" } : opts, cb),
              }),
          },
        },
      ],
    },
  );
  // The tests run the hourly scan themselves (DirectorySync.scan). The real cron would enqueue a
  // scheduled sync for every test org at the top of the hour, and its worker run would hold the
  // sync lock a test is about to take (a `locked` skip; CI run 48112356901).
  k.app.get(SchedulerRegistry).getCronJob(DIRECTORY_SCAN_JOB).stop();
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  queueConn = new Redis(rd.url, { maxRetriesPerRequest: null });
  queue = new Queue(MAINTENANCE_QUEUE_NAME, { connection: queueConn });
  accounts = accountsFor(db);
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  ownerReq = await session(k, "owner");
});

afterAll(async () => {
  await queue?.close();
  await queueConn?.quit();
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await fd?.stop();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let orgSeq = 0;
/** Saves the org's copy of `plugin`'s overridable `directoryUrl` (the org's own book). */
async function setDirectoryUrl(orgId: string, plugin: string, url: string): Promise<void> {
  const res = await ownerReq({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/${plugin}/overrides`,
    payload: { values: { directoryUrl: url } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** A new org with dir-mini enabled, its copy's `directoryUrl` pointing at a new fake book. */
async function setupOrg(): Promise<{ orgId: string; book: ReturnType<FakeChannelServer["book"]> }> {
  orgSeq++;
  const orgId = await createOrgWithProviders(k, ownerReq, `Dir ${orgSeq}`);
  const book = fd.book(`o${orgSeq}`);
  const res = await ownerReq({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/dir-mini`,
    payload: { enabled: true },
  });
  expect(res.statusCode, res.body).toBe(200);
  await setDirectoryUrl(orgId, "dir-mini", book.url);
  return { orgId, book };
}

const sync = (
  orgId: string,
  plugin = "dir-mini",
  opts?: Parameters<DirectorySync["sync"]>[2],
  directory = k.app.get(DirectorySync),
) => withOrgScope(orgId, () => directory.sync(orgId, plugin, opts));

interface MemberRow {
  account_id: string;
  role: string;
  source: string | null;
}
const membersOf = async (orgId: string): Promise<MemberRow[]> =>
  db
    .selectFrom("memberships")
    .select(["account_id", "role", "source"])
    .where("org_id", "=", orgId)
    .execute();

const accountOf = async (externalId: string): Promise<string | undefined> =>
  (
    await db
      .selectFrom("identities")
      .select("account_id")
      .where("source", "=", SOURCE)
      .where("external_id", "=", externalId)
      .executeTakeFirst()
  )?.account_id;

const memberOf = async (orgId: string, externalId: string) => {
  const id = await accountOf(externalId);
  return (await membersOf(orgId)).find((m) => m.account_id === id);
};

const audits = async (orgId: string, action: string) =>
  db
    .selectFrom("audit_events")
    .select(["actor_account_id", "target", "detail"])
    .where("org_id", "=", orgId)
    .where("action", "=", action)
    .orderBy("id")
    .execute();

async function linkIdentity(accountId: string, externalId: string): Promise<void> {
  await sql`INSERT INTO capybara.identities (source, external_id, account_id)
    VALUES (${SOURCE}, ${externalId}, ${accountId})`.execute(raw);
}

async function addManual(orgId: string, accountId: string, role = "member"): Promise<void> {
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${accountId}, ${role})`.execute(raw);
}

describe("通讯录同步", () => {
  it("runs no real hourly scan beside the tests", () => {
    expect(k.app.get(SchedulerRegistry).getCronJob(DIRECTORY_SCAN_JOB).isActive).toBe(false);
  });

  it("加入在职成员（角色 member、source = directory:<插件>）；不重复加入；离职 / 不再出现的移除；手动成员不动；再入职重新加入", async () => {
    const { orgId, book } = await setupOrg();
    // 手动加入的成员：一个与通讯录无关，一个在通讯录里也有（之后在通讯录中离职）
    const manual = await accounts.createLocal({ login: "manual1", password: PW, displayName: "M" });
    await addManual(orgId, manual.id);
    const dave = await accounts.createLocal({ login: "dave1", password: PW, displayName: "Dave" });
    await linkIdentity(dave.id, "u-dave");
    await addManual(orgId, dave.id);
    // T10 的匿名访客（source = "anonymous"）：同步永远不碰
    const guestId = await anonymousGuestsFor(raw).ensure(orgId);

    book.members = [person("u-alice"), person("u-bob"), person("u-carol"), person("u-dave")];
    const r1 = await sync(orgId);
    expect(r1).toEqual({
      status: "synced",
      added: 3,
      removed: 0,
      skippedLastOwner: 0,
      failed: 0,
      total: 4,
      partial: false,
      removalBlocked: false,
    });
    for (const ext of ["u-alice", "u-bob", "u-carol"]) {
      expect(await memberOf(orgId, ext)).toMatchObject({ role: "member", source: DIR_SOURCE });
    }
    // 手动加入的 dave 已是成员：不改其 source
    expect(await memberOf(orgId, "u-dave")).toMatchObject({ source: null });
    // 新账号：不受信任的来源 → 邮箱不算已验证；不建会话
    const aliceId = (await accountOf("u-alice")) as string;
    const alice = await db
      .selectFrom("accounts")
      .select(["email", "email_verified", "display_name"])
      .where("id", "=", aliceId)
      .executeTakeFirstOrThrow();
    expect(alice).toEqual({
      email: "u-alice@corp.example",
      email_verified: false,
      display_name: "u-alice",
    });
    const sessions = await db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", aliceId)
      .execute();
    expect(sessions).toEqual([]);
    const added = await audits(orgId, "org.member.added");
    expect(added).toHaveLength(3);
    expect(added[0]?.detail).toMatchObject({ role: "member", source: DIR_SOURCE });

    // 再同步一次：不重复加入
    expect(await sync(orgId)).toMatchObject({ added: 0, removed: 0, total: 4 });

    // bob 离职（active=false）、carol 不再出现、dave（手动加入）离职、manual 从来不在通讯录
    const bobId = (await accountOf("u-bob")) as string;
    const carolId = (await accountOf("u-carol")) as string;
    book.members = [
      person("u-alice"),
      person("u-bob", { active: false }),
      person("u-dave", { active: false }),
    ];
    const r3 = await sync(orgId);
    expect(r3).toMatchObject({
      status: "synced",
      added: 0,
      removed: 2,
      skippedLastOwner: 0,
      total: 3,
      partial: false,
    });
    const after = await membersOf(orgId);
    const ids = after.map((m) => m.account_id);
    expect(ids).toContain(aliceId);
    expect(ids).toContain(manual.id);
    expect(ids).toContain(dave.id);
    expect(ids).toContain(owner.id);
    expect(ids).not.toContain(bobId);
    expect(ids).not.toContain(carolId);
    expect(after.find((m) => m.account_id === guestId)).toMatchObject({ source: "anonymous" });
    // 账号不被停用，只失去成员关系
    const statuses = await db
      .selectFrom("accounts")
      .select(["id", "status"])
      .where("id", "in", [bobId, carolId])
      .execute();
    expect(statuses.map((s) => s.status)).toEqual(["active", "active"]);
    const off = await audits(orgId, "org.member.offboarded");
    expect(off.map((a) => a.target).sort()).toEqual([bobId, carolId].sort());
    expect(off[0]?.detail).toMatchObject({ reason: "directory" });

    // bob 再入职：重新加入，仍是原账号
    book.members = [person("u-alice"), person("u-bob")];
    expect(await sync(orgId)).toMatchObject({ added: 1, removed: 0 });
    expect(await memberOf(orgId, "u-bob")).toMatchObject({
      account_id: bobId,
      role: "member",
      source: DIR_SOURCE,
    });

    const synced = await audits(orgId, "org.directory.synced");
    expect(synced).toHaveLength(4);
    expect(synced[2]?.target).toBe("dir-mini");
    expect(synced[2]?.detail).toMatchObject({
      plugin: "dir-mini",
      added: 0,
      removed: 2,
      skippedLastOwner: 0,
      total: 3,
      partial: false,
    });
  });

  it("分页中途失败：已处理的照常加入，但不移除任何人（审计 partial = true）", async () => {
    const { orgId, book } = await setupOrg();
    book.pageSize = 2;
    book.members = [person("p-1"), person("p-2"), person("p-3"), person("p-4")];
    expect(await sync(orgId)).toMatchObject({ added: 4, partial: false });
    // p-2 离职、p-3 不再出现，新来 p-5（在第 0 页）；第 1 页失败
    book.members = [person("p-1"), person("p-5"), person("p-2", { active: false }), person("p-4")];
    book.failOnPage = 1;
    const r = await sync(orgId);
    expect(r).toMatchObject({ status: "synced", added: 1, removed: 0, total: 2, partial: true });
    for (const ext of ["p-1", "p-2", "p-3", "p-4", "p-5"]) {
      expect(await memberOf(orgId, ext), ext).toBeDefined();
    }
    const synced = await audits(orgId, "org.directory.synced");
    expect(synced.at(-1)?.detail).toMatchObject({ added: 1, removed: 0, partial: true });
    expect(await audits(orgId, "org.member.offboarded")).toEqual([]);

    // 恢复后整轮完成：才移除
    book.failOnPage = null;
    expect(await sync(orgId)).toMatchObject({ added: 0, removed: 2, partial: false });
    expect(await memberOf(orgId, "p-2")).toBeUndefined();
    expect(await memberOf(orgId, "p-3")).toBeUndefined();
  });

  it.each([
    { scenario: "a timeout on page 9,999", stop: 9_999, code: "timeout" },
    { scenario: "a cursor cycle", stop: 3, code: "cursor_loop" },
    {
      scenario: "exhaustion of the page budget",
      stop: DIRECTORY_MAX_PAGES + 1,
      code: "page_limit",
    },
    { scenario: "a malformed continuation", stop: 2, code: "list_failed" },
  ])("preserves unseen members after $scenario", async ({ stop, code }) => {
    const { orgId, book } = await setupOrg();
    book.members = [person("unseen")];
    expect(await sync(orgId)).toMatchObject({ added: 1, partial: false });
    const impl = k.app
      .get(ExtensionRegistry)
      .list("directory")
      .find((entry) => entry.plugin === "dir-mini")?.impl as Directory;
    const original = impl.listMembers;
    let pages = 0;
    impl.listMembers = async ({ cursor }) => {
      expect(cursor).toBe(pages === 0 ? undefined : String(pages));
      pages++;
      if (pages < stop) return { members: [], next: String(pages) };
      if (code === "timeout") throw new IsolatedRpcError("deadline");
      return { members: [], next: code === "cursor_loop" ? "1" : (42 as unknown as string) };
    };
    try {
      expect(await sync(orgId)).toMatchObject({ removed: 0, partial: true });
      expect(pages).toBe(Math.min(stop, DIRECTORY_MAX_PAGES));
      expect(await memberOf(orgId, "unseen")).toBeDefined();
      const synced = await audits(orgId, "org.directory.synced");
      expect(synced.at(-1)?.detail).toMatchObject({ partial: true });
      expect(
        await withOrgScope(orgId, () => k.app.get(DirectorySyncStates).get(orgId, "dir-mini")),
      ).toMatchObject({ lastOutcome: "failed", lastErrorCode: code });
    } finally {
      impl.listMembers = original;
    }
  });

  it("成员资料不合规（解析外部身份失败）也算不完整：不移除任何人", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("q-1"), person("q-2")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    book.members = [person("q-1"), person("", { tenantId: "t1" })];
    const r = await sync(orgId);
    expect(r).toMatchObject({ added: 0, removed: 0, failed: 1, partial: true });
    expect(await memberOf(orgId, "q-2")).toBeDefined();
  });

  it("最后一个 owner 离职：跳过此人并计入审计", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("boss"), person("staff")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    const bossId = (await accountOf("boss")) as string;
    // boss 被提升为唯一的 owner（原 owner 降为 admin）
    await sql`UPDATE capybara.memberships SET role = 'owner'
      WHERE org_id = ${orgId} AND account_id = ${bossId}`.execute(raw);
    await sql`UPDATE capybara.memberships SET role = 'admin'
      WHERE org_id = ${orgId} AND account_id = ${owner.id}`.execute(raw);
    book.members = [person("boss", { active: false })];
    const r = await sync(orgId);
    expect(r).toMatchObject({ removed: 1, skippedLastOwner: 1, failed: 0, partial: false });
    expect(await memberOf(orgId, "boss")).toMatchObject({ role: "owner", source: DIR_SOURCE });
    expect(await memberOf(orgId, "staff")).toBeUndefined();
    const synced = await audits(orgId, "org.directory.synced");
    expect(synced.at(-1)?.detail).toMatchObject({ removed: 1, skippedLastOwner: 1 });
    await sql`UPDATE capybara.memberships SET role = 'owner'
      WHERE org_id = ${orgId} AND account_id = ${owner.id}`.execute(raw);
  });

  describe("Review Focus 4：同步时有人离职", () => {
    const AUTH = { type: "bearer", ownership: "personal" } as never;
    const personal = (accountId: string) => ({ kind: "user" as const, accountId });

    async function insertConnector(orgId: string, slug: string): Promise<string> {
      const id = randomUUID();
      await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, auth, created_by)
        VALUES (${id}, ${orgId}, ${slug}, ${slug}, 'test',
          ${JSON.stringify({ type: "bearer", ownership: "personal" })}::jsonb, ${owner.id})`.execute(
        raw,
      );
      return id;
    }

    async function insertAgent(orgId: string, ownerId: string): Promise<string> {
      const id = randomUUID();
      await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
        VALUES (${id}, ${orgId}, ${ownerId}, 'org', 1)`.execute(raw);
      await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
        VALUES (${id}, 1, ${JSON.stringify({ name: "Writer" })}::jsonb, ${ownerId})`.execute(raw);
      return id;
    }

    /** 由通讯录加入的 leaver：两个会话、一个个人令牌、本组织与另一组织的个人凭据、本组织与另一组织的 agent。 */
    async function leaverFixture(login: string) {
      const { orgId, book } = await setupOrg();
      const otherOrgId = await createOrgWithProviders(k, ownerReq, `Other ${login}`);
      const leaver = await accounts.createLocal({ login, password: PW, displayName: "Leaver" });
      await linkIdentity(leaver.id, `ext-${login}`);
      book.members = [person(`ext-${login}`)];
      expect(await sync(orgId)).toMatchObject({ added: 1 });
      expect(await memberOf(orgId, `ext-${login}`)).toMatchObject({
        account_id: leaver.id,
        source: DIR_SOURCE,
      });
      await addManual(otherOrgId, leaver.id);
      const req1 = await session(k, login);
      await session(k, login);
      const pat = (await apiTokensFor(db).createPersonal(leaver.id, { name: "cli" })).token;
      const connectorId = await insertConnector(orgId, `docs-${login}`);
      const otherAppId = await insertConnector(otherOrgId, `docs-${login}`);
      const creds = k.app.get(Credentials);
      await withOrgScope(orgId, async () => {
        await creds.setStatic(orgId, connectorId, AUTH, personal(leaver.id), { token: "mine" });
        await creds.setStatic(orgId, connectorId, AUTH, personal(owner.id), { token: "owners" });
      });
      await withOrgScope(otherOrgId, () =>
        creds.setStatic(otherOrgId, otherAppId, AUTH, personal(leaver.id), { token: "other" }),
      );
      const agentId = await insertAgent(orgId, leaver.id);
      const otherAgentId = await insertAgent(otherOrgId, leaver.id);
      return { orgId, otherOrgId, book, leaver, req1, pat, agentId, otherAgentId, login };
    }

    const secretOwners = async (orgId: string) =>
      (
        await db
          .selectFrom("secrets")
          .select("key")
          .where("org_id", "=", orgId)
          .where("key", "like", "credentials:%")
          .execute()
      )
        .map((r) => r.key)
        .sort();

    it("只撤销同步加入的成员关系；同一事务内吊销会话与令牌、删本组织个人凭据、agent 转给所有者并标记", async () => {
      const f = await leaverFixture("leaver1");
      f.book.members = [];
      expect(await sync(f.orgId)).toMatchObject({ removed: 1, partial: false });

      expect(await memberOf(f.orgId, `ext-${f.login}`)).toBeUndefined();
      // 另一组织的手动成员关系不动
      expect(
        (await membersOf(f.otherOrgId)).find((m) => m.account_id === f.leaver.id),
      ).toBeDefined();
      const live = await db
        .selectFrom("sessions")
        .select("id")
        .where("account_id", "=", f.leaver.id)
        .where("revoked_at", "is", null)
        .execute();
      expect(live).toEqual([]);
      expect((await f.req1({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
      const tokens = await db
        .selectFrom("api_tokens")
        .select("revoked_at")
        .where("account_id", "=", f.leaver.id)
        .execute();
      expect(tokens).toHaveLength(1);
      expect(tokens[0]?.revoked_at).not.toBeNull();
      const pat = await k.http.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { authorization: `Bearer ${f.pat}` },
      });
      expect(pat.statusCode).toBe(401);
      expect((await audits(f.orgId, "org.member.offboarded")).at(-1)?.detail).toMatchObject({
        tokensRevoked: 1,
      });
      // 本组织：只剩 owner 的个人凭据；另一组织：leaver 的凭据仍在
      const mine = await secretOwners(f.orgId);
      expect(mine.some((key) => key.includes(f.leaver.id))).toBe(false);
      expect(mine.some((key) => key.includes(owner.id))).toBe(true);
      expect((await secretOwners(f.otherOrgId)).some((key) => key.includes(f.leaver.id))).toBe(
        true,
      );
      const agent = await db
        .selectFrom("agents")
        .select(["owner_account_id", "needs_reassignment"])
        .where("id", "=", f.agentId)
        .executeTakeFirstOrThrow();
      expect(agent).toEqual({ owner_account_id: owner.id, needs_reassignment: true });
      const otherAgent = await db
        .selectFrom("agents")
        .select(["owner_account_id", "needs_reassignment"])
        .where("id", "=", f.otherAgentId)
        .executeTakeFirstOrThrow();
      expect(otherAgent).toEqual({ owner_account_id: f.leaver.id, needs_reassignment: false });
    });

    it("a write to the leaver's conversation that re-checks the org foreign key while the sync offboards: no deadlock (40P01)", async () => {
      const f = await leaverFixture("leaver-deadlock");
      const conv = randomUUID();
      await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
        VALUES (${conv}, ${f.orgId}, ${f.agentId}, ${f.leaver.id})`.execute(raw);
      f.book.members = [];
      // An event-log transaction on the conversation: its first update locks the row; a second
      // update of the row version it wrote itself re-checks the org foreign key (KEY SHARE on the
      // org row). Offboarding holds the org row lock and waits for the conversation row.
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      let locked!: () => void;
      const rowLocked = new Promise<void>((r) => {
        locked = r;
      });
      const bump = sql`UPDATE capybara.conversations SET last_seq = last_seq + 1 WHERE id = ${conv}`;
      const writer = raw.transaction().execute(async (t) => {
        await bump.execute(t);
        locked();
        await released;
        await bump.execute(t);
      });
      await rowLocked;
      const synced = sync(f.orgId);
      await waitFor(
        async () => {
          const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock'
              AND query LIKE '%FOR NO KEY UPDATE OF c%'`.execute(raw);
          return (r.rows[0]?.n ?? 0) > 0;
        },
        10_000,
        "offboarding waits for the conversation row",
      );
      release();
      await expect(writer).resolves.toBeUndefined();
      expect(await synced).toMatchObject({ status: "synced", removed: 1, failed: 0 });
      expect(await memberOf(f.orgId, `ext-${f.login}`)).toBeUndefined();
    });

    it("离职处理在一个事务内：事务中途失败则全部不生效，计入 failed", async () => {
      const f = await leaverFixture("leaver2");
      const ds = directorySyncFor(k, {
        redis,
        offboarding: {
          offboard: async (...args: Parameters<Offboarding["offboard"]>) => {
            await k.app.get(Offboarding).offboard(...args);
            throw new Error("boom after offboard");
          },
          afterOffboard: (r: OffboardResult) => k.app.get(Offboarding).afterOffboard(r),
        },
      });
      f.book.members = [];
      expect(await sync(f.orgId, "dir-mini", undefined, ds)).toMatchObject({
        removed: 0,
        failed: 1,
        partial: false,
      });
      expect(await memberOf(f.orgId, `ext-${f.login}`)).toMatchObject({ source: DIR_SOURCE });
      const live = await db
        .selectFrom("sessions")
        .select("id")
        .where("account_id", "=", f.leaver.id)
        .where("revoked_at", "is", null)
        .execute();
      expect(live).toHaveLength(2);
      expect((await secretOwners(f.orgId)).some((key) => key.includes(f.leaver.id))).toBe(true);
      const agent = await db
        .selectFrom("agents")
        .select(["owner_account_id", "needs_reassignment"])
        .where("id", "=", f.agentId)
        .executeTakeFirstOrThrow();
      expect(agent).toEqual({ owner_account_id: f.leaver.id, needs_reassignment: false });
    });
  });

  it("插件已停用 / 不提供通讯录：同步任务什么都不做（陈旧任务无操作）", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("s-1")];
    const off = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini`,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(await sync(orgId)).toEqual({ status: "skipped", reason: "not_enabled" });
    expect(await sync(orgId, "model-fake")).toEqual({
      status: "skipped",
      reason: "plugin_unavailable",
    });
    expect(book.requests).toEqual([]);
    expect(await audits(orgId, "org.directory.synced")).toEqual([]);
  });

  it("同一 (组织, 插件) 已有同步在跑（锁被占）：本次结束并记下脏标记；持有者跑完后补一轮", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("l-1")];
    // another replica holds the sync lock
    const lease = await k.app
      .get(LockService)
      .acquire(directorySyncLockKey(orgId, "dir-mini"), { ttlMs: DIRECTORY_SYNC_LOCK_TTL_MS });
    expect(lease).not.toBeNull();
    expect(await sync(orgId)).toEqual({ status: "skipped", reason: "locked" });
    expect(book.requests).toEqual([]);
    const dirty = directorySyncDirtyKey(orgId, "dir-mini");
    expect(await redis.get(dirty)).toBe("1");
    const ttl = await redis.ttl(dirty);
    expect(ttl).toBeGreaterThan(3500);
    expect(ttl).toBeLessThanOrEqual(3600);
    await lease?.release();
    // 这一轮跑完时取走脏标记，投递一次 changed 同步（worker 执行）
    expect(await sync(orgId)).toMatchObject({ status: "synced", added: 1 });
    expect(await redis.get(dirty)).toBeNull();
    await waitFor(async () => book.starts() === 2, 15_000, "rerun after dirty flag");
    const synced = await waitFor(
      async () => {
        const rows = await audits(orgId, "org.directory.synced");
        return rows.length === 2 ? rows : undefined;
      },
      15_000,
      "rerun audit",
    );
    expect(synced[1]?.detail).toMatchObject({ trigger: "changed", added: 0 });
  });

  it("the holder finishes between a failed lock attempt and the dirty flag write: this sync runs itself, no flag is left behind", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("h-1")];
    const dirty = directorySyncDirtyKey(orgId, "dir-mini");
    // another replica holds the sync lock
    const lease = await k.app
      .get(LockService)
      .acquire(directorySyncLockKey(orgId, "dir-mini"), { ttlMs: DIRECTORY_SYNC_LOCK_TTL_MS });
    expect(lease).not.toBeNull();
    // The holder releases its lock and takes the flag (finding none) right before this sync writes
    // it: without a second lock attempt the flag would be left for an hour with nobody to rerun,
    // and the next sync would skip its removals (changed_during_sync).
    const racing = new Proxy(redis, {
      get(target, prop) {
        if (prop === "set") {
          return async (...args: Parameters<Redis["set"]>) => {
            if (args[0] === dirty && lease && !lease.lost.aborted) {
              await lease.release();
              expect(await target.getdel(dirty)).toBeNull();
            }
            return (target.set as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const ds = directorySyncFor(k, { redis: racing });
    expect(await sync(orgId, "dir-mini", { trigger: "changed" }, ds)).toMatchObject({
      status: "synced",
      added: 1,
      partial: false,
    });
    expect(book.starts()).toBe(1);
    expect(await redis.get(dirty)).toBeNull();
    // the next sync removes as usual
    book.members = [];
    expect(await sync(orgId)).toMatchObject({ status: "synced", removed: 1, partial: false });
  });

  describe("Ruling A17：大批移除保护（非手动触发）", () => {
    const blocked = (orgId: string) => audits(orgId, "org.directory.removal_blocked");

    it("计划移除数超过 max(5, 20%)：本轮当作不完整，不移除任何人并审计；手动触发不受限", async () => {
      const { orgId, book } = await setupOrg();
      const all = Array.from({ length: 10 }, (_, i) => person(`g-${i}`));
      book.members = all;
      expect(await sync(orgId)).toMatchObject({ added: 10 });
      book.members = all.slice(0, 4); // 计划移除 6 > max(5, 2)
      const r = await sync(orgId, "dir-mini", { trigger: "schedule" });
      expect(r).toMatchObject({ removed: 0, partial: true, removalBlocked: true });
      expect((await membersOf(orgId)).filter((m) => m.source === DIR_SOURCE)).toHaveLength(10);
      const b = await blocked(orgId);
      expect(b).toHaveLength(1);
      expect(b[0]?.target).toBe("dir-mini");
      expect(b[0]?.detail).toMatchObject({
        plugin: "dir-mini",
        trigger: "schedule",
        planned: 6,
        existing: 10,
        active: 4,
        threshold: 5,
      });
      expect((await audits(orgId, "org.directory.synced")).at(-1)?.detail).toMatchObject({
        partial: true,
        removed: 0,
      });
      // changed 同样受限
      expect(await sync(orgId, "dir-mini", { trigger: "changed" })).toMatchObject({
        removed: 0,
        removalBlocked: true,
      });
      // 手动触发：照常移除
      expect(await sync(orgId, "dir-mini", { trigger: "manual" })).toMatchObject({
        removed: 6,
        partial: false,
        removalBlocked: false,
      });
    });

    it("恰好等于阈值：照常移除", async () => {
      const { orgId, book } = await setupOrg();
      const all = Array.from({ length: 10 }, (_, i) => person(`e-${i}`));
      book.members = all;
      expect(await sync(orgId)).toMatchObject({ added: 10 });
      book.members = all.slice(0, 5); // 计划移除 5 = max(5, 2)
      expect(await sync(orgId, "dir-mini", { trigger: "schedule" })).toMatchObject({
        removed: 5,
        partial: false,
        removalBlocked: false,
      });
      expect(await blocked(orgId)).toEqual([]);
    });

    it("列表里一个在职的人都没有、而已有通讯录成员：不移除", async () => {
      const { orgId, book } = await setupOrg();
      book.members = [person("z-1"), person("z-2")];
      expect(await sync(orgId)).toMatchObject({ added: 2 });
      book.members = [person("z-1", { active: false })];
      expect(await sync(orgId, "dir-mini", { trigger: "schedule" })).toMatchObject({
        removed: 0,
        partial: true,
        removalBlocked: true,
      });
      book.members = [];
      expect(await sync(orgId, "dir-mini", { trigger: "changed" })).toMatchObject({
        removed: 0,
        partial: true,
        removalBlocked: true,
      });
      const b = await blocked(orgId);
      expect(b).toHaveLength(2);
      expect(b[1]?.detail).toMatchObject({ planned: 2, existing: 2, active: 0 });
      expect((await membersOf(orgId)).filter((m) => m.source === DIR_SOURCE)).toHaveLength(2);
    });
  });

  it("任务 id：小时桶 / 分钟桶不含 ':'", () => {
    const at = new Date("2026-10-20T14:05:09Z");
    expect(hourBucket(at)).toBe("2026102014");
    expect(minuteBucket(at)).toBe("202610201405");
    expect(directorySyncJobId("o1", "dir-mini", "schedule", at)).toBe(
      "directory-sync-o1-dir-mini-2026102014",
    );
    expect(directorySyncJobId("o1", "dir-mini", "changed", at)).toBe(
      "directory-sync-o1-dir-mini-changed-202610201405",
    );
    const manual = directorySyncJobId("o1", "dir-mini", "manual", at);
    expect(manual).toMatch(/^directory-sync-o1-dir-mini-manual-[0-9a-f-]{36}$/);
    expect(directorySyncJobId("o1", "dir-mini", "manual", at)).not.toBe(manual);
    for (const id of [manual, hourBucket(at), minuteBucket(at)]) expect(id).not.toContain(":");
  });

  describe("手动触发 POST /orgs/:orgId/plugins/:plugin/directory/sync", () => {
    const path = (orgId: string, plugin = "dir-mini") =>
      `/api/v1/orgs/${orgId}/extensions/${plugin}/directory/sync`;
    const code = (res: { json(): unknown }) =>
      (res.json() as { error?: { code?: string } }).error?.code;

    it("鉴权：未登录 401、非成员 404、member 403、服务令牌 403；插件不提供 404、未启用 409", async () => {
      const { orgId, book } = await setupOrg();
      book.members = [person("h-1")];
      expect((await k.http.inject({ method: "POST", url: path(orgId) })).statusCode).toBe(401);

      const outsider = await accounts.createLocal({
        login: "outsider-h",
        password: PW,
        displayName: "O",
      });
      const plain = await accounts.createLocal({
        login: "plain-h",
        password: PW,
        displayName: "P",
      });
      await addManual(orgId, plain.id, "member");
      void outsider;
      const outReq = await session(k, "outsider-h");
      const r404 = await outReq({ method: "POST", url: path(orgId) });
      expect([r404.statusCode, code(r404)]).toEqual([404, "org.not_found"]);
      const plainReq = await session(k, "plain-h");
      const r403 = await plainReq({ method: "POST", url: path(orgId) });
      expect([r403.statusCode, code(r403)]).toEqual([403, "forbidden"]);
      const svc = await apiTokensFor(db).createService(orgId, {
        name: "svc",
        role: "admin",
        createdBy: owner.id,
      });
      const rsvc = await k.http.inject({
        method: "POST",
        url: path(orgId),
        headers: { authorization: `Bearer ${svc.token}` },
      });
      expect(rsvc.statusCode).toBe(403);

      const rnf = await ownerReq({ method: "POST", url: path(orgId, "model-fake") });
      expect([rnf.statusCode, code(rnf)]).toEqual([404, "extension.not_found"]);
      const other = await createOrgWithProviders(k, ownerReq, "No dir");
      const rne = await ownerReq({ method: "POST", url: path(other) });
      expect([rne.statusCode, code(rne)]).toEqual([409, "extension.not_enabled"]);
      expect(book.requests).toEqual([]);
    });

    it("admin 触发 → 202 带 job id，任务在 worker 上执行同步并以发起人写审计", async () => {
      const { orgId, book } = await setupOrg();
      book.members = [person("h-2")];
      const admin = await accounts.createLocal({
        login: "admin-h",
        password: PW,
        displayName: "A",
      });
      await addManual(orgId, admin.id, "admin");
      const adminReq = await session(k, "admin-h");
      const res = await adminReq({ method: "POST", url: path(orgId) });
      expect(res.statusCode, res.body).toBe(202);
      const { jobId } = res.json() as { jobId: string };
      expect(jobId).toMatch(new RegExp(`^directory-sync-${orgId}-dir-mini-manual-`));
      const synced = await waitFor(
        async () => (await audits(orgId, "org.directory.synced"))[0],
        15_000,
        "directory sync audit",
      );
      expect(synced.actor_account_id).toBe(admin.id);
      expect(synced.detail).toMatchObject({ trigger: "manual", added: 1, partial: false });
      expect(await memberOf(orgId, "h-2")).toMatchObject({ source: DIR_SOURCE });
    });
  });

  it("每小时扫描：只给「提供 directory@1、在该组织启用、组织级配置完整」的 (组织, 插件) 投递，多次扫描按小时桶去重", async () => {
    const ok = await setupOrg();
    let release = () => {};
    // 任务执行时挂在第一页，直到断言完第二次扫描
    ok.book.hold = new Promise<void>((r) => {
      release = r;
    });
    ok.book.members = [person("sc-1")];
    const disabled = await setupOrg();
    await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${disabled.orgId}/extensions/dir-mini`,
      payload: { enabled: false },
    });
    // enabled without a copy: the platform leaves the required directoryUrl empty (needs_config)
    const invalid = await createOrgWithProviders(k, ownerReq, "Invalid cfg");
    await sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
      VALUES ('extension', 'dir-mini', ${invalid}, true)`.execute(raw);
    const unconfigured = await createOrgWithProviders(k, ownerReq, "Unconfigured");
    const deleted = await setupOrg();
    await sql`UPDATE capybara.orgs SET deleted_at = now() WHERE id = ${deleted.orgId}`.execute(raw);
    // 启用了不提供 directory@1 的插件
    await sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
      VALUES ('extension', 'model-fake', ${unconfigured}, true)
      ON CONFLICT (kind, component_id, org_id) DO UPDATE SET enabled = true`.execute(raw);

    // Pin the scan clock so crossing a UTC hour boundary mid-test cannot split the bucket.
    const scanAt = new Date("2026-12-20T06:59:59.999Z");
    const first = await k.app.get(DirectorySync).scan(scanAt);
    const mine = (orgId: string) => first.filter((t) => t.orgId === orgId);
    expect(mine(ok.orgId)).toEqual([
      {
        orgId: ok.orgId,
        plugin: "dir-mini",
        jobId: `directory-sync-${ok.orgId}-dir-mini-${hourBucket(scanAt)}`,
      },
    ]);
    for (const o of [disabled.orgId, invalid, unconfigured, deleted.orgId]) {
      expect(mine(o), o).toEqual([]);
    }
    // Second scan from another replica in the same hour: same job id, single job in the queue.
    const second = await k.app.get(DirectorySync).scan(scanAt);
    const jobId = mine(ok.orgId)[0]?.jobId as string;
    expect(second.find((t) => t.orgId === ok.orgId)?.jobId).toBe(jobId);
    await waitFor(async () => ok.book.starts() === 1, 10_000, "scheduled sync started");
    expect(await queue.getJob(jobId)).toBeDefined();
    release();
    const synced = await waitFor(
      async () => (await audits(ok.orgId, "org.directory.synced"))[0],
      15_000,
      "scheduled sync audit",
    );
    expect(synced.detail).toMatchObject({ trigger: "schedule", added: 1 });
    // Third scan in the same hour does not start another round (completed job id is kept and deduped).
    await k.app.get(DirectorySync).scan(scanAt);
    await new Promise((r) => setTimeout(r, 500));
    expect(ok.book.starts()).toBe(1);
    expect(await audits(ok.orgId, "org.directory.synced")).toHaveLength(1);
  });
});

describe("修复波 W1", () => {
  it("通讯录建的身份行记 linked_via = directory", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("lv-1")];
    expect(await sync(orgId)).toMatchObject({ added: 1 });
    const row = await db
      .selectFrom("identities")
      .select("linked_via")
      .where("source", "=", SOURCE)
      .where("external_id", "=", "lv-1")
      .executeTakeFirstOrThrow();
    expect(row.linked_via).toBe("directory");
  });

  it("Ruling A20：管理员手动移出通讯录成员后，下一轮同步不再加回；手动重新加入（接受邀请）清除排除", async () => {
    const { orgId, book } = await setupOrg();
    const ex = await accounts.createLocal({ login: "ex-1", password: PW, displayName: "Ex" });
    await linkIdentity(ex.id, "u-ex");
    book.members = [person("u-ex"), person("u-stay")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    expect(await memberOf(orgId, "u-ex")).toMatchObject({ source: DIR_SOURCE });

    const del = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/members/${ex.id}` });
    expect(del.statusCode).toBe(204);
    const excl = await db
      .selectFrom("directory_exclusions")
      .select(["account_id", "plugin", "created_by"])
      .where("org_id", "=", orgId)
      .execute();
    expect(excl).toEqual([{ account_id: ex.id, plugin: "dir-mini", created_by: owner.id }]);

    // 仍在通讯录里在职：同步跳过被排除的人（不算失败，不影响移除阶段）
    expect(await sync(orgId)).toMatchObject({ added: 0, removed: 0, failed: 0, partial: false });
    expect(await memberOf(orgId, "u-ex")).toBeUndefined();
    expect(await memberOf(orgId, "u-stay")).toBeDefined();

    // 管理员重新邀请，本人接受：手动成员（source 为空），排除被清除
    const inv = await ownerReq({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/invitations`,
      payload: { role: "member" },
    });
    expect(inv.statusCode, inv.body).toBe(201);
    const exReq = await session(k, "ex-1");
    const acc = await exReq({
      method: "POST",
      url: `/api/v1/invitations/${(inv.json() as { token: string }).token}/accept`,
      payload: {},
    });
    expect(acc.statusCode, acc.body).toBe(200);
    expect(
      await db
        .selectFrom("directory_exclusions")
        .select("account_id")
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([]);
    expect(await memberOf(orgId, "u-ex")).toMatchObject({ source: null });
    expect(await sync(orgId)).toMatchObject({ added: 0, removed: 0 });
    expect(await memberOf(orgId, "u-ex")).toMatchObject({ source: null });
  });

  it("Ruling A24：手动重新加入后再被移出 → 仍写排除（按该组织启用的通讯录插件），同步不再加回", async () => {
    const { orgId, book } = await setupOrg();
    const re = await accounts.createLocal({ login: "re-1", password: PW, displayName: "Re" });
    await linkIdentity(re.id, "u-re");
    book.members = [person("u-re")];
    // 先是手动成员（source 为空），从未由通讯录加入
    await addManual(orgId, re.id);
    expect(await sync(orgId)).toMatchObject({ added: 0 });
    expect(await memberOf(orgId, "u-re")).toMatchObject({ source: null });

    const excl = async () =>
      db
        .selectFrom("directory_exclusions")
        .select(["account_id", "plugin", "created_by"])
        .where("org_id", "=", orgId)
        .execute();
    const del = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/members/${re.id}` });
    expect(del.statusCode).toBe(204);
    expect(await excl()).toEqual([{ account_id: re.id, plugin: "dir-mini", created_by: owner.id }]);
    // 仍在通讯录里在职：不被同步加回
    expect(await sync(orgId)).toMatchObject({ added: 0, failed: 0, partial: false });
    expect(await memberOf(orgId, "u-re")).toBeUndefined();

    // 本人离开同样写排除：手动重新加入（清除排除）后离开
    await sync(orgId, "dir-mini");
    const inv = await ownerReq({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/invitations`,
      payload: { role: "member" },
    });
    const reReq = await session(k, "re-1");
    const acc = await reReq({
      method: "POST",
      url: `/api/v1/invitations/${(inv.json() as { token: string }).token}/accept`,
      payload: {},
    });
    expect(acc.statusCode, acc.body).toBe(200);
    expect(await excl()).toEqual([]);
    const left = await reReq({ method: "POST", url: `/api/v1/orgs/${orgId}/leave` });
    expect(left.statusCode).toBe(204);
    expect(await excl()).toEqual([{ account_id: re.id, plugin: "dir-mini", created_by: re.id }]);
    expect(await sync(orgId)).toMatchObject({ added: 0 });
    expect(await memberOf(orgId, "u-re")).toBeUndefined();
  });

  it("移除阶段前复核可同步性：插件中途停用 → 本轮不完整、不移除任何人", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("rc-1"), person("rc-2")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    book.members = [person("rc-1")];
    let calls = 0;
    const ds = directorySyncFor(k, {
      redis,
      orgExtensionConfigs: {
        // 第一次（开始时）照常；之后（移除阶段前的复核）返回已停用
        get: async (o: string, p: string) => {
          calls++;
          const cfg = await k.app.get(OrgExtensionConfigs).get(o, p);
          return calls === 1 || cfg === undefined ? cfg : { ...cfg, enabled: false };
        },
      },
    });
    const r = await sync(orgId, "dir-mini", { trigger: "manual" }, ds);
    expect(r).toMatchObject({ status: "synced", removed: 0, partial: true });
    expect(calls).toBe(2);
    expect(await memberOf(orgId, "rc-2")).toMatchObject({ source: DIR_SOURCE });
    expect((await audits(orgId, "org.directory.synced")).at(-1)?.detail).toMatchObject({
      removed: 0,
      partial: true,
    });
  });

  it("Ruling A32：同步途中来了 directory_changed（脏标记）→ 本轮不移除、审计不完整原因；补跑那一轮移除", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("dc-1"), person("dc-2")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    book.members = [person("dc-1")];
    const dirty = directorySyncDirtyKey(orgId, "dir-mini");
    let calls = 0;
    let midSync: unknown;
    const ds = directorySyncFor(k, {
      redis,
      orgExtensionConfigs: {
        // 第二次（移除阶段前的复核）时：通讯录变更事件到达，另一个同步任务因锁被占而记下脏标记
        get: async (o: string, p: string) => {
          calls++;
          if (calls === 2) {
            midSync = await sync(o, p, { trigger: "changed" });
          }
          return k.app.get(OrgExtensionConfigs).get(o, p);
        },
      },
      // 补跑任务投到真实的维护队列，由内核的 worker 执行（不在这里注册处理函数）
      queue: { add: (name, data, o) => queue.add(name, data, o) },
    });
    const r = await sync(orgId, "dir-mini", { trigger: "changed" }, ds);
    expect(midSync).toEqual({ status: "skipped", reason: "locked" });
    expect(r).toMatchObject({ status: "synced", removed: 0, partial: true });
    expect(await memberOf(orgId, "dc-2")).toMatchObject({ source: DIR_SOURCE });
    expect((await audits(orgId, "org.directory.synced")).at(-1)?.detail).toMatchObject({
      removed: 0,
      partial: true,
      partialReason: "changed_during_sync",
    });
    // 本轮结束时取走脏标记、投递补跑；补跑（worker）的那一轮移除 dc-2
    expect(await redis.get(dirty)).toBeNull();
    // Wait for the rerun's audit, not for dc-2's membership: each removal commits on its own and
    // the round's audit is written after all of them, so under load the membership is gone while
    // the latest audit is still this round's (the flake seen in the full parallel run)
    // the rerun's audit is the one right after this round's (it may already be written)
    const last = await waitFor(
      async () => {
        const all = await audits(orgId, "org.directory.synced");
        const i = all.findIndex(
          (a) => (a.detail as { partialReason?: string }).partialReason === "changed_during_sync",
        );
        return i === -1 ? undefined : all[i + 1]?.detail;
      },
      15_000,
      "the rerun's audit",
    );
    expect(last).toMatchObject({ trigger: "changed", removed: 1, partial: false });
    expect(await memberOf(orgId, "dc-2")).toBeUndefined();
    expect(await memberOf(orgId, "dc-1")).toMatchObject({ source: DIR_SOURCE });
  });

  it("re-check before removals: reading the extension's state fails midway → nobody removed", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("ci-1"), person("ci-2")];
    expect(await sync(orgId)).toMatchObject({ added: 2 });
    book.members = [person("ci-1")];
    let calls = 0;
    const ds = directorySyncFor(k, {
      redis,
      orgExtensionConfigs: {
        get: async (o: string, p: string) => {
          calls++;
          if (calls > 1) throw new Error("cannot read the extension's state");
          return k.app.get(OrgExtensionConfigs).get(o, p);
        },
      },
    });
    expect(await sync(orgId, "dir-mini", { trigger: "manual" }, ds)).toMatchObject({
      removed: 0,
      partial: true,
    });
    expect(await memberOf(orgId, "ci-2")).toBeDefined();
  });
});

describe("Ruling A28：directory.configured", () => {
  const enableOpt = async (orgId: string, directoryUrl?: string) => {
    const res = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-opt`,
      payload: { enabled: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    if (directoryUrl !== undefined) await setDirectoryUrl(orgId, "dir-opt", directoryUrl);
  };

  it("未配置的通讯录：扫描不投递、同步静默跳过、changed 不投递任务、无审计", async () => {
    const orgId = await createOrgWithProviders(k, ownerReq, "Opt unconfigured");
    await enableOpt(orgId);
    const targets = await k.app.get(DirectorySync).scan();
    expect(targets.filter((t) => t.orgId === orgId)).toEqual([]);
    expect(await sync(orgId, "dir-opt")).toEqual({
      status: "skipped",
      reason: "not_configured",
    });
    expect(
      await withOrgScope(orgId, () => k.app.get(DirectorySync).enqueue(orgId, "dir-opt")),
    ).toBeUndefined();
    expect(
      await queue.getJob(directorySyncJobId(orgId, "dir-opt", "changed", new Date())),
    ).toBeUndefined();
    expect(await audits(orgId, "org.directory.synced")).toEqual([]);
    expect(await audits(orgId, "org.directory.removal_blocked")).toEqual([]);
  });

  it("未配置时手动同步 409 directory.not_configured；配置后照常扫描与同步", async () => {
    const orgId = await createOrgWithProviders(k, ownerReq, "Opt manual");
    await enableOpt(orgId);
    const res = await ownerReq({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/extensions/dir-opt/directory/sync`,
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe("directory.not_configured");
    const book = fd.book(`opt-${orgId}`);
    book.members = [person("opt-1")];
    await enableOpt(orgId, book.url);
    const targets = await k.app.get(DirectorySync).scan();
    expect(targets.filter((t) => t.orgId === orgId).map((t) => t.plugin)).toEqual(["dir-opt"]);
    // 扫描投递的任务在 worker 上同步
    const synced = await waitFor(
      async () => (await audits(orgId, "org.directory.synced"))[0],
      15_000,
      "scheduled sync of the configured directory",
    );
    expect(synced.detail).toMatchObject({ trigger: "schedule", added: 1, partial: false });
  });
});

describe("effective config per org", () => {
  it("each org's sync lists its own copy's directory, never another org's", async () => {
    const a = await setupOrg();
    const b = await setupOrg();
    a.book.members = [person("ta-1")];
    b.book.members = [person("tb-1"), person("tb-2")];
    expect(await sync(a.orgId)).toMatchObject({ status: "synced", added: 1 });
    expect(a.book.starts()).toBe(1);
    expect(b.book.starts()).toBe(0);
    expect(await sync(b.orgId)).toMatchObject({ status: "synced", added: 2 });
    expect(a.book.starts()).toBe(1);
    expect(b.book.starts()).toBe(1);
    expect(await memberOf(a.orgId, "tb-1")).toBeUndefined();
    expect(await memberOf(b.orgId, "ta-1")).toBeUndefined();
    // the listMembers calls themselves: each gets its org's effective config
    const seen: { scope: ReturnType<typeof currentScope>; config: unknown; argOrgId: unknown }[] =
      [];
    const entry = k.app
      .get(ExtensionRegistry)
      .list("directory")
      .find((e) => e.plugin === "dir-mini");
    const impl = entry?.impl as {
      listMembers: (args: { config: unknown; orgId?: string }) => Promise<unknown>;
    };
    const original = impl.listMembers;
    for (const o of [a, b]) {
      impl.listMembers = async (args) => {
        seen.push({ scope: currentScope(), config: args.config, argOrgId: args.orgId });
        expect(args).not.toHaveProperty("orgConfig");
        return original.call(impl, args);
      };
      try {
        await asPlatform("simulate the maintenance queue dispatch", () =>
          k.app.get(DirectorySync).runSyncJob({
            orgId: o.orgId,
            plugin: "dir-mini",
            trigger: "schedule",
          }),
        );
      } finally {
        impl.listMembers = original;
      }
    }
    // each call also names its org (`orgId`), for configUrlFetch / ctx.net
    expect(seen).toEqual([
      {
        scope: { kind: "org", orgId: a.orgId },
        config: { directoryUrl: a.book.url },
        argOrgId: a.orgId,
      },
      {
        scope: { kind: "org", orgId: b.orgId },
        config: { directoryUrl: b.book.url },
        argOrgId: b.orgId,
      },
    ]);
  });

  it("an org without its copy needs config: skipped silently, manual sync 400 extension.needs_config", async () => {
    const orgId = await createOrgWithProviders(k, ownerReq, "Dir no copy");
    const on = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect(await sync(orgId)).toEqual({ status: "skipped", reason: "needs_config" });
    const res = await ownerReq({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/directory/sync`,
    });
    expect((res.json() as { error: { code: string } }).error.code).toBe("extension.needs_config");
  });

  it("an org's own directory URL goes out under that org's network allowances, never another org's", async () => {
    const port = new URL(fd.url).port;
    const allowed = await setupOrg();
    const other = await setupOrg();
    allowed.book.members = [person("net-a")];
    other.book.members = [person("net-b")];
    // both copies point at an internal name; only the first org may reach it
    const internal = (url: string) => url.replace(`127.0.0.1:${port}`, `${INTERNAL}:${port}`);
    await setDirectoryUrl(allowed.orgId, "dir-mini", internal(allowed.book.url));
    await setDirectoryUrl(other.orgId, "dir-mini", internal(other.book.url));
    await withOrgScope(allowed.orgId, () =>
      k.app
        .get(OrgNetworkAllowances)
        .add(allowed.orgId, `http://${INTERNAL}:${port}`, { accountId: owner.id }),
    );

    expect(await sync(allowed.orgId)).toMatchObject({ status: "synced", added: 1, partial: false });
    expect(allowed.book.starts()).toBe(1);
    expect(await memberOf(allowed.orgId, "net-a")).toBeDefined();

    // the other org's request is refused before it connects: nothing listed, nobody added
    expect(await sync(other.orgId)).toMatchObject({ status: "synced", added: 0, partial: true });
    expect(other.book.starts()).toBe(0);
    expect(await memberOf(other.orgId, "net-b")).toBeUndefined();
  });
});

describe("the extension's state cannot be read (a transient failure)", () => {
  const syncUrl = (orgId: string) => `/api/v1/orgs/${orgId}/extensions/dir-mini/directory/sync`;

  it("a sync skips with state_unreadable; a manual sync answers 503 directory.unavailable", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("su-1")];
    const failing = directorySyncFor(k, {
      redis,
      orgExtensionConfigs: {
        get: async () => {
          throw new Error("connection terminated unexpectedly");
        },
      },
    });
    expect(await sync(orgId, "dir-mini", undefined, failing)).toEqual({
      status: "skipped",
      reason: "state_unreadable",
    });
    const err = await withOrgScope(orgId, () => failing.request(orgId, "dir-mini", owner.id)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect([(err as ApiError).status, (err as ApiError).code]).toEqual([
      503,
      "directory.unavailable",
    ]);
    expect(await memberOf(orgId, "su-1")).toBeUndefined();
  });

  it("reading the effective config fails: the HTTP manual sync answers 503, not a 4xx", async () => {
    const { orgId } = await setupOrg();
    const effective = k.app.get(EffectiveConfigs);
    const original = effective.get.bind(effective);
    effective.get = async (o, p) => {
      if (o === orgId) throw new Error("connection terminated unexpectedly");
      return original(o, p);
    };
    try {
      const res = await ownerReq({ method: "POST", url: syncUrl(orgId) });
      expect(res.statusCode, res.body).toBe(503);
      expect((res.json() as { error: { code: string } }).error.code).toBe("directory.unavailable");
    } finally {
      effective.get = original;
    }
    // once the state reads again, the same request is accepted
    const ok = await ownerReq({ method: "POST", url: syncUrl(orgId) });
    expect(ok.statusCode, ok.body).toBe(202);
  });
});

describe("directory sync state (multi-capability extension pages spec §3)", () => {
  const states = () => k.app.get(DirectorySyncStates);
  const stateOf = (orgId: string, plugin = "dir-mini", now?: Date) =>
    withOrgScope(orgId, () => states().get(orgId, plugin, now));

  it("records a synced outcome with its counts", async () => {
    const { orgId, book } = await setupOrg();
    expect(await stateOf(orgId)).toBeNull();
    book.members = [person("st-1"), person("st-2"), person("st-3", { active: false })];
    expect(await sync(orgId, "dir-mini", { trigger: "schedule" })).toMatchObject({ added: 2 });
    const s = await stateOf(orgId);
    expect(s).toMatchObject({
      orgId,
      plugin: "dir-mini",
      runningSince: null,
      running: false,
      lastTrigger: "schedule",
      lastOutcome: "synced",
      lastCounts: { added: 2, removed: 0, failed: 0, total: 3, skippedLastOwner: 0 },
      lastErrorCode: null,
      lastError: null,
      consecutiveFailures: 0,
      people: 2,
    });
    expect(s?.lastSuccessAt).not.toBeNull();
    expect(s?.lastStartedAt).not.toBeNull();
    expect(s?.lastFinishedAt).not.toBeNull();
  });

  it("records a listing failure with its code and a redacted message", async () => {
    const { orgId, book } = await setupOrg();
    const token = `xoxb-secret-${randomUUID()}`;
    const res = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/overrides`,
      payload: { values: { directoryUrl: book.url, botToken: token } },
    });
    expect(res.statusCode, res.body).toBe(200);
    book.members = [person("lf-1")];
    expect(await sync(orgId)).toMatchObject({ partial: false });
    const firstSuccess = (await stateOf(orgId))?.lastSuccessAt;
    book.failOnPage = 0;
    expect(await sync(orgId)).toMatchObject({ status: "synced", partial: true });
    const s = await stateOf(orgId);
    expect(s).toMatchObject({
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      consecutiveFailures: 1,
      lastSuccessAt: firstSuccess,
      running: false,
    });
    expect(s?.lastError).toContain("invalid_auth for ***");
    expect(s?.lastError).not.toContain(token);
    // the stored row never holds it either
    const row = await db
      .selectFrom("directory_sync_state")
      .select("last_error")
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    expect(row.last_error).not.toContain(token);
    expect(await sync(orgId)).toMatchObject({ partial: true });
    expect(await stateOf(orgId)).toMatchObject({ consecutiveFailures: 2 });
    // a success resets the run of failures
    book.failOnPage = null;
    expect(await sync(orgId)).toMatchObject({ partial: false });
    expect(await stateOf(orgId)).toMatchObject({
      lastOutcome: "synced",
      lastErrorCode: null,
      lastError: null,
      consecutiveFailures: 0,
    });
  });

  it("records partial with member_failures when a member cannot be added", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("pf-1"), person("", { tenantId: "t1" })];
    expect(await sync(orgId)).toMatchObject({ failed: 1, partial: true });
    expect(await stateOf(orgId)).toMatchObject({
      lastOutcome: "partial",
      lastErrorCode: "member_failures",
      lastError: null,
      consecutiveFailures: 0,
    });
  });

  it("records removal_blocked when the mass-removal guard stops a round", async () => {
    const { orgId, book } = await setupOrg();
    const all = Array.from({ length: 10 }, (_, i) => person(`rb-${i}`));
    book.members = all;
    expect(await sync(orgId)).toMatchObject({ added: 10 });
    book.members = all.slice(0, 4);
    expect(await sync(orgId, "dir-mini", { trigger: "schedule" })).toMatchObject({
      removalBlocked: true,
    });
    expect(await stateOf(orgId)).toMatchObject({
      lastOutcome: "removal_blocked",
      lastTrigger: "schedule",
      people: 10,
    });
  });

  it("silent skips write nothing", async () => {
    const orgId = await createOrgWithProviders(k, ownerReq, "State unconfigured");
    const res = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-opt`,
      payload: { enabled: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await sync(orgId, "dir-opt")).toEqual({ status: "skipped", reason: "not_configured" });
    expect(await stateOf(orgId, "dir-opt")).toBeNull();
    // needs_config (no copy yet) writes nothing either
    const other = await createOrgWithProviders(k, ownerReq, "State needs config");
    await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${other}/extensions/dir-mini`,
      payload: { enabled: true },
    });
    expect(await sync(other)).toEqual({ status: "skipped", reason: "needs_config" });
    expect(await stateOf(other)).toBeNull();
  });

  it("a stale running_since reads as not running; a held lock keeps a long run running", async () => {
    const { orgId } = await setupOrg();
    const now = new Date();
    const started = new Date(now.getTime() - DIRECTORY_SYNC_LOCK_TTL_MS - 1_000);
    await withOrgScope(orgId, () => states().markStarted(orgId, "dir-mini", "manual", started));
    const stale = await stateOf(orgId, "dir-mini", now);
    expect(stale).toMatchObject({ runningSince: started.toISOString(), running: false });
    // fresh: running without asking the lock
    await withOrgScope(orgId, () => states().markStarted(orgId, "dir-mini", "manual", now));
    expect(await stateOf(orgId, "dir-mini", now)).toMatchObject({ running: true });
    // past the TTL, but the run still holds (renews) its lock: still running
    await withOrgScope(orgId, () => states().markStarted(orgId, "dir-mini", "manual", started));
    const lease = await k.app
      .get(LockService)
      .acquire(directorySyncLockKey(orgId, "dir-mini"), { ttlMs: DIRECTORY_SYNC_LOCK_TTL_MS });
    try {
      expect(await stateOf(orgId, "dir-mini", now)).toMatchObject({ running: true });
    } finally {
      await lease?.release();
    }
    expect(await stateOf(orgId, "dir-mini", now)).toMatchObject({ running: false });
  });
});

describe("directory sync state: interrupted runs and secrets", () => {
  const states = () => k.app.get(DirectorySyncStates);
  const stateOf = (orgId: string) => withOrgScope(orgId, () => states().get(orgId, "dir-mini"));
  /** A lock service whose lease is already lost: the run stops before its first page. */
  const lostLock = {
    acquire: async () => ({ lost: AbortSignal.abort(), release: async () => {} }),
  } as never;

  it("masks the platform's secret in the error of an org with its own copy", async () => {
    const { orgId, book } = await setupOrg();
    book.failOnPage = 0;
    expect(await sync(orgId)).toMatchObject({ partial: true });
    const s = await stateOf(orgId);
    expect(s).toMatchObject({ lastOutcome: "failed", lastErrorCode: "list_failed" });
    expect(s?.lastError).toContain("invalid_auth for ***");
    expect(s?.lastError).not.toContain(PLATFORM_TOKEN);
  });

  it("a run that lost its lock records partial, not a listing failure", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("ll-1")];
    const directory = directorySyncFor(k, { lockService: lostLock });
    expect(await sync(orgId, "dir-mini", undefined, directory)).toMatchObject({
      added: 0,
      partial: true,
    });
    expect(await stateOf(orgId)).toMatchObject({
      lastOutcome: "partial",
      lastErrorCode: "lock_lost",
      lastError: null,
      consecutiveFailures: 0,
      running: false,
    });
  });

  it("a run that loses its lock before its removals removes nobody and records lock_lost", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("lr-1"), person("lr-2")];
    expect(await sync(orgId)).toMatchObject({ added: 2, partial: false });
    book.members = [person("lr-1")];
    const lost = new AbortController();
    const dirty = directorySyncDirtyKey(orgId, "dir-mini");
    // the listing is done when the run reads the dirty flag: the lock lapses right then
    const lapsing = new Proxy(redis, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string) => {
            if (key === dirty) lost.abort();
            return target.get(key);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const directory = directorySyncFor(k, {
      redis: lapsing,
      lockService: {
        acquire: async () => ({ lost: lost.signal, release: async () => {} }),
      } as never,
    });
    expect(await sync(orgId, "dir-mini", undefined, directory)).toMatchObject({
      removed: 0,
      partial: true,
    });
    expect(lost.signal.aborted).toBe(true);
    expect(await stateOf(orgId)).toMatchObject({
      lastOutcome: "partial",
      lastErrorCode: "lock_lost",
      people: 2,
    });
  });

  it("a run that lost its lock never overwrites a newer run's state", async () => {
    const { orgId } = await setupOrg();
    const real = states();
    let newer: Date | undefined;
    const directory = directorySyncFor(k, {
      lockService: lostLock,
      states: {
        get: real.get.bind(real),
        markStarted: async (o: string, p: string, t: DirectorySyncTrigger) => {
          const started = await real.markStarted(o, p, t, new Date(Date.now() - 1_000));
          // a newer run takes the lock while this one still runs
          newer = await real.markStarted(o, p, "schedule", new Date());
          return started;
        },
        markFinished: real.markFinished.bind(real),
      },
    });
    await sync(orgId, "dir-mini", undefined, directory);
    expect(await stateOf(orgId)).toMatchObject({
      runningSince: newer?.toISOString(),
      lastStartedAt: newer?.toISOString(),
      lastTrigger: "schedule",
      lastOutcome: null,
      lastFinishedAt: null,
    });
  });

  it("a sync that throws after markStarted records its outcome outside the failed transaction", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("th-1")];
    const real = states();
    let calls = 0;
    const directory = directorySyncFor(k, {
      states: {
        get: real.get.bind(real),
        markStarted: real.markStarted.bind(real),
        markFinished: async (...args: Parameters<DirectorySyncStates["markFinished"]>) => {
          calls++;
          if (calls === 1) throw new Error(`database went away ${PLATFORM_TOKEN}`);
          return real.markFinished(...args);
        },
      },
    });
    await expect(sync(orgId, "dir-mini", undefined, directory)).rejects.toThrow(
      "database went away",
    );
    expect(calls).toBe(2);
    const s = await stateOf(orgId);
    expect(s).toMatchObject({
      lastOutcome: "partial",
      lastErrorCode: null,
      running: false,
      runningSince: null,
      people: 1,
    });
    expect(s?.lastError).toBe("database went away ***");
    // the audit row rolled back with the failed transaction
    expect(await audits(orgId, "org.directory.synced")).toEqual([]);
  });
});

describe("directory sync state routes (multi-capability extension pages spec §3)", () => {
  let memberReq: Req;
  let rootReq: Req;
  let memberId: string;

  beforeAll(async () => {
    memberId = (await accounts.createLocal({ login: "dsr-member", password: PW, displayName: "M" }))
      .id;
    const root = await accounts.createLocal({ login: "dsr-root", password: PW, displayName: "R" });
    await sql`update capybara.accounts set is_super_admin = true where id = ${root.id}`.execute(
      raw,
    );
    memberReq = await session(k, "dsr-member");
    rootReq = await session(k, "dsr-root");
  });

  /** A new org named `name` with dir-mini enabled; `copy` saves the org's own directory URL. */
  async function orgWithDirectory(name: string, copy: boolean): Promise<string> {
    const orgId = await createOrgWithProviders(k, ownerReq, name);
    const res = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini`,
      payload: { enabled: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    if (copy) await setDirectoryUrl(orgId, "dir-mini", fd.book(`routes-${name}`).url);
    return orgId;
  }

  /** Seeds the state row of (org, dir-mini) as an admin. */
  async function seedState(orgId: string, outcome: string, error: string | null = null) {
    await sql`insert into capybara.directory_sync_state
        (org_id, plugin, last_started_at, last_finished_at, last_trigger, last_outcome, last_counts,
         last_error_code, last_error, consecutive_failures)
      values (${orgId}, 'dir-mini', now(), now(), 'schedule', ${outcome},
        ${JSON.stringify({ added: 1, removed: 0, failed: 0, total: 1, skippedLastOwner: 0 })}::jsonb,
        ${outcome === "failed" ? "list_failed" : outcome === "partial" ? "member_failures" : null},
        ${error}, ${outcome === "failed" ? 1 : 0})`.execute(raw);
  }

  it("org admin reads the org's state; null before the first run", async () => {
    const orgId = await orgWithDirectory("Dir http A", true);
    const url = `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`;
    const before = await ownerReq({ method: "GET", url });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toEqual({ state: null, availability: "ready" });
    await seedState(orgId, "failed", "directory returned 500");
    const res = await ownerReq({ method: "GET", url });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().state).toMatchObject({
      orgId,
      plugin: "dir-mini",
      running: false,
      runningSince: null,
      lastTrigger: "schedule",
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "directory returned 500",
      consecutiveFailures: 1,
      people: 0,
    });
  });

  it("reports a pause and keeps the historical org state", async () => {
    const orgId = await orgWithDirectory("Paused directory status", true);
    await seedState(orgId, "synced", null);
    const url = `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`;
    const get = () => ownerReq({ method: "GET", url });
    const baseline = await get();
    expect(baseline.statusCode, baseline.body).toBe(200);
    expect(baseline.json().availability).toBe("ready");
    const policy = "/api/v1/admin/capability-availability/directory/dir-mini";
    const paused = await rootReq({ method: "PUT", url: policy, payload: { enabled: false } });
    expect(paused.statusCode, paused.body).toBe(200);
    try {
      const response = await get();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ state: baseline.json().state, availability: "paused" });
      const denied = await ownerReq({ method: "POST", url: `${url}/sync` });
      expect(denied.statusCode, denied.body).toBe(409);
    } finally {
      await rootReq({ method: "PUT", url: policy, payload: { enabled: true } });
    }
    const resumed = await get();
    expect(resumed.json()).toEqual(baseline.json());
  });

  it("member gets 403", async () => {
    const orgId = await orgWithDirectory("Dir http member", true);
    await sql`insert into capybara.memberships (org_id, account_id, role)
      values (${orgId}, ${memberId}, 'member')`.execute(raw);
    const res = await memberReq({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`,
    });
    expect(res.statusCode, res.body).toBe(403);
  });

  it("keeps paused directory status visible without scheduling sync, and hides an unloaded provider", async () => {
    const { orgId, book } = await setupOrg();
    book.members = [person("retained")];
    expect(await sync(orgId)).toMatchObject({ status: "synced", added: 1 });
    const policy = "/api/v1/admin/capability-availability/directory/dir-mini";
    const list = () =>
      rootReq({ method: "GET", url: "/api/v1/admin/extensions/dir-mini/directory/orgs" });
    const setEnabled = (enabled: boolean) =>
      rootReq({ method: "PUT", url: policy, payload: { enabled } });
    const available = await list();
    expect(available.statusCode, available.body).toBe(200);
    expect(available.json().items).toEqual(
      expect.arrayContaining([expect.objectContaining({ orgId })]),
    );
    expect((await setEnabled(false)).statusCode).toBe(200);
    try {
      const directory = k.app.get(DirectorySync);
      expect((await directory.scan()).filter((target) => target.plugin === "dir-mini")).toEqual([]);
      const now = new Date();
      expect(
        await withOrgScope(orgId, () => directory.enqueue(orgId, "dir-mini", now)),
      ).toBeUndefined();
      expect(
        await queue.getJob(directorySyncJobId(orgId, "dir-mini", "changed", now)),
      ).toBeUndefined();
      const paused = await list();
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ orgId, people: 1, lastOutcome: "synced" }),
        ]),
      );
    } finally {
      await setEnabled(true);
    }
    const registry = k.app.get(ExtensionRegistry);
    const directory = registry.deactivate("dir-mini");
    expect(directory).toBeDefined();
    try {
      const unavailable = await list();
      expect(unavailable.statusCode, unavailable.body).toBe(200);
      expect(unavailable.json()).toEqual({ items: [], next: null });
    } finally {
      if (directory) registry.activate(directory);
    }
  });

  it("super admin lists orgs with the attention filter; config kind own when the org saved a copy", async () => {
    const synced = await orgWithDirectory("Dir list 1 synced", true);
    const failed = await orgWithDirectory("Dir list 2 failed", true);
    const partial = await orgWithDirectory("Dir list 3 partial", false);
    await seedState(synced, "synced");
    await seedState(failed, "failed", "boom");
    await seedState(partial, "partial");
    const ours = (items: Record<string, unknown>[]) =>
      items.filter((r) => [synced, failed, partial].includes(r.orgId as string));
    const all = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs",
    });
    expect(all.statusCode, all.body).toBe(200);
    const rows = ours((all.json() as { items: Record<string, unknown>[] }).items);
    expect(rows.map((r) => r.orgId)).toEqual([synced, failed, partial]);

    const attention = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs?attention=1",
    });
    expect(attention.statusCode, attention.body).toBe(200);
    const body = attention.json() as { items: Record<string, unknown>[]; next: string | null };
    const flagged = ours(body.items);
    expect(flagged).toHaveLength(2);
    expect(flagged[0]).toMatchObject({
      orgId: failed,
      orgName: "Dir list 2 failed",
      config: { kind: "own", since: expect.any(String) },
      people: 0,
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "boom",
    });
    expect(flagged[1]).toMatchObject({
      orgId: partial,
      config: { kind: "platform" },
      lastOutcome: "partial",
      lastErrorCode: "member_failures",
    });
    // every flagged row of the whole list needs attention
    expect(body.items.every((r) => r.lastOutcome !== "synced" && r.lastOutcome !== null)).toBe(
      true,
    );
  });

  it("orgs sharing a name page by id, each once", async () => {
    const tied = [
      await orgWithDirectory("Dir tie 1", true),
      await orgWithDirectory("Dir tie 2", true),
      await orgWithDirectory("Dir tie 3", true),
    ];
    // org creation refuses a taken name; a rename elsewhere or older data can still tie
    await sql`update capybara.orgs set name = 'Dir tie' where id in (${sql.join(tied)})`.execute(
      raw,
    );
    const states = k.app.get(DirectorySyncStates);
    const walked: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await states.listForPlugin("dir-mini", { cursor, limit: 1 });
      walked.push(...page.items.map((r) => r.orgId));
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(walked.filter((id) => tied.includes(id))).toEqual([...tied].sort());
    expect(new Set(walked).size).toBe(walked.length);
  });

  it("pages by cursor (org name, id) and refuses a malformed one", async () => {
    const states = k.app.get(DirectorySyncStates);
    const all = await states.listForPlugin("dir-mini", { limit: 100 });
    const walked: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await states.listForPlugin("dir-mini", { cursor, limit: 2 });
      walked.push(...page.items.map((r) => r.orgId));
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(walked.length).toBeGreaterThan(2);
    expect(walked).toEqual(all.items.map((r) => r.orgId));
    const bad = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs?cursor=nope",
    });
    expect(bad.statusCode, bad.body).toBe(400);
    // a well-formed cursor Postgres cannot compare (NUL in a text value) is a 400, not a 500
    for (const c of [
      ["a", "\u0000"],
      ["\u0000", "x"],
    ]) {
      const enc = Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
      const r = await rootReq({
        method: "GET",
        url: `/api/v1/admin/extensions/dir-mini/directory/orgs?cursor=${enc}`,
      });
      expect(r.statusCode, r.body).toBe(400);
    }
    // any other id is just a position: org ids are text
    const odd = Buffer.from(JSON.stringify(["a", "not-an-id"]), "utf8").toString("base64url");
    const oddRes = await rootReq({
      method: "GET",
      url: `/api/v1/admin/extensions/dir-mini/directory/orgs?cursor=${odd}`,
    });
    expect(oddRes.statusCode, oddRes.body).toBe(200);
    const unknown = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/no-such-extension/directory/orgs",
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json().error.code).toBe("extension.not_found");
    const denied = await ownerReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs",
    });
    expect(denied.statusCode, denied.body).toBe(403);
  });
});
