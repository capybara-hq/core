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
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { externalActions } from "../../src/conversations/external/external-actions.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import {
  revalidateObservationBindings,
  selectObservationBindings,
} from "../../src/conversations/external/local-observation-bindings.js";
import { SidebarObservations } from "../../src/conversations/sidebar-observations.js";
import { decideAnswer, mirrorDecision } from "../../src/device-access/host-decisions.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_BUS, REDIS } from "../../src/infra/tokens.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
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
import {
  externalConversation,
  localHost,
  localLaunch,
  observationReservations,
  options,
  serveLocal,
} from "./action-fixture.js";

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
  const spies = [serveLocal(a, orgId), serveLocal(b, orgId)];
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

async function sidebar(read: Req, id: string, query = "") {
  const res = await read({
    method: "GET",
    url: `/api/v1/orgs/${orgId}/conversations/groups${query}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  const groups = res.json().groups as (Group & { key: string; next: string | null })[];
  const group = groups.find((g) => g.conversations.some((c) => c.id === id));
  return { group, row: group?.conversations.find((c) => c.id === id) };
}

it("reads only returned interactive rows and never overwrites pending actions or stops", () =>
  withOrgScope(orgId, async () => {
    const { id, who, launch, ask } = await localLaunch(db, orgId, accountId);
    const sibling = await externalConversation(db, orgId, accountId, "local-agents", who.deviceId);
    const label = randomUUID();
    await db
      .updateTable("conversations")
      .set({ title: label })
      .where("id", "in", [id, sibling.id])
      .execute();
    await db
      .updateTable("conversations")
      .set({ updated_at: new Date(0) })
      .where("id", "=", id)
      .execute();
    const target = serveLocal(b, orgId);
    const projection = b.app.get(SidebarObservations).projection;
    const live = { state: "running", remainingMs: 1000 } as const;
    const read = vi.spyOn(projection, "read").mockResolvedValue(
      new Map([
        [id, live],
        [sibling.id, live],
      ]),
    );
    const holder = new TestHolder(a.app.get(REDIS), a.app.get(KERNEL_BUS), who.deviceId);
    try {
      await holder.connect();
      const query = `?q=${label}`;
      const { group } = await sidebar(readB, sibling.id, `${query}&perGroup=1`);
      expect(group?.next).toBeTruthy();
      expect(read.mock.calls.map((call) => call[2])).toEqual([[sibling.id]]);
      const overflow = await readB({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations?locationKey=${group?.key}&after=${group?.next}&q=${label}`,
      });
      expect(overflow.json().conversations).toMatchObject([{ id, localProcess: live }]);
      expect(read.mock.calls.map((call) => call[2])).toEqual([[sibling.id], [id]]);
      read.mockClear();
      const service = b.app.get(ConversationsService);
      const opts = { q: label, limit: 20, perGroup: 5, observations: projection };
      await service.listGroups(orgId, accountId, opts);
      await b.app
        .get(TransactionHost)
        .run(() => service.listGroups(orgId, accountId, { ...opts, interactive: true }));
      await sidebar(readB, id, `${query}&archived=1`);
      await sidebar(await session(b, "other"), id, query);
      expect(read).not.toHaveBeenCalled();
      await launch().set({ outcome: "accepted", death_reported: true }).execute();
      expect((await sidebar(readB, id, query)).row).toHaveProperty("localProcess.state", "stopped");
      await launch().set({ death_reported: false }).execute();
      await ask("replacement", "approval", "allow");
      const pending = (await sidebar(readB, id, query)).row;
      expect(pending?.pendingActions).toEqual(["approval"]);
      expect(pending).not.toHaveProperty("localProcess");
      expect(read.mock.calls.map((call) => call[2])).toEqual([[sibling.id], [sibling.id]]);
      expect(holder.frames).toEqual([]);
    } finally {
      read.mockRestore();
      target.mockRestore();
      await holder.disconnect();
    }
  }));

it("shows only the owner's latest accepted terminal launch on grouped and overflow pages", async () => {
  const { id, who, launch, treeId, placement_id, ask, append } = await withOrgScope(orgId, () =>
    localLaunch(db, orgId, accountId),
  );
  const spies = [serveLocal(a, orgId), serveLocal(b, orgId)];
  const holder = new TestHolder(a.app.get(REDIS), a.app.get(KERNEL_BUS), who.deviceId);
  const check = async (resume?: string) => {
    for (const read of [readA, readB]) {
      const { row, group } = await sidebar(read, id);
      expect(row).toBeDefined();
      expect(group).not.toHaveProperty("localProcess");
      if (resume) expect(row).toHaveProperty("localProcess", { state: "stopped", resume });
      else expect(row).not.toHaveProperty("localProcess");
    }
  };
  try {
    await holder.connect();
    await withOrgScope(orgId, async () => {
      await launch().set({ death_reported: true }).execute();
      await check();
      await launch().set({ outcome: "uncertain" }).execute();
      await check();
      await launch().set({ outcome: "accepted" }).execute();
      await check("unknown");
      await launch().set({ death_reported: false, resume: "attempt" }).execute();
      await check();
      await launch().set({ stop_acknowledged: true }).execute();
      await check("unknown");
      await launch().set({ death_reported: true }).execute();
      await check("attempt");
      // A decision for the replacement can become visible between list reads.
      // Keep the action and omit any contradictory stop from the same response.
      await ask("replacement", "approval", "allow");
      await check();
      expect((await sidebar(readB, id)).row?.pendingActions).toEqual(["approval"]);
      await append("external_request_closed", "replacement", { reason: "cancelled" });
      await check("attempt");
      expect((await sidebar(await session(b, "other"), id)).row).toBeUndefined();
      const service = a.app.get(ConversationsService);
      const background = await service.listGroups(orgId, accountId, { limit: 20, perGroup: 5 });
      expect(
        background.groups.flatMap((g) => g.conversations).find((c) => c.id === id),
      ).not.toHaveProperty("localProcess");
      const newer = await externalConversation(db, orgId, accountId, "local-agents", who.deviceId);
      const { group } = await sidebar(readB, newer.id, "?perGroup=1");
      expect(group?.next).toBeTruthy();
      expect(group?.conversations[0]).not.toHaveProperty("localProcess");
      const url = `/api/v1/orgs/${orgId}/conversations`;
      const overflow = await readA({
        method: "GET",
        url: `${url}?locationKey=${group?.key}&after=${group?.next}`,
      });
      expect(overflow.statusCode, overflow.body).toBe(200);
      expect(overflow.json().conversations).toMatchObject([
        { id, localProcess: { state: "stopped", resume: "attempt" } },
      ]);
      expect(overflow.body).not.toContain(treeId);
      expect(overflow.body).not.toContain(placement_id);
      const history = await readA({ method: "GET", url });
      expect(
        history.json().conversations.find((c: { id: string }) => c.id === id),
      ).not.toHaveProperty("localProcess");
      await db
        .updateTable("conversations")
        .where("id", "=", id)
        .set({ external_delivered_seq: -1, external_state: "ended" })
        .execute();
      await check("new_conversation");
      expect(holder.frames).toEqual([]);
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
    await holder.disconnect();
  }
});

function serveLocalViews() {
  const spies: { mockRestore(): void }[] = [serveLocal(a, orgId), serveLocal(b, orgId)];
  for (const k of [a, b]) {
    const points = k.app.get(ExtensionPointDefaults);
    const serves = points.serves.bind(points);
    spies.push(
      vi
        .spyOn(points, "serves")
        .mockImplementation(
          async (org, point, name) =>
            (org === orgId && point === TARGET_POINT && name === "local-agents") ||
            serves(org, point, name),
        ),
    );
  }
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

async function checkLocal(id: string, state?: string, readOnly = false) {
  const url = `/api/v1/orgs/${orgId}/conversations`;
  for (const read of [readA, readB]) {
    const res = await read({ method: "GET", url: `${url}/${id}` });
    expect(res.statusCode).toBe(200);
    const history = await read({ method: "GET", url });
    const rows = [
      res.json().conversation,
      (await sidebar(read, id)).row,
      history.json().conversations.find((c: { id: string }) => c.id === id),
    ];
    for (const row of rows) {
      expect(row).toMatchObject({ external: { state: "running" } });
      expect(row.localTurn).toEqual(state ? { state } : undefined);
      expect(!!row.localReadOnly).toBe(readOnly);
    }
  }
}

const program = { version: "0.1.0", os: "linux", arch: "x64" };
async function enroll(deviceId: string) {
  const machines = a.app.get(DialInMachines);
  const { machineId } = await a.app.get(TransactionHost).run(() =>
    machines.issue({
      orgId,
      accountId,
      deviceId,
      name: "Laptop",
      os: "linux",
      arch: "x64",
      programVersion: program.version,
    }),
  );
  await machines.recordConnect(machineId, program, hostCeiling);
  return { orgId, accountId, deviceId, machineId };
}

it("keeps unobserved work active across heartbeat gaps, checks only stale leases and recovers", () =>
  withOrgScope(orgId, async () => {
    const restore = serveLocalViews();
    const { id, who, treeId, launch, messageId, machineId } = await localLaunch(
      db,
      orgId,
      accountId,
    );
    const deviceId = who.deviceId;
    const redis = a.app.get(REDIS);
    const holder = new TestHolder(redis, a.app.get(KERNEL_BUS), deviceId);
    const relay = a.app.get(DialInRelay);
    const online = vi.spyOn(relay, "online");
    try {
      const machines = a.app.get(DialInMachines);
      await machines.recordConnect(machineId, program);
      await holder.connect();
      const external = a.app.get(ExternalConversationsService);
      const event = await external.send(orgId, id, accountId, {
        text: "Run the long task",
        interrupt: false,
      });
      if (event.type !== "external_user_message") throw Error("Missing turn");
      const turnId = event.payload.messageId;
      await external.setExternalState(
        "local-agents",
        { orgId, conversationId: id, state: "running" },
        () => {},
      );
      await checkLocal(id);
      await db
        .updateTable("device_host_decisions")
        .set({ turn_id: turnId, decision: JSON.stringify({ outcome: "accepted" }) })
        .where("id", "=", messageId)
        .execute();
      await launch().set({ outcome: "accepted" }).execute();
      await checkLocal(id);
      await holder.disconnect();
      const age = (seconds: number) =>
        db
          .updateTable("device_machines")
          .set({ last_seen_at: sql<Date>`now() - make_interval(secs => ${seconds})` })
          .where("id", "=", machineId)
          .execute();
      await age(120);
      await checkLocal(id);
      expect(online).not.toHaveBeenCalledWith(deviceId);
      await holder.connect();
      await age(600);
      await checkLocal(id);
      expect(online).toHaveBeenCalledWith(deviceId);
      const second = await externalConversation(db, orgId, accountId, "local-agents", deviceId);
      await db
        .updateTable("conversations")
        .set({ external_state: "waiting" })
        .where("id", "=", second.id)
        .execute();
      online.mockClear();
      const list = await readA({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations` });
      expect(list.statusCode).toBe(200);
      expect(online.mock.calls.filter(([key]) => key === deviceId)).toHaveLength(1);
      // Block the real lease reader on its own connection. A late negative
      // answer must not change a returned view. Release via the other replica.
      const blocker = randomUUID();
      await holder.disconnect();
      const blocked = redis.blpop(blocker, 10);
      try {
        const view = await a.app
          .get(ConversationsService)
          .getWithOwner(orgId, id, accountId, true, relay);
        expect(view.localTurn).toBeUndefined();
      } finally {
        await b.app.get(REDIS).lpush(blocker, "release");
        await blocked;
      }
      await holder.connect();
      await holder.disconnect();
      await checkLocal(id, "unknown");
      // A Redis error is not negative evidence.
      await redis.lpush(deviceLeaseKey(deviceId), "bad-type");
      try {
        await checkLocal(id);
      } finally {
        await redis.del(deviceLeaseKey(deviceId));
      }
      await holder.connect();
      await machines.recordConnect(machineId, program);
      await checkLocal(id);
      await external.appendExternal(
        "local-agents",
        {
          orgId,
          conversationId: id,
          events: [{ type: "external_turn", payload: { state: "ended", treeId, turnId } }],
        },
        () => {},
      );
      await checkLocal(id, "idle");
    } finally {
      await holder.disconnect();
      online.mockRestore();
      restore();
    }
  }));

it("matches exact turn outcomes without observations on both replicas and isolates delayed ends", () =>
  withOrgScope(orgId, async () => {
    const restore = serveLocalViews();
    const { id, who, launch, messageId, treeId, turnId, placement_id, machineId } =
      await localLaunch(db, orgId, accountId);
    const holder = new TestHolder(a.app.get(REDIS), a.app.get(KERNEL_BUS), who.deviceId);
    const event = (seq: number, type: string, payload: Record<string, unknown>) =>
      db
        .insertInto("conversation_events")
        .values({
          org_id: orgId,
          conversation_id: id,
          seq: String(seq),
          type,
          payload: JSON.stringify(payload),
        })
        .execute();
    const online = vi.spyOn(a.app.get(DialInRelay), "online");
    const accepted = JSON.stringify({ outcome: "accepted" });
    try {
      await holder.connect();
      await a.app.get(DialInMachines).recordConnect(machineId, program);
      await db
        .updateTable("conversations")
        .set({ external_state: "running" })
        .where("id", "=", id)
        .execute();
      await event(1, "external_user_message", { messageId: turnId, deliverySeq: 1 });
      await checkLocal(id);
      await db
        .updateTable("device_host_decisions")
        .where("id", "=", messageId)
        .set({ decision: accepted })
        .execute();
      await launch().set({ outcome: "accepted" }).execute();
      await checkLocal(id);
      await db
        .updateTable("device_machines")
        .where("id", "=", machineId)
        .set({ last_seen_at: sql<Date>`now()-interval '1 hour'` })
        .execute();
      const stop = { treeId, turnId, state: "failed", code: "stopped" };
      await event(2, "external_turn", { ...stop, treeId: randomUUID() });
      await checkLocal(id);
      await event(3, "external_turn", { treeId, turnId, state: "ended" });
      online.mockClear();
      await checkLocal(id, "idle");
      expect(online).not.toHaveBeenCalledWith(who.deviceId);
      let seq = 3;
      for (const [outcome, expected] of [
        ["failed", "failed"],
        ["stopped", "stopped"],
        ["ack", "stopped"],
        ["death", "stopped"],
      ] as const) {
        const next = randomUUID();
        await event(++seq, "external_user_message", { messageId: next, deliverySeq: seq });
        await launch().set({ stop_acknowledged: false, death_reported: false }).execute();
        await checkLocal(id);
        await db
          .insertInto("device_host_decisions")
          .values({
            id: randomUUID(),
            org_id: orgId,
            conversation_id: id,
            device_id: who.deviceId,
            account_id: accountId,
            kind: "message",
            tree_id: treeId,
            turn_id: next,
            placement_id,
            dispatched_at: new Date(),
            scope: "{}",
            decision:
              outcome === "stopped" ? JSON.stringify({ outcome: "already_handled" }) : accepted,
          })
          .execute();
        await event(++seq, "external_turn", stop);
        await checkLocal(id);
        if (outcome === "ack") await launch().set({ stop_acknowledged: true }).execute();
        else if (outcome === "death") await launch().set({ death_reported: true }).execute();
        else {
          const end = {
            ...stop,
            turnId: next,
            code: outcome === "failed" ? "start_failed" : "stopped",
          };
          await event(++seq, "external_turn", end);
          await event(++seq, "external_turn", end);
        }
        online.mockClear();
        await checkLocal(id, expected);
        expect(online).not.toHaveBeenCalledWith(who.deviceId);
      }
      expect(
        await a.app
          .get(DialInMachines)
          .logOut({ orgId, accountId, machineId, deviceId: who.deviceId }),
      ).toBe(true);
      await checkLocal(id, "stopped", true);
      expect(online).not.toHaveBeenCalledWith(who.deviceId);
    } finally {
      online.mockRestore();
      await holder.disconnect();
      restore();
    }
  }));

it("preserves real approvals, withdraws device actions and notifies only the owner on logout, return and deletion", () =>
  withOrgScope(orgId, async () => {
    const restore = serveLocalViews();
    const { id, who, ask, machineId, launch } = await localLaunch(db, orgId, accountId);
    const { deviceId } = who;
    const machines = a.app.get(DialInMachines);
    const online = vi.spyOn(a.app.get(DialInRelay), "online");
    const hints = vi.spyOn(a.app.get(InvalidationHints), "publishAfterCommit");
    const notified = () =>
      expect(hints).toHaveBeenCalledWith([acctTopic(accountId)], { kind: "conversation-state" });
    const url = `/api/v1/orgs/${orgId}/conversations`;
    try {
      await machines.recordConnect(machineId, program);
      await launch().set({ outcome: "accepted" }).execute();
      await db
        .updateTable("conversations")
        .set({ external_state: "running" })
        .where("id", "=", id)
        .execute();
      await ask("review", "approval", "allow");
      online.mockClear();
      await checkLocal(id, "waiting");
      expect(online).not.toHaveBeenCalledWith(deviceId);
      hints.mockClear();
      expect(await machines.logOut({ orgId, accountId, deviceId, machineId })).toBe(true);
      notified();
      online.mockClear();
      await checkLocal(id, "unknown", true);
      expect(online).not.toHaveBeenCalledWith(deviceId);
      const abort = async () =>
        expect((await readA({ method: "POST", url: `${url}/${id}/abort` })).statusCode).toBe(202);
      await abort();
      const other = await session(b, "other");
      const role = (value: "member" | "admin") =>
        db
          .updateTable("memberships")
          .set({ role: value })
          .where("org_id", "=", orgId)
          .where("account_id", "=", otherId)
          .execute();
      try {
        for (const value of ["member", "admin"] as const) {
          await role(value);
          expect((await other({ method: "GET", url: `${url}/${id}` })).statusCode).toBe(404);
          expect((await sidebar(other, id)).row).toBeUndefined();
        }
      } finally {
        await role("member");
      }
      const { token } = await b.app
        .get(ApiTokenService)
        .createPersonal(accountId, { name: "local-turn" });
      for (const suffix of [`/${id}`, "", "/groups"]) {
        const pat = await b.http.inject({
          method: "GET",
          url: url + suffix,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(pat.statusCode).toBe(200);
        expect(pat.body).toContain(id);
        expect(pat.body).not.toMatch(/localTurn|localReadOnly/);
      }
      hints.mockClear();
      const replacement = await enroll(deviceId);
      await db
        .updateTable("device_machines")
        .where("id", "=", replacement.machineId)
        .set({ last_seen_at: sql<Date>`now()-interval '1 hour'` })
        .execute();
      notified();
      online.mockClear();
      await checkLocal(id, "unknown");
      expect(online).not.toHaveBeenCalledWith(deviceId);
      hints.mockClear();
      await a.app.get(DevicesService).remove(orgId, accountId, deviceId);
      notified();
      online.mockClear();
      await checkLocal(id, "unknown", true);
      expect(online).not.toHaveBeenCalledWith(deviceId);
      await abort();
      await db
        .updateTable("conversations")
        .set({ external_state: "idle" })
        .where("id", "=", id)
        .execute();
      expect(
        (await readB({ method: "GET", url: `${url}/${id}` })).json().conversation,
      ).toMatchObject({ localReadOnly: true });
    } finally {
      online.mockRestore();
      hints.mockRestore();
      restore();
    }
  }));

it("forgets a repeated death when a mixed-version writer reserves a replacement", async () => {
  const spies = [
    serveLocal(b, orgId),
    ...[a, b].map((k) => {
      const points = k.app.get(ExtensionPointDefaults);
      const serves = points.serves.bind(points);
      return vi
        .spyOn(points, "serves")
        .mockImplementation(
          async (org, point, extension) =>
            (org === orgId && point === TARGET_POINT && extension === "local-agents") ||
            serves(org, point, extension),
        );
    }),
  ];
  try {
    await withOrgScope(orgId, async () => {
      const { id, launch, who, placement_id, treeId, machineId, bindingId } = await localLaunch(
        db,
        orgId,
        accountId,
      );
      const death = (k: TestKernel) =>
        k.app.get(ExternalConversationsService).appendExternal(
          "local-agents",
          {
            orgId,
            conversationId: id,
            events: [
              {
                type: "tree_ended",
                payload: {
                  treeId,
                  service: "local-agents.agents",
                  placementId: placement_id,
                  reason: "exited",
                },
              },
            ],
          },
          () => {},
        );
      await death(a);
      expect((await sidebar(readB, id)).row).not.toHaveProperty("localProcess");
      await launch().set({ outcome: "accepted" }).execute();
      await death(b);
      expect((await sidebar(readB, id)).row).toHaveProperty("localProcess", {
        state: "stopped",
        resume: "unknown",
      });
      await db
        .updateTable("device_work_bindings")
        .where("id", "=", bindingId)
        .set({ status: "stopped", stopped_at: new Date() })
        .execute();
      await db
        .insertInto("device_work_bindings")
        .values({
          id: randomUUID(),
          org_id: orgId,
          conversation_id: id,
          account_id: accountId,
          device_id: who.deviceId,
          instance_id: who.deviceId,
          service: "local-agents.agents",
          machine_id: machineId,
          epoch: hostCeiling.epoch,
          placement_id,
          tree_id: randomUUID(),
          status: "dispatching",
          required_scope: "{}",
        })
        .execute();
      await death(a);
      expect((await sidebar(readB, id)).row).not.toHaveProperty("localProcess");
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

it("rechecks exact enrollment, grants, installed placement and mode after binding cleanup", async () => {
  const spy = serveLocal(b, orgId);
  try {
    await withOrgScope(orgId, async () => {
      const { id, launch, bindingId, modeId, who, machineId } = await localLaunch(
        db,
        orgId,
        accountId,
      );
      await launch()
        .set({ outcome: "accepted", death_reported: true, resume: "new_conversation" })
        .execute();
      await db.deleteFrom("device_work_bindings").where("id", "=", bindingId).execute();
      const absent = async () =>
        expect((await sidebar(readB, id)).row).not.toHaveProperty("localProcess");
      const present = async () =>
        expect((await sidebar(readB, id)).row).toHaveProperty("localProcess", {
          state: "stopped",
          resume: "new_conversation",
        });
      await present();
      const latest = await db
        .selectFrom("device_local_launches")
        .selectAll()
        .where("conversation_id", "=", id)
        .executeTakeFirstOrThrow();
      for (const field of [
        "host_consent_revision",
        "service_consent_revision",
        "mode_revision",
      ] as const) {
        await launch()
          .set({ [field]: latest[field] + 1 })
          .execute();
        await absent();
        await launch()
          .set({ [field]: latest[field] })
          .execute();
      }
      for (const field of [
        "host_consent_id",
        "service_consent_id",
        "mode_id",
        "instance_id",
        "placement_id",
        "digest",
      ] as const) {
        await launch()
          .set({ [field]: randomUUID() })
          .execute();
        await absent();
        await launch()
          .set({ [field]: latest[field] })
          .execute();
      }
      await present();
      const consent = () =>
        db.updateTable("device_owner_consents").where("id", "=", latest.service_consent_id);
      await consent().set({ revoked_at: new Date(), revoked_reason: "withdrawn" }).execute();
      await absent();
      await consent().set({ revoked_at: null, revoked_reason: null }).execute();
      const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
      await machine()
        .set({ consent_revision: hostCeiling.revision + 1 })
        .execute();
      await absent();
      await machine().set({ consent_revision: hostCeiling.revision }).execute();
      const installed = () =>
        db.updateTable("device_host_services").where("device_id", "=", who.deviceId);
      await installed().set({ stop_owed_at: new Date() }).execute();
      await absent();
      await installed().set({ stop_owed_at: null }).execute();
      const mode = () => db.updateTable("device_person_modes").where("id", "=", modeId);
      await mode().set({ agent: "codex" }).execute();
      await absent();
      await mode().set({ agent: "claude", root: "/elsewhere" }).execute();
      await absent();
      await mode()
        .set({ root: `~/.capybara/workspace/${who.deviceId}` })
        .execute();
      await present();
      const conv = () => db.updateTable("conversations").where("id", "=", id);
      await conv().set({ archived_at: new Date() }).execute();
      expect((await sidebar(readB, id, "?archived=1")).row).not.toHaveProperty("localProcess");
      await mode().set({ revoked_at: new Date(), revoked_reason: "archived" }).execute();
      await conv().set({ archived_at: null }).execute();
      await absent();
    });
  } finally {
    spy.mockRestore();
  }
});

async function observationHost(owner = accountId) {
  const { id, who, machineId, bindingId, modeId, placement_id } = await localLaunch(
    db,
    orgId,
    owner,
  );
  const { digest, epoch } = await db
    .selectFrom("device_service_placements")
    .select(["digest", "epoch"])
    .where("placement_id", "=", placement_id)
    .executeTakeFirstOrThrow();
  const service = {
    orgId,
    accountId: owner,
    deviceId: who.deviceId,
    machineId,
    epoch,
    instanceId: who.deviceId,
    placementId: placement_id,
    digest,
  };
  const { reserve, another } = await observationReservations(
    db,
    a.app.get(OutboxService),
    service,
    id,
    modeId,
    bindingId,
  );
  return { service, reserve, another, modeId };
}

it("requires confirmation and the exact current admission on both replicas", async () => {
  await withOrgScope(orgId, async () => {
    const { service, reserve, modeId } = await observationHost();
    const { key, row } = await reserve(randomUUID());
    const other = b.app.get(KernelDb);
    const page = async () => (await selectObservationBindings(db, service, 4)).bindings;
    const check = () => revalidateObservationBindings(other, service, [row]);
    expect(await page()).toEqual([]);
    expect(await check()).toEqual([]);
    expect(await confirmTree(db.db, key, 1)).toBe(true);
    expect(await page()).toEqual([row]);
    expect(await check()).toEqual([row]);
    const second = await observationHost(otherId);
    const sameTree = await second.another(row.treeId);
    const mixed = [row, sameTree];
    expect(await revalidateObservationBindings(other, service, mixed)).toEqual([row]);
    expect(await revalidateObservationBindings(other, second.service, mixed)).toEqual([sameTree]);
    for (const field of Object.keys(service)) {
      const wrong = { ...service, [field]: field === "accountId" ? otherId : randomUUID() };
      expect((await selectObservationBindings(db, wrong, 4)).bindings).toEqual([]);
      expect(await revalidateObservationBindings(other, wrong, [row])).toEqual([]);
    }
    for (const changed of [
      { treeId: randomUUID() },
      { bindingId: randomUUID() },
      { revision: 2 },
      { conversationId: external },
    ])
      expect(await revalidateObservationBindings(other, service, [{ ...row, ...changed }])).toEqual(
        [],
      );
    const launch = () =>
      db.updateTable("device_local_launches").where("binding_id", "=", row.bindingId);
    for (const flag of ["death_reported", "stop_acknowledged"] as const) {
      await launch()
        .set({ [flag]: true })
        .execute();
      expect(await check()).toEqual([]);
      await launch()
        .set({ [flag]: false })
        .execute();
    }
    const mode = () => db.updateTable("device_person_modes").where("id", "=", modeId);
    await mode().set({ mode: "auto" }).execute();
    expect(await check()).toEqual([]);
    await mode().set({ mode: "manual" }).execute();
    expect(await check()).toEqual([row]);
    const successor = await reserve(randomUUID());
    expect(await check()).toEqual([]);
    expect(await page()).toEqual([]);
    expect(await confirmTree(db.db, successor.key, 1)).toBe(true);
    expect(await page()).toEqual([successor.row]);
    await mode().set({ revoked_at: new Date(), revoked_reason: "archived" }).execute();
    expect(await page()).toEqual([]);
  });
});

it("advances past ineligible trees and revalidates only the selected subset", async () => {
  await withOrgScope(orgId, async () => {
    const { service, reserve, another } = await observationHost();
    const trees: [string, string, string, string] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    trees.sort();
    const firstTree = await reserve(trees[0]);
    expect(await confirmTree(db.db, firstTree.key, 1)).toBe(true);
    await db
      .updateTable("device_local_launches")
      .set({ death_reported: true })
      .where("binding_id", "=", firstTree.row.bindingId)
      .execute();
    const x = await another(trees[1]);
    const y = await another(trees[2]);
    const z = await another(trees[3]);
    const first = await selectObservationBindings(db, service, 1);
    expect(first).toEqual({ bindings: [], next: trees[0] });
    expect(await selectObservationBindings(db, service, 3, first.next)).toEqual({
      bindings: [x, y, z],
    });
    const second = await selectObservationBindings(db, service, 2, first.next);
    expect(second).toEqual({ bindings: [x, y], next: y.treeId });
    expect(await selectObservationBindings(db, service, 2, second.next)).toEqual({ bindings: [z] });
    const check = () => revalidateObservationBindings(b.app.get(KernelDb), service, [x, y]);
    await db
      .updateTable("device_work_bindings")
      .set({ revision: 2 })
      .where("id", "=", x.bindingId)
      .execute();
    expect(await check()).toEqual([y]);
    await db
      .updateTable("device_work_bindings")
      .set({ status: "stopping" })
      .where("id", "=", y.bindingId)
      .execute();
    expect(await check()).toEqual([]);
    expect(await selectObservationBindings(db, service, 1, x.treeId)).toEqual({ bindings: [z] });
    for (const limit of [0, 1.5, 513])
      await expect(selectObservationBindings(db, service, limit)).rejects.toThrow(RangeError);
    await expect(revalidateObservationBindings(db, service, Array(513).fill(x))).rejects.toThrow(
      RangeError,
    );
    expect(await revalidateObservationBindings(db, service, [])).toEqual([]);
  });
});

it("drops observation authority on a project, host, placement, dependency or stop change", async () => {
  await withOrgScope(orgId, async () => {
    const { service, another } = await observationHost();
    const row = await another(randomUUID());
    const check = () => revalidateObservationBindings(b.app.get(KernelDb), service, [row]);
    expect(await check()).toEqual([row]);
    const host = () =>
      db.updateTable("device_host_services").where("device_id", "=", service.deviceId);
    await host().set({ stop_owed_at: new Date() }).execute();
    expect(await check()).toEqual([]);
    await host().set({ stop_owed_at: null }).execute();
    const placement = () =>
      db.updateTable("device_service_placements").where("placement_id", "=", service.placementId);
    await placement().set({ status: "retiring" }).execute();
    expect(await check()).toEqual([]);
    await placement().set({ status: "sealed" }).execute();
    expect(await check()).toEqual([row]);
    const grant = () =>
      db
        .updateTable("device_work_dependencies")
        .where("binding_id", "=", row.bindingId)
        .where("authority_kind", "=", "service-consent");
    await grant().set({ revision: 2 }).execute();
    expect(await check()).toEqual([]);
    await grant().set({ revision: 1 }).execute();
    const root = "/project";
    await sql`UPDATE capybara.conversations SET project_name='project',project_path=${root}
      WHERE org_id=${orgId} AND id=${row.conversationId}`.execute(db.db);
    await db
      .updateTable("device_person_modes")
      .set({ root })
      .where("conversation_id", "=", row.conversationId)
      .execute();
    for (const table of ["device_work_bindings", "device_work_dependencies"] as const) {
      const key = table === "device_work_bindings" ? "id" : "binding_id";
      await sql`UPDATE capybara.${sql.id(table)} SET required_scope=jsonb_set(required_scope,'{root}',to_jsonb(${root}::text))
        WHERE org_id=${orgId} AND ${sql.id(key)}=${row.bindingId}`.execute(db.db);
    }
    expect(await check()).toEqual([]);
    await db
      .insertInto("device_projects")
      .values({
        device_id: service.deviceId,
        name: "project",
        path: root,
        created_by: accountId,
        confirmed_at: new Date(),
      })
      .execute();
    expect(await check()).toEqual([row]);
    await db
      .insertInto("device_provider_stop_evidence")
      .values({
        org_id: orgId,
        device_id: service.deviceId,
        machine_id: service.machineId,
        epoch: service.epoch,
        source_kind: "binding",
        source_id: row.bindingId,
        target_kind: "tree",
        target_id: JSON.stringify([service.placementId, row.treeId]),
        stop_owed_at: new Date(),
      })
      .execute();
    expect(await check()).toEqual([]);
  });
});
