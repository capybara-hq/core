import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { permittedApprovalOptions } from "../../device-access/approval-options.js";
import { currentTurn } from "../../device-access/host-decisions.js";
import { ApiError } from "../../errors.js";
import type { ConversationEvent } from "../events.js";
import { requestResolvedKey } from "./service/shared.js";

export type RequestPayload = Extract<ConversationEvent, { type: "external_request" }>["payload"];

/** Called only for one exact HTTP event, after ordinary history access and target checks. */
export async function openExternalReview(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  event: Extract<ConversationEvent, { type: "external_request" }>,
) {
  const { conversationId, seq, payload } = event;
  const { requestId, treeId, turnId } = payload;
  if (
    !payload.review &&
    !payload.options.some(
      (o) => o.answer?.decision === "allow" || o.answer?.decision === "allow-session",
    )
  )
    return;
  const row = await db
    .selectFrom("conversation_events as e")
    .innerJoin("conversations as c", "c.id", "e.conversation_id")
    .innerJoin("device_host_decisions as d", "d.conversation_id", "c.id")
    .select(["e.payload", "d.device_id", "d.placement_id"])
    .where("e.org_id", "=", orgId)
    .where("e.conversation_id", "=", conversationId)
    .where("e.seq", "=", String(seq))
    .where("e.type", "=", "external_request")
    .where("c.org_id", "=", orgId)
    .where("c.account_id", "=", accountId)
    .where("c.deleted_at", "is", null)
    .where("c.archived_at", "is", null)
    .where(sql<string>`c.external->>'extension'`, "=", "local-agents")
    .where("d.org_id", "=", orgId)
    .where("d.account_id", "=", accountId)
    .whereRef("d.device_id", "=", "c.device_id")
    .where("d.kind", "=", "request")
    .where("d.request_id", "=", requestId)
    .where("d.tree_id", "=", treeId)
    .where("d.turn_id", "=", turnId)
    .where("d.closed_at", "is", null)
    .where("d.decision", "is", null)
    .where("d.expires_at", ">", sql<Date>`clock_timestamp()`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM capybara.conversation_events done
 WHERE done.org_id=e.org_id AND done.conversation_id=e.conversation_id AND done.idem_key=${requestResolvedKey(requestId)})`)
    .executeTakeFirst();
  const saved = row?.payload as RequestPayload | undefined;
  const result = permittedApprovalOptions(saved?.review, payload.options);
  payload.options = payload.options.filter(
    (o) => o.answer?.decision === "deny" || o.answer?.decision === "cancel",
  );
  if (!row || !saved || !result.review || saved.requestId !== requestId) return;
  try {
    if (
      (await currentTurn(
        db,
        { orgId, accountId, conversationId, deviceId: row.device_id },
        treeId,
        turnId,
      )) !== row.placement_id
    )
      return;
  } catch (err) {
    if (err instanceof ApiError && err.code === "conversation.request_closed") return;
    throw err;
  }
  payload.review = result.review;
  payload.options = result.options;
}
