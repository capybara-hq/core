import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { GRANT_JOB, type GrantJob } from "../devices/grant-lifecycle.js";
import { sha256Hex } from "../identity/hash.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { OPERATION_REVOKE } from "../sandbox/operation-revoke.js";
import type { MachineIdentity } from "./machines.js";

/** Give each ready socket an immediate delivery, independent of an offline worker's backoff.
 * Workers still verify the original target and receipt. Pending reductions must not block cleanup. */
export async function oweConnectedStops(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  identity: MachineIdentity,
  connectionId: string,
) {
  const { orgId, deviceId, accountId, machineId } = identity;
  const socket = sha256Hex(JSON.stringify([orgId, deviceId, machineId, connectionId]));
  const current = db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", (j) =>
      j.onRef("d.id", "=", "m.device_id").onRef("d.org_id", "=", "m.org_id"),
    )
    .where("m.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where("m.account_id", "=", accountId)
    .where("m.id", "=", machineId)
    .where("m.revoked_at", "is", null)
    .where("d.owner_kind", "=", "personal")
    .where("d.owner_account_id", "=", accountId);
  const trees = await current
    .innerJoin("device_work_bindings as b", (j) =>
      j
        .onRef("b.org_id", "=", "m.org_id")
        .onRef("b.device_id", "=", "m.device_id")
        .onRef("b.account_id", "=", "m.account_id")
        .onRef("b.machine_id", "=", "m.id"),
    )
    .select(["b.id", "b.revision"])
    .where("b.epoch", "=", sql<string>`m.consent->>'epoch'`)
    .where("b.status", "=", "stopping")
    .where("b.tree_id", "is not", null)
    .orderBy("b.id")
    .execute();
  for (const { id, revision } of trees) {
    await outbox.add<GrantJob>({
      queue: "cap-kernel-maintenance",
      name: GRANT_JOB,
      orgId,
      jobId: `${GRANT_JOB}-connected-${socket}-${id}-${revision}`,
      data: { kind: "stop", orgId, deviceId, id, revision },
    });
  }

  // A command can be revoked before bindExec. In that case its journaled machine
  // is the origin. Never substitute that fallback for a mismatched binding.
  const commands = await current
    .innerJoin("sandbox_operation_intents as i", (j) =>
      j
        .onRef("i.org_id", "=", "m.org_id")
        .onRef("i.device_id", "=", "m.device_id")
        .onRef("i.account_id", "=", "m.account_id")
        .onRef("i.instance_machine_id", "=", "m.id"),
    )
    .leftJoin("device_work_bindings as b", (j) =>
      j
        .onRef("b.org_id", "=", "i.org_id")
        .onRef("b.device_id", "=", "i.device_id")
        .onRef("b.tag", "=", "i.tag"),
    )
    .select(["i.operation_id", "i.revoke_attempt"])
    .where("i.method", "in", ["exec", "background"])
    .where("i.state", "=", "revoked")
    .where("i.revoke_acknowledged", "=", false)
    .where("i.owner_acknowledged_uncertain", "=", false)
    .where("i.legacy", "=", false)
    .where((eb) =>
      eb.or([
        eb("b.id", "is", null),
        eb.and([
          eb("b.machine_id", "=", machineId),
          eb("b.account_id", "=", accountId),
          eb("b.instance_id", "=", eb.ref("i.instance_id")),
          eb("b.epoch", "=", sql<string>`m.consent->>'epoch'`),
        ]),
      ]),
    )
    .orderBy("i.operation_id")
    .execute();
  for (const { operation_id: operationId, revoke_attempt: attempt } of commands) {
    await outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      orgId,
      jobId: `${OPERATION_REVOKE}-connected-${socket}-${operationId}-${attempt}`,
      data: { orgId, operationId, attempt },
    });
  }
}
