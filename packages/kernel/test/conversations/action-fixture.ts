import { randomUUID } from "node:crypto";
import { deviceServiceFilesDigest, type TargetOption } from "@capybara-hq/plugin-sdk";
import { vi } from "vitest";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import type { ObservationService } from "../../src/conversations/external/local-observation-bindings.js";
import { LOCAL_SERVICE, mirrorDecision } from "../../src/device-access/host-decisions.js";
import { replaceLocalLaunch } from "../../src/device-access/local-launches.js";
import { confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import type { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { approveFixture, hostCeiling } from "../device-access/host-fixture.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import type { TestKernel } from "../helpers/runs.js";

// Core does not install official plugins. Supply only the serving target name, keeping
// authentication, visibility, decision authority and both HTTP responses real.
export function serveLocal(k: TestKernel, orgId: string) {
  const points = k.app.get(ExtensionPointDefaults);
  const providersFor = points.providersFor.bind(points);
  return vi.spyOn(points, "providersFor").mockImplementation(async (org, point) => {
    const result = await providersFor(org, point);
    if (org === orgId && point === TARGET_POINT)
      result.providers.push({ extension: "local-agents", impl: {}, config: {} });
    return result;
  });
}

export async function externalConversation(
  db: KernelDb,
  orgId: string,
  accountId: string,
  extension: string,
  deviceId?: string,
  targetKey = "chat",
) {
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
      external: JSON.stringify({ extension, targetKey, label: "External" }),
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

export const options = (decision: "choice" | "allow"): TargetOption[] => [
  { id: "one", label: { zh: "是", en: "Yes" }, answer: { decision } },
];

export async function localHost(db: KernelDb, orgId: string, accountId: string) {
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
  const { id, append } = await externalConversation(
    db,
    orgId,
    accountId,
    "local-agents",
    deviceId,
    "claude",
  );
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
      root: `~/.capybara/workspace/${deviceId}`,
      decision: JSON.stringify({ initiator: "person" }),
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
    bindingId,
    treeId: tree_id,
    turnId: turn_id,
    placement_id,
  };
}

export async function localLaunch(db: KernelDb, orgId: string, accountId: string) {
  const fixture = await localHost(db, orgId, accountId);
  const { id, who, treeId, modeId, bindingId, placement_id } = fixture;
  const owner = { org_id: orgId, device_id: who.deviceId };
  const placement = await db
    .selectFrom("device_service_placements")
    .selectAll()
    .where("placement_id", "=", placement_id)
    .executeTakeFirstOrThrow();
  await db
    .insertInto("device_host_services")
    .values({
      ...owner,
      placement_id,
      extension: "local-agents",
      service: "agents",
      digest: placement.digest,
      started_at: new Date(),
    })
    .execute();
  await db
    .insertInto("device_instances")
    .values({
      ...owner,
      provider: "@owner",
      handle: JSON.stringify({ id: who.deviceId }),
      status: "running",
    })
    .execute();
  await db
    .updateTable("conversations")
    .where("id", "=", id)
    .set({ external_delivered_seq: 1 })
    .execute();
  const consents = await db
    .selectFrom("device_owner_consents")
    .selectAll()
    .where("device_id", "=", who.deviceId)
    .execute();
  await replaceLocalLaunch(
    db.db,
    { ...who, service: LOCAL_SERVICE, instanceId: who.deviceId, placementId: placement_id, treeId },
    bindingId,
    placement,
    consents,
    [{ kind: "person-mode", id: modeId, revision: 1 }],
  );
  const launch = () => db.updateTable("device_local_launches").where("conversation_id", "=", id);
  return { ...fixture, launch };
}

export async function observationReservations(
  db: KernelDb,
  outbox: OutboxService,
  service: ObservationService,
  id: string,
  modeId: string,
  bindingId: string,
) {
  const { accountId, orgId, deviceId } = service;
  // Reserve through the real writer to include its immutable scope and all three dependencies.
  await db.deleteFrom("device_work_bindings").where("id", "=", bindingId).execute();
  const root = `~/.capybara/workspace/${deviceId}`;
  async function reserve(treeId: string, conversationId = id, personModeId = modeId) {
    const key = { ...service, conversationId, treeId, service: "local-agents.agents" };
    const result = await reserveTree(db.db, outbox, {
      ...key,
      extension: "local-agents",
      agent: "claude",
      mode: "manual",
      root,
      initiator: "person",
      personModeId,
    });
    await db
      .updateTable("device_local_launches")
      .set({ outcome: "accepted" })
      .where("binding_id", "=", result.bindingId)
      .execute();
    return { key, row: { treeId, bindingId: result.bindingId, revision: 1, conversationId } };
  }
  async function another(treeId: string) {
    const conv = await externalConversation(
      db,
      orgId,
      accountId,
      "local-agents",
      deviceId,
      "claude",
    );
    const mode = randomUUID();
    await db
      .insertInto("device_person_modes")
      .values({
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        conversation_id: conv.id,
        id: mode,
        agent: "claude",
        mode: "manual",
        root,
        decision: JSON.stringify({ initiator: "person" }),
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ external_delivered_seq: 1 })
      .where("id", "=", conv.id)
      .execute();
    const { key, row } = await reserve(treeId, conv.id, mode);
    if (!(await confirmTree(db.db, key, 1)))
      throw Error("Expected a confirmed observation fixture");
    return row;
  }

  return { reserve, another };
}
