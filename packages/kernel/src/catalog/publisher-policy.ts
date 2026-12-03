import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

export const OFFICIAL_MARKETPLACE_ID = "official";
export const OfficialPublisherProofMode = z.enum(["require", "pin-only"]);

/** Only the platform deployment setting can opt out of publisher verification. */
export async function officialPublisherProofMode(
  db: KernelSchemaDb,
): Promise<z.infer<typeof OfficialPublisherProofMode>> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "officialPublisherProof")
    .executeTakeFirst();
  return OfficialPublisherProofMode.catch("require").parse(row?.value);
}
