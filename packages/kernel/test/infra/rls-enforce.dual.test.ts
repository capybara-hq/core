import {
  createDualReplicaHarness,
  type Harness,
  prepareRlsTestDb,
  replicaOf,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb, KERNEL_APPLICATION_NAME } from "../../src/db/pool.js";
import { withUnscopedQueryCheck } from "../../src/infra/database/org-scope.js";
import { rlsEnforceProblem } from "../../src/infra/database/rls-role.js";
import { RUN_QUEUE_NAME, type RunJobData, runJobId } from "../../src/runtime/run-jobs.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { enableExtensions, PW, waitFor, waitForTerminal } from "../helpers/runs.js";

const ORG_A = "rls-dual-a";
const ORG_B = "rls-dual-b";

describe("RLS enforced on two replicas", () => {
  let h: Harness;
  let raw: ReturnType<typeof createDb>;
  let alice: string;
  let bob: string;
  const jars = new Map<string, Map<string, string>>();

  async function at(i: number, who: string, method: string, path: string, body?: unknown) {
    const jar = jars.get(who) ?? new Map<string, string>();
    jars.set(who, jar);
    const res = await fetch(`http://127.0.0.1:${h.replicas[i]?.port}${path}`, {
      method,
      headers: {
        "x-capybara-csrf": "1",
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(replicaOf(res)).toBe(i);
    for (const c of res.headers.getSetCookie()) {
      const [pair = ""] = c.split(";");
      const eq = pair.indexOf("=");
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return { status: res.status, text: await res.text() };
  }

  beforeAll(async () => {
    h = await createDualReplicaHarness({
      config: { db: { rls: "enforce" } },
      extensions: [MODEL_FAKE],
      roles: [["api"], ["api", "worker"]],
    });
    raw = createDb(h.dbUrl, 1);
    const accounts = accountsFor(kernelDb(raw));
    alice = (await accounts.createLocal({ login: "alice", password: PW, displayName: "Alice" })).id;
    bob = (await accounts.createLocal({ login: "bob", password: PW, displayName: "Bob" })).id;
    await sql`insert into capybara.orgs (id, slug, name) values
      (${ORG_A}, 'rls-dual-a', 'A'), (${ORG_B}, 'rls-dual-b', 'B')`.execute(raw);
    await sql`insert into capybara.memberships (org_id, account_id, role) values
      (${ORG_A}, ${alice}, 'owner'), (${ORG_B}, ${bob}, 'owner')`.execute(raw);
    for (const [who, i] of [
      ["alice", 0],
      ["bob", 1],
    ] as const) {
      const r = await at(i, who, "POST", "/api/v1/auth/login", { login: who, password: PW });
      expect(r.status, r.text).toBe(200);
    }
  });

  afterAll(async () => {
    await raw?.destroy();
    await h?.stop();
  });

  it("the replicas connect as the non-owner runtime role and its unscoped reads fail closed", async () => {
    const sessions = await sql<{ login: string }>`
      SELECT DISTINCT usename AS login
      FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${KERNEL_APPLICATION_NAME}
        AND pid <> pg_backend_pid()
    `.execute(raw);
    expect(sessions.rows).toContainEqual({ login: "capybara_runtime" });
    expect(sessions.rows).not.toContainEqual({ login: "capybara_owner" });
    const db = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({
        url: h.dbUrl,
        rls: "enforce",
      }),
    );
    const runtime = createDb(db.url, 1, undefined, { rls: "enforce" });
    try {
      // Unscoped on purpose: the runtime role must see no org row without a scope.
      await withUnscopedQueryCheck(undefined, async () => {
        const ownership = await sql<{ owns: boolean }>`
          SELECT pg_has_role(relowner, 'MEMBER') AS owns
          FROM pg_class WHERE oid = 'capybara.memberships'::regclass
        `.execute(runtime);
        expect(ownership.rows).toEqual([{ owns: false }]);
        expect(await rlsEnforceProblem(runtime, "capybara_owner")).toBeUndefined();
        const rows = await kernelDb(runtime).selectFrom("memberships").select("org_id").execute();
        expect(rows).toEqual([]);
      });
    } finally {
      await runtime.destroy();
    }
    await raw.transaction().execute(async (tx) => {
      await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
      expect(await rlsEnforceProblem(tx, "capybara_owner")).toBe(
        "the database role is a superuser",
      );
    });
  });

  it("each org's people see only their org's rows, on both replicas, interleaved", async () => {
    // under enforce an unscoped membership check finds nothing (404): a 200 shows the replica put
    // the org scope on its connection, and the body that no other org's row came with it
    const calls = Array.from({ length: 24 }, (_, n) => {
      const who = n % 2 === 0 ? "alice" : "bob";
      const org = who === "alice" ? ORG_A : ORG_B;
      return at(Math.floor(n / 2) % 2, who, "GET", `/api/v1/orgs/${org}/members`).then((r) => ({
        who,
        ...r,
      }));
    });
    for (const r of await Promise.all(calls)) {
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(r.who === "alice" ? alice : bob);
      expect(r.text).not.toContain(r.who === "alice" ? bob : alice);
    }
  });

  it("both replicas deny cross-org reads and member writes", async () => {
    for (const i of [0, 1]) {
      for (const [who, ownOrg, otherOrg, otherMember] of [
        ["alice", ORG_A, ORG_B, bob],
        ["bob", ORG_B, ORG_A, alice],
      ] as const) {
        const denied = await at(i, who, "GET", `/api/v1/orgs/${otherOrg}/members`);
        expect(denied.status, denied.text).toBe(404);
        expect(JSON.parse(denied.text)).toMatchObject({ error: { code: "org.not_found" } });
        const write = await at(i, who, "PATCH", `/api/v1/orgs/${ownOrg}/members/${otherMember}`, {
          role: "guest",
        });
        expect(write.status, write.text).toBe(404);
        expect(JSON.parse(write.text)).toMatchObject({ error: { code: "member.not_found" } });
      }
    }
    const membership = await kernelDb(raw)
      .selectFrom("memberships")
      .select(["org_id", "account_id", "role"])
      .orderBy("org_id")
      .execute();
    expect(membership).toEqual([
      { org_id: ORG_A, account_id: alice, role: "owner" },
      { org_id: ORG_B, account_id: bob, role: "owner" },
    ]);
  });

  it("the worker uses persisted ownership for jobs with an absent or stale orgId", async () => {
    const redis = new Redis(h.redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue<RunJobData & { orgId?: string }>(RUN_QUEUE_NAME, { connection: redis });
    const db = kernelDb(raw);
    const queued: { org: string; conversationId: string; runId: string; reply: string }[] = [];
    try {
      await queue.pause();
      for (const [who, org, staleOrg] of [
        ["alice", ORG_A, undefined],
        ["bob", ORG_B, ORG_A],
      ] as const) {
        await enableExtensions(raw, org, "model-fake");
        const base = `/api/v1/orgs/${org}`;
        const agent = await at(0, who, "POST", `${base}/agents`, {
          definition: {
            name: "Helper",
            instructions: "Be helpful.",
            model: { provider: "model-fake", model: "fake-1" },
            disabledTools: builtinsOff(),
          },
          visibility: "org",
        });
        expect(agent.status, agent.text).toBe(201);
        const {
          agent: { id: agentId },
        } = JSON.parse(agent.text);
        const created = await at(0, who, "POST", `${base}/conversations`, { agentId });
        expect(created.status, created.text).toBe(201);
        const {
          conversation: { id: conversationId },
        } = JSON.parse(created.text);
        const reply = `Reply for ${who}`;
        const posted = await at(
          0,
          who,
          "POST",
          `${base}/conversations/${conversationId}/messages`,
          {
            text: `echo:${reply}`,
          },
        );
        expect(posted.status, posted.text).toBe(202);
        const {
          event: { seq },
        } = JSON.parse(posted.text);
        const id = runJobId(conversationId, seq);
        const job = await waitFor(() => queue.getJob(id), 10_000, `queued job ${id}`);
        const { runId } = job.data;
        // Keep the original run and conversation ids and simulate the payloads left by peers.
        await job.updateData({ runId, conversationId, ...(staleOrg && { orgId: staleOrg }) });
        queued.push({ org, conversationId, runId, reply });
      }
    } finally {
      try {
        await queue.resume();
      } finally {
        await queue.close();
        redis.disconnect();
      }
    }

    for (const { org, conversationId, runId, reply } of queued) {
      const terminal = await waitForTerminal(db, conversationId);
      expect(terminal).toMatchObject([{ type: "run_finished", runId }]);
      const replies = await sql<{ org_id: string; content: unknown }>`
        SELECT org_id, payload -> 'content' AS content
        FROM capybara.conversation_events
        WHERE conversation_id = ${conversationId} AND run_id = ${runId}
          AND type = 'assistant_message'
      `.execute(raw);
      expect(replies.rows).toEqual([{ org_id: org, content: [{ type: "text", text: reply }] }]);
    }
  });
});
