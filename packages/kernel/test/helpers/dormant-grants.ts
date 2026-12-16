import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";

type Fixture = {
  db: KernelSchemaDb;
  orgId: string;
  deviceId: string;
  accountId: string;
  agentId: string;
  conversationId: string;
  enrollment: { machineId: string; epoch: string };
};

// Reproduce grants written before the server switch was checked on grant creation.
export async function seedDormant(f: Fixture, target: "root" | "task") {
  const { db, orgId, deviceId, accountId, agentId, conversationId, enrollment } = f;
  const task = target === "task";
  const id = randomUUID();
  const taskId = task ? randomUUID() : null;
  if (taskId)
    await db
      .insertInto("automations")
      .values({
        id: taskId,
        org_id: orgId,
        account_id: accountId,
        agent_id: agentId,
        device_id: deviceId,
        name: "Dormant",
        prompt: "Check",
        trigger: JSON.stringify({ kind: "event" }),
        mode: "new",
      })
      .execute();
  const scope = {
    machineId: enrollment.machineId,
    epoch: enrollment.epoch,
    kinds: ["outside-sandbox"],
    ...(task && { taskRevision: 1 }),
  };
  await db
    .insertInto("device_delegations")
    .values({
      id,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: task ? null : conversationId,
      task_id: taskId,
      scope: JSON.stringify(scope),
      decision: "{}",
      starts_at: task ? sql<Date>`now() + interval '1 day'` : sql<Date>`now()`,
    })
    .execute();
  return id;
}

export async function decisionState(db: KernelSchemaDb, orgId: string, deviceId: string) {
  return {
    consents: await db
      .selectFrom("device_owner_consents")
      .selectAll()
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    grants: await db
      .selectFrom("device_delegations")
      .selectAll()
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    modes: await db
      .selectFrom("conversations")
      .select(["id", "permission_profile", "permission_revision"])
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    approvals: await db
      .selectFrom("approvals")
      .select(["id", "status", "decided_at"])
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    epochs: await db
      .selectFrom("permission_authority_epochs")
      .selectAll()
      .where("kind", "=", "device")
      .where("id", "=", deviceId)
      .execute(),
    audits: await db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    outbox: await db
      .selectFrom("outbox")
      .select("id")
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
  };
}
