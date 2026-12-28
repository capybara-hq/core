import { sql } from "kysely";
import type { LocalTitleCandidate } from "../../../db/kernel-schema.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { EventLog } from "../../event-log.js";
import { LOCAL_TITLE_JOB, localTitleJobId, TITLE_QUEUE } from "../../title-jobs.js";
import { selectLocalTitleInput } from "../title-input.js";
import { hasTitleAuthority } from "./title-authority.js";
import { assessTitleBatch, type TitleBatch } from "./title-batch.js";

// Bound the extra read under the conversation lock, including activity and request payloads.
// Never truncate the evidence interval to fit. An oversized turn keeps its placeholder.
export const MAX_PREFIX_EVENTS = 128;

async function completedExchange(
  db: KernelDb,
  log: Pick<EventLog, "readAfter">,
  orgId: string,
  conversationId: string,
  candidate: LocalTitleCandidate,
  success: Extract<ReturnType<typeof assessTitleBatch>, { kind: "success" }>,
) {
  const { terminalSeq, messageIds } = success;
  if (terminalSeq > MAX_PREFIX_EVENTS) return null;
  if (!(await hasTitleAuthority(db, orgId, conversationId, candidate))) return null;
  const events = await log.readAfter(conversationId, 0, terminalSeq);
  const first = events[0];
  if (
    events.length !== terminalSeq ||
    first?.type !== "external_user_message" ||
    !first.payload.localAuthority ||
    !("modeId" in first.payload.localAuthority) ||
    first.payload.localAuthority.modeId !== candidate.modeId ||
    !selectLocalTitleInput(events, success)
  )
    return null;
  return { ...candidate, completion: { terminalSeq, messageIds } };
}

/** Called under the conversation lock, before mirrorDecision closes the admission.
 * Recording the first successful exchange alone does not authorize a model request. */
export async function settleTitleBatch(
  deps: { outbox: Pick<OutboxService, "add">; db: KernelDb; eventLog: Pick<EventLog, "readAfter"> },
  orgId: string,
  candidate: LocalTitleCandidate,
  batch: Omit<TitleBatch, "treeId" | "turnId">,
) {
  if (candidate.completion || !batch.incoming.length) return;
  const { conversationId } = batch;
  const result = candidate.binding
    ? assessTitleBatch({ ...batch, treeId: candidate.binding.treeId, turnId: candidate.turnId })
    : { kind: "invalidate" as const };
  if (result.kind === "continue") return;
  const next =
    result.kind === "success"
      ? await completedExchange(deps.db, deps.eventLog, orgId, conversationId, candidate, result)
      : null;
  const updated = await deps.db
    .updateTable("conversations")
    .set({ local_title_candidate: next && JSON.stringify(next) })
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .where(sql<boolean>`local_title_candidate = ${JSON.stringify(candidate)}::jsonb`)
    .where("title_attempts", "=", 0)
    .where(sql<boolean>`title_source IS DISTINCT FROM 'manual'`)
    .returning("id")
    .executeTakeFirst();
  if (!updated || next?.rollout !== "first_exchange") return;
  const data = { orgId, accountId: next.accountId, conversationId, turnId: next.turnId };
  await deps.outbox.add({
    orgId,
    queue: TITLE_QUEUE,
    name: LOCAL_TITLE_JOB,
    jobId: localTitleJobId(data),
    data,
  });
}
