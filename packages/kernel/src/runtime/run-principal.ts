import type { ConversationKind, KernelSchemaDb } from "../db/kernel-schema.js";
import type { CompactOrigin } from "./compaction.service.js";
import { dispatchOfChildRun } from "./subagents/child.js";

/** A child charges the person who triggered its persisted root run. */
export async function runPrincipalAccount(
  db: KernelSchemaDb,
  run: {
    id: string;
    budget_run_id: string | null;
    trigger_account_id: string | null;
    compact_origin: CompactOrigin | null;
  },
  kind: ConversationKind,
): Promise<string | undefined> {
  if (run.compact_origin === "idle") return undefined;
  if (kind !== "subagent") return run.trigger_account_id ?? undefined;
  // Dispatches predating nested agents carry the root on the dispatch row alone.
  const rootId = run.budget_run_id ?? (await dispatchOfChildRun(db, run.id))?.budgetRunId;
  if (!rootId) return undefined;
  const root = await db
    .selectFrom("runs")
    .select(["trigger_account_id", "compact_origin"])
    .where("id", "=", rootId)
    .executeTakeFirstOrThrow();
  return root.compact_origin === "idle" ? undefined : (root.trigger_account_id ?? undefined);
}
