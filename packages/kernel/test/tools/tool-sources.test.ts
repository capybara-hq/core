import { randomUUID } from "node:crypto";
import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { EvalResultView, EvalRunView } from "../../src/evals/runs.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * Memory plugin spec §6.2: an extension tool limited by `spec.sources` is offered only in those
 * conversation sources (the source stored on the conversation row, read once per run), and a plugin
 * handler learns the source, the conversation's owner and the trigger account's role.
 * `fake-tools-ui`'s `web-only` (sources web and channel_dm) reports its call context.
 */

const KEY = "plugin__fake-tools-ui__web-only";
const CALL = `tool:${KEY}:{}`;

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { roles: ["api", "worker"], extensions: [MODEL_FAKE, fakeExtensionEntry("fake-tools-ui")] },
    ),
  );
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let owner: Req;
let member: Req;
let ownerId: string;
let memberId: string;
let orgId: string;
let agentId: string;

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" })).id;
  memberId = (await accounts.createLocal({ login: "mem", password: PW, displayName: "M" })).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, memberId, "member", ownerId);
  member = await session(k, "mem");
  const on = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/fake-tools-ui`,
    payload: { enabled: true },
  });
  expect(on.statusCode, on.body).toBe(200);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Prober",
        instructions: "Use tools.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

const listed = (source: ConversationSource) =>
  withOrgScope(orgId, () => k.app.get(ToolRegistry).forAgent(orgId, { source }));

/** The `tool_result` of the run's `web-only` call. */
async function callIn(conv: string, req: Req): Promise<{ content: string; isError: boolean }> {
  const seq = await postMessage(req, orgId, conv, CALL);
  await waitForTerminal(db, conv, seq, 20_000);
  const result = (await eventsOf(db, conv)).find(
    (e) => e.type === "tool_result" && e.payload.toolKey === KEY,
  );
  expect(result).toBeDefined();
  return result?.payload as { content: string; isError: boolean };
}

/** Sets a conversation's source (never changed in the product; the column takes no update). */
const setSource = (conv: string, source: ConversationSource) =>
  sql`UPDATE capybara.conversations SET source = ${source} WHERE id = ${conv}`.execute(raw);

describe("extension tools by conversation source", () => {
  it("forAgent hides a tool from the sources it leaves out, with the reason", async () => {
    for (const source of ["web", "channel_dm"] as const) {
      const r = await listed(source);
      expect(r.tools.map((t) => t.key)).toContain(KEY);
      expect(r.hidden?.some((h) => h.ref === KEY)).toBe(false);
    }
    for (const source of ["channel_group", "subagent"] as const) {
      const r = await listed(source);
      expect(r.tools.map((t) => t.key)).not.toContain(KEY);
      expect(r.hidden).toContainEqual({
        ref: KEY,
        reason: `Not available in ${source} conversations`,
      });
      // a tool without `sources` is offered everywhere
      expect(r.tools.map((t) => t.key)).toContain("plugin__fake-tools-ui__write");
    }
  });

  it("the handler gets the source, the owner, the trigger account and its role", async () => {
    const conv = await createConv(member, orgId, agentId);
    const r = await callIn(conv, member);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content)).toEqual({
      source: "web",
      ownerAccountId: memberId,
      accountId: memberId,
      role: "member",
    });
  });

  it("the owner is the conversation's account, the caller the run's trigger account", async () => {
    // a conversation of the owner's whose run a member triggers (as in a group chat)
    const conv = await createConv(owner, orgId, agentId);
    await setSource(conv, "channel_dm");
    // Seed the already-authorized channel message directly. The HTTP entrance always checks
    // conversation ownership; this test exercises the runtime's independent trigger identity.
    await withOrgScope(orgId, async () => {
      await k.app.get(EventLog).append(conv, [
        {
          type: "user_message",
          payload: {
            content: [{ type: "text", text: CALL }],
            authorAccountId: memberId,
          },
        },
      ]);
      await k.app.get(RunQueue).ensureRun(conv);
    });
    await waitForTerminal(db, conv, 1, 20_000);
    const result = (await eventsOf(db, conv)).find(
      (e) => e.type === "tool_result" && e.payload.toolKey === KEY,
    );
    if (result?.type !== "tool_result") throw new Error("missing channel tool result");
    expect(result.payload.isError).toBe(false);
    expect(JSON.parse(result.payload.content)).toEqual({
      source: "channel_dm",
      ownerAccountId: ownerId,
      accountId: memberId,
      role: "member",
    });
  });

  it("a call in a source the tool leaves out is refused with the reason", async () => {
    for (const source of ["channel_group", "subagent"] as const) {
      const conv = await createConv(owner, orgId, agentId);
      await setSource(conv, source);
      const r = await callIn(conv, owner);
      expect(r.isError).toBe(true);
      expect(r.content).toContain(`Not available in ${source} conversations`);
    }
  });

  it("platform.me lists the tools of the source of the conversation it runs in", async () => {
    const me = async (source: ConversationSource) => {
      const conv = await createConv(owner, orgId, agentId);
      await setSource(conv, source);
      const op = k.app.get(PlatformOperations).get("platform.me");
      if (op === null) throw new Error("no platform.me operation");
      const ctx = {
        orgId,
        actorAccountId: ownerId,
        agentId,
        conversationId: conv,
        runId: randomUUID(),
        signal: new AbortController().signal,
      };
      return ((await withOrgScope(orgId, () => op.run({}, ctx))) as { tools: string[] }).tools;
    };
    expect(await me("web")).toContain(KEY);
    expect(await me("channel_group")).not.toContain(KEY);
  });

  it("a full-run replay offers the tools of the original conversation's source", async () => {
    // the original: a group-chat conversation, whose requests never offered `web-only`
    const conv = await createConv(owner, orgId, agentId);
    await setSource(conv, "channel_group");
    await waitForTerminal(db, conv, await postMessage(owner, orgId, conv, "echo:hi"), 20_000);
    const [orig] = await db
      .selectFrom("runs")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    const set = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/eval-sets`,
      payload: { agentId, name: "Sources" },
    });
    expect(set.statusCode, set.body).toBe(201);
    const setId = (set.json() as { set: { id: string } }).set.id;
    const added = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/eval-sets/${setId}/cases`,
      payload: { conversationId: conv, runId: orig?.id },
    });
    expect(added.statusCode, added.body).toBe(201);
    const started = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/eval-sets/${setId}/runs`,
      payload: { mode: "run", candidate: {}, judge: false },
    });
    expect(started.statusCode, started.body).toBe(201);
    const runId = (started.json() as { run: EvalRunView }).run.id;
    const [result] = await waitFor(
      async () => {
        const r = await owner({
          method: "GET",
          url: `/api/v1/orgs/${orgId}/eval-runs/${runId}/results?limit=10`,
        });
        const rs = (r.json() as { results: EvalResultView[] }).results;
        return rs.length > 0 && rs.every((x) => x.status !== "pending" && x.status !== "running")
          ? rs
          : null;
      },
      30_000,
      "eval result",
      100,
    );
    expect(result?.status, JSON.stringify(result?.error)).toBe("done");
    const evalConv = result?.evalConversationId as string;
    const calls = (await eventsOf(db, evalConv)).filter((e) => e.type === "model_call");
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      const req = (
        c.payload as { request: { tools?: { key: string }[]; catalog?: { key: string }[] } }
      ).request;
      const keys = [...(req.tools ?? []), ...(req.catalog ?? [])].map((t) => t.key);
      expect(keys).toContain("plugin__fake-tools-ui__write");
      expect(keys).not.toContain(KEY);
    }
    // the eval conversation is seeded with the original source
    const row = await db
      .selectFrom("conversations")
      .select("source")
      .where("id", "=", evalConv)
      .executeTakeFirstOrThrow();
    expect(row.source).toBe("channel_group");
  });
});
