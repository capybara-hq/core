import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AutomationsService } from "../../src/automations/automations.service.js";
import { assertAgent, assertOwnAgent } from "../../src/channels/connections/access.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { ApiError } from "../../src/errors.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PlatformActor } from "../../src/platform/actor.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import {
  createOrg,
  enableDeviceProviders,
  enableModelProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel, db: KernelSchemaDb;
let orgId: string, base: string, owner: Req, ownerId: string;
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "direct-device-"));
  const device = fileURLToPath(
    new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
  );
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        directChat: true,
        roles: ["api"],
        db: { rls: "enforce" },
        ...MODEL_PLUGINS_CONFIG,
        extensions: [...MODEL_PLUGINS_CONFIG.extensions, device],
        extensionConfig: { ...MODEL_PLUGINS_CONFIG.extensionConfig, "device-fake": { root } },
      },
    ),
  );
  db = kernelDb(createDb(pg.url, 4));
});
afterAll(async () => {
  await k?.close();
  if (root) await rm(root, { recursive: true, force: true });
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
});
const get = (path: string, req = owner) => req({ method: "GET", url: `${base}/${path}` });
const post = (path: string, payload: object, req = owner) =>
  req({ method: "POST", url: `${base}/${path}`, payload });
const send = (payload: object, req = owner) => post("conversations/first-message", payload, req);
const direct = () => ({
  direct: true,
  devicePolicy: "none",
  permission: { profile: "request-approval" },
  message: { text: "hello", clientMessageId: randomUUID() },
});
const identities = () =>
  db
    .selectFrom("agents")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("is_direct", "=", true)
    .execute();
const model = { provider: "model-fake", model: "fake-1" };

it("keeps committed receipts and history readable during rollback, blocking new execution", async () => {
  const config = k.app.get(KernelConfigService);
  const off = { ...config.get(), directChat: false };
  const toggle = vi.spyOn(config, "get");
  const denied = (r: Awaited<ReturnType<Req>>) => {
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.code).toBe("conversation.direct_disabled");
  };
  try {
    toggle.mockReturnValue(off);
    expect((await get("direct-chat")).json()).toEqual({
      available: false,
      enabled: false,
      reason: "disabled",
      model: null,
      repair: null,
      connectors: [],
    });
    expect((await get("readiness")).json()).not.toHaveProperty("directChat");
    denied(await send(direct()));
    expect(await identities()).toHaveLength(0);
    toggle.mockReturnValue({ ...off, directChat: true });
    await enableModelProviders(k, orgId);
    expect((await get("readiness")).json().directChat).toBe("enabled");
    const body = direct();
    const created = await send(body);
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().conversation.id;
    const path = `conversations/${id}`;
    toggle.mockReturnValue(off);
    expect((await get("readiness")).json().directChat).toBe("history");
    expect(
      (await get("readiness", (await person("other", "member")).req)).json(),
    ).not.toHaveProperty("directChat");
    const receipt = await send(body);
    expect(receipt.statusCode, receipt.body).toBe(200);
    expect(receipt.json()).toMatchObject({
      conversation: { id, directReadOnly: true },
      event: created.json().event,
    });
    expect((await get(path)).json().conversation.directReadOnly).toBe(true);
    denied(await send(direct()));
    denied(await post(`${path}/messages`, { text: "new turn" }));
    denied(await post(`${path}/compact`, {}));
    denied(
      await owner({
        method: "PATCH",
        url: `${base}/${path}/permissions`,
        payload: { profile: "request-approval", expectedRevision: 1 },
      }),
    );
    const rename = await owner({
      method: "PATCH",
      url: `${base}/${path}`,
      payload: { title: "Preserved", archived: true },
    });
    expect(rename.statusCode, rename.body).toBe(200);
    expect(rename.json().conversation.directReadOnly).toBe(true);
    expect((await get("conversations?archived=1&q=Preserved&withTotal=true")).json().total).toBe(1);
    toggle.mockReturnValue({ ...off, directChat: true });
    expect((await get(path)).json().conversation.directReadOnly).toBeUndefined();
    expect((await post(`${path}/messages`, { text: "restored" })).statusCode).toBe(202);
    toggle.mockReturnValue(off);
    const remove = { method: "DELETE" as const, url: `${base}/${path}` };
    const stranger = await person("stranger", "member");
    expect((await stranger.req(remove)).statusCode).toBe(404);
    expect((await owner(remove)).statusCode).toBe(204);
    expect((await get(path)).statusCode).toBe(404);
    expect((await get("readiness")).json()).not.toHaveProperty("directChat");
  } finally {
    toggle.mockRestore();
  }
});

async function startDirect() {
  await enableModelProviders(k, orgId);
  const body = direct();
  const res = await send({
    ...body,
    message: { ...body.message, model: { ...model, model: "fake-2" } },
  });
  expect(res.statusCode, res.body).toBe(201);
  const row = (await identities())[0];
  if (!row) throw new Error("Missing direct identity");
  return { conversationId: res.json().conversation.id as string, agentId: row.id };
}

it("makes hidden and unknown IDs indistinguishable on direct automation writes", async () => {
  const { conversationId, agentId } = await startDirect();
  const probe = async (candidate: string) => {
    try {
      await withOrgScope(orgId, () =>
        k.app.get(AutomationsService).create(
          orgId,
          ownerId,
          { caller: { kind: "conversation", conversationId }, approvedBy: "none" },
          {
            agentId: candidate,
            mode: "conversation",
            conversationId,
            name: "Digest",
            prompt: "Summarize",
            trigger: { kind: "cron", expr: "0 9 * * *" },
            timeZone: "UTC",
          },
        ),
      );
    } catch (e) {
      if (e instanceof ApiError) return { code: e.code, message: e.message, details: e.details };
      throw e;
    }
    throw new Error("Unexpected automation");
  };
  const missing = await probe(randomUUID());
  expect(missing.details).toMatchObject([{ reason: "device_policy_none" }]);
  expect(await probe(agentId)).toEqual(missing);
});

it("reports direct capabilities and the selected model without a Bot identity in platform.me", async () => {
  const { conversationId, agentId } = await startDirect();
  const op = k.app.get(PlatformOperations).get("platform.me");
  if (!op) throw new Error("Missing platform.me");
  const me = await withOrgScope(orgId, () =>
    op.run(
      {},
      {
        orgId,
        agentId,
        conversationId,
        actorAccountId: ownerId,
        runId: randomUUID(),
        signal: new AbortController().signal,
      },
    ),
  );
  expect(me).toMatchObject({
    entry: "direct",
    model: { ...model, model: "fake-2" },
    tools: expect.any(Array),
    skills: expect.any(Array),
    sandbox: { enabled: false },
  });
  expect(JSON.stringify(me)).not.toContain(agentId);
  for (const key of ["id", "name", "version", "profile", "visibility"])
    expect(me).not.toHaveProperty(key);
});

it("creates nothing for previews, missing models, mixed fields, bad input or no live owner", async () => {
  const guest = await person("guest", "guest");
  expect((await get("direct-chat")).json()).toMatchObject({
    available: false,
    reason: "no_model",
    model: null,
    repair: "/admin/capabilities/models",
  });
  expect((await get("direct-chat", guest.req)).json()).toMatchObject({
    available: false,
    repair: expect.stringMatching(/^contact_/),
  });
  const admin = await person("org-admin", "admin");
  expect((await get("direct-chat", admin.req)).json()).toMatchObject({
    repair: "/capabilities/models",
  });
  expect((await send(direct())).body).toContain("agent.model_unavailable");
  await enableModelProviders(k, orgId);
  const ready = await get("direct-chat", guest.req);
  expect(ready.json()).toMatchObject({ available: true, model, connectors: [] });
  for (const fields of [
    { agentId: "some" },
    { target: { extension: "a", targetKey: "b" } },
    { devicePolicy: undefined },
    { devicePolicy: "auto" },
    { deviceId: "x" },
    { mode: "x" },
    { permission: undefined },
  ]) {
    const bad = await send({ ...direct(), ...fields }, guest.req);
    expect(bad.statusCode, bad.body).toBeGreaterThanOrEqual(400);
  }
  const bad = await send(
    { ...direct(), message: { ...direct().message, model: { ...model, model: "unknown" } } },
    guest.req,
  );
  expect(bad.body).toContain("agent.model_unavailable");
  expect(await identities()).toEqual([]);
  await db
    .updateTable("accounts")
    .set({ erasure_requested: true })
    .where("id", "=", ownerId)
    .execute();
  expect((await get("direct-chat", guest.req)).json()).toMatchObject({
    available: false,
    reason: "no_owner",
  });
  expect((await send(direct(), guest.req)).statusCode).toBe(409);
  await db
    .updateTable("accounts")
    .set({ erasure_requested: false, status: "disabled" })
    .where("id", "=", ownerId)
    .execute();
  const refused = await send(direct(), guest.req);
  expect(refused.statusCode, refused.body).toBe(409);
  expect(await identities()).toEqual([]);
});

it("rechecks membership under the org lock and rolls back a failed initialization", async () => {
  await enableModelProviders(k, orgId);
  const guest = await person("guest", "guest");
  const profiles = k.app.get(PermissionProfilesService);
  const failure = vi
    .spyOn(profiles, "initialize")
    .mockRejectedValueOnce(new Error("failed initialization"));
  try {
    expect((await send(direct(), guest.req)).statusCode).toBe(500);
    expect(failure).toHaveBeenCalled();
    expect(await identities()).toEqual([]);
  } finally {
    failure.mockRestore();
  }
  const providers = k.app.get(ProviderRegistry);
  const list = providers.list.bind(providers);
  const revoke = vi.spyOn(providers, "list").mockImplementationOnce(async (...args) => {
    const result = await list(...args);
    await db
      .deleteFrom("memberships")
      .where("org_id", "=", orgId)
      .where("account_id", "=", guest.id)
      .execute();
    return result;
  });
  try {
    const denied = await send(direct(), guest.req);
    expect([403, 404], denied.body).toContain(denied.statusCode);
    expect(revoke).toHaveBeenCalled();
    expect(await identities()).toEqual([]);
  } finally {
    revoke.mockRestore();
  }
});

it("serializes two members and duplicate sends and transfers only the hidden FK", async () => {
  await enableModelProviders(k, orgId);
  const a = await person("guest", "guest"),
    b = await person("member", "member");
  const body = direct();
  const other = { ...body, message: { ...body.message, model: { ...model, model: "fake-2" } } };
  const [one, two, three] = await Promise.all([
    send(body, a.req),
    send(other, b.req),
    send(body, a.req),
  ]);
  expect([one.statusCode, three.statusCode].sort(), one.body + three.body).toEqual([200, 201]);
  expect(two.statusCode, two.body).toBe(201);
  expect(three.json().events).toEqual(one.json().events);
  expect(two.json().conversation.selection.model.model).toBe("fake-2");
  expect(one.json().conversation).toMatchObject({
    entry: "direct",
    agentId: null,
    devicePolicy: "none",
    selection: { model },
  });
  const rows = await identities();
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (!row) throw new Error("Missing direct identity");
  expect(row).toMatchObject({ owner_account_id: ownerId, current_version: 1, visibility: "org" });
  const versions = await db
    .selectFrom("agent_versions")
    .selectAll()
    .where("agent_id", "=", row.id)
    .execute();
  expect(versions).toHaveLength(1);
  expect(versions[0]?.definition).toMatchObject({ model, toolPolicies: {}, disabledTools: [] });
  const events = await db
    .selectFrom("audit_events")
    .selectAll()
    .where("action", "=", "conversation.direct_provisioned")
    .execute();
  expect(events).toHaveLength(1);
  expect([a.id, b.id]).toContain(events[0]?.actor_account_id);
  expect(JSON.stringify(events)).not.toContain(row.id);
  const id = one.json().conversation.id;
  expect(
    await withOrgScope(orgId, () =>
      k.app
        .get(PlatformActor)
        .facts({ orgId, accountId: a.id, agentId: row.id, conversationId: id }),
    ),
  ).toMatchObject({ role: "guest", isSuperAdmin: false, agentPrivateToActor: false });
  expect((await get(`conversations/${id}`, b.req)).statusCode).toBe(404);
  const retry = vi
    .spyOn(k.app.get(ProviderRegistry), "list")
    .mockRejectedValue(new Error("offline"));
  try {
    expect((await send(body, a.req)).json().events).toEqual(one.json().events);
    for (const change of [
      other,
      { ...body, message: { ...body.message, text: "changed" } },
      { ...body, permission: { profile: "approve-for-me" } },
      { ...body, devicePolicy: "selected", deviceId: "missing" },
      { ...body, direct: undefined, agentId: "another" },
    ]) {
      expect((await send(change, a.req)).statusCode).toBe(409);
    }
    expect(retry).not.toHaveBeenCalled();
  } finally {
    retry.mockRestore();
  }
  await db
    .updateTable("conversations")
    .set({ create_request_hash: null })
    .where("id", "=", id)
    .execute();
  expect((await send(body, a.req)).statusCode).toBe(409);
  const next = await person("next", "owner");
  await testMembers(db).remove(orgId, ownerId, next.id);
  expect(await identities()).toMatchObject([
    { id: row.id, owner_account_id: next.id, needs_reassignment: false },
  ]);
});

it("hides explicit IDs, counts, profiles and versions even from the owner and tokens", async () => {
  await enableModelProviders(k, orgId);
  const sent = await send(direct());
  expect(sent.statusCode, sent.body).toBe(201);
  const id = (await identities())[0]?.id;
  if (!id) throw new Error("Missing direct identity");
  await expect(assertAgent({ db }, orgId, id)).rejects.toMatchObject({ code: "agent.not_found" });
  await expect(assertOwnAgent({ db }, orgId, id, ownerId)).rejects.toMatchObject({
    code: "agent.not_found",
  });
  const conv = sent.json().conversation.id;
  for (const path of [
    "agents",
    "readiness",
    `conversations/${conv}`,
    `conversations/${conv}/events`,
    "conversations?withFacets=true",
    "conversations/groups",
  ]) {
    const res = await get(path);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(id);
  }
  expect((await get("readiness")).json().agents).toBe(0);
  expect((await get(`conversations?agentId=${id}`)).json().conversations).toEqual([]);
  for (const suffix of ["", "/versions", "/skills", "/mentionable-connectors", "/avatar"]) {
    const res = await get(`agents/${id}${suffix}`);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.body).toEqual((await get(`agents/${randomUUID()}${suffix}`)).body);
  }
  expect((await owner({ method: "GET", url: `/api/v1/admin/agents/${id}` })).statusCode).toBe(404);
  expect((await owner({ method: "DELETE", url: `${base}/agents/${id}` })).statusCode).toBe(404);
  expect((await post("conversations", { agentId: id })).statusCode).toBe(404);
  expect((await send({ ...direct(), direct: undefined, agentId: id })).statusCode).toBe(404);
  const { token } = await apiTokensFor(db).createPersonal(ownerId, { name: "test" });
  const pat = (path: string) =>
    k.http.inject({
      method: "GET",
      url: `${base}/${path}`,
      headers: { authorization: `Bearer ${token}` },
    });
  expect((await pat("direct-chat")).statusCode).toBe(403);
  expect((await pat(`agents/${id}`)).statusCode).toBe(404);
  const service = await apiTokensFor(db).createService(orgId, {
    name: "service",
    role: "admin",
    createdBy: ownerId,
  });
  const serviceGet = (path: string) =>
    k.http.inject({
      method: "GET",
      url: `${base}/${path}`,
      headers: { authorization: `Bearer ${service.token}` },
    });
  expect((await serviceGet("agents")).json().agents).toEqual([]);
  expect((await serviceGet(`agents/${id}`)).statusCode).toBe(404);
  expect((await get(`automations/grantable-tools?agentId=${id}`)).statusCode).toBe(404);
  const delegation = await post("agents", {
    visibility: "private",
    definition: {
      name: "Caller",
      model,
      subagents: { agents: [{ agentId: id, as: "helper", description: "Help" }] },
    },
  });
  expect(delegation.body).toContain("agent_not_available");
  const draft = direct();
  const cited = await send({
    ...draft,
    message: { ...draft.message, text: "see \ufffc", tokens: [{ type: "conversation", id: conv }] },
  });
  expect(cited.statusCode, cited.body).toBe(201);
  expect(cited.body).toContain("User: hello");
  expect(cited.body).not.toContain("with the agent");
  expect(cited.body).not.toContain(id);
  const follow = await post(`conversations/${conv}/messages`, {
    text: "again",
    model: { ...model, model: "fake-2" },
  });
  expect(follow.statusCode, follow.body).toBeLessThan(300);
  const back = await post(`conversations/${conv}/messages`, { text: "back", model });
  expect(back.statusCode, back.body).toBeLessThan(300);
  expect((await get(`conversations/${conv}`)).json().conversation.selection.model).toEqual(model);
});

it("keeps a selected computer direct and rechecks ownership at commit", async () => {
  await enableModelProviders(k, orgId);
  await enableDeviceProviders(k, orgId);
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: ownerId,
      provider: "device-fake",
      name: "Personal",
    })
    .execute();
  const choose = vi.spyOn(k.app.get(ConversationDevices), "forNew");
  const profiles = k.app.get(PermissionProfilesService);
  const original = profiles.lockInitial.bind(profiles);
  let competingWrite: unknown;
  const lock = vi.spyOn(profiles, "lockInitial").mockImplementationOnce(async (...args) => {
    // A different connection must not be able to change the owner during initialization.
    competingWrite = await db
      .selectFrom("devices")
      .select("id")
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .noWait()
      .executeTakeFirst()
      .catch((e: unknown) => e);
    return original(...args);
  });
  try {
    const body = { ...direct(), devicePolicy: "selected", deviceId };
    const a = await send(body);
    expect(a.statusCode, a.body).toBe(201);
    expect(competingWrite).toMatchObject({ code: "55P03" });
    expect(a.json().conversation).toMatchObject({
      entry: "direct",
      deviceId,
      devicePolicy: "selected",
    });
    const guest = await person("guest", "guest");
    choose.mockResolvedValueOnce(deviceId);
    expect((await send(body, guest.req)).statusCode).toBe(404);
    expect((await get("conversations/groups?entry=direct")).json().groups).toMatchObject([
      { total: 1, conversations: [{ entry: "direct", deviceId }] },
    ]);
    expect((await get("conversations/groups?entry=bot")).json().groups).toEqual([]);
  } finally {
    lock.mockRestore();
    choose.mockRestore();
  }
});

it("keeps old unbound Bots distinct and ranks and counts only the selected entry before paging", async () => {
  await enableModelProviders(k, orgId);
  const platform = (agentId: string, conversationId: string) =>
    withOrgScope(orgId, () =>
      k.app.get(PlatformActor).facts({ orgId, accountId: ownerId, agentId, conversationId }),
    );
  const botIds = [];
  for (const name of ["Direct chat", "Helper"]) {
    const bot = await post("agents", {
      visibility: "private",
      definition: {
        name,
        model,
        instructions: "Privileged private instructions",
        toolPolicies: { Bash: "deny" },
      },
    });
    expect(bot.statusCode, bot.body).toBe(201);
    const agentId = bot.json().agent.id;
    botIds.push(agentId);
    await db
      .insertInto("tool_grants")
      .values({
        org_id: orgId,
        account_id: ownerId,
        agent_id: agentId,
        tool_key: "Platform",
        spec_hash: "privileged",
      })
      .execute();
    for (let i = 0; i < 2; i++) {
      const privileged = await send({ ...direct(), direct: undefined, agentId });
      expect(privileged.statusCode).toBe(201);
      expect((await platform(agentId, privileged.json().conversation.id)).agentPrivateToActor).toBe(
        true,
      );
    }
  }
  for (let i = 0; i < 3; i++) expect((await send(direct())).statusCode).toBe(201);
  const hidden = (await identities())[0]?.id;
  if (!hidden) throw new Error("Missing direct identity");
  expect(
    await db.selectFrom("tool_grants").selectAll().where("agent_id", "=", hidden).execute(),
  ).toEqual([]);
  const version = await db
    .selectFrom("agent_versions")
    .select("definition")
    .where("agent_id", "=", hidden)
    .executeTakeFirstOrThrow();
  expect(version.definition).toMatchObject({
    toolPolicies: {},
    instructions: expect.not.stringContaining("Privileged"),
  });
  const page = async (q: string) =>
    (await get(`conversations/groups?perGroup=1&limit=1&entry=${q}`)).json();
  const first = await page("bot");
  expect(first.groups).toMatchObject([
    { entry: "bot", total: 2, more: true, conversations: [{ entry: "bot", agentId: botIds[1] }] },
  ]);
  expect(first.recentAgentIds).toEqual(botIds.toReversed());
  const second = await page(`bot&after=${first.next}`);
  expect(second.groups).toMatchObject([{ total: 2, conversations: [{ agentId: botIds[0] }] }]);
  expect(second.next).toBeNull();
  const d = await page("direct");
  expect(d.groups).toMatchObject([
    { total: 3, entry: "direct", conversations: [{ entry: "direct", agent: null, agentId: null }] },
  ]);
  expect(d.recentAgentIds).toEqual([]);
  const group = d.groups[0];
  expect((await platform(hidden, group.conversations[0].id)).agentPrivateToActor).toBe(false);
  const more = await get(`conversations?entry=direct&locationKey=${group.key}&after=${group.next}`);
  expect(more.json().conversations).toHaveLength(2);
  expect((await get("conversations?entry=direct&withTotal=true&limit=1")).json().total).toBe(3);
  expect((await get("conversations?entry=target&withTotal=true")).json().total).toBe(0);
});
