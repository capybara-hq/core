import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** Why an owed extension effect ended without being applied (a terminal outcome, never retried). */
export type EffectCancellationReason = "organization_deleted" | "permission_revoked";

/** The caller records and settles the cancellation using its current kernel transaction. */
export async function cancelOwedEffect(
  db: KernelSchemaDb,
  plugin: string,
  id: string,
  reason: EffectCancellationReason,
) {
  await db
    .insertInto("extension_effect_cancellations")
    .values({ id, plugin, reason })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

/** The caller records and settles the cancellation using its current kernel transaction. */
export async function cancelDeletedOrgEffect(db: KernelSchemaDb, plugin: string, id: string) {
  await cancelOwedEffect(db, plugin, id, "organization_deleted");
}
