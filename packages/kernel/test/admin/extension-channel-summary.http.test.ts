import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * The platform's channel connection summary of an extension and the manifest's `provides` order in
 * the admin extension view (multi-capability extension pages spec §3, §6).
 */

const FAKE_IM = fakeExtensionEntry("fake-im");

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let ownerId: string;
let ownerReq: Req;
let rootReq: Req;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, FAKE_IM],
        auth: { cookieSecure: false },
        extensionConfig: {
          "fake-im": { platformUrl: "http://127.0.0.1:9", clientId: "c1", clientSecret: "s3cret" },
        },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  const accounts = accountsFor(kernelDb(raw));
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" })).id;
  const root = await accounts.createLocal({ login: "root", password: PW, displayName: "Root" });
  await sql`update capybara.accounts set is_super_admin = true where id = ${root.id}`.execute(raw);
  ownerReq = await session(k, "owner");
  rootReq = await session(k, "root");
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** An org agent the connections bind to. */
async function insertAgent(orgId: string): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${id}, ${orgId}, ${ownerId}, 'org', 1)`.execute(raw);
  await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
    VALUES (${id}, 1, ${JSON.stringify({ name: "Bot" })}::jsonb, ${ownerId})`.execute(raw);
  return id;
}

/**
 * A connection row of fake-im, seeded as an admin: never `active`, so no replica opens a long
 * connection for it.
 */
async function insertConnection(
  orgId: string,
  agentId: string,
  name: string,
  status: "disabled" | "error",
  lastError: string | null = null,
  deleted = false,
): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.channel_connections
      (id, org_id, plugin, name, agent_id, config, status, last_error, deleted_at)
    VALUES (${id}, ${orgId}, 'fake-im', ${name}, ${agentId}, '{}'::jsonb, ${status}, ${lastError},
      ${deleted ? new Date() : null})`.execute(raw);
  return id;
}

describe("GET /api/v1/admin/extensions/:name/channel-connections/summary", () => {
  it("counts connections across orgs and lists the failing ones", async () => {
    const orgA = await createOrgWithProviders(k, ownerReq, "Summary A");
    const orgB = await createOrgWithProviders(k, ownerReq, "Summary B");
    const agentA = await insertAgent(orgA);
    const agentB = await insertAgent(orgB);
    await insertConnection(orgA, agentA, "a1", "disabled");
    const failing = await insertConnection(orgA, agentA, "a2", "error", "invalid_auth");
    await insertConnection(orgB, agentB, "b1", "disabled");
    // a deleted connection counts nowhere
    await insertConnection(orgB, agentB, "b-gone", "error", "gone", true);
    const res = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/fake-im/channel-connections/summary",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      connections: 3,
      orgs: 2,
      failing: [
        {
          orgId: orgA,
          orgName: "Summary A",
          connectionId: failing,
          name: "a2",
          lastError: "invalid_auth",
        },
      ],
    });
  });

  it("an extension without connections gives zeros; an org admin gets 403", async () => {
    const res = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/model-fake/channel-connections/summary",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ connections: 0, orgs: 0, failing: [] });
    const denied = await ownerReq({
      method: "GET",
      url: "/api/v1/admin/extensions/fake-im/channel-connections/summary",
    });
    expect(denied.statusCode, denied.body).toBe(403);
  });
});

describe("GET /api/v1/admin/extensions/:name provides", () => {
  it("lists provides in manifest order", async () => {
    const res = await rootReq({ method: "GET", url: "/api/v1/admin/extensions/fake-im" });
    expect(res.statusCode, res.body).toBe(200);
    // declared order, not sorted (sorted would put directory@1 before identity-source@1)
    expect(res.json().provides).toEqual(["channel@1", "identity-source@1", "directory@1"]);
    const list = await rootReq({ method: "GET", url: "/api/v1/admin/extensions" });
    const fake = (list.json() as { extensions: { name: string; provides: string[] }[] }).extensions;
    expect(fake.find((e) => e.name === "model-fake")?.provides).toEqual(["model-provider@2"]);
  });
});
