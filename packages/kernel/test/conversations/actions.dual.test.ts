import { randomUUID } from "node:crypto";
import type { ExternalEvent } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { QuestionsService } from "../../src/tools/questions.service.js";
import {
  createAgent,
  createOrgWithProviders,
  enableExtensions,
  observeFixtureGrants,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const extension = "fake-conversation-target";
let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let readA: Req, readB: Req;
let orgId: string;
const chat = randomUUID();
const external = randomUUID();
const runId = randomUUID();

// Keep workers off. A committed answer must remove the indicator before a resumed run or
// external delivery can make progress on either replica.
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const base = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  const config = { ...base, extensions: [...base.extensions, fakeExtensionEntry(extension)] };
  a = await startKernel(config);
  b = await startKernel(config);
  const account = await a.app.get(AccountsService).createLocal({
    login: "owner",
    displayName: "Owner",
    password: PW,
  });
  readA = await session(a, "owner");
  readB = await session(b, "owner");
  orgId = await createOrgWithProviders(a, readA);
  const db = a.app.get(KernelDb);
  await enableExtensions(db.pool, orgId, extension);
  for (const k of [a, b]) {
    await observeFixtureGrants(k);
    const points = k.app.get(ExtensionPointDefaults);
    await waitFor(
      () => withOrgScope(orgId, () => points.serves(orgId, TARGET_POINT, extension)),
      30_000,
      "the external target serves on both replicas",
    );
  }
  const agent = await createAgent(readA, orgId);
  await withOrgScope(orgId, async () => {
    const target = JSON.stringify({ extension, targetKey: "echo", label: "Echo" });
    await sql`INSERT INTO capybara.conversations
      (id, org_id, account_id, agent_id, kind, source, external) VALUES
      (${chat}, ${orgId}, ${account.id}, ${agent}, 'chat', 'web', NULL),
      (${external}, ${orgId}, ${account.id}, NULL, 'external', 'web', ${target}::jsonb)`.execute(
      db.db,
    );
    await sql`INSERT INTO capybara.runs
      (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
      VALUES (${runId}, ${chat}, 'waiting', 1, ${account.id}, 0)`.execute(db.db);
  });
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

type Pending = { pendingActions?: string[] };
type Group = Pending & { conversations: (Pending & { id: string })[] };

async function expectActions(native: string[], target: string[]) {
  const check = (value: Pending, expected: string[]) => {
    if (expected.length) expect(value.pendingActions).toEqual(expected);
    else expect(value).not.toHaveProperty("pendingActions");
  };
  await Promise.all(
    [readA, readB].map(async (read) => {
      const res = await read({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/groups` });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain("private prompt");
      const { groups } = res.json() as { groups: Group[] };
      const group = groups.find((g) => g.conversations.some((c) => c.id === chat));
      if (!group) throw new Error("Missing native conversation");
      const rows = new Map(group.conversations.map((row) => [row.id, row]));
      const nativeRow = rows.get(chat);
      const targetRow = rows.get(external);
      if (!nativeRow || !targetRow) throw new Error("The two unbound chats must share a group");
      check(nativeRow, native);
      check(targetRow, target);
      check(group, [...target, ...native]);
    }),
  );
}

it("reflects a racing answer, external closure and duplicate replay on both replicas", async () => {
  await expectActions([], []);
  const question = await withOrgScope(orgId, () =>
    a.app.get(QuestionsService).ask({
      orgId,
      conversationId: chat,
      runId,
      step: 1,
      callId: "ask",
      attempt: 1,
      toolKey: "AskUserQuestion",
      form: {
        title: "private prompt",
        fields: [{ key: "x", label: "X", schema: { type: "string" } }],
      },
      state: null,
    }),
  );
  await expectActions(["question"], []);
  const append = (k: TestKernel, event: ExternalEvent) =>
    withOrgScope(orgId, () =>
      k.app
        .get(ExternalConversationsService)
        .appendExternal(extension, { orgId, conversationId: external, events: [event] }, () => {}),
    );
  const request: ExternalEvent = {
    type: "external_request",
    payload: {
      treeId: "tree",
      turnId: "turn",
      requestId: "review",
      purpose: "approval",
      title: "private prompt",
      options: [{ id: "no", label: { zh: "否", en: "No" } }],
    },
  };
  await append(b, request);
  await expectActions(["question"], ["approval"]);
  const answer = (send: Req) =>
    send({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/questions/${question.id}/answer`,
      payload: { answer: { x: "done" } },
    });
  const replies = await Promise.all([answer(readA), answer(readB)]);
  expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(replies.find((r) => r.statusCode === 409)?.json()).toMatchObject({
    error: { code: "question.already_answered" },
  });
  await expectActions([], ["approval"]);
  await append(a, {
    type: "external_request_closed",
    payload: { requestId: "review", reason: "expired" },
  });
  await expectActions([], []);
  await append(b, request);
  await expectActions([], []);
});
