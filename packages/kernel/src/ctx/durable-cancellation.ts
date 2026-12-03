import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** The caller records and settles the cancellation using its current kernel transaction. */
export async function cancelDeletedOrgEffect(db: KernelSchemaDb, plugin: string, id: string) {
  await db
    .insertInto("extension_effect_cancellations")
    .values({ id, plugin, reason: "organization_deleted" })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}
