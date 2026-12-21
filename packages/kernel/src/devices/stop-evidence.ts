import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { UNKNOWN_ENROLLMENT } from "./enrollment-debt.js";
import type { Binding } from "./grant-lifecycle.js";

type Origin = Pick<Binding, "org_id" | "device_id" | "machine_id" | "epoch">;
type Target = NonNullable<ReturnType<typeof origin>> & { source_id: string; target_id: string } & (
    | { source_kind: "binding"; target_kind: "tree" }
    | { source_kind: "operation"; target_kind: "tag" }
  );

function origin({ org_id, device_id, machine_id, epoch }: Origin) {
  if (!machine_id || machine_id === UNKNOWN_ENROLLMENT || !epoch || epoch === "unknown-at-cutover")
    return;
  return { org_id, device_id, machine_id, epoch };
}

export function treeStopTarget(binding: Binding): Target | undefined {
  const enrollment = origin(binding);
  if (!enrollment || !binding.placement_id || !binding.tree_id) return;
  return {
    ...enrollment,
    source_kind: "binding",
    source_id: binding.id,
    target_kind: "tree",
    target_id: JSON.stringify([binding.placement_id, binding.tree_id]),
  };
}

export function tagStopTarget(
  binding: Origin,
  command: { operation_id: string; tag: string; instance_machine_id: string | null },
): Target | undefined {
  const enrollment = origin(binding);
  if (!enrollment || enrollment.machine_id !== command.instance_machine_id) return;
  return {
    ...enrollment,
    source_kind: "operation",
    source_id: command.operation_id,
    target_kind: "tag",
    target_id: command.tag,
  };
}

// The locked source transition owns both this index entry and the outbox job.
// Pre-cutover debt without an original enrollment stays on its existing path.
type CloudTarget = {
  org_id: string;
  device_id: string;
  allocation_id: string;
  source_id: string;
  target_id: string;
} & (
  | { source_kind: "operation"; target_kind: "tag" }
  | { source_kind: "binding"; target_kind: "tree" }
  | { source_kind: "host"; target_kind: "service" }
);
// Recheck the engine in a fresh snapshot after waiting for the allocation.
async function lostAllocation(db: KernelSchemaDb, target: CloudTarget) {
  const row = await db
    .selectFrom("device_provider_allocations")
    .select(["state", "engine_id", "deployment_id"])
    .where("org_id", "=", target.org_id)
    .where("device_id", "=", target.device_id)
    .where("allocation_id", "=", target.allocation_id)
    .where("provider", "=", "device-kubernetes")
    .forShare()
    .executeTakeFirst();
  if (row?.state !== "retired") return false;
  return !!(await db
    .selectFrom("device_kubernetes_engines")
    .select("engine_id")
    .where("engine_id", "=", row.engine_id)
    .where("deployment_id", "=", row.deployment_id)
    .where("retired_at", "is not", null)
    .where("retired_reason", "=", "cluster_lost")
    .executeTakeFirst());
}

// Already queued jobs and periodic repair must not redeliver an archived tree.
export const retiredKubernetesTree = sql<boolean>`(device_work_bindings.kubernetes_allocation_id IS NOT NULL AND EXISTS (
 SELECT FROM capybara.device_provider_stop_evidence s
 WHERE s.org_id=device_work_bindings.org_id AND s.device_id=device_work_bindings.device_id
 AND s.allocation_id=device_work_bindings.kubernetes_allocation_id AND s.source_kind='binding'
 AND s.source_id=device_work_bindings.id AND s.target_kind='tree' AND s.retired_at IS NOT NULL))`;

export async function recordStop(db: KernelSchemaDb, target: Target | CloudTarget | undefined) {
  if (!target) return false;
  const retired = "allocation_id" in target && (await lostAllocation(db, target));
  await db
    .insertInto("device_provider_stop_evidence")
    .values({
      ...target,
      retired_at: retired ? sql<Date>`clock_timestamp()` : null,
      stop_owed_at: sql<Date>`clock_timestamp()`,
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "source_kind", "source_id", "target_kind", "target_id"]).doNothing(),
    )
    .execute();
  return retired;
}

// Called only after the source owner has verified the reply and changed the locked
// source. Missing historical evidence must never be recreated at receipt time.
export async function settleStop(db: KernelSchemaDb, target: Target | undefined) {
  if (!target) return;
  await db
    .updateTable("device_provider_stop_evidence")
    .set({ settled_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", target.org_id)
    .where(openTarget(target))
    .execute();
}

function openTarget(t: Target) {
  return sql<boolean>`device_id=${t.device_id} AND source_kind=${t.source_kind} AND source_id=${t.source_id}
  AND target_kind=${t.target_kind} AND target_id=${t.target_id}
  AND machine_id=${t.machine_id} AND epoch=${t.epoch}
  AND settled_at IS NULL AND retired_at IS NULL`;
}

// Timing only. A missing row has no fallback clock and cannot authorize delivery.
export async function readStopClock(db: KernelSchemaDb, target: Target) {
  const startedAt = performance.now();
  const sample = await db
    .selectFrom("device_provider_stop_evidence")
    .select(["stop_owed_at", sql<Date>`clock_timestamp()`.as("sampled_at")])
    .where("org_id", "=", target.org_id)
    .where(openTarget(target))
    .executeTakeFirst();
  if (sample) return { ...sample, startedAt };
}

/** A command can have no delegated work binding. Its journal still owns the
 * stop and names the original sandbox, even after plugin uninstall. */
export async function recordCloudCommand(
  db: KernelSchemaDb,
  row: Pick<
    import("../db/kernel-schema.js").SandboxOperationIntentsTable,
    "org_id" | "device_id" | "operation_id" | "provider" | "tag"
  > & { instance_id: string | null },
) {
  if ((row.provider !== "device-e2b" && row.provider !== "device-kubernetes") || !row.instance_id)
    return;
  const allocations = await db
    .selectFrom("device_provider_allocations")
    .select("allocation_id")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("provider", "=", row.provider)
    .where("resource_role", "=", "instance")
    .where("engine_resource_id", "=", row.instance_id)
    .where("state", "in", ["bound", "retiring"])
    .limit(2)
    .forShare()
    .execute();
  // Absence cannot authorize delivery. Keep the journal owed for verified destruction.
  if (allocations.length !== 1 || !allocations[0]) return;
  await recordStop(db, {
    org_id: row.org_id,
    device_id: row.device_id,
    source_kind: "operation",
    source_id: row.operation_id,
    target_kind: "tag",
    target_id: row.tag,
    allocation_id: allocations[0].allocation_id,
  });
}
