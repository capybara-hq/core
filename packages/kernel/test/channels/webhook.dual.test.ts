import {
  createDualReplicaHarness,
  FAKE_WEBHOOK_SIGNATURE_HEADER,
  type FakeChannelServer,
  fakeDm,
  fakeExtensionEntry,
  fakeWebhookEvents,
  type Harness,
  signFakeWebhook,
  startFakeChannelServer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { enableExtensions, PW, sleep, waitFor } from "../helpers/runs.js";

/**
 * Webhook inbound across roles (F9): replica 0 runs `api` + `worker`, replica 1 only `gateway`.
 * The webhook route exists only on the gateway replica; the worker replica runs the agent and
 * delivers the reply. Lease / scan intervals are shortened (defaults 30s / 10s).
 */

const FAKE_IM = fakeExtensionEntry("fake-im");
const TOKEN = "dual-webhook-token-73c1";

let im: FakeChannelServer;
let h: Harness;
let raw: ReturnType<typeof createDb>;

beforeAll(async () => {
  im = await startFakeChannelServer();
  h = await createDualReplicaHarness({
    extensions: [MODEL_FAKE, FAKE_IM],
    roles: [["api", "worker"], ["gateway"]],
    extensionConfig: {
      "fake-im": { platformUrl: im.url, clientId: "c1", clientSecret: "client-secret-1" },
    },
    config: {
      auth: { cookieSecure: false },
      http: { publicUrl: "https://cap.example" },
      channels: {
        leaseTtlMs: 3000,
        scanIntervalMs: 300,
        webhookBaseUrl: "https://hooks.example.com",
      },
    },
  });
  raw = createDb(h.dbUrl, 3);
});

afterAll(async () => {
  await raw?.destroy();
  await h?.stop();
  await im?.stop();
});

type Json = Record<string, unknown>;

async function createWebhookOrg(login: string, appId: string, webhookToken: string) {
  let cookie = "";
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await h.request(path, {
      method,
      headers: {
        "x-capybara-csrf": "1",
        ...(cookie !== "" && { cookie }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (path === "/api/v1/auth/login") {
      cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    }
    return { status: res.status, json: (text === "" ? {} : JSON.parse(text)) as Json };
  };

  const owner = await accountsFor(kernelDb(raw)).createLocal({
    login,
    password: PW,
    displayName: login,
  });
  expect((await call("POST", "/api/v1/auth/login", { login, password: PW })).status).toBe(200);
  const org = await call("POST", "/api/v1/orgs", { name: login });
  expect(org.status).toBe(201);
  const orgId = (org.json.org as { id: string }).id;
  const base = `/api/v1/orgs/${orgId}`;
  await enableExtensions(raw, orgId, "model-fake");
  const ag = await call("POST", `${base}/agents`, {
    definition: {
      name: "Helper",
      instructions: "Be helpful.",
      model: { provider: "model-fake", model: "fake-1" },
      disabledTools: builtinsOff(),
    },
    visibility: "org",
  });
  expect(ag.status, JSON.stringify(ag.json)).toBe(201);
  await sql`INSERT INTO capybara.identities (source, external_id, account_id)
    VALUES ('fake-im:t1', ${login}, ${owner.id})`.execute(raw);
  const en = await call("PUT", `${base}/extensions/fake-im`, { enabled: true });
  expect(en.status, JSON.stringify(en.json)).toBe(200);
  const ch = await call("POST", `${base}/channels`, {
    plugin: "fake-im",
    name: "Bot",
    agentId: (ag.json.agent as { id: string }).id,
    config: {
      platformUrl: im.url,
      appId,
      appSecret: `${appId}-secret-5e6f`,
      webhookToken,
    },
  });
  expect(ch.status, JSON.stringify(ch.json)).toBe(201);
  const connId = (ch.json.channel as { id: string }).id;
  return {
    orgId,
    connId,
    login,
    appId,
    webhookToken,
    switchToWebhook: () => call("PATCH", `${base}/channels/${connId}`, { inboundMode: "webhook" }),
  };
}

function postWebhook(index: number, connId: string, body: string, token: string) {
  return h.requestTo(index, `/channels/webhook/${connId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [FAKE_WEBHOOK_SIGNATURE_HEADER]: signFakeWebhook(body, token),
    },
    body,
  });
}

describe("channel webhook inbound (dual replica, api+worker / gateway)", () => {
  it("the gateway replica takes the webhook, the worker replies once; the api replica has no route", async () => {
    const { connId, login, switchToWebhook } = await createWebhookOrg(
      "owner",
      "cli_dualhook",
      TOKEN,
    );
    const [, gateway] = h.replicas;

    // Long connection first (default mode), held by the gateway replica
    const stream = await waitFor(async () => im.active(connId)[0], 15_000, "long connection");
    expect(stream.pid).toBe(gateway.pid);

    const sw = await switchToWebhook();
    expect(sw.status, JSON.stringify(sw.json)).toBe(200);
    expect((sw.json.channel as Json).webhookUrl).toBe(
      `https://hooks.example.com/channels/webhook/${connId}`,
    );
    await waitFor(
      async () => (im.active(connId).length === 0 ? true : undefined),
      10_000,
      "long connection dropped",
    );
    await sleep(1000);
    expect(im.active(connId)).toHaveLength(0);

    const body = fakeWebhookEvents([fakeDm("dual-m1", login, "echo:hello webhook")]);
    const post = (index: number) => postWebhook(index, connId, body, TOKEN);
    const acked = await post(1);
    expect(acked.status).toBe(200);
    expect(await acked.text()).toBe("ok");

    const mine = () => im.sent.filter((s) => s.appId === "cli_dualhook");
    const reply = await waitFor(
      async () => mine().find((s) => im.finalText(s) === "hello webhook"),
      20_000,
      "reply",
    );
    // Runs and outbound delivery stay on the worker replica
    expect(reply.pid).toBe(h.replicas[0].pid);

    // A redelivery is acked but not processed again
    const again = await post(1);
    expect(again.status).toBe(200);
    await again.text();

    // The api + worker replica does not serve the webhook route
    const off = await post(0);
    expect(off.status).toBe(404);
    await off.text();

    await sleep(1500);
    expect(mine().filter((s) => im.finalText(s) === "hello webhook")).toHaveLength(1);
  });

  it("one gateway routes signed webhooks and replies for two organizations", async () => {
    const a = await createWebhookOrg("alice", "cli_hook_alice", "alice-webhook-token-70b3");
    const b = await createWebhookOrg("bob", "cli_hook_bob", "bob-webhook-token-4ed6");
    expect(a.orgId).not.toBe(b.orgId);
    for (const org of [a, b]) {
      const switched = await org.switchToWebhook();
      expect(switched.status, JSON.stringify(switched.json)).toBe(200);
    }
    const body = (org: typeof a) =>
      fakeWebhookEvents([fakeDm("shared-message-id", org.login, `echo:reply to ${org.login}`)]);

    const wrong = await postWebhook(1, b.connId, body(b), a.webhookToken);
    expect(wrong.status).toBe(401);
    await wrong.text();

    const accepted = await Promise.all(
      [a, b].map((org) => postWebhook(1, org.connId, body(org), org.webhookToken)),
    );
    for (const res of accepted) {
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
    }
    for (const org of [a, b]) {
      const reply = await waitFor(
        async () =>
          im.sent.find((s) => s.appId === org.appId && im.finalText(s) === `reply to ${org.login}`),
        20_000,
        `reply to ${org.login}`,
      );
      expect(reply.pid).toBe(h.replicas[0].pid);
    }
    const replies = await sql<{ org_id: string; text: string }>`
      SELECT org_id, payload -> 'content' -> 0 ->> 'text' AS text
      FROM capybara.conversation_events
      WHERE org_id IN (${a.orgId}, ${b.orgId}) AND type = 'assistant_message'
      ORDER BY text
    `.execute(raw);
    expect(replies.rows).toEqual([
      { org_id: a.orgId, text: "reply to alice" },
      { org_id: b.orgId, text: "reply to bob" },
    ]);
  });
});
