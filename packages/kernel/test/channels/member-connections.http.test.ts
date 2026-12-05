// Members and channel connections (workspace nav spec §4.1, acceptance item #54): a member lists
// every connection of the org but sees the config of only the ones they made, connects agents
// they own, changes only their own connections and never sets the unbound policy or webhook
// inbound; the org's channelsMemberConnect switch stops member writes except disabling or
// removing their own connections (which keep running), a member edits a connection only while its
// agent is theirs, and an API token may only turn the switch off. Members also read the Plugins page (catalog, extensions,
// projected; spec §4.2).
import { fileURLToPath } from "node:url";
import {
  type FakeChannelServer,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const SECRET = "app-secret-member-5b7d";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let im: FakeChannelServer;
let owner: Req;
let alice: Req;
let bob: Req;
let guest: Req;
let other: Req;
let orgId: string;
let otherOrgId: string;
let ownerAgent: string;
let aliceAgent: string;
let bobAgent: string;
let aliceId: string;
let adminConnection: string;
let ownerId: string;
let tokens: ApiTokenService;

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

type Conn = {
  id: string;
  name: string;
  config: Record<string, unknown>;
  secrets: { path: string; set: boolean }[];
  webhookUrl: string | null;
  botUserId: string | null;
  createdBy: string | null;
  setupGuide: unknown;
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  im = await startFakeChannelServer();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CHAN_MINI],
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        channels: { scanIntervalMs: 100, leaseTtlMs: 10_000, retryBaseMs: 200 },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  const accounts = accountsFor(db);
  const o = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  const a = await accounts.createLocal({ login: "alice", password: PW, displayName: "Alice" });
  const b = await accounts.createLocal({ login: "bob", password: PW, displayName: "Bob" });
  const g = await accounts.createLocal({ login: "guest", password: PW, displayName: "Guest" });
  await accounts.createLocal({ login: "other", password: PW, displayName: "Other" });
  aliceId = a.id;
  ownerId = o.id;
  tokens = apiTokensFor(db);
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, a.id, "member", o.id);
  await testMembers(db).add(orgId, b.id, "member", o.id);
  await testMembers(db).add(orgId, g.id, "guest", o.id);
  alice = await session(k, "alice");
  bob = await session(k, "bob");
  guest = await session(k, "guest");
  other = await session(k, "other");
  otherOrgId = await createOrgWithProviders(k, other, "Elsewhere");
  ownerAgent = await createAgent(owner, orgId);
  aliceAgent = await createAgent(alice, orgId);
  bobAgent = await createAgent(bob, orgId);
  const on = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/chan-mini`,
    payload: { enabled: true },
  });
  expect(on.statusCode).toBe(200);
  const made = await owner({ method: "POST", url: base(), payload: body(ownerAgent, "Org bot") });
  expect(made.statusCode, made.body).toBe(201);
  adminConnection = (made.json() as { channel: Conn }).channel.id;
});

afterAll(async () => {
  await k?.close();
  await im?.stop();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const base = (org = orgId) => `/api/v1/orgs/${org}/channels`;
const body = (agentId: string, name: string, over: Record<string, unknown> = {}) => ({
  plugin: "chan-mini",
  name,
  agentId,
  config: { platformUrl: im.url, appId: "cli_1", appSecret: SECRET },
  ...over,
});
const list = async (req: Req) => {
  const res = await req({ method: "GET", url: base() });
  expect(res.statusCode).toBe(200);
  return (res.json() as { channels: Conn[] }).channels;
};
const connect = async (req: Req, agentId: string, name: string) => {
  const res = await req({ method: "POST", url: base(), payload: body(agentId, name) });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { channel: Conn }).channel;
};
const setSwitch = async (value: "on" | "off" | null) => {
  const res = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { channelsMemberConnect: value },
  });
  expect(res.statusCode).toBe(200);
};
const hidden = (c: Conn) => {
  expect(c.config).toEqual({});
  expect(c.secrets).toEqual([]);
  expect(c.webhookUrl).toBeNull();
  expect(c.botUserId).toBeNull();
  expect(c.setupGuide).toBeNull();
};

describe("members and channel connections", () => {
  it("a member connects an agent they own; the policy is the default", async () => {
    const mine = await connect(alice, aliceAgent, "Alice bot");
    expect(mine.createdBy).toBe(aliceId);
    expect(mine.config).toMatchObject({ appId: "cli_1" });
    expect(JSON.stringify(mine)).not.toContain(SECRET);
    const row = await db
      .selectFrom("channel_connections")
      .select(["unbound_policy", "inbound_mode"])
      .where("id", "=", mine.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ unbound_policy: "bind", inbound_mode: "long_connection" });
  });

  it("a member lists every connection; others' without config or secrets", async () => {
    const all = await list(alice);
    const org = all.find((c) => c.id === adminConnection) as Conn;
    hidden(org);
    expect(org.name).toBe("Org bot");
    const own = all.find((c) => c.createdBy === aliceId) as Conn;
    expect(own.config).toMatchObject({ appId: "cli_1" });
  });

  it("a member reads another person's connection projected", async () => {
    const res = await bob({ method: "GET", url: `${base()}/${adminConnection}` });
    expect(res.statusCode).toBe(200);
    hidden((res.json() as { channel: Conn }).channel);
  });

  it("a member cannot connect or move to an agent they do not own", async () => {
    const before = (await list(owner)).length;
    const res = await alice({ method: "POST", url: base(), payload: body(bobAgent, "Not mine") });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("channel.not_owner");
    expect((await list(owner)).length).toBe(before);
    const mine = (await list(alice)).find((c) => c.createdBy === aliceId) as Conn;
    const moved = await alice({
      method: "PATCH",
      url: `${base()}/${mine.id}`,
      payload: { agentId: bobAgent },
    });
    expect(moved.statusCode).toBe(403);
    expect(errCode(moved)).toBe("channel.not_owner");
  });

  it("a member cannot set the unbound policy or webhook inbound", async () => {
    const policy = await alice({
      method: "POST",
      url: base(),
      payload: body(aliceAgent, "Policy", { unboundPolicy: "anonymous" }),
    });
    expect(policy.statusCode).toBe(403);
    expect(errCode(policy)).toBe("channel.admin_only_field");
    const mine = (await list(alice)).find((c) => c.createdBy === aliceId) as Conn;
    const webhook = await alice({
      method: "PATCH",
      url: `${base()}/${mine.id}`,
      payload: { inboundMode: "webhook" },
    });
    expect(webhook.statusCode).toBe(403);
    expect(errCode(webhook)).toBe("channel.admin_only_field");
  });

  it("a member edits and deletes only their own connections", async () => {
    const edit = await alice({
      method: "PATCH",
      url: `${base()}/${adminConnection}`,
      payload: { name: "Taken over" },
    });
    expect(edit.statusCode).toBe(403);
    expect(errCode(edit)).toBe("channel.not_owner");
    const del = await bob({ method: "DELETE", url: `${base()}/${adminConnection}` });
    expect(del.statusCode).toBe(403);
    expect(errCode(del)).toBe("channel.not_owner");
    const own = await connect(bob, bobAgent, "Bob bot");
    const renamed = await bob({
      method: "PATCH",
      url: `${base()}/${own.id}`,
      payload: { name: "Bob bot 2" },
    });
    expect(renamed.statusCode).toBe(200);
    const gone = await bob({ method: "DELETE", url: `${base()}/${own.id}` });
    expect(gone.statusCode).toBe(204);
  });

  it("an admin still manages every connection", async () => {
    const mine = (await list(alice)).find((c) => c.createdBy === aliceId) as Conn;
    const seen = (await list(owner)).find((c) => c.id === mine.id) as Conn;
    expect(seen.config).toMatchObject({ appId: "cli_1" });
    const res = await owner({
      method: "PATCH",
      url: `${base()}/${mine.id}`,
      payload: { unboundPolicy: "anonymous" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("a guest is refused, and so is a member demoted to guest", async () => {
    expect((await guest({ method: "GET", url: base() })).statusCode).toBe(403);
    const made = await guest({ method: "POST", url: base(), payload: body(ownerAgent, "G") });
    expect(made.statusCode).toBe(403);
    const demote = async (role: "guest" | "member") => {
      const res = await owner({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/members/${aliceId}`,
        payload: { role },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await demote("guest");
    try {
      const res = await alice({ method: "POST", url: base(), payload: body(aliceAgent, "Again") });
      expect(res.statusCode).toBe(403);
      // the demoted member's connection stays, the admins manage it
      expect((await list(owner)).some((c) => c.createdBy === aliceId)).toBe(true);
    } finally {
      await demote("member");
    }
  });

  it("nothing crosses orgs", async () => {
    const res = await other({ method: "GET", url: base(otherOrgId) });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { channels: Conn[] }).channels).toEqual([]);
    const byId = await other({ method: "GET", url: `${base(otherOrgId)}/${adminConnection}` });
    expect(byId.statusCode).toBe(404);
    // not a member of the org: the org is not found for them
    const foreign = await other({ method: "GET", url: `${base()}/${adminConnection}` });
    expect(foreign.statusCode).toBe(404);
  });

  it("with the switch off a member cannot connect but keeps and may remove their connections", async () => {
    await setSwitch("off");
    try {
      const res = await bob({ method: "POST", url: base(), payload: body(bobAgent, "Off") });
      expect(res.statusCode).toBe(403);
      expect(errCode(res)).toBe("channel.member_connect_off");
      const mine = (await list(alice)).find((c) => c.createdBy === aliceId) as Conn;
      const gone = await alice({ method: "DELETE", url: `${base()}/${mine.id}` });
      expect(gone.statusCode).toBe(204);
      // an admin still connects
      await connect(owner, ownerAgent, "Admin while off");
    } finally {
      await setSwitch(null);
    }
    await connect(bob, bobAgent, "Back on");
  });
});

describe("a member's own connection after the switch or its agent changes", () => {
  const patch = (req: Req, id: string, payload: Record<string, unknown>) =>
    req({ method: "PATCH", url: `${base()}/${id}`, payload });

  it("with the switch off a member may only disable or delete their connection", async () => {
    const mine = await connect(alice, aliceAgent, "Alice while off");
    const aliceAgent2 = await createAgent(alice, orgId);
    await setSwitch("off");
    try {
      for (const payload of [
        { status: "active" },
        { name: "Renamed while off" },
        { config: { appSecret: "rotated-secret-1f3a" } },
        { agentId: aliceAgent2 },
        { status: "disabled", name: "Disabled and renamed" },
      ]) {
        const res = await patch(alice, mine.id, payload);
        expect(res.statusCode, JSON.stringify(payload)).toBe(403);
        expect(errCode(res)).toBe("channel.member_connect_off");
      }
      const ack = await alice({
        method: "POST",
        url: `${base()}/${mine.id}/guide-ack`,
        payload: { hash: "a".repeat(64) },
      });
      expect(ack.statusCode).toBe(403);
      expect(errCode(ack)).toBe("channel.member_connect_off");
      // the connection keeps running until someone disables it
      const row = await db
        .selectFrom("channel_connections")
        .select(["status", "name"])
        .where("id", "=", mine.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ status: "active", name: "Alice while off" });
      const off = await patch(alice, mine.id, { status: "disabled" });
      expect(off.statusCode, off.body).toBe(200);
      const gone = await alice({ method: "DELETE", url: `${base()}/${mine.id}` });
      expect(gone.statusCode).toBe(204);
    } finally {
      await setSwitch(null);
    }
  });

  it("after an admin moves it to an agent not theirs, the maker may only disable or delete it", async () => {
    const mine = await connect(alice, aliceAgent, "Alice moved");
    const moved = await patch(owner, mine.id, { agentId: ownerAgent });
    expect(moved.statusCode, moved.body).toBe(200);
    for (const payload of [
      { name: "Renamed after move" },
      { config: { appSecret: "rotated-secret-2c9e" } },
      { agentId: aliceAgent },
    ]) {
      const res = await patch(alice, mine.id, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(403);
      expect(errCode(res)).toBe("channel.not_owner");
    }
    const ack = await alice({
      method: "POST",
      url: `${base()}/${mine.id}/guide-ack`,
      payload: { hash: "a".repeat(64) },
    });
    expect(errCode(ack)).toBe("channel.not_owner");
    expect((await patch(alice, mine.id, { status: "disabled" })).statusCode).toBe(200);
    const again = await patch(alice, mine.id, { status: "active" });
    expect(again.statusCode).toBe(403);
    expect(errCode(again)).toBe("channel.not_owner");
    expect((await alice({ method: "DELETE", url: `${base()}/${mine.id}` })).statusCode).toBe(204);
  });

  it("when its agent is deleted, the maker may only disable or delete it (not_owner)", async () => {
    const agent = await createAgent(alice, orgId);
    const mine = await connect(alice, agent, "Alice agent gone");
    await db
      .updateTable("agents")
      .set({ deleted_at: new Date() })
      .where("id", "=", agent)
      .execute();
    const res = await patch(alice, mine.id, { name: "Renamed after delete" });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("channel.not_owner");
    expect((await patch(alice, mine.id, { status: "disabled" })).statusCode).toBe(200);
    expect((await alice({ method: "DELETE", url: `${base()}/${mine.id}` })).statusCode).toBe(204);
  });

  it("when the agent changes owner, the maker may no longer rotate or re-enable it", async () => {
    const agent = await createAgent(alice, orgId);
    const mine = await connect(alice, agent, "Alice handed over");
    await db
      .updateTable("agents")
      .set({ owner_account_id: ownerId })
      .where("id", "=", agent)
      .execute();
    const res = await patch(alice, mine.id, { config: { appSecret: "rotated-secret-7d21" } });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("channel.not_owner");
    expect((await patch(alice, mine.id, { status: "disabled" })).statusCode).toBe(200);
    expect((await alice({ method: "DELETE", url: `${base()}/${mine.id}` })).statusCode).toBe(204);
  });

  it("a member does not change the inbound mode of a webhook connection", async () => {
    const mine = await connect(alice, aliceAgent, "Alice webhook");
    // an admin turned webhook inbound on (chan-mini has no webhook support: set on the row)
    await db
      .updateTable("channel_connections")
      .set({ inbound_mode: "webhook" })
      .where("id", "=", mine.id)
      .execute();
    const res = await patch(alice, mine.id, { inboundMode: "long_connection" });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("channel.admin_only_field");
    expect((await alice({ method: "DELETE", url: `${base()}/${mine.id}` })).statusCode).toBe(204);
  });

  it("another person's connection shows whether it fails, not the error, and its agent only when visible", async () => {
    const privateAgent = await createAgent(owner, orgId);
    await db
      .updateTable("agents")
      .set({ visibility: "private" })
      .where("id", "=", privateAgent)
      .execute();
    const failing = await connect(owner, privateAgent, "Org failing");
    expect((await patch(owner, failing.id, { status: "disabled" })).statusCode).toBe(200);
    await db
      .updateTable("channel_connections")
      .set({ last_error: "invalid_auth: token for cli_1" })
      .where("id", "=", failing.id)
      .execute();
    const orgAgent = await createAgent(owner, orgId);
    await db.updateTable("agents").set({ visibility: "org" }).where("id", "=", orgAgent).execute();
    const shared = await connect(owner, orgAgent, "Org shared agent");
    type Seen = Conn & { agentId: string | null; lastError: string | null; hasError: boolean };
    const seen = async (req: Req, id: string) => {
      const res = await req({ method: "GET", url: `${base()}/${id}` });
      expect(res.statusCode).toBe(200);
      return (res.json() as { channel: Seen }).channel;
    };
    const asMember = await seen(alice, failing.id);
    expect(asMember).toMatchObject({ agentId: null, lastError: null, hasError: true });
    expect(JSON.stringify(await list(alice))).not.toContain("invalid_auth");
    expect(await seen(owner, failing.id)).toMatchObject({
      agentId: privateAgent,
      lastError: "invalid_auth: token for cli_1",
      hasError: true,
    });
    expect((await seen(alice, shared.id)).agentId).toBe(orgAgent);
    // their own connection keeps its agent and error text
    const own = await connect(alice, aliceAgent, "Alice own");
    expect(await seen(alice, own.id)).toMatchObject({ agentId: aliceAgent, hasError: false });
  });
});

describe("the channelsMemberConnect switch", () => {
  const settingsUrl = () => `/api/v1/orgs/${orgId}/settings`;
  const read = async () => {
    const res = await owner({ method: "GET", url: settingsUrl() });
    expect(res.statusCode).toBe(200);
    return (res.json() as { settings: { channelsMemberConnect?: string } }).settings;
  };
  const viaToken = async () => {
    const pat = await tokens.createPersonal(ownerId, { name: "automation" });
    return (payload: Record<string, unknown>) =>
      k.http.inject({
        method: "PATCH",
        url: settingsUrl(),
        headers: { authorization: `Bearer ${pat.token}` },
        payload,
      });
  };

  it("is absent (on) by default; a person turns it off and back on", async () => {
    expect((await read()).channelsMemberConnect).toBeUndefined();
    await setSwitch("off");
    expect((await read()).channelsMemberConnect).toBe("off");
    await setSwitch("on");
    expect((await read()).channelsMemberConnect).toBe("on");
    await setSwitch(null);
    expect((await read()).channelsMemberConnect).toBeUndefined();
  });

  it("an API token may only turn it off", async () => {
    const req = await viaToken();
    const off = await req({ channelsMemberConnect: "off" });
    expect(off.statusCode, off.body).toBe(200);
    try {
      const on = await req({ channelsMemberConnect: "on" });
      expect(on.statusCode).toBe(400);
      expect(errCode(on)).toBe("org.member_channels_not_allowed");
      // clearing it means on: a widening too
      const cleared = await req({ channelsMemberConnect: null });
      expect(cleared.statusCode).toBe(400);
      expect(errCode(cleared)).toBe("org.member_channels_not_allowed");
      expect((await read()).channelsMemberConnect).toBe("off");
    } finally {
      await setSwitch(null);
    }
    // while it is on, the token's "on" changes nothing and is not a widening
    expect((await req({ channelsMemberConnect: "on" })).statusCode).toBe(200);
    await setSwitch(null);
  });
});

describe("members read the plugins page", () => {
  const org = (path: string) => `/api/v1/orgs/${orgId}${path}`;

  it("a member reads the org catalog and extensions without config, schema, secrets or permissions", async () => {
    expect((await alice({ method: "GET", url: org("/catalog") })).statusCode).toBe(200);
    const res = await alice({ method: "GET", url: org("/extensions") });
    expect(res.statusCode, res.body).toBe(200);
    const items = (res.json() as { extensions: Record<string, unknown>[] }).extensions;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      for (const key of ["config", "schema", "secrets", "permissions"]) {
        expect(item, `${String(item.plugin)} ${key}`).not.toHaveProperty(key);
      }
    }
    const admin = await owner({ method: "GET", url: org("/extensions") });
    expect(
      (admin.json() as { extensions: Record<string, unknown>[] }).extensions.some(
        (i) => "permissions" in i,
      ),
    ).toBe(true);
  });

  it("the marketplace entries and the switches stay the admins'; a guest reads neither", async () => {
    expect((await alice({ method: "GET", url: org("/marketplaces/entries") })).statusCode).toBe(
      403,
    );
    const toggle = await alice({
      method: "PUT",
      url: org("/extensions/chan-mini"),
      payload: { enabled: false },
    });
    expect(toggle.statusCode).toBe(403);
    expect((await guest({ method: "GET", url: org("/catalog") })).statusCode).toBe(403);
    expect((await guest({ method: "GET", url: org("/extensions") })).statusCode).toBe(403);
  });
});
