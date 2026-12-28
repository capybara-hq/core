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
import {
  claimLocalTitle,
  recheckLocalTitleClaim,
} from "../../src/conversations/external/service/title-claim.js";
import { hasSettledTitleAuthority } from "../../src/conversations/external/service/title-postclaim.js";
import { LocalTitleWriter } from "../../src/conversations/local-title-write.js";
import type { LocalTitleCandidate } from "../../src/db/kernel-schema.js";
import { mirrorDecision } from "../../src/device-access/host-decisions.js";
import { DeviceProjectsService } from "../../src/devices/device-projects.service.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { UsageReportJobs, usageReportJobId } from "../../src/runtime/usage-report-jobs.js";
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

async function settledAdmission() {
  const f = await admission();
  const { id, who, treeId, turnId, candidate, confirm } = f;
  await confirm();
  const sealed = { ...candidate, completion: { terminalSeq: 3, messageIds: [randomUUID()] } };
  const conversation = () => db.updateTable("conversations").where("id", "=", id);
  await conversation()
    .set({ local_title_candidate: JSON.stringify(sealed), last_seq: 3, title_source: "generated" })
    .execute();
  const recheck = (value: LocalTitleCandidate = sealed) =>
    hasSettledTitleAuthority(db, orgId, id, value);
  expect(await recheck()).toBe(false);
  await mirrorDecision(db.db, who, {
    type: "external_turn",
    payload: { state: "ended", treeId, turnId },
  });
  expect(await f.check()).toBe(false);
  expect(await recheck()).toBe(true);
  return { ...f, conversation, recheck, sealed };
}

it("requires the same sealed first exchange after terminal cleanup and on later turns", async () => {
  await withOrgScope(orgId, async () => {
    const { id, sealed, candidate, message, conversation, recheck } = await settledAdmission();
    expect(await recheck(candidate)).toBe(false);
    expect(await recheck({ ...sealed, completion: { ...sealed.completion, terminalSeq: 4 } })).toBe(
      false,
    );
    expect(
      await recheck({ ...sealed, completion: { terminalSeq: 3, messageIds: [randomUUID()] } }),
    ).toBe(false);
    expect(await hasSettledTitleAuthority(db, randomUUID(), id, sealed)).toBe(false);
    expect(await hasSettledTitleAuthority(db, orgId, randomUUID(), sealed)).toBe(false);
    await conversation().set({ external_delivered_seq: 2, last_seq: 5 }).execute();
    expect(await recheck()).toBe(true);
    await message().set({ decision: '{"outcome":"accepted"}' }).execute();
    expect(await recheck()).toBe(false);
    await message().set({ decision: accepted, scope: "{}" }).execute();
    expect(await recheck()).toBe(false);
  });
});

it("rejects incomplete evidence even when it matches the stored marker", async () => {
  await withOrgScope(orgId, async () => {
    const { conversation, candidate, recheck, sealed } = await settledAdmission();
    const messageIds = sealed.completion.messageIds;
    for (const invalid of [
      candidate,
      { ...sealed, completion: { terminalSeq: 2, messageIds } },
      { ...sealed, completion: { terminalSeq: 3, messageIds: [] } },
      { ...sealed, completion: { terminalSeq: 4, messageIds: [...messageIds, ...messageIds] } },
      { ...sealed, completion: { terminalSeq: 3, messageIds: ["bad id"] } },
      { ...sealed, completion: { terminalSeq: 9, messageIds } },
    ]) {
      await conversation()
        .set({ local_title_candidate: JSON.stringify(invalid), last_seq: 5 })
        .execute();
      expect(await recheck(invalid)).toBe(false);
    }
  });
});

it("rejects oversized first turns even when the log has advanced", async () => {
  await withOrgScope(orgId, async () => {
    const { conversation, recheck, sealed } = await settledAdmission();
    const atLimit = { ...sealed, completion: { ...sealed.completion, terminalSeq: 128 } };
    await conversation()
      .set({ local_title_candidate: JSON.stringify(atLimit), last_seq: 130 })
      .execute();
    expect(await recheck(atLimit)).toBe(true);
    const oversized = { ...sealed, completion: { ...sealed.completion, terminalSeq: 129 } };
    await conversation()
      .set({ local_title_candidate: JSON.stringify(oversized), last_seq: 130 })
      .execute();
    expect(await recheck(oversized)).toBe(false);
  });
});

it("rejects stale title work after a rename, archive, deletion or marker loss", async () => {
  await withOrgScope(orgId, async () => {
    const { conversation, recheck } = await settledAdmission();
    await conversation().set({ title_source: "manual" }).execute();
    expect(await recheck()).toBe(false);
    await conversation().set({ title_source: "generated", archived_at: new Date() }).execute();
    expect(await recheck()).toBe(false);
    await conversation().set({ archived_at: null, deleted_at: new Date() }).execute();
    expect(await recheck()).toBe(false);
    await conversation().set({ deleted_at: null }).execute();
    expect(await recheck()).toBe(true);
    await conversation().set({ local_title_candidate: null }).execute();
    expect(await recheck()).toBe(false);
  });
});

it("rechecks the active owner and live membership before releasing title inputs", async () => {
  await withOrgScope(orgId, async () => {
    const { recheck } = await settledAdmission();
    const rollback = new Error("rollback membership changes");
    await expect(
      k.app.get(TransactionHost).run(async () => {
        await db
          .updateTable("accounts")
          .set({ status: "disabled" })
          .where("id", "=", accountId)
          .execute();
        expect(await recheck()).toBe(false);
        await db
          .updateTable("accounts")
          .set({ status: "active" })
          .where("id", "=", accountId)
          .execute();
        await db
          .updateTable("orgs")
          .set({ deleted_at: new Date() })
          .where("id", "=", orgId)
          .execute();
        expect(await recheck()).toBe(false);
        await db.updateTable("orgs").set({ deleted_at: null }).where("id", "=", orgId).execute();
        expect(await recheck()).toBe(true);
        await db
          .deleteFrom("memberships")
          .where("org_id", "=", orgId)
          .where("account_id", "=", accountId)
          .execute();
        expect(await recheck()).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await recheck()).toBe(true);
  });
});

it("rejects a changed binding, a closed device ceiling and a revoked original mode", async () => {
  await withOrgScope(orgId, async () => {
    const { sealed, modeId, machineId, recheck, conversation } = await settledAdmission();
    const changed = { ...sealed, binding: { ...sealed.binding, bindingId: randomUUID() } };
    await conversation()
      .set({ local_title_candidate: JSON.stringify(changed) })
      .execute();
    expect(await recheck(changed)).toBe(false);
    await conversation()
      .set({ local_title_candidate: JSON.stringify(sealed) })
      .execute();
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    await machine().set({ revoked_at: new Date() }).execute();
    expect(await recheck()).toBe(false);
    await machine().set({ revoked_at: null }).execute();
    expect(await recheck()).toBe(true);
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "archived" })
      .where("id", "=", modeId)
      .execute();
    expect(await recheck()).toBe(false);
  });
});

async function claimFixture(fault?: "legacy" | "mode" | "turn" | "fragment" | "missing") {
  const f = await settledAdmission();
  const { id, turnId, modeId, treeId, sealed, conversation } = f;
  const candidate = fault === "legacy" ? sealed : { ...sealed, rollout: "first_exchange" as const };
  const key = { orgId, accountId, conversationId: id, turnId };
  const deps = { db, txHost: k.app.get(TransactionHost), eventLog: k.app.get(EventLog) };
  const attempts = async () =>
    (
      await db
        .selectFrom("conversations")
        .select("title_attempts")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).title_attempts;
  await conversation()
    .set({ local_title_candidate: JSON.stringify(candidate), last_seq: 0 })
    .execute();
  await deps.eventLog.append(id, [
    {
      type: "external_user_message",
      payload: {
        messageId: turnId,
        text: `${"😀".repeat(256)}private prompt tail`,
        deliverySeq: 1,
        interrupt: false,
        localAuthority: { modeId: fault === "mode" ? randomUUID() : modeId },
      },
    },
    {
      type: "external_message",
      payload: {
        messageId: fault === "fragment" ? randomUUID() : sealed.completion.messageIds[0],
        role: "assistant",
        text: `${"R".repeat(256)}private response tail`,
      },
    },
    {
      type: "external_turn",
      payload: { state: "ended", treeId, turnId: fault === "turn" ? randomUUID() : turnId },
    },
    {
      type: "external_user_message",
      payload: { messageId: randomUUID(), text: "Later turn", deliverySeq: 2, interrupt: false },
    },
  ]);
  const eventLog: Pick<EventLog, "readAfter"> = {
    async readAfter(...args) {
      const events = await deps.eventLog.readAfter(...args);
      return fault === "missing" ? events.filter((event) => event.seq !== 2) : events;
    },
  };
  return { ...f, key, deps: { ...deps, eventLog }, attempts, candidate };
}

it("claims the bounded committed exchange once across competing title jobs", async () => {
  await withOrgScope(orgId, async () => {
    const { deps, key, attempts, candidate } = await claimFixture();
    const results = await Promise.all([claimLocalTitle(deps, key), claimLocalTitle(deps, key)]);
    const claim = results.find((result) => result !== null);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(claim).toStrictEqual({
      ...key,
      candidate,
      prompt: "😀".repeat(256),
      reply: "R".repeat(256),
    });
    expect(await attempts()).toBe(1);
    expect(await claimLocalTitle(deps, key)).toBeNull();
    if (!claim) throw new Error("Expected a claimed title");
    expect(await recheckLocalTitleClaim(db, claim)).toBe(true);
    expect(await recheckLocalTitleClaim(db, { ...claim, accountId: randomUUID() })).toBe(false);
    expect(await recheckLocalTitleClaim(db, { ...claim, turnId: randomUUID() })).toBe(false);
    await conversations.rename(orgId, key.conversationId, accountId, "External");
    expect(await recheckLocalTitleClaim(db, claim)).toBe(false);
    expect(await claimLocalTitle(deps, key)).toBeNull();
  });
});

it.each(["legacy", "mode", "turn", "fragment", "missing"] as const)(
  "rejects a local title claim without a fresh, complete prefix (%s)",
  async (fault) => {
    await withOrgScope(orgId, async () => {
      const { deps, key, attempts } = await claimFixture(fault);
      expect(await claimLocalTitle(deps, key)).toBeNull();
      expect(await attempts()).toBe(0);
    });
  },
);

it("ignores stale title jobs and rechecks the exact attempt and sealed marker", async () => {
  await withOrgScope(orgId, async () => {
    const { deps, key, attempts, conversation, candidate } = await claimFixture();
    for (const field of ["accountId", "orgId", "conversationId", "turnId"]) {
      expect(await claimLocalTitle(deps, { ...key, [field]: randomUUID() })).toBeNull();
    }
    expect(await attempts()).toBe(0);
    const claim = await claimLocalTitle(deps, key);
    if (!claim) throw new Error("Expected a claimed title");
    await conversation().set({ title_attempts: 2 }).execute();
    expect(await recheckLocalTitleClaim(db, claim)).toBe(false);
    await conversation().set({ title_attempts: 1 }).execute();
    expect(await recheckLocalTitleClaim(db, claim)).toBe(true);
    await conversation()
      .set({
        local_title_candidate: JSON.stringify({
          ...candidate,
          completion: { terminalSeq: 3, messageIds: [randomUUID()] },
        }),
      })
      .execute();
    expect(await recheckLocalTitleClaim(db, claim)).toBe(false);
  });
});

it("does not hand out a title claim when its transaction rolls back", async () => {
  await withOrgScope(orgId, async () => {
    const { deps, key, attempts } = await claimFixture();
    const rollback = new Error("rollback title attempt");
    const txHost: Pick<TransactionHost, "run"> = {
      run: (fn, options) =>
        deps.txHost.run(async () => {
          expect(options?.propagation).toBe("requires_new");
          expect(await fn()).toBeTruthy();
          expect(await attempts()).toBe(1);
          throw rollback;
        }, options),
    };
    await expect(claimLocalTitle({ ...deps, txHost }, key)).rejects.toBe(rollback);
    expect(await attempts()).toBe(0);
    expect(await claimLocalTitle(deps, key)).toBeTruthy();
    expect(await attempts()).toBe(1);
  });
});

const billed = {
  provider: "model-fake",
  model: "fake-1",
  usage: {
    inputTokens: 17,
    outputTokens: 4,
    cacheReadTokens: 2,
    cacheWriteTokens: 3,
    cacheWriteByTtl: [{ ttl: 300, tokens: 3 }],
  },
};

async function titleWriteFixture() {
  const f = await claimFixture();
  const claim = await claimLocalTitle(f.deps, f.key);
  if (!claim) throw new Error("Expected title attempt");
  const { txHost } = f.deps;
  const outbox = k.app.get(OutboxService);
  const jobs = new UsageReportJobs(
    db,
    outbox,
    { any: async () => true },
    txHost,
    k.app.get(KernelConfigService),
  );
  const append = jobs.oweEvents.bind(jobs);
  const owe = vi.spyOn(jobs, "oweEvents");
  const writer = new LocalTitleWriter(db, k.app.get(EventLog), jobs, txHost);
  const usage = () =>
    db
      .selectFrom("conversation_events")
      .select(["seq", "payload", "idem_key", "run_id"])
      .where("conversation_id", "=", f.id)
      .where("type", "=", "usage")
      .execute();
  return { ...f, writer, claim, owe, usage, append };
}

it("publishes one suggestion and owes usage once across concurrent results", async () => {
  await withOrgScope(orgId, async () => {
    const { claim, writer, owe, usage, id } = await titleWriteFixture();
    const titles = ["Original summary", "Late summary"];
    // A provider cannot add text or replace the accounting fields with extra usage properties.
    const output = {
      ...billed,
      usage: {
        ...billed.usage,
        prompt: claim.prompt,
        reply: claim.reply,
        step: 7,
        purpose: "chat",
      },
    };
    const results = await Promise.all(
      titles.map((title) => writer.writeLocalTitle(claim, output, title)),
    );
    expect(results.filter((r) => r.written)).toHaveLength(1);
    expect(results.find((r) => !r.written)).toStrictEqual({ written: false, usage: undefined });
    const winner = results.findIndex((r) => r.written);
    expect(await row(id)).toStrictEqual({
      title: titles[winner],
      title_source: "generated",
      local_title_candidate: null,
    });
    expect(owe).toHaveBeenCalledExactlyOnceWith(id, [results[winner]?.usage]);
    const events = await usage();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      idem_key: "usage_title:0",
      run_id: null,
      payload: {
        step: 0,
        purpose: "title",
        provider: billed.provider,
        model: billed.model,
        ...billed.usage,
      },
    });
    expect(JSON.stringify(events)).not.toMatch(/Original summary|Late summary|😀|RRRR/);
  });
});

it.each(["manual", "archived", "deleted", "revoked", "native", "replaced", "failed"])(
  "retains the sent title cost without replacing a stale result (%s)",
  async (reason) => {
    await withOrgScope(orgId, async () => {
      const { claim, writer, owe, usage, id, conversation, modeId } = await titleWriteFixture();
      if (reason === "manual") await conversations.rename(orgId, id, accountId, "Chosen");
      if (reason === "archived")
        await conversation()
          .set({ archived_at: new Date(), local_title_candidate: null })
          .execute();
      if (reason === "deleted")
        await conversation().set({ deleted_at: new Date(), local_title_candidate: null }).execute();
      if (reason === "revoked") {
        await db
          .updateTable("device_person_modes")
          .set({ revoked_at: new Date(), revoked_reason: "archived" })
          .where("id", "=", modeId)
          .execute();
      }
      if (reason === "replaced") {
        const replacement = {
          ...claim.candidate,
          completion: { terminalSeq: 3, messageIds: [randomUUID()] },
        };
        await conversation()
          .set({ local_title_candidate: JSON.stringify(replacement) })
          .execute();
      }
      if (reason === "native")
        await conversation().set({ title: "Tool title", local_title_candidate: null }).execute();
      const prior = await row(id);
      const result = await writer.writeLocalTitle(
        claim,
        billed,
        reason === "failed" ? null : "Summary",
      );
      expect(result.written).toBe(false);
      expect(result.usage?.type).toBe("usage");
      expect(await writer.writeLocalTitle(claim, billed, "Replay")).toStrictEqual({
        written: false,
        usage: undefined,
      });
      expect(await row(id)).toStrictEqual(prior);
      expect(await usage()).toHaveLength(1);
      expect(owe).toHaveBeenCalledTimes(1);
    });
  },
);

it("does not bill a different owner, org, exchange or unclaimed conversation", async () => {
  await withOrgScope(orgId, async () => {
    const { claim, writer, owe, usage, conversation } = await titleWriteFixture();
    const other = await titleWriteFixture();
    for (const wrong of [
      { ...claim, orgId: randomUUID() },
      { ...claim, accountId: randomUUID() },
      { ...claim, conversationId: other.id },
      { ...claim, turnId: randomUUID() },
      { ...claim, candidate: other.claim.candidate },
      { ...claim, candidate: { ...claim.candidate, modeId: randomUUID() } },
    ]) {
      expect(await writer.writeLocalTitle(wrong, billed, "Wrong")).toStrictEqual({
        written: false,
        usage: undefined,
      });
    }
    await conversation().set({ title_attempts: 0 }).execute();
    expect(await writer.writeLocalTitle(claim, billed, "Unclaimed")).toStrictEqual({
      written: false,
      usage: undefined,
    });
    expect(await usage()).toEqual([]);
    expect(await other.usage()).toEqual([]);
    expect(owe).not.toHaveBeenCalled();
  });
});

it("rolls the usage and outbox row back together and permits the same result to finish", async () => {
  await withOrgScope(orgId, async () => {
    const { claim, writer, owe, usage, append, id } = await titleWriteFixture();
    const initial = await row(id);
    const job = () =>
      db
        .selectFrom("outbox")
        .select("data")
        .where("job_id", "=", usageReportJobId(id, 5))
        .executeTakeFirst();
    owe.mockImplementationOnce(async (conversationId, events) => {
      await append(conversationId, events);
      expect(await job()).toStrictEqual({ data: { conversationId: id, seq: 5 } });
      throw new Error("rollback local title");
    });
    await expect(writer.writeLocalTitle(claim, billed, "Draft")).rejects.toThrow(
      "rollback local title",
    );
    expect(await job()).toBeUndefined();
    expect(await usage()).toEqual([]);
    expect(await row(id)).toStrictEqual(initial);
    expect((await writer.writeLocalTitle(claim, billed, "Final")).written).toBe(true);
    expect(await usage()).toHaveLength(1);
    expect((await row(id)).title).toBe("Final");
  });
});
