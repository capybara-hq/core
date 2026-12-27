import { randomUUID } from "node:crypto";
import { deviceServiceFilesDigest, type TargetOption } from "@capybara-hq/plugin-sdk";
import { LOCAL_SERVICE, mirrorDecision } from "../../src/device-access/host-decisions.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { approveFixture, hostCeiling } from "../device-access/host-fixture.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";

export async function externalConversation(
  db: KernelDb,
  orgId: string,
  accountId: string,
  extension: string,
  deviceId?: string,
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
  const { id, append } = await externalConversation(db, orgId, accountId, "local-agents", deviceId);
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
