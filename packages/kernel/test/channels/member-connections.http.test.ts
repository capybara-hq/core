// Members and channel connections (workspace nav spec §4.1, acceptance item #54): a member lists
// every connection of the org but sees the config of only the ones they made, connects agents
// they own, changes only their own connections and never sets the unbound policy or webhook
// inbound; the org's channelsMemberConnect switch stops new member connections (removal stays),
// and an API token may only turn it off. Members also read the Plugins page (catalog, extensions,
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
