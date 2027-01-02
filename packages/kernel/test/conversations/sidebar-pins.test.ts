import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import {
  createOrg,
  enableExtensions,
  enableModelProviders,
  PW,
  type Req,
  runConfig,
  session,
  setFixtureExtensionEnabled,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer;
let redis: TestContainer;
let k: TestKernel;
let db: KernelSchemaDb;
let orgId: string;
let base: string;
let owner: Req;
let ownerId: string;

const model = { provider: "model-fake", model: "fake-1" };

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        directChat: true,
        roles: ["api"],
        db: { rls: "enforce" },
        ...MODEL_PLUGINS_CONFIG,
        extensions: [
          ...MODEL_PLUGINS_CONFIG.extensions,
          fakeExtensionEntry("fake-conversation-target"),
        ],
      },
    ),
  );
  db = kernelDb(createDb(pg.url, 4));
});

afterAll(async () => {
  await k?.close();
  await db?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function person(login: string, role?: "admin" | "owner" | "guest" | "member") {
  const a = await accountsFor(db).createLocal({
    login,
    password: PW,
    displayName: login,
    superAdmin: !role,
  });
  if (role) await testMembers(db).add(orgId, a.id, role, ownerId);
  return { id: a.id, req: await session(k, login) };
}

beforeEach(async () => {
  await truncateTables(db, "capybara.accounts, capybara.orgs, capybara.audit_events");
  ({ req: owner, id: ownerId } = await person("admin"));
  orgId = await createOrg(owner);
  base = `/api/v1/orgs/${orgId}`;
  await enableModelProviders(k, orgId);
});

const getPins = (req = owner, org = orgId) =>
  req({ method: "GET", url: `/api/v1/orgs/${org}/me/sidebar-pins` });

const putPin = (
  kind: string,
  id: string,
  payload: Record<string, unknown>,
  req = owner,
  org = orgId,
) =>
  req({
    method: "PUT",
    url: `/api/v1/orgs/${org}/me/sidebar-pins/${kind}/${id}`,
    payload,
  });

async function createBot(
  name: string,
  opts: {
    req?: Req;
    org?: string;
    visibility?: "private" | "org" | "members";
    memberIds?: string[];
  } = {},
) {
  const req = opts.req ?? owner;
  const org = opts.org ?? orgId;
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${org}/agents`,
    payload: {
      visibility: opts.visibility ?? "org",
      ...(opts.memberIds ? { memberIds: opts.memberIds } : {}),
      definition: { name, model },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().agent.id as string;
}

async function createChat(agentId: string, req = owner, org = orgId, title?: string) {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${org}/conversations`,
    payload: { agentId },
  });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().conversation.id as string;
  if (title) {
    const patch = await req({
      method: "PATCH",
      url: `/api/v1/orgs/${org}/conversations/${id}`,
      payload: { title },
    });
    expect(patch.statusCode, patch.body).toBe(200);
  }
  return id;
}

async function createDirectChat(req = owner, org = orgId, text = "hello direct") {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${org}/conversations/first-message`,
    payload: {
      direct: true,
      devicePolicy: "none",
      permission: { profile: "request-approval" },
      message: { text, clientMessageId: randomUUID() },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().conversation.id as string;
}

async function rawPinCount(where?: { orgId?: string; accountId?: string; targetId?: string }) {
  const { rows } = await sql<{ count: string }>`
    SELECT count(*)::text AS count FROM capybara.sidebar_pins
    WHERE (${where?.orgId ?? null}::text IS NULL OR org_id = ${where?.orgId ?? null})
      AND (${where?.accountId ?? null}::text IS NULL OR account_id = ${where?.accountId ?? null})
      AND (${where?.targetId ?? null}::text IS NULL OR target_id = ${where?.targetId ?? null})
  `.execute(db);
  return Number(rows[0]?.count ?? 0);
}

it("enforces session auth, org scope, validation, and omits any pin version field", async () => {
  const botId = await createBot("Alpha");
  const unauth = await k.http.inject({ method: "GET", url: `${base}/me/sidebar-pins` });
  expect(unauth.statusCode).toBe(401);

  const { token: pat } = await apiTokensFor(db).createPersonal(ownerId, { name: "pat" });
  expect(
    (
      await k.http.inject({
        method: "GET",
        url: `${base}/me/sidebar-pins`,
        headers: { authorization: `Bearer ${pat}` },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await k.http.inject({
        method: "PUT",
        url: `${base}/me/sidebar-pins/bot/${botId}`,
        headers: { authorization: `Bearer ${pat}` },
        payload: { pinned: true },
      })
    ).statusCode,
  ).toBe(403);

  const { token: svc } = await apiTokensFor(db).createService(orgId, {
    name: "svc",
    role: "admin",
    createdBy: ownerId,
  });
  expect(
    (
      await k.http.inject({
        method: "GET",
        url: `${base}/me/sidebar-pins`,
        headers: { authorization: `Bearer ${svc}` },
      })
    ).statusCode,
  ).toBe(403);

  const empty = await getPins();
  expect(empty.statusCode, empty.body).toBe(200);
  const emptyBody = empty.json();
  expect(emptyBody).toEqual({ total: 0, items: [] });
  expect(emptyBody).not.toHaveProperty("version");
  expect(emptyBody).not.toHaveProperty("revision");

  expect((await putPin("unknown", botId, { pinned: true })).statusCode).toBe(400);
  expect((await putPin("bot", botId, { pinned: true, extra: 1 })).statusCode).toBe(400);
  expect((await putPin("bot", botId, { pinned: "yes" })).statusCode).toBe(400);

  const outsider = await person("outsider");
  expect((await getPins(outsider.req)).statusCode).toBe(404);
  expect((await putPin("bot", botId, { pinned: true }, outsider.req)).statusCode).toBe(404);
});

it("pins bots and conversations newest first with stable tie-break, idempotency, and hints", async () => {
  const botA = await createBot("Bot A");
  const botB = await createBot("Bot B");
  const convA = await createChat(botA, owner, orgId, "Chat A");
  const directConv = await createDirectChat();

  const hintSpy = vi.spyOn(k.app.get(InvalidationHints), "publishAfterCommit");
  try {
    const p1 = await putPin("bot", botA, { pinned: true });
    expect(p1.statusCode, p1.body).toBe(200);
    expect(p1.json()).toMatchObject({
      kind: "bot",
      id: botA,
      pinned: true,
      pinnedAt: expect.any(String),
    });
    expect(hintSpy).toHaveBeenCalledWith([acctTopic(ownerId)], { kind: "conversation-state" });

    // Repeating pinned: true is idempotent, preserves pinnedAt, and emits no extra hint.
    hintSpy.mockClear();
    const p1Repeat = await putPin("bot", botA, { pinned: true });
    expect(p1Repeat.statusCode, p1Repeat.body).toBe(200);
    expect(p1Repeat.json()).toEqual(p1.json());
    expect(hintSpy).not.toHaveBeenCalled();

    const p2 = await putPin("conversation", convA, { pinned: true });
    expect(p2.statusCode, p2.body).toBe(200);
    const p3 = await putPin("bot", botB, { pinned: true });
    expect(p3.statusCode, p3.body).toBe(200);
    const p4 = await putPin("conversation", directConv, { pinned: true });
    expect(p4.statusCode, p4.body).toBe(200);

    // Repeating pin on botA must NOT bump it to the top.
    const p1Again = await putPin("bot", botA, { pinned: true });
    expect(p1Again.json().pinnedAt).toBe(p1.json().pinnedAt);

    const list = await getPins();
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json();
    expect(body.total).toBe(4);
    expect(body.items.map((i: { kind: string; id: string }) => `${i.kind}:${i.id}`)).toEqual([
      `conversation:${directConv}`,
      `bot:${botB}`,
      `conversation:${convA}`,
      `bot:${botA}`,
    ]);
    expect(body.items[0]).toMatchObject({
      kind: "conversation",
      id: directConv,
      conversation: {
        id: directConv,
        entry: "direct",
        agent: null,
        external: null,
      },
    });
    expect(body.items[1]).toMatchObject({
      kind: "bot",
      id: botB,
      bot: { id: botB, name: "Bot B", profile: { updatedAt: expect.any(String) } },
    });
    expect(body.items[2]).toMatchObject({
      kind: "conversation",
      id: convA,
      conversation: {
        id: convA,
        entry: "bot",
        title: "Chat A",
        agent: { id: botA, name: "Bot A" },
        external: null,
      },
    });

    // Equal timestamps tie-break deterministically by target_id ASC, kind ASC.
    const tied = new Date("2027-01-01T00:00:00.000Z");
    await sql`
      UPDATE capybara.sidebar_pins SET pinned_at = ${tied}
      WHERE org_id = ${orgId} AND account_id = ${ownerId}
    `.execute(db);
    const tiedList = (await getPins()).json();
    const expectedTieOrder = [
      { kind: "bot", id: botA },
      { kind: "bot", id: botB },
      { kind: "conversation", id: convA },
      { kind: "conversation", id: directConv },
    ].sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));
    expect(
      tiedList.items.map((i: { kind: string; id: string }) => ({ kind: i.kind, id: i.id })),
    ).toEqual(expectedTieOrder);

    // Direct chat rollback marks pinned direct conversations read-only while keeping them visible.
    const config = k.app.get(KernelConfigService);
    const toggle = vi.spyOn(config, "get").mockReturnValue({ ...config.get(), directChat: false });
    try {
      const duringRollback = (await getPins()).json();
      const pinnedDirect = duringRollback.items.find(
        (i: { kind: string; id: string }) => i.kind === "conversation" && i.id === directConv,
      );
      expect(pinnedDirect.conversation.directReadOnly).toBe(true);
    } finally {
      toggle.mockRestore();
    }

    // Unpinning is idempotent and removes the row.
    hintSpy.mockClear();
    const unpin1 = await putPin("bot", botA, { pinned: false });
    expect(unpin1.statusCode, unpin1.body).toBe(200);
    expect(unpin1.json()).toEqual({ kind: "bot", id: botA, pinned: false, pinnedAt: null });
    expect(hintSpy).toHaveBeenCalledWith([acctTopic(ownerId)], { kind: "conversation-state" });

    hintSpy.mockClear();
    const unpin2 = await putPin("bot", botA, { pinned: false });
    expect(unpin2.statusCode, unpin2.body).toBe(200);
    expect(unpin2.json()).toEqual({ kind: "bot", id: botA, pinned: false, pinnedAt: null });
    expect(hintSpy).not.toHaveBeenCalled();
    expect((await getPins()).json().total).toBe(3);
  } finally {
    hintSpy.mockRestore();
  }
});

it("refuses the reserved direct-chat agent identically to unknown IDs without leaking it", async () => {
  const directConv = await createDirectChat();
  const reserved = await db
    .selectFrom("agents")
    .select("id")
    .where("org_id", "=", orgId)
    .where("is_direct", "=", true)
    .executeTakeFirstOrThrow();

  const missing = await putPin("bot", randomUUID(), { pinned: true });
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe("agent.not_found");

  const directAttempt = await putPin("bot", reserved.id, { pinned: true });
  expect(directAttempt.statusCode).toBe(404);
  expect(directAttempt.body).toBe(missing.body);
  expect(directAttempt.body).not.toContain(reserved.id);

  const directUnpin = await putPin("bot", reserved.id, { pinned: false });
  expect(directUnpin.statusCode).toBe(200);
  expect(directUnpin.json()).toEqual({
    kind: "bot",
    id: reserved.id,
    pinned: false,
    pinnedAt: null,
  });

  // Pinning the direct conversation itself succeeds and never exposes the reserved agent ID.
  const pinConv = await putPin("conversation", directConv, { pinned: true });
  expect(pinConv.statusCode, pinConv.body).toBe(200);
  const pins = await getPins();
  expect(pins.statusCode).toBe(200);
  expect(pins.body).not.toContain(reserved.id);
  expect(pins.json().items).toMatchObject([
    { kind: "conversation", id: directConv, conversation: { entry: "direct", agent: null } },
  ]);
});

it("serializes two tabs concurrently writing the same and different pins", async () => {
  const botA = await createBot("Tab Bot A");
  const botB = await createBot("Tab Bot B");
  const tab1 = await session(k, "admin");
  const tab2 = await session(k, "admin");

  // Concurrent duplicate pin from two tabs: both succeed with the same pinnedAt.
  const [r1, r2] = await Promise.all([
    putPin("bot", botA, { pinned: true }, tab1),
    putPin("bot", botA, { pinned: true }, tab2),
  ]);
  expect(r1.statusCode, r1.body).toBe(200);
  expect(r2.statusCode, r2.body).toBe(200);
  expect(r1.json().pinnedAt).toBe(r2.json().pinnedAt);
  expect(await rawPinCount({ orgId, accountId: ownerId, targetId: botA })).toBe(1);

  // Concurrent pin/unpin race across two tabs: both return 200 and DB matches one consistent state.
  const [racePin, raceUnpin] = await Promise.all([
    putPin("bot", botB, { pinned: true }, tab1),
    putPin("bot", botB, { pinned: false }, tab2),
  ]);
  expect(racePin.statusCode, racePin.body).toBe(200);
  expect(raceUnpin.statusCode, raceUnpin.body).toBe(200);
  const afterRace = (await getPins(tab1)).json();
  const afterRaceTab2 = (await getPins(tab2)).json();
  expect(afterRace).toEqual(afterRaceTab2);
  const hasBotB = afterRace.items.some((i: { id: string }) => i.id === botB);
  expect(await rawPinCount({ orgId, accountId: ownerId, targetId: botB })).toBe(hasBotB ? 1 : 0);
});

it("isolates pins across two orgs and two accounts, and blocks cross-account/non-root targets", async () => {
  const orgB = await createOrg(owner, "second-org");
  await enableModelProviders(k, orgB);

  const member = await person("member-a", "member");
  await testMembers(db).add(orgB, member.id, "member", ownerId);

  const botOrgA = await createBot("Org A Shared", { visibility: "org" });
  const botOrgB = await createBot("Org B Shared", { org: orgB, visibility: "org" });
  const ownerConv = await createChat(botOrgA, owner, orgId, "Owner Secret");
  const memberConv = await createChat(botOrgA, member.req, orgId, "Member Chat");

  // Seed a subagent conversation and an eval conversation owned by owner: neither is pinnable.
  const subagentId = randomUUID();
  const evalId = randomUUID();
  await db
    .insertInto("conversations")
    .values([
      {
        id: subagentId,
        org_id: orgId,
        agent_id: botOrgA,
        account_id: ownerId,
        kind: "subagent",
        source: "web",
        parent_conversation_id: ownerConv,
        subagent_type: "helper",
      },
      {
        id: evalId,
        org_id: orgId,
        agent_id: botOrgA,
        account_id: ownerId,
        kind: "eval",
        source: "web",
      },
    ])
    .execute();

  expect((await putPin("conversation", subagentId, { pinned: true })).statusCode).toBe(404);
  expect((await putPin("conversation", evalId, { pinned: true })).statusCode).toBe(404);
  // Member cannot pin owner's conversation, nor Org B's Bot inside Org A.
  expect((await putPin("conversation", ownerConv, { pinned: true }, member.req)).statusCode).toBe(
    404,
  );
  expect((await putPin("bot", botOrgB, { pinned: true }, owner, orgId)).statusCode).toBe(404);

  // Pin in Org A and Org B independently for owner and member.
  expect((await putPin("bot", botOrgA, { pinned: true }, owner, orgId)).statusCode).toBe(200);
  expect((await putPin("bot", botOrgB, { pinned: true }, owner, orgB)).statusCode).toBe(200);
  expect((await putPin("bot", botOrgA, { pinned: true }, member.req, orgId)).statusCode).toBe(200);
  expect(
    (await putPin("conversation", memberConv, { pinned: true }, member.req, orgId)).statusCode,
  ).toBe(200);

  expect((await getPins(owner, orgId)).json().items.map((i: { id: string }) => i.id)).toEqual([
    botOrgA,
  ]);
  expect((await getPins(owner, orgB)).json().items.map((i: { id: string }) => i.id)).toEqual([
    botOrgB,
  ]);
  expect((await getPins(member.req, orgId)).json().items.map((i: { id: string }) => i.id)).toEqual([
    memberConv,
    botOrgA,
  ]);
  expect((await getPins(member.req, orgB)).json()).toEqual({ total: 0, items: [] });

  // Owner unpinning botOrgA does not affect member's pin.
  expect((await putPin("bot", botOrgA, { pinned: false }, owner, orgId)).statusCode).toBe(200);
  expect((await getPins(owner, orgId)).json()).toEqual({ total: 0, items: [] });
  expect((await getPins(member.req, orgId)).json().total).toBe(2);
});

it("excludes hidden bots and archived conversations without leaking names, and restores them when visible again", async () => {
  const bob = await person("bob", "member");
  const sharedBot = await createBot("Confidential Bot", { visibility: "org" });
  const bobChat = await createChat(sharedBot, bob.req, orgId, "Bob's Confidential Chat");

  const botPin = await putPin("bot", sharedBot, { pinned: true }, bob.req);
  const convPin = await putPin("conversation", bobChat, { pinned: true }, bob.req);
  expect(botPin.statusCode).toBe(200);
  expect(convPin.statusCode).toBe(200);

  // Hide the Bot from Bob by narrowing visibility to private.
  const hide = await owner({
    method: "PATCH",
    url: `${base}/agents/${sharedBot}`,
    payload: { visibility: "private" },
  });
  expect(hide.statusCode, hide.body).toBe(200);

  const hiddenRead = await getPins(bob.req);
  expect(hiddenRead.statusCode).toBe(200);
  expect(hiddenRead.json()).toEqual({ total: 0, items: [] });
  expect(hiddenRead.body).not.toContain("Confidential");
  expect(hiddenRead.body).not.toContain(sharedBot);
  expect(hiddenRead.body).not.toContain(bobChat);
  expect((await putPin("bot", sharedBot, { pinned: true }, bob.req)).statusCode).toBe(404);
  expect((await putPin("conversation", bobChat, { pinned: true }, bob.req)).statusCode).toBe(404);

  // Restore visibility to Bob via members visibility: both pins reappear in their original order.
  const restore = await owner({
    method: "PATCH",
    url: `${base}/agents/${sharedBot}`,
    payload: { visibility: "members", memberIds: [bob.id] },
  });
  expect(restore.statusCode, restore.body).toBe(200);
  const restoredRead = (await getPins(bob.req)).json();
  expect(restoredRead.total).toBe(2);
  expect(
    restoredRead.items.map((i: { id: string; pinnedAt: string }) => [i.id, i.pinnedAt]),
  ).toEqual([
    [bobChat, convPin.json().pinnedAt],
    [sharedBot, botPin.json().pinnedAt],
  ]);

  // Archive Bob's conversation: excluded from pins and cannot be pinned while archived.
  const arch = await bob.req({
    method: "PATCH",
    url: `${base}/conversations/${bobChat}`,
    payload: { archived: true },
  });
  expect(arch.statusCode, arch.body).toBe(200);
  const afterArch = (await getPins(bob.req)).json();
  expect(afterArch.total).toBe(1);
  expect(afterArch.items.map((i: { id: string }) => i.id)).toEqual([sharedBot]);
  expect((await putPin("conversation", bobChat, { pinned: true }, bob.req)).statusCode).toBe(404);

  // Unarchive: conversation pin reappears with its original pinnedAt.
  const unarch = await bob.req({
    method: "PATCH",
    url: `${base}/conversations/${bobChat}`,
    payload: { archived: false },
  });
  expect(unarch.statusCode, unarch.body).toBe(200);
  const afterUnarch = (await getPins(bob.req)).json();
  expect(afterUnarch.total).toBe(2);
  expect(afterUnarch.items[0]).toMatchObject({
    kind: "conversation",
    id: bobChat,
    pinnedAt: convPin.json().pinnedAt,
  });
});

it("purges pins on bot deletion, conversation deletion, member removal/leave, and org deletion", async () => {
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const orgB = await createOrg(owner, "survivor-org");
  await enableModelProviders(k, orgB);
  await testMembers(db).add(orgB, bob.id, "member", ownerId);

  const bot1 = await createBot("Bot 1", { visibility: "org" });
  const bot2 = await createBot("Bot 2", { visibility: "org" });
  const botOrgB = await createBot("Org B Bot", { org: orgB, visibility: "org" });

  const conv1 = await createChat(bot1, owner, orgId, "Conv 1");
  const conv2 = await createChat(bot2, bob.req, orgId, "Conv 2");
  const bobDirect = await createDirectChat(bob.req, orgId);

  expect((await putPin("bot", bot1, { pinned: true }, owner)).statusCode).toBe(200);
  expect((await putPin("bot", bot1, { pinned: true }, bob.req)).statusCode).toBe(200);
  expect((await putPin("conversation", conv1, { pinned: true }, owner)).statusCode).toBe(200);
  expect((await putPin("bot", bot2, { pinned: true }, bob.req)).statusCode).toBe(200);
  expect((await putPin("bot", bot2, { pinned: true }, carol.req)).statusCode).toBe(200);
  expect((await putPin("conversation", conv2, { pinned: true }, bob.req)).statusCode).toBe(200);
  expect((await putPin("conversation", bobDirect, { pinned: true }, bob.req)).statusCode).toBe(200);
  expect((await putPin("bot", botOrgB, { pinned: true }, bob.req, orgB)).statusCode).toBe(200);

  // 1. Delete conversation conv1 -> its pin row is purged immediately.
  expect(
    (await owner({ method: "DELETE", url: `${base}/conversations/${conv1}` })).statusCode,
  ).toBe(204);
  expect(await rawPinCount({ orgId, targetId: conv1 })).toBe(0);

  // 2. Soft-delete bot1 -> bot1's pin rows for both owner and bob (and any chat pins of bot1) are purged.
  const conv1b = await createChat(bot1, bob.req, orgId, "Bob Conv 1");
  expect((await putPin("conversation", conv1b, { pinned: true }, bob.req)).statusCode).toBe(200);
  expect((await owner({ method: "DELETE", url: `${base}/agents/${bot1}` })).statusCode).toBe(204);
  expect(await rawPinCount({ orgId, targetId: bot1 })).toBe(0);
  expect(await rawPinCount({ orgId, targetId: conv1b })).toBe(0);

  // 3. Remove bob from orgId -> bob's pins in orgId are purged, bob's pin in orgB & carol's pin in orgId stay.
  expect((await owner({ method: "DELETE", url: `${base}/members/${bob.id}` })).statusCode).toBe(
    204,
  );
  expect(await rawPinCount({ orgId, accountId: bob.id })).toBe(0);
  expect(await rawPinCount({ orgId: orgB, accountId: bob.id })).toBe(1);
  expect(await rawPinCount({ orgId, accountId: carol.id })).toBe(1);

  // 4. Carol leaves orgId -> carol's pins in orgId are purged.
  expect((await carol.req({ method: "POST", url: `${base}/leave` })).statusCode).toBe(204);
  expect(await rawPinCount({ orgId, accountId: carol.id })).toBe(0);

  // 5. Delete orgId -> owner's remaining pins in orgId are purged while orgB's pins survive.
  expect((await putPin("bot", bot2, { pinned: true }, owner)).statusCode).toBe(200);
  expect(await rawPinCount({ orgId })).toBe(1);
  const delOrg = await owner({ method: "DELETE", url: `${base}` });
  expect(delOrg.statusCode, delOrg.body).toBe(204);
  expect(await rawPinCount({ orgId })).toBe(0);
  expect(await rawPinCount({ orgId: orgB })).toBe(1);
});

it("purges pins on super-admin bot deletion and preserves peers' pins across owner offboarding", async () => {
  const successor = await person("successor", "owner");
  const member = await person("member", "member");
  const sharedBot = await createBot("Admin Deleted Bot", { visibility: "org" });
  const survivingBot = await createBot("Transferred Bot", { visibility: "org" });
  const directConv = await createDirectChat(owner, orgId);

  expect((await putPin("bot", sharedBot, { pinned: true }, member.req)).statusCode).toBe(200);
  expect((await putPin("bot", survivingBot, { pinned: true }, owner)).statusCode).toBe(200);
  expect((await putPin("bot", survivingBot, { pinned: true }, member.req)).statusCode).toBe(200);
  expect((await putPin("conversation", directConv, { pinned: true }, owner)).statusCode).toBe(200);

  // Super-admin platform deletion purges pins for the deleted Bot too.
  const adminDel = await owner({ method: "DELETE", url: `/api/v1/admin/agents/${sharedBot}` });
  expect(adminDel.statusCode, adminDel.body).toBe(204);
  expect(await rawPinCount({ orgId, targetId: sharedBot })).toBe(0);

  // Offboarding the original owner transfers the reserved direct agent and shared Bot, purges the
  // departed owner's pins, and leaves the surviving member's pin on the shared Bot intact.
  await testMembers(db).remove(orgId, ownerId, successor.id);
  expect(await rawPinCount({ orgId, accountId: ownerId })).toBe(0);
  const memberPins = (await getPins(member.req)).json();
  expect(memberPins.total).toBe(1);
  expect(memberPins.items[0]).toMatchObject({ kind: "bot", id: survivingBot });
});

it("pins external target conversations only while their target extension serves the org", async () => {
  await enableExtensions(db, orgId, "fake-conversation-target");
  const extConvId = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id: extConvId,
      org_id: orgId,
      account_id: ownerId,
      kind: "external",
      source: "web",
      title: "Local Codex Session",
      external: JSON.stringify({
        extension: "fake-conversation-target",
        targetKey: "codex",
        label: "Codex",
      }),
      external_state: "running",
    })
    .execute();

  const pinned = await putPin("conversation", extConvId, { pinned: true });
  expect(pinned.statusCode, pinned.body).toBe(200);
  const list = (await getPins()).json();
  expect(list.total).toBe(1);
  expect(list.items[0]).toMatchObject({
    kind: "conversation",
    id: extConvId,
    conversation: {
      id: extConvId,
      entry: "target",
      title: "Local Codex Session",
      activity: "running",
      agent: null,
      external: {
        extension: "fake-conversation-target",
        targetKey: "codex",
        label: "Codex",
        state: "running",
      },
    },
  });

  // Turning the target extension off excludes the pinned external conversation and blocks new pins.
  await setFixtureExtensionEnabled(k, db, orgId, "fake-conversation-target", false);
  expect((await getPins()).json()).toEqual({ total: 0, items: [] });
  expect((await putPin("conversation", extConvId, { pinned: true })).statusCode).toBe(404);
});

it("enforces the pin limit on visible pins without blocking idempotent repeats or hidden slots", async () => {
  const bob = await person("bob", "member");
  const botIds: string[] = [];
  // Seed 52 shared bots directly for speed.
  for (let i = 0; i < 52; i++) {
    const id = randomUUID();
    botIds.push(id);
    await db
      .insertInto("agents")
      .values({
        id,
        org_id: orgId,
        owner_account_id: ownerId,
        visibility: "org",
        current_version: 1,
      })
      .execute();
    await db
      .insertInto("agent_versions")
      .values({
        agent_id: id,
        version: 1,
        definition: JSON.stringify({ name: `Bot ${i}`, instructions: "", model }),
        created_by: ownerId,
      })
      .execute();
  }

  for (let i = 0; i < 50; i++) {
    const res = await putPin("bot", botIds[i] as string, { pinned: true }, bob.req);
    expect(res.statusCode, res.body).toBe(200);
  }
  expect((await getPins(bob.req)).json().total).toBe(50);

  // Repeating pinned: true on an already-pinned item still succeeds at the cap.
  const repeat = await putPin("bot", botIds[0] as string, { pinned: true }, bob.req);
  expect(repeat.statusCode, repeat.body).toBe(200);

  // 51st distinct visible pin fails with 409 sidebar_pin.limit_reached.
  const over = await putPin("bot", botIds[50] as string, { pinned: true }, bob.req);
  expect(over.statusCode, over.body).toBe(409);
  expect(over.json().error).toMatchObject({
    code: "sidebar_pin.limit_reached",
    details: [{ limit: 50 }],
  });

  // Hiding one pinned Bot frees a visible slot so Bob is not stuck behind a phantom pin.
  expect(
    (
      await owner({
        method: "PATCH",
        url: `${base}/agents/${botIds[0]}`,
        payload: { visibility: "private" },
      })
    ).statusCode,
  ).toBe(200);
  expect((await getPins(bob.req)).json().total).toBe(49);
  expect((await putPin("bot", botIds[50] as string, { pinned: true }, bob.req)).statusCode).toBe(
    200,
  );
  expect((await getPins(bob.req)).json().total).toBe(50);

  // Unpinning one frees a slot for the 52nd Bot.
  expect((await putPin("bot", botIds[1] as string, { pinned: false }, bob.req)).statusCode).toBe(
    200,
  );
  expect((await putPin("bot", botIds[51] as string, { pinned: true }, bob.req)).statusCode).toBe(
    200,
  );
  expect((await getPins(bob.req)).json().total).toBe(50);
});
