import { randomUUID } from "node:crypto";
import {
  type AnswerDecision,
  type ExternalEvent,
  parsePendingAnswer,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { RequestPayload } from "../conversations/external/review.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { type DeviceOwner, readEnrollment, serverAllows } from "../devices/owner-consent.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { permittedApprovalOptions } from "./approval-options.js";

export const LOCAL_SERVICE = "local-agents.agents";
export const closed = () =>
  new ApiError("conversation.request_closed", "The local agent request is no longer active.");
export type LocalOwner = DeviceOwner & { conversationId: string };

/** The mode ledger outlives pruned bindings. Only a later explicit takeover can
 * cross a delegation boundary. Check older unmarked trees against the launch mode too.
 */
export async function requireTakeover(db: KernelSchemaDb, who: LocalOwner, revision: number) {
  const latest = await db
    .selectFrom("device_person_modes")
    .select(["revision", "revoked_at", "revoked_reason"])
    .where("org_id", "=", who.orgId)
    .where("device_id", "=", who.deviceId)
    .where("account_id", "=", who.accountId)
    .where("conversation_id", "=", who.conversationId)
    .orderBy("revision", "desc")
    .executeTakeFirst();
  if (
    !latest ||
    latest.revision !== revision ||
    latest.revoked_at ||
    latest.revoked_reason === "delegated"
  )
    throw closed();
  const newer = await db
    .selectFrom("device_work_bindings as b")
    .innerJoin("device_person_modes as m", "m.conversation_id", "b.conversation_id")
    .select("b.id")
    .where("b.org_id", "=", who.orgId)
    .where("m.org_id", "=", who.orgId)
    .where("b.conversation_id", "=", who.conversationId)
    .where("b.device_id", "=", who.deviceId)
    .where("b.account_id", "=", who.accountId)
    .where("m.revision", "=", revision)
    .where("b.service", "=", LOCAL_SERVICE)
    .where("b.tree_id", "is not", null)
    .where(sql<string>`b.required_scope->>'initiator'`, "=", "agent")
    .whereRef("b.created_at", ">=", "m.created_at")
    .executeTakeFirst();
  if (newer) throw closed();
}

export function offeredDecision(
  options: TargetOption[],
  optionId: string,
  route: "web" | "im",
): AnswerDecision {
  const matches = options.filter((o) => o.id === optionId);
  if (matches.length !== 1 || options.some((o) => o.launch || !o.answer)) throw closed();
  try {
    for (const o of options) parsePendingAnswer(o.answer);
    const { decision } = parsePendingAnswer(matches[0]?.answer);
    if (route === "im" && decision !== "deny") throw closed();
    return decision;
  } catch {
    throw closed();
  }
}

export async function closeTreeRequests(db: KernelSchemaDb, orgId: string, treeId: string) {
  await db
    .updateTable("device_host_decisions")
    .set({ closed_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", orgId)
    .where("tree_id", "=", treeId)
    .where("closed_at", "is", null)
    .execute();
}

/** Correlated with the binding b. A later grant cannot adopt an older tree. */
export const currentTreeAuthority = sql<boolean>`exists (
  select 1 from capybara.device_work_dependencies d
  where d.org_id = b.org_id and d.binding_id = b.id and (
    (b.required_scope->>'initiator' = 'agent' and d.authority_kind = 'delegation'
      and exists (select 1 from capybara.device_delegations g
        where g.org_id = b.org_id and g.device_id = b.device_id and g.account_id = b.account_id
          and g.id = d.authority_id and g.revision = d.revision and g.revoked_at is null
          and g.scope->>'machineId' = b.machine_id::text and g.scope->>'epoch' = b.epoch))
    or (b.required_scope->>'initiator' = 'person' and d.authority_kind = 'person-mode'
      and exists (select 1 from capybara.device_person_modes p
        where p.org_id = b.org_id and p.device_id = b.device_id and p.account_id = b.account_id
          and p.conversation_id = b.conversation_id and p.id = d.authority_id
          and p.revision = d.revision and p.revoked_at is null))
  )
)`;

export async function currentTurn(
  db: KernelSchemaDb,
  who: LocalOwner,
  treeId: string,
  turnId: string,
  mode: "read" | "lock" = "lock",
) {
  const row = await db
    .selectFrom("device_work_bindings as b")
    .innerJoin("device_service_placements as p", "p.placement_id", "b.placement_id")
    .innerJoin("device_host_decisions as m", "m.tree_id", "b.tree_id")
    .select(["b.placement_id", "b.id", "p.machine_id", "p.epoch", "p.digest"])
    .where("b.org_id", "=", who.orgId)
    .where("p.org_id", "=", who.orgId)
    .where("m.org_id", "=", who.orgId)
    .where("b.device_id", "=", who.deviceId)
    .where("p.device_id", "=", who.deviceId)
    .where("m.device_id", "=", who.deviceId)
    .where("b.account_id", "=", who.accountId)
    .where("p.account_id", "=", who.accountId)
    .where("m.account_id", "=", who.accountId)
    .where("b.service", "=", LOCAL_SERVICE)
    .where("p.extension", "=", "local-agents")
    .where("p.service", "=", "agents")
    .where("b.conversation_id", "=", who.conversationId)
    .where("m.conversation_id", "=", who.conversationId)
    .where("p.status", "in", ["ready", "sealed"])
    .where("b.status", "=", "running")
    .where("b.tree_id", "=", treeId)
    .where(currentTreeAuthority)
    .whereRef("m.placement_id", "=", "b.placement_id")
    .where("m.kind", "=", "message")
    .where("m.turn_id", "=", turnId)
    .where("m.dispatched_at", "is not", null)
    .where("m.closed_at", "is", null)
    .$if(mode === "lock", (q) => q.forShare())
    .executeTakeFirst();
  const enrollment = await readEnrollment(db, who);
  if (
    !row?.placement_id ||
    !enrollment?.ceiling.hostServices ||
    row.machine_id !== enrollment.machineId ||
    row.epoch !== enrollment.ceiling.epoch ||
    !(await serverAllows(db, who, "service", LOCAL_SERVICE, row.digest))
  )
    throw closed();
  return row.placement_id;
}

export async function mirrorDecision(db: KernelSchemaDb, who: LocalOwner, event: ExternalEvent) {
  if (event.type === "external_request") {
    const { treeId, turnId, requestId, options } = event.payload;
    offeredDecision(options, options[0]?.id ?? "", "web");
    const placementId = await currentTurn(db, who, treeId, turnId);
    await db
      .insertInto("device_host_decisions")
      .values({
        id: randomUUID(),
        org_id: who.orgId,
        device_id: who.deviceId,
        account_id: who.accountId,
        conversation_id: who.conversationId,
        kind: "request",
        tree_id: treeId,
        turn_id: turnId,
        placement_id: placementId,
        request_id: requestId,
        scope: JSON.stringify(options),
        expires_at: sql<Date>`clock_timestamp()+interval '10 minutes'`,
      })
      .execute();
  } else if (event.type === "external_turn" || event.type === "external_request_closed") {
    let q = db
      .updateTable("device_host_decisions")
      .set({ closed_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", who.orgId)
      .where("device_id", "=", who.deviceId)
      .where("account_id", "=", who.accountId)
      .where("conversation_id", "=", who.conversationId)
      .where("closed_at", "is", null);
    if (event.type === "external_request_closed")
      q = q.where("request_id", "=", event.payload.requestId);
    else {
      const { treeId, turnId } = event.payload;
      if (!treeId || !turnId) return;
      q = q
        .where("tree_id", "=", treeId)
        .where("turn_id", "=", turnId)
        .where("kind", "in", ["message", "request"]);
    }
    await q.execute();
  }
}

export async function decideAnswer(
  db: KernelSchemaDb,
  who: LocalOwner,
  requestId: string,
  optionId: string,
  route: "web" | "im",
  saved?: RequestPayload,
  digest?: string,
) {
  const row = await db
    .selectFrom("device_host_decisions")
    .selectAll()
    .where("org_id", "=", who.orgId)
    .where("device_id", "=", who.deviceId)
    .where("account_id", "=", who.accountId)
    .where("conversation_id", "=", who.conversationId)
    .where("request_id", "=", requestId)
    .where("kind", "=", "request")
    .where("closed_at", "is", null)
    .where("decision", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!row?.tree_id || !row.turn_id) throw closed();
  const decision = offeredDecision(row.scope as TargetOption[], optionId, route);
  const negative = decision === "deny" || decision === "cancel";
  const grant = decision === "allow" || decision === "allow-session";
  const unavailable = () =>
    new ApiError(
      "conversation.allow_unavailable",
      "Approval expired or changed. Review the request again or decline it.",
    );
  try {
    if (
      saved &&
      (saved.treeId !== row.tree_id ||
        saved.turnId !== row.turn_id ||
        saved.requestId !== requestId ||
        offeredDecision(saved.options as TargetOption[], optionId, route) !== decision)
    )
      throw closed();
    if (!negative && row.placement_id !== (await currentTurn(db, who, row.tree_id, row.turn_id)))
      throw closed();
    if (grant) {
      if (!saved) throw closed();
      const { review, options } = permittedApprovalOptions(saved.review, saved.options);
      if (!review?.complete || review.digest !== digest || !options.some((o) => o.id === optionId))
        throw unavailable();
    }
  } catch (error) {
    if (grant && error instanceof ApiError && error.code === "conversation.request_closed")
      throw unavailable();
    throw error;
  }
  const evidence = {
    ...(grant && { digest, expiresAt: row.expires_at?.getTime() }),
    actor: who.accountId,
    route,
    optionId,
    decision,
    requestId,
    treeId: row.tree_id,
    turnId: row.turn_id,
    placementId: row.placement_id,
  };
  const update = db
    .updateTable("device_host_decisions")
    .set({ decision: JSON.stringify(evidence) })
    .where("org_id", "=", who.orgId)
    .where("id", "=", row.id);
  const written = await (negative
    ? update
    : update.where("expires_at", ">", sql<Date>`clock_timestamp()`)
  )
    .returning("id")
    .executeTakeFirst();
  if (!written) throw grant ? unavailable() : closed();
  await audit(db, {
    orgId: who.orgId,
    actorAccountId: who.accountId,
    action: "device.local_agent.answer",
    target: who.conversationId,
    detail: evidence,
  });
  return row.id;
}

// Both drop and receipt hold the conversation lock. Whichever commits last
// sees the final cursor and the closed refusal. A claim can be reclaimed
// before the cursor advances, so only a settled send may fence late admission.
export async function recordUndispatchedSend(
  db: KernelSchemaDb,
  who: Pick<LocalOwner, "orgId" | "conversationId">,
  target: { deliverySeq: number } | { messageId: string },
) {
  const match =
    "deliverySeq" in target
      ? sql`(input.payload->>'deliverySeq')::bigint=${target.deliverySeq}`
      : sql`input.payload->>'messageId'=${target.messageId}`;
  await sql`
    INSERT INTO capybara.local_stop_intents (org_id, conversation_id, message_seq, undispatched, click_seq)
    SELECT c.org_id, c.id, input.seq, true, NULL::bigint
    FROM capybara.conversations c
    JOIN capybara.conversation_events input ON input.org_id=c.org_id AND input.conversation_id=c.id
    WHERE c.org_id=${who.orgId} AND c.id=${who.conversationId} AND c.external->>'extension'='local-agents'
      AND input.type='external_user_message' AND ${match}
      AND (input.payload->>'deliverySeq')::bigint BETWEEN 2 AND c.external_delivered_seq
      AND input.payload->>'messageId' IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM capybara.device_host_decisions msg
        WHERE msg.org_id=c.org_id AND msg.conversation_id=c.id
          AND msg.kind='message' AND msg.turn_id=input.payload->>'messageId'
          -- A closed refusal becomes final only when the cursor advances.
          -- Unknown, accepted and still-open claims cannot prove non-acceptance.
          AND (msg.closed_at IS NULL OR (msg.decision->>'outcome' IN (
            'tree_gone', 'placement_sealed', 'reconciliation_pending', 'unsent'
          )) IS NOT TRUE)
      )
    ON CONFLICT (org_id, conversation_id, message_seq)
      DO UPDATE SET undispatched=true
  `.execute(db);
}

type RefusedMessage = {
  org_id: string;
  device_id: string;
  account_id: string;
  conversation_id: string | null;
  placement_id: string | null;
  tree_id: string | null;
  scope: unknown;
  decision: unknown;
};
export function refusalState(row: Pick<RefusedMessage, "scope" | "decision">) {
  const prior = row.scope as { treeGoneRetried?: boolean };
  const evidence = row.decision as { outcome?: string; launch?: boolean } | null;
  const reason = evidence?.outcome;
  if (reason === "tree_gone" && prior.treeGoneRetried) return "exhausted";
  if (
    reason !== "tree_gone" &&
    reason !== "placement_sealed" &&
    reason !== "reconciliation_pending" &&
    reason !== "unsent"
  )
    return "uncertain";
  return {
    reason,
    launch: evidence?.launch === true,
    treeGoneRetried: prior.treeGoneRetried === true || reason === "tree_gone",
  };
}

/** The preflight and the locked claim must agree. A retry never moves an outstanding tree. */
export async function recoverMessage(db: KernelSchemaDb, row: RefusedMessage) {
  const prior = refusalState(row);
  if (typeof prior === "string") return prior;
  if (!row.conversation_id || !row.placement_id || !row.tree_id) return "uncertain";
  const old = await db
    .selectFrom("device_work_bindings")
    .select("status")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("account_id", "=", row.account_id)
    .where("conversation_id", "=", row.conversation_id)
    .where("service", "=", LOCAL_SERVICE)
    .where("placement_id", "=", row.placement_id)
    .where("tree_id", "=", row.tree_id)
    .executeTakeFirst();
  if (!old) return "uncertain";
  // A restarting daemon cannot prove an old session ready. Wait for settlement
  // of this conversation only. A sealed placement must additionally rotate.
  const restarting =
    prior.reason === "reconciliation_pending" || prior.reason === "placement_sealed";
  if (restarting && old.status !== "stopped") return "pending";
  const relaunch = prior.launch || restarting || prior.reason === "tree_gone";
  if (relaunch ? old.status !== "stopped" : old.status !== "running")
    return old.status === "stopping" ? "pending" : "uncertain";
  const current = await db
    .selectFrom("device_service_placements")
    .select(["status", "placement_id"])
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("account_id", "=", row.account_id)
    .where("extension", "=", "local-agents")
    .where("service", "=", "agents")
    .executeTakeFirst();
  if (!current || current.status === "stopped") return "uncertain";
  if (current.status !== "ready" && !(current.status === "sealed" && !relaunch)) return "pending";
  if (prior.reason === "placement_sealed" && current.placement_id === row.placement_id)
    return "pending";
  if (!relaunch && current.placement_id !== row.placement_id) return "uncertain";
  return { ...prior, relaunch, placementId: current.placement_id };
}

// A pending stop blocks the whole turn. After settlement, only a request
// strictly newer than the click may receive an automatic fallback.
export const fallbackWindow = sql<boolean>`NOT EXISTS (
    SELECT 1 FROM capybara.local_stop_intents s
    JOIN capybara.conversation_events input ON input.org_id=s.org_id
      AND input.conversation_id=s.conversation_id AND input.seq=s.message_seq
    WHERE s.org_id=device_host_decisions.org_id
      AND s.conversation_id=device_host_decisions.conversation_id
      AND s.click_seq IS NOT NULL AND input.payload->>'messageId'=device_host_decisions.turn_id
      AND (s.pending_enrollment IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM capybara.conversation_events request
        WHERE request.org_id=s.org_id AND request.conversation_id=s.conversation_id
          AND request.type='external_request' AND request.seq>s.click_seq
          AND request.idem_key='external-request:' || device_host_decisions.request_id
          AND request.payload->>'turnId'=device_host_decisions.turn_id
          AND request.payload->>'treeId'=device_host_decisions.tree_id
      ))
  )`;

export const answerWindow = sql<boolean>`CASE
  WHEN decision->>'appliedBy' = 'kernel' THEN ${fallbackWindow}
  ELSE decision->>'decision' IN ('deny','cancel') OR expires_at > clock_timestamp()
END`;

export function answerOwner(value: unknown) {
  const evidence = value as {
    actor?: string;
    appliedBy?: string;
    original?: { actor?: string };
  } | null;
  return evidence?.appliedBy === "kernel" ? evidence.original?.actor : evidence?.actor;
}

export type AnswerProof = { digest?: string; expiresAt?: number };
export function answerProof(decision: unknown, expiry: Date | null): AnswerProof | undefined {
  const saved = decision as (AnswerProof & { decision?: string }) | null;
  switch (saved?.decision) {
    case "deny":
    case "cancel":
    case "choice":
      return {};
    case "allow":
    case "allow-session":
      if (
        !expiry ||
        saved.expiresAt !== expiry.getTime() ||
        typeof saved.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(saved.digest)
      )
        return;
      return { digest: saved.digest, expiresAt: saved.expiresAt };
    default:
      return;
  }
}
