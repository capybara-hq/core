import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { type AppendEvent, EventLog } from "../../src/conversations/event-log.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  type KernelQueryDiagnostic,
  kernelQueryDiagnostics,
  traceKernelQueries,
} from "../../src/infra/database/query-trace.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import { projectBindingError } from "../../src/sandbox/project-binding.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { enableModelProviders, startKernel, type TestKernel } from "../helpers/runs.js";

// The sidebar's list API (UI refresh spec §5.9): GET /conversations/groups and the agentId filter
// on GET /conversations.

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

const PW = "correct horse battery";

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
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
});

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

async function createOrg(req: Req, name = "Acme"): Promise<string> {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name } });
  expect(res.statusCode).toBe(201);
  const orgId = (res.json() as { org: { id: string } }).org.id;
  await enableModelProviders(k, orgId);
  return orgId;
}

async function memberSession(orgId: string, login: string, role: "admin" | "member" | "guest") {
  const a = await accounts.createLocal({ login, password: PW, displayName: login });
  await members.add(orgId, a.id, role, owner.id);
  return { account: a, req: await session(login) };
}

async function createAgent(req: Req, orgId: string, name: string): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name,
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

async function createConv(req: Req, orgId: string, agentId: string): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { conversation: { id: string } }).conversation.id;
}

/** Sets updated_at to a fixed minute so the activity order is known. */
async function touch(conversationId: string, minute: number): Promise<void> {
  await db
    .updateTable("conversations")
    .set({ updated_at: new Date(Date.UTC(2026, 9, 26, 12, minute)) })
    .where("id", "=", conversationId)
    .execute();
}

type Profile = { avatar: { kind: string; id?: string } | null; updatedAt: string };
type Group = {
  next: string | null;
  key: string;
  total: number;
  latestAt: string;
  conversations: ListRow[];
  more: boolean;
};
type GroupsJson = {
  groups: Group[];
  next: string | null;
  recentAgentIds: string[];
  cursorMissing?: boolean;
};

async function device(orgId: string, name: string) {
  const id = randomUUID();
  await db
    .insertInto("devices")
    .values({ id, org_id: orgId, owner_kind: "personal", owner_account_id: owner.id, name })
    .execute();
  return id;
}

async function bind(id: string, deviceId: string, path: string | null, name = "repo") {
  // Historical snapshots can differ from today's registered paths. Production bindings are immutable.
  await sql`UPDATE capybara.conversations
    SET device_policy = 'auto',device_id = ${deviceId}, project_name = ${path ? name : null}, project_path = ${path}
    WHERE id = ${id}`.execute(db);
}

async function groups(req: Req, orgId: string, query = ""): Promise<GroupsJson> {
  const res = await req({
    method: "GET",
    url: `/api/v1/orgs/${orgId}/conversations/groups${query}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as GroupsJson;
}

/**
 * Three agents: A with 7 conversations (minutes 10..16), B with 1 (minute 20), C with 2
 * (minutes 5, 6). Latest activity: B (20) > A (16) > C (6).
 */
async function threeAgents(req: Req, orgId: string) {
  const a = await createAgent(req, orgId, "Agent A");
  const b = await createAgent(req, orgId, "Agent B");
  const c = await createAgent(req, orgId, "Agent C");
  const aConvs: string[] = [];
  for (let i = 0; i < 7; i++) {
    const id = await createConv(req, orgId, a);
    await touch(id, 10 + i);
    aConvs.push(id);
  }
  const bConv = await createConv(req, orgId, b);
  await touch(bConv, 20);
  const cConvs = [await createConv(req, orgId, c), await createConv(req, orgId, c)];
  await touch(cConvs[0] as string, 5);
  await touch(cConvs[1] as string, 6);
  return { a, b, c, aConvs, bConv, cConvs };
}

describe("GET /conversations/groups", () => {
  it("summarizes only matching pending actions, including unloaded rows, for an interactive owner", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agent = await createAgent(req, orgId, "Shared");
    const laptop = await device(orgId, "Laptop");
    const viewer = await memberSession(orgId, "viewer", "member");
    const theirs = await createConv(viewer.req, orgId, agent);
    const older = await createConv(req, orgId, agent);
    const newer = await createConv(req, orgId, agent);
    const elsewhere = await createConv(req, orgId, agent);
    const seq = await withOrgScope(orgId, async () => {
      const log = k.app.get(EventLog);
      const answer: AppendEvent = {
        type: "assistant_message",
        payload: { step: 0, content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      };
      await log.append(elsewhere, [answer]);
      return (await log.append(older, [answer]))[0]?.seq;
    });
    expect(seq).toBeDefined();
    for (const [i, id] of [older, newer, elsewhere].entries()) {
      await bind(id, laptop, id === elsewhere ? "/other" : "/repo");
      await db
        .updateTable("conversations")
        .set({ title: id === older ? "Earlier" : "Latest" })
        .where("id", "=", id)
        .execute();
      await touch(id, i);
    }
    const run = randomUUID();
    await sql`INSERT INTO capybara.runs
      (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
      VALUES (${run}, ${older}, 'waiting', 1, ${owner.id}, 0)`.execute(db);
    await sql`INSERT INTO capybara.questions (id, org_id, conversation_id, run_id, call_id, spec, expires_at)
      VALUES (${randomUUID()}, ${orgId}, ${older}, ${run}, 'q', '{"form":{"title":"Not for the sidebar"}}', now() + interval '1 hour')`.execute(
      db,
    );
    await sql`INSERT INTO capybara.approvals
      (id, org_id, conversation_id, run_id, call_id, tool_key, spec_hash, requested_for, kind, expires_at)
      VALUES (${randomUUID()}, ${orgId}, ${older}, ${run}, 'a', 'shell', 'hidden', ${owner.id}, 'tool', now() + interval '1 hour')`.execute(
      db,
    );

    const first = await groups(req, orgId, "?perGroup=1&limit=1");
    expect(first.groups[0]?.conversations[0]).toMatchObject({ id: elsewhere, unread: true });
    expect(JSON.stringify(first)).not.toContain("pendingActions");
    const query = `?perGroup=1&limit=1&after=${first.next}`;
    const page = await groups(req, orgId, query);
    const group = page.groups[0];
    expect(group).toMatchObject({
      pendingActions: ["approval", "question"],
      conversations: [{ id: newer, unread: false }],
    });
    expect(group?.conversations[0]).not.toHaveProperty("pendingActions");
    const more = `?locationKey=${group?.key}&after=${group?.next}`;
    const overflow = await list(req, orgId, more);
    expect(overflow.conversations).toMatchObject([
      { id: older, unread: true, pendingActions: ["approval", "question"] },
    ]);
    const receipt = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${older}/read-position`,
      payload: { seq },
    });
    expect(receipt.statusCode, receipt.body).toBe(204);
    expect(await groups(req, orgId, query)).toEqual(page);
    expect(await list(req, orgId, more)).toEqual({
      ...overflow,
      conversations: [{ ...overflow.conversations[0], unread: false }],
    });
    expect(JSON.stringify(overflow)).not.toContain("Not for the sidebar");
    expect(JSON.stringify(await groups(req, orgId, "?q=Latest"))).not.toContain("pendingActions");
    expect((await groups(req, orgId, "?state=waiting")).groups).toMatchObject([
      {
        pendingActions: ["approval", "question"],
        conversations: [{ id: older, pendingActions: ["approval", "question"] }],
      },
    ]);
    const someoneElse = await groups(viewer.req, orgId);
    expect(someoneElse.groups[0]?.conversations[0]?.id).toBe(theirs);
    expect(JSON.stringify(someoneElse)).not.toContain("pendingActions");

    const { token } = await tokens.createPersonal(owner.id, { name: "list" });
    for (const suffix of [`/groups${query}`, more]) {
      const pat = await k.http.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations${suffix}&interactive=true`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pat.statusCode, pat.body).toBe(200);
      expect(pat.body).toContain(suffix === more ? older : newer);
      expect(pat.body).not.toContain("pendingActions");
      expect(pat.body).not.toContain('"unread"');
    }
    await sql`UPDATE capybara.approvals SET status='cancelled' WHERE run_id=${run}`.execute(db);
    expect((await groups(req, orgId, query)).groups[0]).toMatchObject({
      pendingActions: ["question"],
    });
    await db
      .updateTable("conversations")
      .set({ archived_at: new Date() })
      .where("id", "=", older)
      .execute();
    expect(JSON.stringify(await groups(req, orgId, "?archived=1"))).not.toContain("pendingActions");
    await db
      .updateTable("conversations")
      .set({ archived_at: null })
      .where("id", "=", older)
      .execute();
    await sql`UPDATE capybara.questions SET status='answered' WHERE run_id=${run}`.execute(db);
    expect(JSON.stringify(await groups(req, orgId, query))).not.toContain("pendingActions");
    expect(JSON.stringify(await list(req, orgId, more))).not.toContain("pendingActions");
  });

  it("counts and expands only visible agents in one directory", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const m = await memberSession(orgId, "mem", "member");
    const deviceId = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: m.account.id,
        name: "Laptop",
      })
      .execute();
    const a = await createAgent(req, orgId, "A");
    const hidden = await createAgent(req, orgId, "Hidden");
    const b = await createAgent(req, orgId, "B");
    const ids = [];
    for (const [minute, agent] of [a, hidden, b].entries()) {
      const id = await createConv(m.req, orgId, agent);
      ids.push(id);
      await touch(id, minute);
      await bind(id, deviceId, "/work/repo");
      await db.updateTable("conversations").set({ title: "Match" }).where("id", "=", id).execute();
    }
    await db
      .updateTable("agents")
      .set({ visibility: "private" })
      .where("id", "=", hidden)
      .execute();
    const page = await groups(m.req, orgId, "?perGroup=1&q=Match");
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]).toMatchObject({
      total: 2,
      more: true,
      conversations: [{ id: ids[2], agent: { id: b } }],
    });
    const key = page.groups[0]?.key;
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(
      (
        await list(m.req, orgId, `?locationKey=${key}&after=${page.groups[0]?.next}&q=Match`)
      ).conversations.map((c) => c.id),
    ).toEqual([ids[0]]);
    expect(await list(m.req, orgId, `?locationKey=${key}&after=${ids[1]}.1`)).toMatchObject({
      cursorMissing: true,
      conversations: [],
    });
    expect(page.recentAgentIds).toEqual([b, a]);
    const facets = "?withFacets=true&limit=1";
    const history = await list(m.req, orgId, `${facets}&agentId=${b}`);
    expect(history.conversations.map((c) => c.id)).toEqual([ids[2]]);
    expect(history).toMatchObject({
      facets: [
        { kind: "agent", agent: { id: b } },
        { kind: "agent", agent: { id: a } },
      ],
    });
    expect(JSON.stringify(history.facets)).not.toContain("/work/repo");
    expect(await list(req, orgId, facets)).toMatchObject({ facets: [] });
    expect(await list(m.req, orgId, `${facets}&after=${ids[2]}`)).not.toHaveProperty("facets");
    await db
      .updateTable("conversations")
      .set({ archived_at: new Date() })
      .where("agent_id", "=", b)
      .execute();
    expect(await list(m.req, orgId, facets)).toMatchObject({
      facets: [{ kind: "agent", agent: { id: a } }],
    });
    expect(await list(m.req, orgId, `${facets}&archived=1`)).toMatchObject({
      facets: [{ kind: "agent", agent: { id: b } }],
    });
  });

  it("zero conversations -> { groups: [], next: null } (not captured by GET /conversations/:id)", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    expect(await groups(req, orgId)).toEqual({
      groups: [],
      next: null,
      archivedCount: 0,
      recentAgentIds: [],
    });
  });

  it("combines unbound agents and returns recent native identities beyond the first page", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { a, b, c, bConv, aConvs } = await threeAgents(req, orgId);
    const page = await groups(req, orgId, "?perGroup=2");
    expect(page).toMatchObject({
      recentAgentIds: [b, a, c],
      next: null,
      groups: [
        {
          location: { kind: "unbound" },
          total: 10,
          canNew: false,
          more: true,
          latestAt: "2026-10-26T12:20:00.000Z",
          conversations: [
            { id: bConv, agent: { id: b, name: "Agent B" } },
            { id: aConvs[6], agent: { id: a, name: "Agent A" } },
          ],
        },
      ],
    });
  });

  it("each row carries its agent's avatar and profile time, as the agents API returns them", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const a = await createAgent(req, orgId, "Agent A");
    await createConv(req, orgId, a);
    const read = async () =>
      (
        (await req({ method: "GET", url: `/api/v1/orgs/${orgId}/agents/${a}` })).json() as {
          agent: { profile: Profile };
        }
      ).agent.profile;
    const created = await read();
    // an agent created without an avatar gets a random preset
    expect(created.avatar?.kind).toBe("preset");
    expect((await groups(req, orgId)).groups[0]?.conversations[0]?.agent?.profile).toEqual({
      avatar: created.avatar,
      updatedAt: created.updatedAt,
    });

    const res = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${a}/profile`,
      payload: { avatar: null, expectedUpdatedAt: created.updatedAt },
    });
    expect(res.statusCode, res.body).toBe(200);
    const cleared = await read();
    expect(cleared.avatar).toBeNull();
    expect((await groups(req, orgId)).groups[0]?.conversations[0]?.agent?.profile).toEqual({
      avatar: null,
      updatedAt: cleared.updatedAt,
    });
  });

  it("distinguishes devices, exact paths, empty bindings and deleted devices across pages", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { aConvs, bConv } = await threeAgents(req, orgId);
    const laptop = await device(orgId, "Laptop");
    const other = await device(orgId, "Other");
    await bind(bConv, laptop, "/workspace", "current");
    await bind(aConvs[6] as string, laptop, "/workspace", "alias");
    await bind(aConvs[5] as string, laptop, "/different", "current");
    await bind(aConvs[4] as string, other, "/workspace", "current");
    await bind(aConvs[3] as string, laptop, null);
    const p1 = await groups(req, orgId, "?limit=2");
    expect(p1.groups).toMatchObject([
      {
        location: {
          kind: "project",
          deviceId: laptop,
          deviceName: "Laptop",
          deviceAvailable: true,
          project: { path: "/workspace", name: "current" },
        },
        total: 2,
        conversations: [{ id: bConv }, { id: aConvs[6] }],
      },
      {
        location: {
          kind: "project",
          deviceId: laptop,
          project: { path: "/different", name: "current" },
        },
        total: 1,
      },
    ]);
    expect(p1.next).not.toContain("workspace");
    const p2 = await groups(req, orgId, `?after=${p1.next}`);
    expect(p2.groups).toMatchObject([
      { location: { kind: "project", deviceId: other, project: { path: "/workspace" } } },
      { location: { kind: "device", deviceId: laptop } },
      { location: { kind: "unbound" } },
    ]);
    expect(new Set([...p1.groups, ...p2.groups].map((g) => g.key)).size).toBe(5);
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", laptop)
      .execute();
    const replacement = await device(orgId, "Laptop");
    await bind(aConvs[0] as string, replacement, "/workspace");
    const after = await groups(req, orgId);
    expect(after.groups).toHaveLength(6);
    expect(after.groups[0]).toMatchObject({
      key: p1.groups[0]?.key,
      location: { deviceId: laptop, deviceName: null, deviceAvailable: false },
      canNew: false,
    });
  });

  it("never lists other users' conversations or eval conversations", async () => {
    const ownerReq = await session("owner");
    const orgId = await createOrg(ownerReq);
    const agent = await createAgent(ownerReq, orgId, "Shared");
    const m = await memberSession(orgId, "mem", "member");
    const mine = await createConv(m.req, orgId, agent);
    await createConv(ownerReq, orgId, agent);
    await db
      .insertInto("conversations")
      .values({
        id: randomUUID(),
        org_id: orgId,
        agent_id: agent,
        account_id: m.account.id,
        kind: "eval",
        source: "web",
      })
      .execute();
    const res = await groups(m.req, orgId);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0]?.conversations.map((x) => x.id)).toEqual([mine]);
    expect(res.groups[0]?.more).toBe(false);
  });

  it("an agent made private to someone else, or soft-deleted, drops its rows", async () => {
    const ownerReq = await session("owner");
    const orgId = await createOrg(ownerReq);
    const priv = await createAgent(ownerReq, orgId, "Soon private");
    const gone = await createAgent(ownerReq, orgId, "Soon deleted");
    const kept = await createAgent(ownerReq, orgId, "Kept");
    const m = await memberSession(orgId, "mem", "member");
    for (const agent of [priv, gone, kept]) await createConv(m.req, orgId, agent);
    expect((await groups(m.req, orgId)).groups[0]?.total).toBe(3);

    const patch = await ownerReq({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${priv}`,
      payload: { visibility: "private" },
    });
    expect(patch.statusCode).toBe(200);
    const del = await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/agents/${gone}` });
    expect(del.statusCode).toBe(204);

    const res = await groups(m.req, orgId);
    expect(res.groups[0]?.conversations.map((c) => c.agentId)).toEqual([kept]);
  });

  it("perGroup / limit out of range -> 400; service token -> 403 forbidden", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    for (const q of ["?perGroup=21", "?perGroup=0", "?limit=51", "?limit=0", "?after=invalid"]) {
      const res = await req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations/groups${q}`,
      });
      expect(res.statusCode, q).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
    const { token } = await tokens.createService(orgId, {
      name: "bot",
      role: "admin",
      createdBy: owner.id,
    });
    const res = await k.http.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/groups`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("forbidden");
  });

  it("orders tied groups by key and tied conversations by id", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const a = await createAgent(req, orgId, "Tie");
    const x = await createConv(req, orgId, a);
    const y = await createConv(req, orgId, a);
    const z = await createConv(req, orgId, a);
    await bind(x, await device(orgId, "Solo"), null);
    for (const id of [x, y, z]) await touch(id, 30);
    const all = await groups(req, orgId);
    const sorted = all.groups
      .map((g) => g.key)
      .sort()
      .reverse();
    expect(all.groups.find((g) => g.total === 2)?.conversations.map((c) => c.id)).toEqual(
      [y, z].sort().reverse(),
    );
    const p1 = await groups(req, orgId, "?limit=1");
    expect(p1.groups[0]?.key).toBe(sorted[0]);
    const p2 = await groups(req, orgId, `?after=${p1.next}`);
    expect(p2.groups[0]?.key).toBe(sorted[1]);
    expect(p2.next).toBeNull();
  });

  it("the same account in two orgs: each org lists only its own groups", async () => {
    const req = await session("owner");
    const org1 = await createOrg(req);
    const org2 = await createOrg(req, "Beta");
    const a1 = await createAgent(req, org1, "In org 1");
    const a2 = await createAgent(req, org2, "In org 2");
    const c1 = await createConv(req, org1, a1);
    const c2 = await createConv(req, org2, a2);
    const g1 = await groups(req, org1);
    const g2 = await groups(req, org2);
    expect(g1.groups).toMatchObject([{ conversations: [{ id: c1, agentId: a1 }] }]);
    expect(g2.groups).toMatchObject([{ conversations: [{ id: c2, agentId: a2 }] }]);
    expect(g1.groups[0]?.key).not.toEqual(g2.groups[0]?.key);
    expect((await list(req, org1, `?locationKey=${g2.groups[0]?.key}`)).conversations).toEqual([]);
    const member = await memberSession(org1, "second", "member");
    await createConv(member.req, org1, a1);
    expect(
      (await list(member.req, org1, `?locationKey=${g1.groups[0]?.key}`)).conversations,
    ).toEqual([]);
  });

  it("freezes the group cursor and signals a lost anchor without widening the filter", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { aConvs, bConv } = await threeAgents(req, orgId);
    const machine = await device(orgId, "Laptop");
    await bind(bConv, machine, null);
    const middle = aConvs[6] as string;
    await bind(middle, machine, "/repo");
    await bind(aConvs[5] as string, machine, "/repo");
    const p1 = await groups(req, orgId, "?limit=2");
    await touch(middle, 40);
    const p2 = await groups(req, orgId, `?after=${p1.next}`);
    expect(p2.groups).toMatchObject([{ location: { kind: "unbound" } }]);
    await db
      .updateTable("conversations")
      .set({ archived_at: new Date(), title: "Archived" })
      .where("id", "=", middle)
      .execute();
    expect(await groups(req, orgId, `?after=${p1.next}`)).toMatchObject({
      cursorMissing: true,
      groups: [],
      archivedCount: 1,
    });
    expect(await groups(req, orgId, "?archived=1&q=Archived")).toMatchObject({
      groups: [{ key: p1.groups[1]?.key, total: 1, conversations: [{ id: middle }] }],
    });
    expect(
      (
        await list(req, orgId, `?locationKey=${p1.groups[1]?.key}&archived=1&q=Archived`)
      ).conversations.map((c) => c.id),
    ).toEqual([middle]);
  });

  it("freezes both the initial and subsequent location row cursors while flat pages survive archive", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { aConvs } = await threeAgents(req, orgId);
    const page = await groups(req, orgId, "?perGroup=2");
    const g = page.groups[0];
    expect(g?.next).toBeTruthy();
    await touch(aConvs[6] as string, 50);
    const base = `?locationKey=${g?.key}&limit=1&after=`;
    const p2 = await list(req, orgId, base + g?.next);
    expect(p2.conversations.map((c) => c.id)).toEqual([aConvs[5]]);
    await touch(aConvs[5] as string, 55);
    const p3 = await list(req, orgId, base + p2.next);
    expect(p3.conversations.map((c) => c.id)).toEqual([aConvs[4]]);
    await db
      .updateTable("conversations")
      .set({ archived_at: new Date() })
      .where("id", "=", aConvs[5] as string)
      .execute();
    expect(await list(req, orgId, base + p2.next)).toMatchObject({
      cursorMissing: true,
      conversations: [],
    });
    expect(
      (await list(req, orgId, `?limit=1&after=${aConvs[5]}`)).conversations.map((c) => c.id),
    ).toEqual([aConvs[6]]);
  });

  it("applies a narrowed workspace to stored project roots on a directory boundary", () => {
    const scope = { home: null, workspace: "/work", projectReach: "workspace" as const };
    expect(projectBindingError({ name: "repo", path: "/work/team" }, scope)).toBeNull();
    expect(projectBindingError({ name: "repo", path: "/work-other" }, scope)?.code).toBe(
      "device.project_outside_mode",
    );
    expect(projectBindingError({ name: "repo", path: "/work/../outside" }, scope)?.code).toBe(
      "device.project_outside_mode",
    );
  });

  it("keeps database round trips bounded as the number of locations grows", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId, "History");
    const deviceId = await device(orgId, "History");
    const measure = async () => {
      let count = 0;
      const sink = (value: unknown) => {
        const event = value as KernelQueryDiagnostic;
        if (event.callId === "groups" && !event.wait) count++;
      };
      kernelQueryDiagnostics.subscribe(sink);
      try {
        const page = await traceKernelQueries("groups", () =>
          withOrgScope(orgId, () =>
            k.app
              .get(ConversationsService)
              .listGroups(orgId, owner.id, { limit: 20, perGroup: 5, interactive: true }),
          ),
        );
        const history = await traceKernelQueries("groups", () =>
          withOrgScope(orgId, () =>
            k.app.get(ConversationsService).listMine(orgId, owner.id, { limit: 1, facets: true }),
          ),
        );
        expect(history.facets).toMatchObject([{ kind: "agent", agent: { id: agentId } }]);
        expect(history.conversations).toHaveLength(1);
        return { page, count };
      } finally {
        kernelQueryDiagnostics.unsubscribe(sink);
      }
    };
    await createConv(req, orgId, agentId);
    const small = await measure();
    expect(small.count).toBeGreaterThan(0);
    await sql`INSERT INTO capybara.conversations
      (id,org_id,account_id,kind,agent_id,source,device_id,project_name,project_path)
      SELECT gen_random_uuid()::text,${orgId},${owner.id},'chat',${agentId},'web',${deviceId},
        'repo-'||(n%100),'/dir/'||(n%100) FROM generate_series(1,5000) n`.execute(raw);
    const large = await measure();
    expect(large.page.groups).toHaveLength(20);
    expect(large.page.groups.every((g) => g.total === 50 && g.conversations.length === 5)).toBe(
      true,
    );
    expect(large.count).toBeLessThanOrEqual(small.count);
    const expanded = async (key: string, after: string, limit: number) => {
      let count = 0;
      const sink = (value: unknown) => {
        const event = value as KernelQueryDiagnostic;
        if (event.callId === "expanded" && !event.wait) count++;
      };
      kernelQueryDiagnostics.subscribe(sink);
      try {
        const page = await traceKernelQueries("expanded", () =>
          withOrgScope(orgId, () =>
            k.app
              .get(ConversationsService)
              .listMine(orgId, owner.id, { limit, after, locationKey: key, interactive: true }),
          ),
        );
        expect(page.conversations).toHaveLength(limit);
        expect(page.conversations.every((c) => c.unread === false)).toBe(true);
        return count;
      } finally {
        kernelQueryDiagnostics.unsubscribe(sink);
      }
    };
    for (const g of large.page.groups.slice(0, 3)) {
      if (!g.next) throw new Error("Missing overflow cursor");
      const one = await expanded(g.key, g.next, 1);
      expect(one).toBeGreaterThan(0);
      expect(await expanded(g.key, g.next, 45)).toBeLessThanOrEqual(one);
    }
  });

  it("the partial index exists (migration)", async () => {
    const { rows } = await sql<{ indexdef: string }>`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'capybara' AND indexname = 'conversations_account_agent_idx'
    `.execute(raw);
    expect(rows[0]?.indexdef).toContain("(org_id, account_id, agent_id, updated_at DESC, id DESC)");
    expect(rows[0]?.indexdef).toContain("WHERE (kind = 'chat'");
  });
});

describe("GET /conversations?agentId=", () => {
  it("lists only that agent's conversations and pages with next", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { a, aConvs } = await threeAgents(req, orgId);
    const url = `/api/v1/orgs/${orgId}/conversations?agentId=${a}`;
    type Page = { conversations: { id: string; agentId: string }[]; next: string | null };
    const p1 = (await req({ method: "GET", url: `${url}&limit=5` })).json() as Page;
    expect(p1.conversations.map((x) => x.id)).toEqual(aConvs.slice(2).reverse());
    expect(p1.next).toBe(aConvs[2]);
    const p2 = (
      await req({ method: "GET", url: `${url}&limit=5&after=${p1.next}` })
    ).json() as Page;
    expect(p2.conversations.map((x) => x.id)).toEqual([aConvs[1], aConvs[0]]);
    expect(p2.next).toBeNull();
    for (const x of [...p1.conversations, ...p2.conversations]) expect(x.agentId).toBe(a);
  });

  it("an agent private to someone else -> empty, even with my old conversations", async () => {
    const ownerReq = await session("owner");
    const orgId = await createOrg(ownerReq);
    const agent = await createAgent(ownerReq, orgId, "Soon private");
    const m = await memberSession(orgId, "mem", "member");
    await createConv(m.req, orgId, agent);
    const patch = await ownerReq({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${agent}`,
      payload: { visibility: "private" },
    });
    expect(patch.statusCode).toBe(200);
    const res = await m.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations?agentId=${agent}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ conversations: [], next: null });
  });
});

type ListRow = {
  id: string;
  agentId: string;
  agent: { id: string; name: string; profile: Profile } | null;
};
type ListJson = {
  facets?: unknown[];
  conversations: ListRow[];
  next: string | null;
  total?: number;
};

async function list(req: Req, orgId: string, query = ""): Promise<ListJson> {
  const res = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ListJson;
}

describe("GET /conversations: each row's agent and the total", () => {
  it("each row carries its agent's name and profile, as the agents API returns them", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { a, b, bConv, aConvs } = await threeAgents(req, orgId);
    // the avatar half of the agents API's profile, as the sidebar groups carry it
    const profileOf = async (id: string) => {
      const { profile } = (
        (await req({ method: "GET", url: `/api/v1/orgs/${orgId}/agents/${id}` })).json() as {
          agent: { profile: Profile };
        }
      ).agent;
      return { avatar: profile.avatar, updatedAt: profile.updatedAt };
    };
    const res = await list(req, orgId, "?limit=2");
    expect(res.conversations.map((c) => c.id)).toEqual([bConv, aConvs[6]]);
    expect(res.conversations.map((c) => c.agent)).toEqual([
      { id: b, name: "Agent B", profile: await profileOf(b) },
      { id: a, name: "Agent A", profile: await profileOf(a) },
    ]);
    for (const c of res.conversations) expect(c.agentId).toBe(c.agent?.id);
  });

  it("returns no total unless asked (withTotal absent or false)", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    await threeAgents(req, orgId);
    const plain = await list(req, orgId, "?limit=3");
    expect(plain.conversations).toHaveLength(3);
    expect("total" in plain).toBe(false);
    expect("total" in (await list(req, orgId, "?limit=3&withTotal=false"))).toBe(false);
    const bad = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations?withTotal=yes`,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("withTotal counts every match on the first page only, and follows q and agentId", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const { a, aConvs } = await threeAgents(req, orgId);
    const p1 = await list(req, orgId, "?limit=3&withTotal=true");
    expect(p1.total).toBe(10);
    expect(p1.next).not.toBeNull();
    const p2 = await list(req, orgId, `?limit=3&withTotal=true&after=${p1.next}`);
    expect(p2.conversations).toHaveLength(3);
    expect("total" in p2).toBe(false);
    expect((await list(req, orgId, `?agentId=${a}&limit=2&withTotal=true`)).total).toBe(7);
    const renamed = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${aConvs[0]}`,
      payload: { title: "Quarterly report" },
    });
    expect(renamed.statusCode).toBe(200);
    expect((await list(req, orgId, "?q=report&withTotal=true")).total).toBe(1);
    expect((await list(req, orgId, `?q=report&agentId=${a}&withTotal=true`)).total).toBe(1);
    expect((await list(req, orgId, "?q=nomatch&withTotal=true")).total).toBe(0);
    expect((await list(req, orgId, "?archived=1&withTotal=true")).total).toBe(0);
  });

  it("a hidden or deleted agent's conversations are neither listed nor counted", async () => {
    const ownerReq = await session("owner");
    const orgId = await createOrg(ownerReq);
    const priv = await createAgent(ownerReq, orgId, "Soon private");
    const gone = await createAgent(ownerReq, orgId, "Soon deleted");
    const kept = await createAgent(ownerReq, orgId, "Kept");
    const m = await memberSession(orgId, "mem", "member");
    for (const agent of [priv, gone, kept]) await createConv(m.req, orgId, agent);
    expect((await list(m.req, orgId, "?withTotal=true")).total).toBe(3);
    await ownerReq({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/agents/${priv}`,
      payload: { visibility: "private" },
    });
    await ownerReq({ method: "DELETE", url: `/api/v1/orgs/${orgId}/agents/${gone}` });
    const res = await list(m.req, orgId, "?withTotal=true");
    expect(res.total).toBe(1);
    expect(res.conversations.map((c) => c.agent?.id)).toEqual([kept]);
  });

  it("a row pointing at another org's agent is never listed with that agent", async () => {
    // The same account in two orgs, where it can see the other org's agent: a conversation row of
    // org 1 that references org 2's agent (inconsistent data) must not surface org 2's agent.
    const req = await session("owner");
    const org1 = await createOrg(req);
    const org2 = await createOrg(req, "Beta");
    const a1 = await createAgent(req, org1, "In org 1");
    const a2 = await createAgent(req, org2, "Secret org 2 agent");
    const c1 = await createConv(req, org1, a1);
    const stray = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id: stray,
        org_id: org1,
        agent_id: a2,
        account_id: owner.id,
        kind: "chat",
        source: "web",
      })
      .execute();
    const res = await list(req, org1, "?withTotal=true");
    expect(res.conversations.map((c) => c.id)).toEqual([c1]);
    expect(res.total).toBe(1);
    expect(JSON.stringify(res)).not.toContain(a2);
    expect(JSON.stringify(res)).not.toContain("Secret org 2 agent");
    expect((await list(req, org1, `?agentId=${a2}`)).conversations).toEqual([]);
  });
});
