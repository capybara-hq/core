import type { Expression, ExpressionBuilder, SqlBool } from "kysely";
import { sql } from "kysely";
import type { KernelDatabase } from "../../db/kernel-schema.js";
import { trackExec } from "../../devices/grant-exec.js";
import { settleStop, tagStopTarget } from "../../devices/stop-evidence.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { OPERATION_REVOKE } from "../operation-revoke.js";
import { cancelIntent, exactIntentUpdate } from "./helpers.js";
import {
  HOLDER_REVOKE,
  type OperationIntent,
  type OperationIntentsHost,
  REVOKED_LAUNCH_REASON,
  type RevokedIncarnation,
} from "./types.js";

/** A lost job and a command that exhausted its retries are both still owed. */
export async function requeueOverdueStops(host: OperationIntentsHost, signal?: AbortSignal) {
  // org-filter: deployment-wide scan of overdue stops. Each job carries its own org.
  return asPlatform("requeue overdue sandbox stops", () =>
    host.txHost.run(async () => {
      const now = new Date();
      const rows = await host.db
        .selectFrom("sandbox_operation_intents")
        .select(["operation_id", "org_id", "revoke_attempt"])
        .where("state", "=", "revoked")
        .where("owner_acknowledged_uncertain", "=", false)
        .where("revoke_acknowledged", "=", false)
        // A legacy ID cannot be sent as a command tag. Only a recorded destruction
        // can make progress here. Enrolled work belongs to the gateway and owner.
        .where((eb) =>
          eb.or([
            eb("legacy", "=", false),
            eb.and([
              eb("instance_machine_id", "is", null),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("device_machines as m")
                    .select("m.id")
                    .whereRef("m.org_id", "=", "sandbox_operation_intents.org_id")
                    .whereRef("m.device_id", "=", "sandbox_operation_intents.device_id"),
                ),
              ),
              eb.exists(
                eb
                  .selectFrom("device_instance_destructions as d")
                  .select("d.device_id")
                  .whereRef("d.device_id", "=", "sandbox_operation_intents.device_id")
                  .whereRef("d.provider", "=", "sandbox_operation_intents.provider")
                  .where(
                    "d.instance_generation",
                    "=",
                    sql<string>`trunc(extract(epoch from sandbox_operation_intents.instance_created_at)*1000)::text`,
                  )
                  .where("d.confirmed", "=", true),
              ),
            ]),
          ]),
        )
        .where("updated_at", "<", new Date(now.getTime() - 3_600_000))
        .orderBy("updated_at")
        .limit(100)
        .forUpdate()
        .skipLocked()
        .execute();
      for (const row of rows) {
        signal?.throwIfAborted();
        await host.db
          .updateTable("sandbox_operation_intents")
          .set({ updated_at: now })
          .where("operation_id", "=", row.operation_id)
          .where("org_id", "=", row.org_id)
          .execute();
        await host.outbox.add({
          queue: "cap-kernel-maintenance",
          name: OPERATION_REVOKE,
          jobId: [
            OPERATION_REVOKE,
            row.operation_id,
            "sweep",
            Math.floor(now.getTime() / 3_600_000),
          ].join("-"),
          orgId: row.org_id,
          data: { operationId: row.operation_id, orgId: row.org_id, attempt: row.revoke_attempt },
        });
      }
      return rows.length;
    }),
  );
}

/** A tag status cannot prove that a delayed start is fenced. Owe a tombstone as well. */
export async function abandonIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<void> {
  if (row.method === "writeFile") {
    await exactIntentUpdate(host.db, row)
      .set({ state: "completed", outcome_unknown: true, updated_at: new Date() })
      .where("state", "in", ["dispatching", "started-or-unknown"])
      .execute();
    return;
  }
  await cancelIntent(host, row, "unconfirmed", true);
}

/** Joins the revoking transaction, under the grant writer's exclusive lock. */
export async function oweKillIntents(
  host: OperationIntentsHost,
  input: {
    orgId: string;
    deviceId: string;
    tags: readonly string[] | "all";
    reason: string;
  },
): Promise<void> {
  host.locks.assertHeld("device", input.deviceId, true);
  if (input.tags !== "all" && !input.tags.length) return;
  let q = host.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("org_id", "=", input.orgId)
    .where("device_id", "=", input.deviceId)
    .where("legacy", "=", false)
    .where("method", "in", ["exec", "background"])
    .where("state", "in", ["dispatching", "started-or-unknown", "background-running"]);
  if (input.tags !== "all") q = q.where("tag", "in", input.tags);
  for (const row of await q.orderBy("operation_id").forUpdate().execute())
    await cancelIntent(host, row, input.reason);
}

export async function acknowledgeIntentRevocation(
  host: OperationIntentsHost,
  row: OperationIntent,
  proof?: "stopped",
  finish?: () => Promise<void>,
  // Only DB checks against the locked source. A failure rolls back the receipt too.
  verifyStop?: () => Promise<void>,
): Promise<boolean> {
  const updated = await exactIntentUpdate(host.db, row)
    .where("account_id", "=", row.account_id)
    .where("method", "=", row.method)
    .where("legacy", "=", row.legacy)
    .set({ revoke_acknowledged: true, updated_at: new Date() })
    .where("owner_acknowledged_uncertain", "=", false)
    .where("revoke_acknowledged", "=", false)
    .where("state", "=", "revoked")
    .executeTakeFirst();
  if (!updated.numUpdatedRows) return false;
  await verifyStop?.();
  const binding = await trackExec(host.db.db, { ...row, revoke_acknowledged: true }, "stopped");
  if (proof === "stopped" && binding) {
    const target = tagStopTarget(binding, row);
    if (target) {
      // Enrollment writers lock the machine before the journal. We already hold the
      // journal, so check a snapshot here to avoid reversing that order. A later epoch
      // change cannot invalidate a stop verified against the original enrollment.
      const current = await host.db
        .selectFrom("device_machines")
        .select("id")
        .where("org_id", "=", row.org_id)
        .where("device_id", "=", row.device_id)
        .where("id", "=", target.machine_id)
        .where("revoked_at", "is", null)
        .where("legacy_settlement_fence", "is", null)
        .where(sql<boolean>`consent->>'epoch' = ${target.epoch}`)
        .executeTakeFirst();
      if (!current) throw new Error("The original enrollment changed during stop delivery");
      await settleStop(host.db.db, target);
    }
  }
  await finish?.();
  return true;
}

/**
 * Owes the revocation of crashed holders' intents durably (permission runtime cutover B-1): one
 * outbox row per token under a deterministic job id, committed before the caller forgets the
 * holder records, so a revocation that then fails inline is retried by a worker. Two acquirers
 * that saw the same dead token owe one job.
 */
export async function oweHolderRevocations(
  host: OperationIntentsHost,
  deviceId: string,
  tokens: readonly string[],
): Promise<void> {
  if (!tokens.length) return;
  // the device's org, as every intent outbox row carries it: the org's deletion removes them
  // org-filter: reads the device's own org for the outbox rows; deviceId is the lifecycle
  // holder's leased device, not caller input
  const device = await host.db
    .selectFrom("devices")
    .select("org_id")
    .where("id", "=", deviceId)
    .executeTakeFirst();
  for (const token of tokens)
    await host.outbox.add({
      queue: "cap-kernel-maintenance",
      name: HOLDER_REVOKE,
      jobId: `${HOLDER_REVOKE}-${deviceId}-${token}`,
      data: { deviceId, token, orgId: device?.org_id },
      ...(device && { orgId: device.org_id }),
    });
}

/** Revokes the device's intents `where` selects and owes each its exact revoke job. */
async function revokeMatching(
  host: OperationIntentsHost,
  deviceId: string,
  where: (
    eb: ExpressionBuilder<KernelDatabase, "sandbox_operation_intents">,
  ) => Expression<SqlBool>,
  expectedOrgId?: string,
): Promise<void> {
  // org-filter: reads the device's own org to lock its subject; deviceId is the lifecycle
  // holder's leased device, not caller input
  const device = await host.db
    .selectFrom("devices")
    .select("org_id")
    .where("id", "=", deviceId)
    .executeTakeFirst();
  if (!device || (expectedOrgId !== undefined && device.org_id !== expectedOrgId)) return;
  await host.locks.acquire({ orgId: device.org_id, deviceId }, { kind: "admit" });
  const rows = await host.db
    .updateTable("sandbox_operation_intents")
    .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
    .where("device_id", "=", deviceId)
    .where("org_id", "=", device.org_id)
    .where(where)
    .returningAll()
    .execute();
  for (const row of rows) await trackExec(host.db.db, row, "stopping");
  // A revoked start never gets its exact ref: its task would keep running and hold its
  // `maxTasks` slot forever. It ends now, in the revocation's transaction; the exact revoke (the
  // operation tombstone) stays owed below, so the possibly launched process is still cancelled.
  const starts = rows.filter((r) => r.method === "background").map((r) => r.operation_id);
  if (starts.length > 0)
    await host.db
      .updateTable("background_tasks")
      .set({
        status: "lost",
        launch_state: "terminal",
        finished_at: new Date(),
        lost_reason: REVOKED_LAUNCH_REASON,
        stopping_at: null,
      })
      .where("operation_id", "in", starts)
      .where("org_id", "=", device.org_id)
      .where("status", "=", "running")
      .where("execution_ref", "is", null)
      .where("launch_state", "in", ["pending", "dispatched", "cancel-pending"])
      .execute();
  for (const row of rows)
    await host.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${row.operation_id}`,
      data: { operationId: row.operation_id, orgId: device.org_id },
      orgId: device.org_id,
    });
}

/** Cleanup association only: a claimed dead holder can never authorize dispatch. */
export async function revokeHolderIntents(
  host: OperationIntentsHost,
  deviceId: string,
  tokens: readonly string[],
  expectedOrgId?: string,
): Promise<void> {
  if (!tokens.length) return;
  await revokeMatching(
    host,
    deviceId,
    (eb) =>
      eb.and([
        eb("holder_token", "in", [...tokens]),
        eb("state", "in", ["admitted", "dispatching", "started-or-unknown"]),
      ]),
    expectedOrgId,
  );
}

/**
 * The exact cleanup of an incarnation nobody else holds (the caller has its exclusive lifecycle
 * lease: a resume from `suspended`, a failed limits change, a quarantine), replacing the broad
 * `killAll`: every admitted, dispatching and started-or-unknown intent of that instance
 * generation. Under the exclusive lease none of them has a live dispatcher (a shared holder can
 * not exist), including a crashed replica's whose holder record expired or was never written.
 * An acknowledged background task (`background-running`) keeps its starting grant.
 */
export async function revokeIncarnationIntents(
  host: OperationIntentsHost,
  deviceId: string,
  instance: RevokedIncarnation,
): Promise<void> {
  await revokeMatching(host, deviceId, (eb) =>
    eb.and([
      eb("provider", "=", instance.provider),
      eb("instance_created_at", "=", new Date(Number(instance.generation))),
      eb("state", "in", ["admitted", "dispatching", "started-or-unknown"]),
    ]),
  );
}

export async function listOwedRevocations(
  host: OperationIntentsHost,
  deviceId: string,
  instance: RevokedIncarnation,
  limit?: number,
): Promise<OperationIntent[]> {
  let q = host.db
    .selectFrom("sandbox_operation_intents as i")
    .selectAll("i")
    .where("i.device_id", "=", deviceId)
    .where("i.provider", "=", instance.provider)
    .where("i.instance_created_at", "=", new Date(Number(instance.generation)))
    .where("i.method", "in", ["exec", "background"])
    .where("i.revoke_acknowledged", "=", false)
    .where("i.owner_acknowledged_uncertain", "=", false)
    .where((eb) =>
      eb.or([
        eb("i.state", "=", "revoked"),
        eb.and([
          eb("i.state", "=", "background-running"),
          eb.exists(
            eb
              .selectFrom("background_tasks as t")
              .select("t.id")
              .whereRef("t.org_id", "=", "i.org_id")
              .whereRef("t.device_id", "=", "i.device_id")
              .whereRef("t.operation_id", "=", "i.operation_id")
              .where("t.launch_state", "=", "cancel-pending"),
          ),
        ]),
      ]),
    )
    .orderBy("i.created_at");
  if (limit !== undefined) q = q.limit(limit);
  return q.execute();
}

/** A person's or tool's stop can outlive the replica which first tried it. */
export async function adoptOwedStopIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<boolean> {
  const updated = await exactIntentUpdate(host.db, row)
    .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
    .where("method", "=", "background")
    .where("legacy", "=", false)
    .where("state", "in", ["background-running", "dispatching", "started-or-unknown"])
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("background_tasks as t")
          .select("t.id")
          .where("t.org_id", "=", row.org_id)
          .where("t.operation_id", "=", row.operation_id)
          .where("t.device_id", "=", row.device_id)
          .where("t.task_tag", "=", row.tag)
          .where("t.launch_state", "=", "cancel-pending"),
      ),
    )
    .executeTakeFirst();
  if (updated.numUpdatedRows) await trackExec(host.db.db, row, "stopping");
  return updated.numUpdatedRows > 0n;
}
