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

/** A run backstop may carry just its run id. When both ids are present they must agree. */
export async function resolveRunOrg(
  db: KernelSchemaDb,
  runId: string,
  conversationId?: string,
): Promise<string | undefined> {
  // org-filter: deployment-wide lookup of the conversation owner of a queued run id
  const row = await asPlatform("resolve the org of a queued run", () =>
    db
      .selectFrom("runs as r")
      .innerJoin("conversations as c", "c.id", "r.conversation_id")
      .select("c.org_id")
      .where("r.id", "=", runId)
      .$if(conversationId !== undefined, (q) => q.where("c.id", "=", conversationId as string))
      .executeTakeFirst(),
  );
  return row?.org_id;
}
