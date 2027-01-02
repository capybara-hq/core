import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { reconstructRequest } from "../../src/evals/reconstruct.js";
import { takeSnapshot, toEvents } from "../../src/evals/snapshot.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { captureProviderRequests } from "../helpers/provider-capture.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  runsOf,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForEvent,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * The `Platform` tool end to end (Platform tool spec §3–§6): model-fake scripts the calls, the real
 * pipeline decides (policy, approval bound to the input, availability on fresh facts), the real
 * operations run, and the log replays with zero drift. Phase 2's cases (the deployment-config repro
 * per role, accounts.create, approvals.waiting, conversations.delete) are in
 * platform-e2e-phase2.test.ts, on the org catalog device.
 */

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
const capture = captureProviderRequests();

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let owner: Req;
let member: Req;
let memberId: string;
let orgId: string;
let agentId: string;

beforeAll(async () => {
  capture.install();
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, OBJECT_STORE],
        extensionConfig: {
          "fake-object-store": {
            endpoint: s3.endpoint,
            region: s3.region,
            bucket: s3.bucket,
            accessKeyId: s3.accessKey,
            secretAccessKey: s3.secretKey,
            forcePathStyle: true,
          },
        },
      },
    ),
  );
  await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" });
  memberId = (await accountsFor(db).createLocal({ login: "mem", password: PW, displayName: "M" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${memberId}, 'member')`.execute(db);
  member = await session(k, "mem");
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: builtinsOff("Platform"),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

afterAll(async () => {
  capture.restore();
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

type Ev<T extends ConversationEvent["type"]> = Extract<ConversationEvent, { type: T }>;
const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], t: T) =>
  evs.filter((e): e is Ev<T> => e.type === t);

const call = (operation: string, params: Record<string, unknown> = {}) =>
  `tool:Platform:${JSON.stringify({ action: "call", operation, params })}`;
const platform = (input: Record<string, unknown>) => `tool:Platform:${JSON.stringify(input)}`;

/** The org settings the e2e writes go through (`org-settings.update`, an org-confirmed write). */
const settingsOf = async (req: Req): Promise<Record<string, unknown>> => {
  const res = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/settings` });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { settings: Record<string, unknown> }).settings;
};
const UPDATE = "org-settings.update";

/** A conversation as `who`; each `turn` posts a message and waits for the next terminal event. */
async function conversation(who: Req = owner, policy?: "none") {
  const id = await createConv(who, orgId, agentId, policy);
  let terminals = 0;
  return {
    id,
    async turn(text: string) {
      await postMessage(who, orgId, id, text);
      await waitForTerminal(db, id, ++terminals, 30_000);
      return eventsOf(db, id);
    },
    /** Posts a message and waits for the next approval request (the run waits for it). */
    async ask(text: string) {
      const before = ofType(await eventsOf(db, id), "approval_requested").length;
      await postMessage(who, orgId, id, text);
      const ev = await waitFor(
        async () => ofType(await eventsOf(db, id), "approval_requested")[before],
        20_000,
        "approval_requested",
      );
      return ev;
    },
    async finish() {
      await waitForTerminal(db, id, ++terminals, 30_000);
      return eventsOf(db, id);
    },
  };
}

const approvalOf = async (who: Req, id: string) => {
  const res = await who({ method: "GET", url: `/api/v1/orgs/${orgId}/approvals/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { approval: Record<string, unknown> }).approval;
};

const decide = (who: Req, id: string, body: Record<string, unknown>) =>
  who({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload: body });

const resultsOf = (evs: ConversationEvent[]) => ofType(evs, "tool_result").map((e) => e.payload);
const lastResult = (evs: ConversationEvent[]) =>
  resultsOf(evs).at(-1) as Ev<"tool_result">["payload"];

const setSetting = async (platformTool: "on" | "read-only" | "off") => {
  const res = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { platformTool },
  });
  expect(res.statusCode, res.body).toBe(200);
};

describe("Platform tool end to end", () => {
  it("carries the root restriction through reminder approval and manual dispatch", async () => {
    const conv = await conversation(owner, "none");
    const approve = async (operation: string, params: Record<string, unknown>) => {
      const asked = await conv.ask(call(operation, params));
      expect(asked.payload.toolKey).toBe(`Platform:${operation}`);
      const accepted = await decide(owner, asked.payload.approvalId, {
        decision: "approve",
        scope: "once",
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const result = lastResult(await conv.finish());
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    };
    await approve("automations.create", {
      agentId,
      name: "Wake-up reminder",
      prompt: "Good morning.",
      mode: "new",
      trigger: { kind: "cron", expr: "0 9 * * *" },
      timeZone: "Asia/Shanghai",
    });
    const task = await db
      .selectFrom("automations")
      .select(["id", "no_computer"])
      .where("org_id", "=", orgId)
      .where("name", "=", "Wake-up reminder")
      .executeTakeFirstOrThrow();
    expect(task.no_computer).toBe(true);
    await approve("automations.run", { automationId: task.id });
    await waitFor(
      async () =>
        await db
          .selectFrom("automation_runs")
          .select("id")
          .where("automation_id", "=", task.id)
          .where("status", "=", "completed")
          .executeTakeFirst(),
    );
    expect(
      await db
        .selectFrom("conversations")
        .select(["device_policy", "device_id"])
        .where("automation_id", "=", task.id)
        .execute(),
    ).toEqual([{ device_policy: "none", device_id: null }]);
    const listed = lastResult(
      await conv.turn(call("conversations.background-tasks", { conversationId: conv.id })),
    );
    expect(listed.isError).not.toBe(true);
    expect(JSON.stringify(listed.content)).toContain("items");
  });
  it("(a) a member browses, searches and calls a read operation without an approval", async () => {
    const conv = await conversation(member);
    await conv.turn(platform({ action: "browse" }));
    await conv.turn(platform({ action: "search", query: "skill" }));
    const evs = await conv.turn(call("skills.list"));
    expect(ofType(evs, "approval_requested")).toEqual([]);
    const results = resultsOf(evs);
    expect(results.map((r) => r.toolKey)).toEqual(["Platform", "Platform", "Platform"]);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(results[0]?.content).toContain('"domains"');
    expect(results[1]?.content).toContain("skills.list");
    expect(JSON.parse(results[2]?.content ?? "{}")).toHaveProperty("skills");
  });

  it("(b) an admin's write asks first: kernel summary, once only; approving runs it", async () => {
    capture.reset();
    const conv = await conversation(owner);
    const params = { timeZone: "Asia/Tokyo" };
    const asked = await conv.ask(call(UPDATE, params));
    expect(asked.payload.toolKey).toBe(`Platform:${UPDATE}`);
    const approval = await approvalOf(owner, asked.payload.approvalId);
    expect(approval.scopes).toEqual(["once"]);
    expect(approval.summary).toEqual({
      zh: '修改组织设置：timeZone → "Asia/Tokyo"',
      en: 'Update the org settings: timeZone → "Asia/Tokyo"',
    });
    expect(await settingsOf(owner)).not.toHaveProperty("timeZone", "Asia/Tokyo");
    // "always" is not on offer for an org operation
    const refused = await decide(owner, asked.payload.approvalId, {
      decision: "approve",
      scope: "always",
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "approval.scope_not_allowed" } });
    const ok = await decide(owner, asked.payload.approvalId, {
      decision: "approve",
      scope: "once",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const evs = await conv.finish();
    expect(lastResult(evs)).toMatchObject({ toolKey: "Platform", isError: false });
    expect(await settingsOf(owner)).toHaveProperty("timeZone", "Asia/Tokyo");
    // the audit trail says the agent did it
    const audit = await sql<{ detail: Record<string, unknown> }>`
      SELECT detail FROM capybara.audit_events
      WHERE org_id = ${orgId} AND detail->>'operation' = ${UPDATE}`.execute(db);
    expect(audit.rows[0]?.detail).toMatchObject({
      via: "agent",
      agentConversationId: conv.id,
      operation: UPDATE,
    });

    // (f) the log replays with zero drift
    const runId = (await runsOf(db, conv.id)).at(-1)?.id as string;
    const snap = await takeSnapshot(db, orgId, conv.id, runId, 4_194_304);
    const calls = ofType(toEvents(snap), "model_call");
    expect(calls).toHaveLength(capture.sent.length);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [i, c] of calls.entries()) {
      const info: ModelInfo = (
        await withOrgScope(orgId, () =>
          k.app.get(ProviderRegistry).resolve(orgId, {
            provider: c.payload.provider,
            model: c.payload.model,
          }),
        )
      ).info;
      const out = reconstructRequest(snap, c.seq, {
        model: info,
        mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
      });
      expect(out.drift, `model_call seq ${c.seq}`).toEqual([]);
      expect(out.request, `model_call seq ${c.seq}`).toEqual(capture.sent[i]);
    }
  });

  it("(c) a denied write: the model gets the denial and nothing is created", async () => {
    const conv = await conversation(owner);
    const asked = await conv.ask(call(UPDATE, { locale: "zh" }));
    const res = await decide(owner, asked.payload.approvalId, {
      decision: "deny",
      reason: "not now",
    });
    expect(res.statusCode, res.body).toBe(200);
    const evs = await conv.finish();
    expect(lastResult(evs).isError).toBe(true);
    expect(lastResult(evs).content).toMatch(/denied|not now/i);
    expect(await settingsOf(owner)).toHaveProperty("locale", "en");
  });

  it("(d) no person present (the org's anonymous guest account): the write is unavailable, no approval", async () => {
    const guest = await accountsFor(db).createLocal({
      login: "anon",
      password: PW,
      displayName: "Anon",
    });
    // an admin role, so the role check passes and only the missing person refuses the write
    await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
      VALUES (${orgId}, ${guest.id}, 'admin')`.execute(db);
    await sql`INSERT INTO capybara.org_anonymous_accounts (org_id, account_id)
      VALUES (${orgId}, ${guest.id})`.execute(db);
    const conv = await conversation(await session(k, "anon"));
    const evs = await conv.turn(call(UPDATE, { locale: "zh" }));
    expect(ofType(evs, "approval_requested")).toEqual([]);
    expect(lastResult(evs).isError).toBe(true);
    expect(lastResult(evs).content).toMatch(/no person is present/);
    expect(await settingsOf(owner)).toHaveProperty("locale", "en");
  });

  it("(e) read-only refuses writes and still reads; off makes the tool unavailable", async () => {
    try {
      await setSetting("read-only");
      let conv = await conversation(owner);
      let evs = await conv.turn(call(UPDATE, { locale: "zh" }));
      expect(ofType(evs, "approval_requested")).toEqual([]);
      expect(lastResult(evs).isError).toBe(true);
      expect(lastResult(evs).content).toMatch(/read-only/i);
      evs = await conv.turn(call("skills.list"));
      expect(lastResult(evs).isError).toBe(false);

      await setSetting("off");
      conv = await conversation(owner);
      evs = await conv.turn(platform({ action: "browse" }));
      expect(ofType(evs, "approval_requested")).toEqual([]);
      expect(lastResult(evs).isError).toBe(true);
      expect(lastResult(evs).content).toMatch(/off|unavailable/i);
      expect(await settingsOf(owner)).toHaveProperty("locale", "en");
    } finally {
      await setSetting("on");
    }
  });

  it("a member's write of an org operation is refused with the reason, no approval", async () => {
    const conv = await conversation(member);
    const evs = await conv.turn(call(UPDATE, { locale: "zh" }));
    expect(ofType(evs, "approval_requested")).toEqual([]);
    expect(lastResult(evs).isError).toBe(true);
    expect(await settingsOf(owner)).toHaveProperty("locale", "en");
  });

  it("params that do not match the schema are refused naming describe, no approval", async () => {
    const conv = await conversation(owner);
    const evs = await conv.turn(call(UPDATE, { locale: "klingon" }));
    expect(ofType(evs, "approval_requested")).toEqual([]);
    expect(lastResult(evs).isError).toBe(true);
    expect(lastResult(evs).content).toMatch(/describe/);
  });

  it("(h) an always grant from a private-agent edit never covers an edit of a shared agent", async () => {
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Own private",
          instructions: "Be brief.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: builtinsOff("Platform"),
        },
        visibility: "private",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const privateId = (res.json() as { agent: { id: string } }).agent.id;
    const conv = await conversation(owner);

    // the private agent: personal, so "always" is offered; the person grants it
    const first = await conv.ask(
      call("agents.update", { agentId: privateId, version: 1, instructions: "One." }),
    );
    expect(first.payload.toolKey).toBe("Platform:agents.update");
    const firstView = await approvalOf(owner, first.payload.approvalId);
    expect(firstView.scopes).toEqual(["once", "session", "always"]);
    expect(firstView.summary).toEqual({
      zh: "修改私有智能体「Own private」（版本 1）",
      en: 'Update private agent "Own private" (version 1)',
    });
    expect(
      await decide(owner, first.payload.approvalId, { decision: "approve", scope: "always" }),
    ).toMatchObject({ statusCode: 200 });
    await conv.finish();

    // the grant runs the next edit of the private agent without asking
    let evs = await conv.turn(
      call("agents.update", { agentId: privateId, version: 2, instructions: "Two." }),
    );
    expect(ofType(evs, "approval_requested")).toHaveLength(1);
    expect(lastResult(evs)).toMatchObject({ isError: false });

    // the shared agent (this conversation's, visible to the org): asks again, once only
    const shared = await conv.ask(
      call("agents.update", { agentId, version: 1, instructions: "Hijack?" }),
    );
    expect(shared.payload.toolKey).toBe("Platform:agents.update");
    const sharedView = await approvalOf(owner, shared.payload.approvalId);
    expect(sharedView.scopes).toEqual(["once"]);
    expect(sharedView.summary).toEqual({
      zh: "修改共享智能体「Helper」（版本 1）",
      en: 'Update shared agent "Helper" (version 1)',
    });
    await decide(owner, shared.payload.approvalId, { decision: "deny" });
    evs = await conv.finish();
    expect(lastResult(evs).isError).toBe(true);
  });

  it("(g) two calls with different params: each needs its own approval, none borrows another's", async () => {
    const conv = await conversation(owner);
    const a = { locale: "zh" };
    const b = { toolSearch: "off" };
    const msg = `tools:${JSON.stringify(
      [a, b].map((params) => ({
        name: "Platform",
        input: { action: "call", operation: UPDATE, params },
      })),
    )}`;
    const first = await conv.ask(msg);
    const inputOf = async (id: string) =>
      (await approvalOf(owner, id)).input as { params: Record<string, string> };
    const firstKey = Object.keys((await inputOf(first.payload.approvalId)).params)[0] as string;
    expect(
      await decide(owner, first.payload.approvalId, { decision: "approve", scope: "once" }),
    ).toMatchObject({ statusCode: 200 });
    // approving one never runs the other
    const second = await waitFor(
      async () => ofType(await eventsOf(db, conv.id), "approval_requested")[1],
      20_000,
      "second approval_requested",
    );
    expect(second.payload.approvalId).not.toBe(first.payload.approvalId);
    const otherKey = firstKey === "locale" ? "toolSearch" : "locale";
    expect(Object.keys((await inputOf(second.payload.approvalId)).params)).toEqual([otherKey]);
    const mid = await settingsOf(owner);
    expect(mid[firstKey]).toBe(firstKey === "locale" ? "zh" : "off");
    expect(mid[otherKey]).toBe(otherKey === "locale" ? "en" : "on");
    await decide(owner, second.payload.approvalId, { decision: "deny" });
    await conv.finish();
    expect((await settingsOf(owner))[otherKey]).toBe(otherKey === "locale" ? "en" : "on");
    await waitForEvent(db, conv.id, (e) => e.type === "run_finished");
  });
});
