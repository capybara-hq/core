import {
  createDualReplicaHarness,
  FAKE_WEBHOOK_SIGNATURE_HEADER,
  type FakeChannelServer,
  fakeDm,
  fakeExtensionEntry,
  fakeWebhookChallenge,
  fakeWebhookEvents,
  type Harness,
  signFakeWebhook,
  startFakeChannelServer,
} from "@capybara-hq/testing";
import { Queue, QueueEvents } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEDUPE_DONE, messageDedupeKey } from "../../src/channels/inbound.js";
import { CHANNEL_QUEUE_NAME, deliverJobId } from "../../src/channels/jobs.js";
import { channelLeaseKey } from "../../src/channels/supervisor.js";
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
        deliveryIdleMs: 1000,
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

async function createWebhookOrg(
  login: string,
  appId: string,
  webhookToken: string,
  superAdmin = false,
  reportInbound = false,
) {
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
    superAdmin,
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
  const channelBody = {
    plugin: "fake-im",
    name: "Bot",
    agentId: (ag.json.agent as { id: string }).id,
    config: {
      platformUrl: im.url,
      appId,
      appSecret: `${appId}-secret-5e6f`,
      webhookToken,
      reportInbound,
    },
  };
  const ch = await call("POST", `${base}/channels`, channelBody);
  expect(ch.status, JSON.stringify(ch.json)).toBe(201);
  const connId = (ch.json.channel as { id: string }).id;
  return {
    orgId,
    connId,
    login,
    appId,
    webhookToken,
    call,
    channelBody,
    base,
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

  it("enforces the platform pause on connection creation, a warm gateway, and a queued delivery", async () => {
    const org = await createWebhookOrg("pause-owner", "cli_pause", TOKEN, true);
    const { call, base, connId, login } = org;
    const point = "/api/v1/admin/capability-availability/channel";
    const providers = await call("GET", point);
    expect(providers.status, JSON.stringify(providers.json)).toBe(200);
    expect(providers.json.providers).toContainEqual({
      point: "channel",
      extension: "fake-im",
      enabled: true,
      effective: true,
    });
    const policy = `${point}/fake-im`;
    const loginList = "/api/v1/admin/login-sources/fake-im";
    const hiddenLogin = await call("PUT", loginList, { enabled: false });
    expect(hiddenLogin.status).toBe(200);
    expect((await call("GET", "/api/v1/auth/sources")).json.sources).toEqual([]);
    expect((await org.switchToWebhook()).status).toBe(200);

    const send = (id: string, answer: string) =>
      postWebhook(1, connId, fakeWebhookEvents([fakeDm(id, login, `echo:${answer}`)]), TOKEN);
    const before = await send("before-pause", "before pause");
    expect(await before.text()).toBe("ok");
    const mine = () => im.sent.filter((item) => item.appId === org.appId);
    await waitFor(
      async () => mine().some((item) => im.finalText(item) === "before pause"),
      20_000,
      "first reply",
    );
    const db = kernelDb(raw);
    const delivery = db
      .selectFrom("channel_deliveries")
      .select(["conversation_id", "last_seq"])
      .where("connection_id", "=", connId);
    const initial = await delivery.executeTakeFirstOrThrow();
    const conversationId = initial.conversation_id;
    await waitFor(
      async () => {
        const last = await db
          .selectFrom("conversations")
          .select("last_seq")
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow();
        return (await delivery.executeTakeFirstOrThrow()).last_seq === last.last_seq;
      },
      10_000,
      "initial delivery caught up",
    );

    const redis = new Redis(h.redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue(CHANNEL_QUEUE_NAME, { connection: redis });
    const queueEvents = new QueueEvents(CHANNEL_QUEUE_NAME, { connection: redis });
    const drained = async () => {
      const counts = await queue.getJobCounts("active", "waiting", "prioritized", "delayed");
      return Object.values(counts).every((count) => count === 0);
    };
    try {
      await queueEvents.waitUntilReady();
      await waitFor(drained, 20_000, "initial channel jobs settled");
      await queue.pause();
      const posted = await call("POST", `${base}/conversations/${conversationId}/messages`, {
        text: "echo:queued response",
      });
      expect(posted.status).toBe(202);
      const { seq: postedSeq } = posted.json.event as { seq: number };
      const terminal = await waitFor(
        () =>
          db
            .selectFrom("conversation_events")
            .select("seq")
            .where("conversation_id", "=", conversationId)
            .where("type", "=", "run_finished")
            .where("seq", ">", String(postedSeq))
            .executeTakeFirst(),
        20_000,
        "new run finished",
      );
      const jobId = deliverJobId(conversationId, Number(terminal.seq));
      await waitFor(
        async () => ["waiting", "prioritized"].includes(await queue.getJobState(jobId)),
        10_000,
        "delivery queued",
      );

      const warm = await postWebhook(1, connId, fakeWebhookChallenge("warm-cache"), TOKEN);
      expect(warm.status).toBe(200);
      expect(await warm.json()).toEqual({ challenge: "warm-cache" });
      expect((await call("PUT", policy, { enabled: false })).status).toBe(200);
      const refused = await call("POST", `${base}/channels`, {
        ...org.channelBody,
        name: "Paused",
      });
      expect.soft(refused.status).toBe(409);
      expect.soft(refused.json).toMatchObject({ error: { code: "channel.provider_paused" } });
      const queued = await queue.getJob(jobId);
      expect(queued).toBeDefined();
      if (!queued) throw new Error("queued delivery disappeared while the queue was paused");
      await Promise.all([queued.waitUntilFinished(queueEvents, 20_000), queue.resume()]);
      await waitFor(drained, 20_000, "paused channel jobs settled");
      const current = await delivery.executeTakeFirstOrThrow();
      expect.soft(Number(current.last_seq)).toBeLessThan(Number(terminal.seq));
      expect.soft(mine().some((item) => im.finalText(item) === "queued response")).toBe(false);
      const ingress = await send("during-pause", "after resume");
      expect.soft(ingress.status).toBe(404);
      await ingress.text();
    } finally {
      await queue.resume();
      await queueEvents.close();
      await queue.close();
      await redis.quit();
      expect((await call("PUT", policy, { enabled: true })).status).toBe(200);
    }

    const resumed = await send("during-pause", "after resume");
    expect(await resumed.text()).toBe("ok");
    const replyCount = () => mine().filter((item) => im.finalText(item) === "after resume").length;
    await waitFor(async () => replyCount() > 0, 20_000, "delivery resumed");
    expect(replyCount()).toBe(1);
  });

  it("rejects a long-connection event before dedupe and reclaims the lease after resume", async () => {
    const { appId, call, connId, login } = await createWebhookOrg(
      "pause-stream-owner",
      "cli_pause_stream",
      TOKEN,
      true,
      true,
    );
    const gateway = h.replicas[1];
    const policy = "/api/v1/admin/capability-availability/channel/fake-im";
    const messageId = "stream-pause";
    const event = fakeDm(messageId, login, "echo:resumed stream");
    const results = () => im.inboundResults.filter((result) => result.connectionId === connId);
    const replies = () =>
      im.sent.filter((item) => item.appId === appId && im.finalText(item) === "resumed stream");
    const redis = new Redis(h.redisUrl);
    const lease = channelLeaseKey(connId);
    const dedupe = messageDedupeKey(connId, messageId);
    let resumeStatus: number;
    try {
      const stream = await waitFor(
        async () => im.active(connId)[0],
        15_000,
        "gateway holds stream",
      );
      expect(stream.pid).toBe(gateway.pid);
      expect(await redis.exists(lease)).toBe(1);
      await raw.transaction().execute(async (trx) => {
        // Hold the scan's table read so the fake platform can send through the still-open stream
        // after the policy write. The callback checks policy without reading this table.
        await sql`LOCK TABLE capybara.channel_connections IN ACCESS EXCLUSIVE MODE`.execute(trx);
        expect((await call("PUT", policy, { enabled: false })).status).toBe(200);
        expect(im.push(connId, event)).toBe(1);
        const refused = await waitFor(async () => results()[0], 10_000, "gateway refused event");
        expect(refused).toMatchObject({ messageId, accepted: false, pid: gateway.pid });
        expect(await redis.exists(dedupe)).toBe(0);
      });
      await waitFor(
        async () => im.active(connId).length === 0 && (await redis.exists(lease)) === 0,
        2_000,
        "gateway scan releases the lease before it expires",
      );
      expect(replies()).toHaveLength(0);
    } finally {
      resumeStatus = (await call("PUT", policy, { enabled: true })).status;
      await redis.quit();
    }
    expect(resumeStatus).toBe(200);

    const redisAfterResume = new Redis(h.redisUrl);
    try {
      const reclaimed = await waitFor(async () => im.active(connId)[0], 15_000, "new stream");
      expect(reclaimed.pid).toBe(gateway.pid);
      expect(await redisAfterResume.exists(lease)).toBe(1);
      expect(im.push(connId, event)).toBe(1);
      expect(im.push(connId, event)).toBe(1);
      await waitFor(async () => results().length === 3, 10_000, "gateway accepts both retries");
      expect(results().map((result) => result.accepted)).toEqual([false, true, true]);
      expect(await redisAfterResume.get(dedupe)).toBe(DEDUPE_DONE);
      await waitFor(async () => replies().length > 0, 20_000, "exactly one reply after resume");
      expect(replies()).toHaveLength(1);
    } finally {
      await redisAfterResume.quit();
    }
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
