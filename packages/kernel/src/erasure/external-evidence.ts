import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { everApprovedDataCapability } from "../extensions/approved-permissions.js";
import { asPlatform } from "../infra/database/org-scope.js";

export const externalDispositionBlockers = [
  "external-cleanup-unverified",
  "catalog-or-tool-ownership-unverified",
] as const;

export async function hasOpaqueExtensionHistory(db: KernelSchemaDb) {
  // Approval records stay after uninstall. A live install list cannot rule out old data.
  return everApprovedDataCapability(db);
}

export async function hasExternalDisposition(
  db: KernelSchemaDb,
  id: string,
  blocker: (typeof externalDispositionBlockers)[number],
) {
  // org-filter: deployment-wide verification tied to this opaque erasure request.
  const row = await asPlatform("verify operator-recorded erasure evidence", () =>
    db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "is", null)
      .where("action", "=", "data_erasure.external_verified")
      .where("target", "=", id)
      .where(sql<string>`detail ->> 'blocker'`, "=", blocker)
      .executeTakeFirst(),
  );
  return row !== undefined;
}
