import { randomUUID } from "node:crypto";
import { deviceServiceFilesDigest, type TargetOption } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { externalActions } from "../../src/conversations/external/external-actions.js";
import {
  decideAnswer,
  LOCAL_SERVICE,
  mirrorDecision,
} from "../../src/device-access/host-decisions.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_BUS, REDIS } from "../../src/infra/tokens.js";
import { approveFixture, hostCeiling } from "../device-access/host-fixture.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { TestHolder } from "../helpers/test-holder.js";

let pg: TestContainer, redis: TestContainer, kernel: TestKernel, db: KernelDb;
let orgId: string, accountId: string, otherId: string, otherOrg: string;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernel(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"], db: { rls: "enforce" } }),
  );
  db = kernel.app.get(KernelDb);
  const accounts = kernel.app.get(AccountsService);
  accountId = (await accounts.createLocal({ login: "owner", displayName: "Owner", password: PW }))
    .id;
  otherId = (await accounts.createLocal({ login: "other", displayName: "Other", password: PW })).id;
  const owner = await session(kernel, "owner");
  orgId = await createOrg(owner);
  otherOrg = await createOrg(owner, "Second");
  await withOrgScope(orgId, () =>
    db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: otherId, role: "member" })
      .execute(),
  );
});
afterAll(async () => {
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function conversation(extension: string, deviceId?: string) {
  const id = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      agent_id: null,
      kind: "external",
      source: "web",
      device_id: deviceId ?? null,
      title: "External",
      external: JSON.stringify({ extension, targetKey: "chat", label: "External" }),
    })
    .execute();
  let seq = 0;
  const append = async (type: string, requestId: string, payload: Record<string, unknown> = {}) => {
    const key = type === "external_request" ? "external-request" : "external-answer";
    await db
      .insertInto("conversation_events")
      .values({
        conversation_id: id,
        org_id: orgId,
        seq: String(++seq),
        type,
        idem_key: `${key}:${requestId}`,
        payload: JSON.stringify({ requestId, ...payload }),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  };
  return { id, append };
}

const options = (decision: "choice" | "allow"): TargetOption[] => [
  { id: "one", label: { zh: "是", en: "Yes" }, answer: { decision } },
];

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

async function host() {
  const deviceId = randomUUID(),
    machineId = randomUUID();
  const owner = { org_id: orgId, account_id: accountId, device_id: deviceId };
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_account_id: accountId,
      owner_kind: "personal",
      provider: "@owner",
      name: deviceId,
      report: "{}",
    })
    .execute();
  await db
    .insertInto("device_machines")
    .values({
      ...owner,
      id: machineId,
      credential_hash: randomUUID(),
      name: "Laptop",
      os: "linux",
      arch: "x64",
      consent: JSON.stringify(hostCeiling),
      consent_revision: hostCeiling.revision,
    })
    .execute();
  const spec = echoHostServiceSpec();
  await approveFixture(db.db, orgId, deviceId, accountId, LOCAL_SERVICE, spec);
  const { id, append } = await conversation("local-agents", deviceId);
  const who = { orgId, accountId, deviceId, conversationId: id };
  const placement_id = randomUUID(),
    tree_id = randomUUID(),
    turn_id = randomUUID();
  const base = { ...owner, machine_id: machineId, epoch: hostCeiling.epoch, placement_id };
  await db
    .insertInto("device_service_placements")
    .values({
      ...base,
      extension: "local-agents",
      service: "agents",
      digest: deviceServiceFilesDigest(spec.files),
      generation: 1,
      status: "ready",
      spec: "{}",
    })
    .execute();
  const bindingId = randomUUID(),
    modeId = randomUUID();
  await db
    .insertInto("device_person_modes")
    .values({
      ...owner,
      conversation_id: id,
      id: modeId,
      revision: 1,
      agent: "claude",
      mode: "manual",
      root: "/work",
      decision: "{}",
    })
    .execute();
  await db
    .insertInto("device_work_bindings")
    .values({
      ...base,
      conversation_id: id,
      id: bindingId,
      tree_id,
      service: LOCAL_SERVICE,
      instance_id: deviceId,
      required_scope: JSON.stringify({ initiator: "person" }),
      status: "running",
    })
    .execute();
  await db
    .insertInto("device_work_dependencies")
    .values({
      org_id: orgId,
      binding_id: bindingId,
      authority_kind: "person-mode",
      authority_id: modeId,
      revision: 1,
      required_scope: "{}",
    })
    .execute();
  const messageId = randomUUID();
  await db
    .insertInto("device_host_decisions")
    .values({
      ...owner,
      conversation_id: id,
      placement_id,
      tree_id,
      turn_id,
      id: messageId,
      kind: "message",
      scope: "{}",
      dispatched_at: new Date(),
    })
    .execute();
  const ask = async (
    requestId: string,
    purpose: string | undefined,
    decision: "choice" | "allow",
  ) => {
    const payload = {
      treeId: tree_id,
      turnId: turn_id,
      requestId,
      title: "Private",
      options: options(decision),
    };
    await mirrorDecision(db.db, who, { type: "external_request", payload });
    await append("external_request", requestId, { ...payload, purpose });
  };
  return {
    id,
    who,
    ask,
    append,
    machineId,
    messageId,
    modeId,
    treeId: tree_id,
    turnId: turn_id,
    placement_id,
  };
}

const local = (account = accountId) => externalActions(db, orgId, account, ["local-agents"], all);

it("checks each live local decision without requiring a connected socket or consuming the request", async () => {
  await withOrgScope(orgId, async () => {
    const { id, who, ask, append, treeId, turnId } = await host();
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
    const holder = new TestHolder(kernel.app.get(REDIS), kernel.app.get(KERNEL_BUS), who.deviceId);
    const held = () => kernel.app.get(DeviceTargets).deliveryHeld(who.deviceId);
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
