import { randomUUID } from "node:crypto";
import type { ExternalEvent } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConversationLocations } from "../../src/conversations/conversation-locations.js";
import { externalActions } from "../../src/conversations/external/external-actions.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { decideAnswer, mirrorDecision } from "../../src/device-access/host-decisions.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_BUS, REDIS } from "../../src/infra/tokens.js";
import { QuestionsService } from "../../src/tools/questions.service.js";
import { hostCeiling } from "../device-access/host-fixture.js";
import {
  createAgent,
  createOrg,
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
import { TestHolder } from "../helpers/test-holder.js";
import { externalConversation, localHost, options } from "./action-fixture.js";

const extension = "fake-conversation-target";
let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let readA: Req, readB: Req;
let db: KernelDb;
let orgId: string, accountId: string, otherId: string, otherOrg: string;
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
  accountId = account.id;
  readA = await session(a, "owner");
  readB = await session(b, "owner");
  orgId = await createOrgWithProviders(a, readA);
  db = a.app.get(KernelDb);
  const accounts = a.app.get(AccountsService);
  otherId = (await accounts.createLocal({ login: "other", displayName: "Other", password: PW })).id;
  otherOrg = await createOrg(readA, "Second");
  await withOrgScope(orgId, () =>
    db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: otherId, role: "member" })
      .execute(),
  );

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

// Core does not install official plugins. Supply only the serving target name, keeping
// authentication, visibility, decision authority and both HTTP responses real.
function serveLocal(k: TestKernel) {
  const locations = k.app.get(ConversationLocations);
  const scope = locations.scope.bind(locations);
  return vi.spyOn(locations, "scope").mockImplementation(async (org, viewer) => {
    const result = await scope(org, viewer);
    if (org === orgId) result.serving.push("local-agents");
    return result;
  });
}

async function expectLocal(id: string, deviceId: string, held: boolean, pending: boolean) {
  await Promise.all(
    (
      [
        [a, readA],
        [b, readB],
      ] as const
    ).map(async ([k, read]) => {
      expect(await k.app.get(DeviceTargets).deliveryHeld(deviceId)).toBe(held);
      const res = await read({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/groups` });
      expect(res.statusCode, res.body).toBe(200);
      const { groups } = res.json() as { groups: Group[] };
      const group = groups.find((g) => g.conversations.some((c) => c.id === id));
      const row = group?.conversations.find((c) => c.id === id);
      if (!group || !row) throw new Error("Missing local conversation");
      for (const item of [group, row]) {
        if (pending) expect(item.pendingActions).toEqual(["approval"]);
        else expect(item).not.toHaveProperty("pendingActions");
      }
    }),
  );
}

it("keeps live approvals across disconnect but drops expired and revoked ones on both replicas", async () => {
  const { id, who, ask, modeId } = await withOrgScope(orgId, () => localHost(db, orgId, accountId));
  const holder = new TestHolder(a.app.get(REDIS), a.app.get(KERNEL_BUS), who.deviceId);
  const inspect = (held: boolean, pending: boolean) => expectLocal(id, who.deviceId, held, pending);
  const spies = [serveLocal(a), serveLocal(b)];
  try {
    await withOrgScope(orgId, () => ask("expires", "approval", "allow"));
    await holder.connect();
    try {
      await inspect(false, true);
    } finally {
      await holder.disconnect();
    }
    await inspect(true, true);
    await withOrgScope(orgId, () =>
      b.app
        .get(KernelDb)
        .updateTable("device_host_decisions")
        .set({ expires_at: new Date(0) })
        .where("conversation_id", "=", id)
        .where("kind", "=", "request")
        .execute(),
    );
    await inspect(true, false);
    await withOrgScope(orgId, () => ask("revoked", "approval", "allow"));
    await inspect(true, true);
    await withOrgScope(orgId, () =>
      db
        .updateTable("device_person_modes")
        .set({ revoked_at: new Date(), revoked_reason: "delegated" })
        .where("id", "=", modeId)
        .execute(),
    );
    await inspect(true, false);
    await holder.connect();
    try {
      await inspect(false, false);
      expect(holder.frames).toEqual([]);
    } finally {
      await holder.disconnect();
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
function conversation(extension: string) {
  return externalConversation(db, orgId, accountId, extension);
}

const candidate = (id: string) =>
  sql`SELECT ${id}::text AS id, 'group'::text AS group_key, ${id}::text AS display_id`;
const all = sql`SELECT id, 'group'::text AS group_key, id AS display_id FROM capybara.conversations`;

it("projects only distinct unanswered categories for this owner, organization and serving target", async () => {
  await withOrgScope(orgId, async () => {
    const { id, append } = await conversation("sample");
    const read = () => externalActions(db, orgId, accountId, ["sample"], candidate(id));
    const pending = (action: string) => ({ group_key: "group", display_id: id, action });
    const ask = (requestId: string, purpose?: string) =>
      append("external_request", requestId, {
        title: "Approve?",
        detail: "Private arguments",
        treeId: "tree",
        turnId: "turn",
        purpose,
        options: options("choice"),
      });
    await ask("q1", "question");
    const outside = await conversation("sample");
    await outside.append("external_request", "elsewhere", {
      treeId: "tree",
      turnId: "turn",
      purpose: "approval",
      title: "other",
      options: options("allow"),
    });
    expect(await read()).toEqual([pending("question")]);
    expect(await externalActions(db, orgId, accountId, ["sample"], candidate(outside.id))).toEqual([
      { group_key: "group", display_id: outside.id, action: "approval" },
    ]);
    expect(
      await externalActions(db, orgId, accountId, ["sample"], candidate(randomUUID())),
    ).toEqual([]);
    await outside.append("external_request_closed", "elsewhere", { reason: "cancelled" });
    await ask("q2", "question");
    await ask("a", "approval");
    await ask("old");
    await ask("new", "unrecognized");
    expect(await read()).toEqual(
      expect.arrayContaining([pending("question"), pending("approval"), pending("unknown")]),
    );
    expect(await read()).toHaveLength(3);
    expect(await externalActions(db, orgId, otherId, ["sample"], all)).toEqual([]);
    expect(await externalActions(db, orgId, accountId, ["other"], all)).toEqual([]);
    expect(await externalActions(db, orgId, accountId, [], all)).toEqual([]);
    expect(await externalActions(db, otherOrg, accountId, ["sample"], all)).toEqual([]);
    expect(
      await externalActions(db, orgId, accountId, ["sample", "local-agents"], all),
    ).toHaveLength(3);
    await append("external_request_closed", "q1", { reason: "cancelled" });
    await append("external_request_answered", "a", { optionId: "one", byAccountId: accountId });
    await ask("a", "approval");
    await append("external_request_closed", "new");
    expect(await read()).toHaveLength(2);
    await append("external_request_closed", "old");
    expect(await read()).toEqual([pending("question")]);
    await db
      .updateTable("conversations")
      .set({ archived_at: new Date() })
      .where("id", "=", id)
      .execute();
    expect(await read()).toEqual([]);
    await db
      .updateTable("conversations")
      .set({ archived_at: null, deleted_at: new Date() })
      .where("id", "=", id)
      .execute();
    expect(await read()).toEqual([]);
  });
});

function host() {
  return localHost(db, orgId, accountId);
}

it("checks each live local decision without requiring a connected socket or consuming the request", async () => {
  await withOrgScope(orgId, async () => {
    const { id, who, ask, append, treeId, turnId } = await host();
    const local = (account = accountId) =>
      externalActions(db, orgId, account, ["local-agents"], candidate(id));
    const pending = (action: string) => ({ group_key: "group", display_id: id, action });
    await ask("closed", "approval", "allow");
    await append("external_request_closed", "closed", { reason: "cancelled" });
    expect(await local()).toEqual([]);
    await ask("choice", "question", "choice");
    await ask("permission", "approval", "allow");
    await ask("mixed", "question", "allow");
    expect(
      await externalActions(db, orgId, accountId, ["local-agents"], candidate(randomUUID())),
    ).toEqual([]);
    const holder = new TestHolder(a.app.get(REDIS), a.app.get(KERNEL_BUS), who.deviceId);
    const held = () => a.app.get(DeviceTargets).deliveryHeld(who.deviceId);
    await holder.connect();
    try {
      expect(await held()).toBe(false);
      expect(await local()).toHaveLength(3);
    } finally {
      await holder.disconnect();
    }
    expect(await held()).toBe(true);
    expect(await local()).toHaveLength(3);
    expect(await local(otherId)).toEqual([]);
    await decideAnswer(db.db, who, "choice", "one", "web");
    expect(await local()).toEqual(
      expect.arrayContaining([pending("approval"), pending("unknown")]),
    );
    await holder.connect();
    try {
      expect(await held()).toBe(false);
      expect(await local()).toHaveLength(2);
      expect(holder.frames).toEqual([]);
    } finally {
      await holder.disconnect();
    }
    await mirrorDecision(db.db, who, {
      type: "external_request_closed",
      payload: { requestId: "permission", reason: "cancelled" },
    });
    expect(await local()).toEqual([pending("unknown")]);
    await mirrorDecision(db.db, who, {
      type: "external_turn",
      payload: { treeId, turnId, state: "ended" },
    });
    expect(await local()).toEqual([]);
  });
});

it("rejects expired, unbound and revoked decisions despite an unresolved event", async () => {
  await withOrgScope(orgId, async () => {
    const { id, ask, machineId, messageId, modeId, placement_id, who } = await host();
    const local = (account = accountId) =>
      externalActions(db, orgId, account, ["local-agents"], candidate(id));
    await ask("old", undefined, "allow");
    const pending = [{ group_key: "group", display_id: id, action: "unknown" }];
    expect(await local()).toEqual(pending);
    await db
      .updateTable("device_host_decisions")
      .set({ expires_at: new Date(0) })
      .where("conversation_id", "=", id)
      .where("kind", "=", "request")
      .execute();
    expect(await local()).toEqual([]);
    await ask("new", undefined, "choice");
    const message = () => db.updateTable("device_host_decisions").where("id", "=", messageId);
    await message().set({ dispatched_at: null }).execute();
    expect(await local()).toEqual([]);
    await message().set({ dispatched_at: new Date() }).execute();
    const placement = () =>
      db.updateTable("device_service_placements").where("placement_id", "=", placement_id);
    await placement().set({ epoch: "retired" }).execute();
    expect(await local()).toEqual([]);
    await placement().set({ epoch: hostCeiling.epoch, status: "sealed" }).execute();
    expect(await local()).toEqual(pending);
    await placement().set({ status: "stopped" }).execute();
    expect(await local()).toEqual([]);
    await placement().set({ status: "ready" }).execute();
    const hidden = () =>
      externalActions(
        db,
        orgId,
        accountId,
        ["local-agents"],
        sql`SELECT ${id}::text AS id, 'group'::text AS group_key, NULL::text AS display_id`,
      );
    expect(await hidden()).toEqual([{ group_key: "group", display_id: null, action: "unknown" }]);
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    await machine()
      .set({ consent: JSON.stringify({ ...hostCeiling, hostServices: "yes" }) })
      .execute();
    expect(await local()).toEqual([]);
    expect(await hidden()).toEqual([]);
    await machine()
      .set({ consent: JSON.stringify(hostCeiling) })
      .execute();
    expect(await local()).toEqual(pending);
    await machine().set({ pending_ceiling_reductions: "[{}]" }).execute();
    expect(await local()).toEqual([]);
    await machine()
      .set({ pending_ceiling_reductions: "[]", legacy_settlement_fence: randomUUID() })
      .execute();
    expect(await local()).toEqual([]);
    await machine().set({ legacy_settlement_fence: null }).execute();
    const grant = () =>
      db
        .updateTable("device_owner_consents")
        .where("device_id", "=", who.deviceId)
        .where("kind", "=", "service");
    await grant().set({ revoked_at: new Date(), revoked_reason: "withdrawn" }).execute();
    expect(await local()).toEqual([]);
    await grant().set({ revoked_at: null, revoked_reason: null }).execute();
    expect(await local()).toEqual(pending);
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "delegated" })
      .where("id", "=", modeId)
      .execute();
    expect(await local()).toEqual([]);
  });
  await withOrgScope(otherOrg, async () =>
    expect(await externalActions(db, otherOrg, accountId, ["local-agents", "sample"], all)).toEqual(
      [],
    ),
  );
});

it("keeps a pending action private when another member has the same unbound location on both replicas", async () => {
  const { owner, member } = await withOrgScope(orgId, async () => {
    const owner = await externalConversation(db, orgId, accountId, extension);
    const member = await externalConversation(db, orgId, otherId, extension);
    await owner.append("external_request", "private-review", {
      treeId: "private-tree",
      turnId: "private-turn",
      purpose: "approval",
      title: "Owner approval",
      options: options("allow"),
    });
    return { owner, member };
  });
  const read = async (req: Req) => {
    const res = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/groups` });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { groups: Group[] }).groups;
  };
  try {
    for (const [k, ownerReq] of [
      [a, readA],
      [b, readB],
    ] as const) {
      const groups = await read(ownerReq);
      const marked = groups.find((g) => g.conversations.some((c) => c.id === owner.id));
      expect(marked?.pendingActions).toEqual(["approval"]);
      expect(marked?.conversations.find((c) => c.id === owner.id)?.pendingActions).toEqual([
        "approval",
      ]);
      const others = await read(await session(k, "other"));
      const rows = others.flatMap((g) => g.conversations);
      expect(rows.some((c) => c.id === member.id)).toBe(true);
      expect(rows.some((c) => c.id === owner.id)).toBe(false);
      for (const item of [...others, ...rows]) expect(item).not.toHaveProperty("pendingActions");
    }
  } finally {
    await withOrgScope(orgId, () =>
      owner.append("external_request_closed", "private-review", { reason: "cancelled" }),
    );
  }
});
