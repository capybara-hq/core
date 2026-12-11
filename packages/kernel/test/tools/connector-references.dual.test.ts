import type { ToolResult } from "@capybara-hq/plugin-sdk";
import {
  createDualReplicaHarness,
  type FakeMcpServer,
  type FakeOAuthServer,
  fakeExtensionEntry,
  type Harness,
  replicaOf,
  startFakeMcpServer,
  startFakeOAuthServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { RUN_QUEUE_NAME } from "../../src/runtime/run-jobs.js";
import { listChangedJobId } from "../../src/tools/drift.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { enableExtensions, eventsOf, PW, waitFor, waitForTerminal } from "../helpers/runs.js";

/**
 * Connector credential references across two replicas (plan task 3.2d): two independent kernel
 * processes sharing PostgreSQL and Redis, each with one run worker (`runtime.workerConcurrency` 1),
 * so two runs whose tool calls are in flight at once run on different replicas. `fake-connector`
 * gets only one-use references from `auth()`; the credential is attached by each replica's own
 * `ctx.net`.
 *
 * Both runs call an OAuth connector whose access token the authorization server revoked: each gets
 * a 401 with the old token, the kernel refreshes once under the cross-replica refresh lock, and
 * each replica's retry gets a new reference to the new token. Each call then reports
 * `tools/list_changed` three times: the drift check is scheduled once per minute bucket across both
 * replicas.
 */

const CONNECTOR = fakeExtensionEntry("fake-connector");
const PUBLIC_URL = "https://capybara.example.com";

type Json = Record<string, unknown>;
type Res = { status: number; location: string | null; json: Json };

let pgc: TestContainer;
let rdc: TestContainer;
let h: Harness | undefined;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let as: FakeOAuthServer;
let mcp: FakeMcpServer;
const queues: Queue[] = [];
const redisClients: Redis[] = [];
let refreshGate: Promise<void> | undefined;
let onRejected: ((token: string) => void) | undefined;
/** Holds each call in the tool until both calls are in it (each on its replica's one worker). */
let inTool: (() => void) | undefined;
let bothInTool: Promise<void> | undefined;

const cookies = new Map<string, string>();
async function at(i: 0 | 1, method: string, path: string, body?: unknown): Promise<Res> {
  const harness = h as Harness;
  const res = await fetch(`http://127.0.0.1:${harness.replicas[i].port}${path}`, {
    method,
    redirect: "manual",
    headers: {
      "x-capybara-csrf": "1",
      cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  expect(replicaOf(res)).toBe(i);
  for (const c of res.headers.getSetCookie()) {
    const [pair = ""] = c.split(";");
    const at = pair.indexOf("=");
    cookies.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const text = await res.text();
  return {
    status: res.status,
    location: res.headers.get("location"),
    json: (text === "" ? {} : JSON.parse(text)) as Json,
  };
}

function queue(name: string): Queue {
  const connection = new Redis(rdc.url, { maxRetriesPerRequest: null });
  redisClients.push(connection);
  const q = new Queue(name, { connection });
  queues.push(q);
  return q;
}

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  as = await startFakeOAuthServer({ beforeRefresh: () => refreshGate });
  mcp = await startFakeMcpServer({
    sseResponses: true,
    verifyBearer: (token) => {
      const valid = as.verify(token);
      if (!valid) onRejected?.(token);
      return valid;
    },
    protectedResource: { authorizationServers: [as.issuer], advertise: "header" },
    tools: [
      {
        name: "sync",
        description: "Sync the workspace.",
        annotations: { readOnlyHint: true },
        handler: async (_info, ctx) => {
          inTool?.();
          await bothInTool;
          for (let i = 0; i < 3; i++) await ctx.notifyToolsChanged();
          return { content: [{ type: "text", text: "synced" }] };
        },
      },
    ],
  });
  h = await createDualReplicaHarness({
    extensions: [MODEL_FAKE, CONNECTOR],
    pgUrl: pgc.url,
    redisUrl: rdc.url,
    extensionConfig: { "fake-connector": {} },
    config: {
      auth: { cookieSecure: false },
      http: { publicUrl: PUBLIC_URL },
      tools: { oauthAllowInsecureLoopback: true },
      runtime: { workerConcurrency: 1 },
    },
  });
  raw = createDb(h.dbUrl, 3);
  db = kernelDb(raw);
  await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" });
});

afterAll(async () => {
  await h?.stop();
  await Promise.all(queues.splice(0).map((q) => q.close()));
  await Promise.all(redisClients.splice(0).map((c) => c.quit()));
  await raw?.destroy();
  await Promise.all([mcp?.stop(), as?.stop()]);
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

it("refreshes once for two replicas' 401s, gives each a new reference, and schedules drift once", async () => {
  expect((await at(0, "POST", "/api/v1/auth/login", { login: "owner", password: PW })).status).toBe(
    200,
  );
  const org = await at(1, "POST", "/api/v1/orgs", { name: "Acme" });
  expect(org.status).toBe(201);
  const orgId = (org.json.org as { id: string }).id;
  await enableExtensions(raw, orgId, "model-fake");
  await enableExtensions(raw, orgId, "fake-connector");
  const base = `/api/v1/orgs/${orgId}`;

  const app = await at(0, "POST", `${base}/connectors`, {
    name: "Work",
    slug: "work",
    connector: "fake",
    endpoint: { url: mcp.url },
    auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
  });
  expect(app.status, JSON.stringify(app.json)).toBe(201);
  const connectorId = (app.json.connector as { id: string }).id;
  // connect on one replica, the callback lands on the other
  const c = await at(0, "POST", `${base}/connectors/${connectorId}/connect`, {});
  expect(c.status, JSON.stringify(c.json)).toBe(200);
  const authorize = await fetch(c.json.authorizationUrl as string, { redirect: "manual" });
  const back = new URL(authorize.headers.get("location") as string);
  expect((await at(1, "GET", `${back.pathname}${back.search}`)).status).toBe(302);

  const ag = await at(1, "POST", `${base}/agents`, {
    definition: {
      name: "Helper",
      instructions: "Be helpful.",
      model: { provider: "model-fake", model: "fake-1" },
      disabledTools: builtinsOff(),
    },
    visibility: "org",
  });
  expect(ag.status, JSON.stringify(ag.json)).toBe(201);
  const agentId = (ag.json.agent as { id: string }).id;
  const conversations: string[] = [];
  for (const i of [0, 1] as const) {
    const conv = await at(i, "POST", `${base}/conversations`, { agentId });
    expect(conv.status, JSON.stringify(conv.json)).toBe(201);
    conversations.push((conv.json.conversation as { id: string }).id);
  }

  // the old token is revoked: the one refresh waits until both calls were refused with it
  const oldTokens = new Set(as.issuedSecrets());
  as.revokeAccessTokens();
  const refreshes = () => as.tokenRequests.filter((r) => r.grantType === "refresh_token");
  const before = refreshes().length;
  const callsBefore = mcp.calls.length;
  let releaseRefresh!: () => void;
  refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let refused = 0;
  onRejected = (token) => {
    if (oldTokens.has(token) && ++refused === 2) releaseRefresh();
  };
  let arrived = 0;
  let releaseTool!: () => void;
  bothInTool = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  inTool = () => {
    if (++arrived === 2) releaseTool();
  };
  const runs = queue(RUN_QUEUE_NAME);
  const maintenance = queue(MAINTENANCE_QUEUE_NAME);
  const start = Date.now();
  try {
    for (const [i, id] of conversations.entries()) {
      const sent = await at(i as 0 | 1, "POST", `${base}/conversations/${id}/messages`, {
        text: `tool:mcp__work__sync:${JSON.stringify({})}`,
      });
      expect(sent.status, JSON.stringify(sent.json)).toBe(202);
    }
    // both calls are in the tool at once: one on each replica's only run worker
    const workers = await waitFor(
      async () => {
        const active = await runs.getJobs(["active"]);
        const names = new Set(active.map((job) => job.processedBy).filter(Boolean));
        return arrived >= 2 && names.size === 2 ? names : undefined;
      },
      30_000,
      "both runs in flight",
    );
    expect(workers.size).toBe(2);
  } finally {
    releaseRefresh();
    releaseTool?.();
  }
  for (const id of conversations) {
    const terminal = await waitForTerminal(db, id, 1, 30_000);
    const last = terminal[0] as ConversationEvent;
    expect(last.type, JSON.stringify(last.payload)).toBe("run_finished");
    const result = (await eventsOf(db, id)).filter((e) => e.type === "tool_result").at(-1)
      ?.payload as ToolResult | undefined;
    expect(result).toMatchObject({ toolKey: "mcp__work__sync", isError: false, content: "synced" });
  }
  const end = Date.now();
  refreshGate = undefined;
  onRejected = undefined;
  inTool = undefined;

  // one refresh for both replicas; each retry carried the new token through a new reference
  const grants = refreshes().slice(before);
  expect(grants).toHaveLength(1);
  expect(grants[0]?.status).toBe(200);
  const calls = mcp.calls.slice(callsBefore);
  expect(calls).toHaveLength(2);
  const newAuth = calls[0]?.headers.authorization;
  expect(newAuth).toMatch(/^Bearer /);
  expect(oldTokens.has(String(newAuth).slice("Bearer ".length))).toBe(false);
  expect(calls[1]?.headers.authorization).toBe(newAuth);
  // no credential value in either conversation's events
  const events = JSON.stringify(
    (await Promise.all(conversations.map((id) => eventsOf(db, id)))).flat(),
  );
  for (const secret of as.issuedSecrets()) expect(events).not.toContain(secret);

  // six list_changed notifications from two replicas: one drift job per minute bucket they span
  const buckets = new Set<string>();
  for (let t = start - (start % 60_000); t <= end; t += 60_000) {
    buckets.add(listChangedJobId(connectorId, t));
  }
  const jobIds = async () =>
    (await maintenance.getJobs(["waiting", "delayed", "active", "completed", "failed"]))
      .map((job) => job.id ?? "")
      .filter((id) => id.startsWith(`drift-${connectorId}-`) && !id.includes("-scan-"));
  await waitFor(async () => ((await jobIds()).length > 0 ? true : undefined), 30_000, "drift job");
  const ids = await jobIds();
  expect(ids.length).toBeLessThanOrEqual(buckets.size);
  for (const id of ids) expect(buckets.has(id)).toBe(true);
});
