import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

type Origin = { accountId: string; orgId: string; deviceId: string; machineId: string };
type Command = {
  account_id: string;
  operation_id: string;
  tag: string;
  instance_id: string | null;
  instance_created_at: Date | null;
  execution_id: string | null;
  provider: string;
};
type Detached = { tag: string | null; epoch: string; instance_id: string | null };

function openStops(db: KernelSchemaDb, k: Origin) {
  return db
    .selectFrom("device_provider_stop_evidence")
    .select(["obligation_id", "source_id", "target_id", "target_kind", "epoch"])
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("machine_id", "=", k.machineId)
    .where("source_kind", "=", "operation")
    .where("settled_at", "is", null)
    .where("retired_at", "is", null);
}

// A tag is all the wire carries. Require an unambiguous original command
// before allowing that tag into a proof, even for an already acknowledged row.
export async function lockCommandStops(
  db: KernelSchemaDb,
  k: Origin,
  epoch: string | null,
  commands: Command[],
  rows: Detached[],
) {
  const stops = await openStops(db, k).orderBy("obligation_id").forUpdate().execute();
  const byId = new Map(commands.map((c) => [c.operation_id, c]));
  const tags = new Map<string, string>();
  for (const stop of stops) {
    const command = byId.get(stop.source_id);
    if (
      !epoch ||
      epoch === "unknown-at-cutover" ||
      epoch !== stop.epoch ||
      stop.target_kind !== "tag" ||
      !command ||
      command.account_id !== k.accountId ||
      command.provider !== "device-local" ||
      !command.instance_id ||
      !command.instance_created_at ||
      !command.execution_id ||
      command.tag !== stop.target_id ||
      deviceExecTagTime(command.tag) === null ||
      tags.has(command.tag)
    )
      return;
    tags.set(command.tag, command.instance_id);
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.tag || !tags.has(row.tag)) continue;
    if (seen.has(row.tag) || row.epoch !== epoch || row.instance_id !== tags.get(row.tag)) return;
    seen.add(row.tag);
  }
  return stops;
}

export async function settleCommandStops(db: KernelSchemaDb, k: Origin, ids: string[]) {
  if (!ids.length) return;
  // These immutable identities are still locked from the verified snapshot.
  const result = await db
    .updateTable("device_provider_stop_evidence")
    .set({ settled_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("machine_id", "=", k.machineId)
    .where("source_kind", "=", "operation")
    .where("target_kind", "=", "tag")
    .where("obligation_id", "=", sql<string>`ANY(${ids}::uuid[])`)
    .where("settled_at", "is", null)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  if (result.numUpdatedRows !== BigInt(ids.length)) throw Error("Debt command stop changed");
}
