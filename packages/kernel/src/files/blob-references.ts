import type { ExpressionBuilder } from "kysely";
import type { KernelDatabase } from "../db/kernel-schema.js";

/**
 * No file row (any status: a `deleted` one within the retention keeps its bytes, and the rows past
 * it are deleted first by the same sweep) and no share (`file_shares.blob_id`: the share sweep
 * clears it on shares long expired or revoked) refers to the blob.
 */
export function blobUnreferenced(orgId: string) {
  return (eb: ExpressionBuilder<KernelDatabase, "blobs">) =>
    eb.and([
      eb.not(
        eb.exists(
          eb
            .selectFrom("files")
            .select("files.id")
            .where("files.org_id", "=", orgId)
            .whereRef("files.blob_id", "=", "blobs.id"),
        ),
      ),
      eb.not(
        eb.exists(
          eb
            .selectFrom("file_shares")
            .select("file_shares.id")
            .where("file_shares.org_id", "=", orgId)
            .whereRef("file_shares.blob_id", "=", "blobs.id"),
        ),
      ),
    ]);
}
