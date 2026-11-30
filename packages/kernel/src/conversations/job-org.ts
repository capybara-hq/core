import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";

/** Looks up the owning org before a worker processes a conversation job. */
export async function resolveConversationOrg(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<string | undefined> {
  // org-filter: deployment-wide lookup of the org for a queued conversation id
  const row = await asPlatform("resolve the org of a queued conversation", () =>
    db
      .selectFrom("conversations")
      .select("org_id")
      .where("id", "=", conversationId)
      .executeTakeFirst(),
  );
  return row?.org_id;
}
