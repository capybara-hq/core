import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConversationLocations } from "../../src/conversations/conversation-locations.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { createConversationTx } from "../../src/conversations/external/service/create.js";
import { hasTitleAuthority } from "../../src/conversations/external/service/title-authority.js";
import type { LocalTitleCandidate } from "../../src/db/kernel-schema.js";
import { DeviceProjectsService } from "../../src/devices/device-projects.service.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import {
  createAgent,
  createOrgWithProviders,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { localHost, localLaunch, observationReservations } from "./action-fixture.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel;
let db: KernelDb, conversations: ConversationsService;
let agentId: string, accountId: string, orgId: string, deviceId: string, oldId: string;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"], db: { rls: "enforce" } }),
  );
  db = k.app.get(KernelDb);
  conversations = k.app.get(ConversationsService);
  accountId = (
    await k.app
      .get(AccountsService)
      .createLocal({ login: "owner", displayName: "Owner", password: PW })
  ).id;
  const owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  agentId = await createAgent(owner, orgId);
  const host = await withOrgScope(orgId, () => localHost(db, orgId, accountId));
  deviceId = host.who.deviceId;
  oldId = host.id;
  const points = k.app.get(ExtensionPointDefaults);
  const serves = points.serves.bind(points);
  vi.spyOn(points, "serves").mockImplementation(
    async (org, point, extension) =>
      (org === orgId && point === TARGET_POINT && extension === "local-agents") ||
      serves(org, point, extension),
  );
});

afterAll(async () => {
  vi.restoreAllMocks();
  await k?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

const request = (extension = "local-agents") => ({
  extension,
  targetKey: "claude",
  mode: "manual",
  text: "First prompt",
  clientMessageId: randomUUID(),
});

// Supply the discovered option as the target would. Admission, events and outbox stay real.
function start(req = request(), id: string = randomUUID()) {
  return k.app.get(TransactionHost).run(() =>
    createConversationTx(
      {
        db,
        eventLog: k.app.get(EventLog),
        outbox: k.app.get(OutboxService),
        availability: { platformAllows: async () => true },
        projects: k.app.get(DeviceProjectsService),
        authority: k.app.get(PermissionAuthorityLock),
        locations: k.app.get(ConversationLocations),
      },
      { id, orgId, accountId, deviceId, label: "Local" },
      req,
      {
        id: "manual",
        label: { en: "Manual", zh: "手动" },
        launch: { agent: "claude", mode: "manual" },
      },
    ),
  );
}

const row = (id: string) =>
  db
    .selectFrom("conversations")
    .select(["title", "title_source", "local_title_candidate"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

it("pins only the original person mode and input and never exposes them as title metadata", async () => {
  await withOrgScope(orgId, async () => {
    const req = request();
    const event = await start(req);
    if (event?.type !== "external_user_message") throw new Error("Expected the initial input");
    const id = event.conversationId;
    const mode = await db
      .selectFrom("device_person_modes")
      .select("id")
      .where("conversation_id", "=", id)
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({ deliverySeq: 1, localAuthority: { modeId: mode.id } });
    const initial = {
      title: req.text,
      title_source: "generated",
      local_title_candidate: {
        accountId,
        deviceId,
        modeId: mode.id,
        turnId: event.payload.messageId,
      },
    };
    expect(await row(id)).toEqual(initial);
    expect(await start(req)).toBeUndefined();
    const retry = await k.app
      .get(ExternalConversationsService)
      .createWithMessage(orgId, accountId, req);
    expect(retry).toMatchObject({ created: false, conversation: { id, title: req.text } });
    expect(JSON.stringify(retry)).not.toMatch(/local_title_candidate|localTitleCandidate/);
    expect(await row(id)).toEqual(initial);
    await Promise.all([conversations.rename(orgId, id, accountId, req.text), start(req)]);
    expect(await row(id)).toEqual({
      title: req.text,
      title_source: "manual",
      local_title_candidate: null,
    });
    await conversations.rename(orgId, id, accountId, "Changed");
    await conversations.rename(orgId, id, accountId, req.text);
    expect(await start(req)).toBeUndefined();
    expect((await row(id)).local_title_candidate).toBeNull();
  });
});

it("leaves native chats, pre-existing local rows and other providers ineligible", async () => {
  await withOrgScope(orgId, async () => {
    const chat = await conversations.create(orgId, accountId, agentId, {}, { source: "web" });
    expect((await row(chat.id)).local_title_candidate).toBeNull();
    const old = request();
    await db
      .updateTable("conversations")
      .set({ title: old.text, title_source: "generated", create_request_id: old.clientMessageId })
      .where("id", "=", oldId)
      .execute();
    expect(await start(old)).toBeUndefined();
    expect((await row(oldId)).local_title_candidate).toBeNull();
    const id = randomUUID();
    await start(request("other-provider"), id);
    expect((await row(id)).local_title_candidate).toBeNull();
  });
});

it("rejects a mismatched local launch before writing a candidate", async () => {
  await withOrgScope(orgId, async () => {
    const id = randomUUID();
    await expect(start({ ...request(), targetKey: "codex" }, id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(
      await db.selectFrom("conversations").select("id").where("id", "=", id).executeTakeFirst(),
    ).toBeUndefined();
  });
});

it("retires the candidate on archive even after restoration and on deletion", async () => {
  await withOrgScope(orgId, async () => {
    const id = randomUUID();
    await start(request(), id);
    expect((await row(id)).local_title_candidate).not.toBeNull();
    await conversations.setArchived(orgId, id, accountId, true);
    expect((await row(id)).local_title_candidate).toBeNull();
    await conversations.setArchived(orgId, id, accountId, false);
    expect((await row(id)).local_title_candidate).toBeNull();
    const deleted = randomUUID();
    await start(request(), deleted);
    await conversations.remove(orgId, deleted, accountId);
    expect((await row(deleted)).local_title_candidate).toBeNull();
  });
});

it("rolls back the candidate with the start and lets a later attempt own the first input", async () => {
  await withOrgScope(orgId, async () => {
    const req = request(),
      id = randomUUID();
    await expect(
      k.app.get(TransactionHost).run(async () => {
        await start(req, id);
        expect((await row(id)).local_title_candidate).not.toBeNull();
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(
      await db.selectFrom("conversations").select("id").where("id", "=", id).executeTakeFirst(),
    ).toBeUndefined();
    const event = await start(req);
    if (event?.type !== "external_user_message") throw new Error("Expected a fresh input");
    expect((await row(event.conversationId)).local_title_candidate?.turnId).toBe(
      event.payload.messageId,
    );
  });
});

const accepted = JSON.stringify({ outcome: "accepted", launch: true });

async function admission() {
  const f = await localLaunch(db, orgId, accountId);
  const { id, modeId, machineId, treeId, turnId, messageId, placement_id: placementId } = f;
  const { deviceId } = f.who;
  const placement = await db
    .selectFrom("device_service_placements")
    .select(["digest", "epoch"])
    .where("placement_id", "=", placementId)
    .executeTakeFirstOrThrow();
  const { reserve } = await observationReservations(
    db,
    k.app.get(OutboxService),
    { orgId, accountId, deviceId, machineId, placementId, instanceId: deviceId, ...placement },
    id,
    modeId,
    f.bindingId,
  );
  const { key, row } = await reserve(treeId);
  const binding = { decisionId: messageId, bindingId: row.bindingId, placementId, treeId };
  const candidate = { accountId, deviceId, modeId, turnId, binding };
  const message = () => db.updateTable("device_host_decisions").where("id", "=", messageId);
  const scope = {
    agent: "claude",
    mode: "manual",
    initiator: "person",
    root: `~/.capybara/workspace/${deviceId}`,
  };
  await message()
    .set({ scope: JSON.stringify(scope), decision: accepted })
    .execute();
  const check = (value: LocalTitleCandidate = candidate) => hasTitleAuthority(db, orgId, id, value);
  const confirm = async () => expect(await confirmTree(db.db, key, 1)).toBe(true);
  return { ...f, message, check, confirm, candidate, reserve, scope };
}

it("requires both accepted receipts and a confirmed, open launch before cleanup", async () => {
  await withOrgScope(orgId, async () => {
    const { message, check, confirm, launch, id, scope } = await admission();
    expect(await check()).toBe(false);
    await confirm();
    expect(await check()).toBe(true);
    for (const decision of [
      null,
      '{"outcome":"accepted"}',
      '{"outcome":"accepted","launch":"true"}',
      '{"outcome":"unsent","launch":true}',
    ]) {
      await message().set({ decision }).execute();
      expect(await check()).toBe(false);
    }
    await message().set({ decision: accepted, dispatched_at: null }).execute();
    expect(await check()).toBe(false);
    await message().set({ dispatched_at: new Date(), scope: "{}" }).execute();
    expect(await check()).toBe(false);
    await message()
      .set({ scope: JSON.stringify(scope) })
      .execute();
    expect(await check()).toBe(true);
    await launch().set({ outcome: null }).execute();
    expect(await check()).toBe(false);
    await launch().set({ outcome: "accepted" }).execute();
    const conversation = () => db.updateTable("conversations").where("id", "=", id);
    for (const seq of [0, 2]) {
      await conversation().set({ external_delivered_seq: seq }).execute();
      expect(await check()).toBe(false);
    }
    await conversation().set({ external_delivered_seq: 1 }).execute();
    expect(await check()).toBe(true);
    await message().set({ closed_at: new Date() }).execute();
    expect(await check()).toBe(false);
  });
});

it("pins the original owner, device, mode, message and tree across a replacement", async () => {
  await withOrgScope(orgId, async () => {
    const { id, candidate, check, confirm, reserve } = await admission();
    await confirm();
    expect(await check()).toBe(true);
    expect(await hasTitleAuthority(db, randomUUID(), id, candidate)).toBe(false);
    expect(await hasTitleAuthority(db, orgId, randomUUID(), candidate)).toBe(false);
    const { binding, ...unbound } = candidate;
    expect(await check(unbound)).toBe(false);
    for (const field of ["accountId", "modeId", "deviceId", "turnId"]) {
      expect(await check({ ...candidate, [field]: randomUUID() })).toBe(false);
    }
    for (const field of Object.keys(binding)) {
      expect(await check({ ...candidate, binding: { ...binding, [field]: randomUUID() } })).toBe(
        false,
      );
    }
    const next = await reserve(randomUUID());
    expect(await confirmTree(db.db, next.key, 1)).toBe(true);
    expect(await check()).toBe(false);
  });
});

it("rejects a dead tree, acknowledged stop, invalid machine ceiling or revoked person mode", async () => {
  await withOrgScope(orgId, async () => {
    const { confirm, check, launch, modeId, machineId } = await admission();
    await confirm();
    expect(await check()).toBe(true);
    await launch().set({ death_reported: true }).execute();
    expect(await check()).toBe(false);
    await launch().set({ death_reported: false, stop_acknowledged: true }).execute();
    expect(await check()).toBe(false);
    await launch().set({ stop_acknowledged: false }).execute();
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    const { consent } = await db
      .selectFrom("device_machines")
      .select("consent")
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow();
    await machine().set({ consent: "{}" }).execute();
    expect(await check()).toBe(false);
    await machine()
      .set({ consent: JSON.stringify(consent) })
      .execute();
    expect(await check()).toBe(true);
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "archived" })
      .where("id", "=", modeId)
      .execute();
    expect(await check()).toBe(false);
  });
});
