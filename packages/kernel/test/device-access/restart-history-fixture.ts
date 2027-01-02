import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { readLockedRestartProjection } from "../../src/device-access/restart/locked.js";
import {
  snapshotMaterial,
  snapshotRows,
} from "../../src/device-access/restart/snapshot-material.js";
import { hint, host, limit, owner } from "./restart-snapshot-fixture.js";
// Insert structurally valid synthetic history through the ordinary guards.
// Keep the correct scope digest even when the persisted work differs.
export async function history(change: string) {
  const db = host.db.db;
  const p = await readLockedRestartProjection(host, owner);
  if (!p) throw Error("missing projection");
  const e = p.enrollment;
  const row = await db
    .selectNoFrom(sql<Date>`date_trunc('milliseconds',clock_timestamp())`.as("stamp"))
    .executeTakeFirstOrThrow();
  const createdAt = row.stamp.getTime() - (change === "expired" ? 86400000 : 0);
  const snapshotId = randomUUID();
  const fixed = { snapshotId, sequence: "1", bootId: hint.bootId, createdAt };
  const material = snapshotMaterial(p, fixed, limit);
  if (!material) throw new Error("missing material");
  const rows = snapshotRows(p, snapshotId);
  const first = rows[0];
  if (!first) throw new Error("missing tree");
  if (change === "missing") rows.pop();
  if (change === "extra")
    rows.push({
      ...first,
      ordinal: 4,
      tree_id: "tree-z",
      binding_id: "b-z",
      start_id: "d-z",
      conversation_id: "c-z",
    });
  if (change === "substitution") first.instance_id = "substituted";
  if (change === "microseconds") first.dispatched_at = first.dispatched_at.replace("789", "788");
  await db
    .insertInto("device_restart_attempts")
    .values({
      org_id: owner.orgId,
      account_id: owner.accountId,
      device_id: owner.deviceId,
      snapshot_id: snapshotId,
      sequence: 1,
      machine_id: e.machineId,
      phase: "collecting",
      service: "local-agents.agents",
      authority_generation: p.authorityGeneration,
      digest: e.digest,
      entry: e.entry,
      placement_id: e.placementId,
      generation: e.generation,
      seal_digest: e.sealDigest,
      epoch: e.epoch,
      pin: e.pin,
      tree_count: rows.length,
      boot_id: hint.bootId,
      scope_digest: change === "wrong scope" ? "0".repeat(64) : material.scope.scopeDigest,
      created_at: new Date(createdAt),
      expires_at: new Date(material.scope.expiresAt),
    })
    .execute();
  await db.insertInto("device_restart_work").values(rows).execute();
  await db
    .updateTable("device_restart_attempts")
    .set({ phase: "preparing" })
    .where("org_id", "=", "o")
    .execute();
  return snapshotId;
}
