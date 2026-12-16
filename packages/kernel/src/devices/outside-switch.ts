import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { assertAuthorityWriteHeld } from "../sandbox/permission-authority-lock.js";
import type { DeviceOwner, ExpectedEnrollment } from "./owner-consent.js";
import { GrantScope } from "./owner-decisions.dto.js";

export async function readOutsideSwitch(
  db: KernelSchemaDb,
  { orgId, deviceId, accountId }: DeviceOwner,
  { machineId, epoch }: ExpectedEnrollment,
) {
  const prior = await db
    .selectFrom("device_owner_consents")
    .select(["revision", "revoked_at"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("machine_id", "=", machineId)
    .where("epoch", "=", epoch)
    .where("kind", "=", "outsideSandbox")
    .orderBy("revision", "desc")
    .executeTakeFirst();
  return { enabled: prior?.revoked_at === null, revision: prior?.revision ?? 0 };
}

// Grant writers hold at least shared device authority. The exclusive writer sees every
// potentially usable grant, including grants whose start time has not arrived yet.
export async function assertOutsideEnableSafe(
  db: KernelSchemaDb,
  who: DeviceOwner,
  { machineId, epoch }: ExpectedEnrollment,
  except?: { id: string; revision: number },
) {
  assertAuthorityWriteHeld(who, "device");
  const grants = await db
    .selectFrom("device_delegations")
    .select(["id", "revision", "conversation_id", "task_id", "scope"])
    .where("org_id", "=", who.orgId)
    .where("device_id", "=", who.deviceId)
    .where("account_id", "=", who.accountId)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`expires_at IS NULL`)
    .execute();
  for (const grant of grants) {
    const scope = GrantScope.safeParse(grant.scope);
    if (scope.success && (scope.data.machineId !== machineId || scope.data.epoch !== epoch))
      continue;
    if (
      !scope.success ||
      Boolean(grant.conversation_id) === Boolean(grant.task_id) ||
      Boolean(grant.task_id) !== (scope.data.taskRevision !== undefined) ||
      (scope.data.kinds.includes("outside-sandbox") &&
        !(grant.id === except?.id && grant.revision === except.revision))
    ) {
      throw new ApiError(
        "outside_grant_conflict",
        "Review the device grants and remove outside-sandbox access before enabling this switch.",
      );
    }
  }
}
