import { createHash } from "node:crypto";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

/** A consistency check for a pinned picker, never a grant. Only compare an owner's binding.
 * Web sends the SHA-256 of this UTF-8 JSON tuple instead of the absolute root. */
export function checkProjectBinding(
  deviceId: string,
  name: string,
  path: string | undefined,
  expected: string | undefined,
) {
  if (expected === undefined) return;
  if (
    path === undefined ||
    createHash("sha256")
      .update(JSON.stringify([deviceId, name, path]))
      .digest("hex") !== expected
  )
    throw new ApiError(
      "conflict",
      "This project is unavailable or changed. Choose the project again.",
    );
}

export type ProjectPick = { deviceId: string; project: string; projectBinding?: string };

/** Resolve once so a concurrent replacement cannot redirect the subsequent snapshot read. */
export async function pickedProject(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  pick: ProjectPick,
) {
  const { deviceId, project: name } = pick;
  const row = await db
    .selectFrom("device_projects as p")
    .innerJoin("devices as d", "d.id", "p.device_id")
    .select("p.path")
    .where("d.org_id", "=", orgId)
    .where("d.owner_account_id", "=", accountId)
    .where("d.owner_kind", "=", "personal")
    .where("d.deleted_at", "is", null)
    .where("p.device_id", "=", deviceId)
    .where("p.name", "=", name)
    .executeTakeFirst();
  checkProjectBinding(deviceId, name, row?.path, pick.projectBinding);
  return row ? { deviceId, name, path: row.path } : undefined;
}
