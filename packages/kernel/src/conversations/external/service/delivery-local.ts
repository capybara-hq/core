import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { type RawBuilder, sql } from "kysely";
import {
  currentTurn,
  LOCAL_SERVICE,
  recoverMessage,
} from "../../../device-access/host-decisions.js";
import { firstConsent } from "../../../device-access/host-intents.js";
import type { SkippedHostStart } from "../../../device-access/person-handles.js";
import { readEnrollment, serverAllows } from "../../../devices/owner-consent.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { type ExternalCallJobData, externalCallJob } from "../external-calls.js";
import type { ExternalUserMessagePayload } from "./shared.js";

export interface LocalDeliveryConversation {
  account_id: string;
  device_id: string | null;
}

/**
 * Stop jobs carry the event position at the click. A delayed retry must not interrupt a later turn
 * or append a failure after the original turn finished. Ignore unattributed notices and terminal
 * events for other messages.
 */
export async function stoppedTurnFinished(db: KernelDb, d: ExternalCallJobData): Promise<boolean> {
  if (d.seq === undefined) return false;
  const { rows } = await sql<{ finished: boolean }>`
    SELECT ${stoppedTurnFinishedAt(d.orgId, d.conversationId, d.seq)} AS finished
  `.execute(db.db);
  return rows[0]?.finished === true;
}

// Share the same completion proof with read admission, which checks all owed
// stops in a single query. A missing click position cannot establish completion.
export function stoppedTurnFinishedAt(
  orgId: string,
  conversationId: string,
  seq: number | RawBuilder<unknown>,
) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM (
      SELECT input.payload->>'messageId' AS message_id
      FROM capybara.conversation_events input
      WHERE input.org_id=${orgId} AND input.conversation_id=${conversationId}
        AND input.type='external_user_message' AND input.seq<=${seq}
        -- A dropped interrupt never replaced the preceding turn. Skip only
        -- proven non-dispatches, never search beyond the click or past a completion.
        AND NOT EXISTS (
          SELECT 1 FROM capybara.local_stop_intents dropped
          WHERE dropped.org_id=input.org_id AND dropped.conversation_id=input.conversation_id
            AND dropped.message_seq=input.seq AND dropped.undispatched
        )
      ORDER BY input.seq DESC LIMIT 1
    ) clicked
    WHERE EXISTS (
      SELECT 1 FROM capybara.conversation_events terminal
      WHERE terminal.org_id=${orgId} AND terminal.conversation_id=${conversationId}
        AND terminal.type='external_turn' AND terminal.payload->>'treeId' IS NOT NULL
        AND terminal.payload->>'turnId'=clicked.message_id
        AND NOT EXISTS (
          SELECT 1 FROM capybara.device_host_decisions claim
          WHERE claim.org_id=${orgId} AND claim.conversation_id=${conversationId}
            AND claim.kind='message' AND claim.turn_id=clicked.message_id
            AND claim.tree_id IS DISTINCT FROM terminal.payload->>'treeId'
        )
    ) OR EXISTS (
      -- The daily display limit can omit the terminal. An unsent claim can be reclaimed.
      SELECT 1 FROM capybara.device_host_decisions msg
      WHERE msg.org_id=${orgId} AND msg.conversation_id=${conversationId}
        AND msg.kind='message' AND msg.turn_id=clicked.message_id
        AND msg.decision->>'outcome'='accepted' AND msg.closed_at IS NOT NULL
    )
  )`;
}

// The cursor advance just won the conversation lock. Admission holds the same
// lock and rejects this tombstone, so even a late provider cannot claim the send.
export async function recordUndispatchedSend(db: KernelDb, d: ExternalCallJobData, seq: number) {
  await sql`
    INSERT INTO capybara.local_stop_intents (org_id, conversation_id, message_seq, undispatched, click_seq)
    SELECT c.org_id, c.id, input.seq, true, NULL::bigint
    FROM capybara.conversations c
    JOIN capybara.conversation_events input ON input.org_id=c.org_id AND input.conversation_id=c.id
    WHERE c.org_id=${d.orgId} AND c.id=${d.conversationId} AND c.external->>'extension'='local-agents'
      AND input.type='external_user_message' AND (input.payload->>'deliverySeq')::bigint=${seq}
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
  `.execute(db.db);
}

export async function localReceipt(
  db: KernelDb,
  d: ExternalCallJobData,
  messageId: string,
): Promise<string | undefined> {
  const row = await db
    .selectFrom("device_host_decisions")
    .selectAll()
    .select([sql<boolean>`dispatched_at > clock_timestamp()-interval '5 minutes'`.as("recent")])
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("kind", "=", "message")
    .where("turn_id", "=", messageId)
    .executeTakeFirst();
  if (!row) {
    if (d.call === "start") {
      const consent = await firstConsent(db.db, d.orgId, d.conversationId, messageId);
      if (consent?.state === "approved") return consent.live ? "approved" : "denied";
      if (consent?.state === "pending") return "pending";
      if (consent?.state === "denied") return "denied";
    }
    return undefined;
  }
  if (row.decision === null && row.recent) return "pending";
  const outcome = (row.decision as { outcome?: string } | null)?.outcome;
  if (outcome === "accepted" || outcome === "already_handled") return outcome;
  const recovery = await recoverMessage(db.db, row);
  return typeof recovery === "string" ? recovery : "retry";
}

export async function hasValidLocalSendAuthority(
  db: KernelDb,
  d: ExternalCallJobData,
  authority: ExternalUserMessagePayload["localAuthority"],
): Promise<boolean> {
  if (authority?.modeId) {
    const row = await db
      .selectFrom("device_person_modes")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("id", "=", authority.modeId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    return Boolean(row);
  }
  if (authority?.bindingId && authority.revision) {
    const row = await db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("id", "=", authority.bindingId)
      .where("revision", "=", authority.revision)
      .where("status", "=", "running")
      .executeTakeFirst();
    return Boolean(row);
  }
  return false;
}

export type LocalMessagePrecheck =
  | { kind: "mark_delivered" }
  | { kind: "done" }
  | { kind: "drop" }
  | { kind: "proceed"; startedApproved: boolean };

export async function precheckLocalMessage(
  db: KernelDb,
  d: ExternalCallJobData,
  localMessage: string,
  message: ExternalUserMessagePayload | undefined,
): Promise<LocalMessagePrecheck> {
  const previous = await localReceipt(db, d, localMessage);
  if (previous === "accepted" || previous === "already_handled") return { kind: "mark_delivered" };
  if (previous === "pending") return { kind: "done" };
  const startedApproved = previous === "approved";
  const valid = await hasValidLocalSendAuthority(db, d, message?.localAuthority);
  if (!valid || previous === "denied" || previous === "exhausted" || previous === "uncertain")
    return { kind: "drop" };
  return { kind: "proceed", startedApproved };
}

export async function isLocalAnswerDecisionDeliverable(
  db: KernelDb,
  d: ExternalCallJobData,
  conv: LocalDeliveryConversation,
): Promise<boolean> {
  if (!conv.device_id || !d.decisionId) return false;
  const decision = await db
    .selectFrom("device_host_decisions")
    .select(["tree_id", "turn_id", "placement_id", "decision"])
    .where("id", "=", d.decisionId)
    .where("org_id", "=", d.orgId)
    .where("account_id", "=", conv.account_id)
    .where("device_id", "=", conv.device_id)
    .where("conversation_id", "=", d.conversationId)
    .where("request_id", "=", d.requestId ?? "")
    .where("closed_at", "is", null)
    .where("dispatched_at", "is", null)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .executeTakeFirst();
  const evidence = decision?.decision as { actor?: string; optionId?: string } | null;
  if (
    !decision?.tree_id ||
    !decision.turn_id ||
    evidence?.actor !== conv.account_id ||
    evidence.optionId !== d.optionId
  )
    return false;
  return (
    (await currentTurn(
      db.db,
      {
        orgId: d.orgId,
        conversationId: d.conversationId,
        accountId: conv.account_id,
        deviceId: conv.device_id,
      },
      decision.tree_id,
      decision.turn_id,
    )) === decision.placement_id
  );
}

/**
 * A target listing personal devices may return without asking to ensure the host service.
 * Wait before entering it, only for an approved first message with no message claim.
 * The start intent's own dispatch is independent of the message dispatch.
 */
export async function holdRotatingStartTx(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  d: ExternalCallJobData,
  conv: LocalDeliveryConversation,
  messageId: string,
): Promise<"clear" | "expired" | "held"> {
  if (d.call !== "start" || d.seq !== 1 || !conv.device_id) return "clear";
  const consent = await firstConsent(db.db, d.orgId, d.conversationId, messageId);
  if (!consent?.live || consent.state !== "approved") return "expired";
  if (consent.deviceId !== conv.device_id || consent.accountId !== conv.account_id) return "clear";
  const who = { orgId: d.orgId, deviceId: conv.device_id, accountId: conv.account_id };
  const current = await readEnrollment(db.db, who);
  if (
    current?.machineId !== consent.machineId ||
    current.ceiling.epoch !== consent.epoch ||
    current.ceiling.revision !== consent.ceilingRevision ||
    !(await serverAllows(db.db, who, "service", LOCAL_SERVICE, consent.digest))
  )
    return "clear";

  // Compare the approved plan in Postgres. A stopped predecessor can also lead to an
  // install advertised as restarting (generation > 1 even without rotation_from).
  const rotation = await db
    .selectFrom("device_service_placements as p")
    .innerJoin("device_host_decisions as c", (join) =>
      join
        .onRef("c.org_id", "=", "p.org_id")
        .onRef("c.device_id", "=", "p.device_id")
        .onRef("c.account_id", "=", "p.account_id"),
    )
    .select(
      sql<Date | null>`CASE WHEN c.expires_at > clock_timestamp() THEN date_bin(interval '5 seconds', clock_timestamp(), timestamptz 'epoch')
      + interval '10 seconds' END`.as("wake"),
    )
    .where("c.org_id", "=", d.orgId)
    .where("c.id", "=", consent.id)
    .where("p.org_id", "=", d.orgId)
    .where("p.extension", "=", "local-agents")
    .where("p.service", "=", "agents")
    .where("p.machine_id", "=", consent.machineId)
    .where("p.epoch", "=", consent.epoch)
    .where(sql<boolean>`(p.status IN ('sealed', 'retiring', 'retired')
      OR (p.status = 'stopped' AND p.next_spec IS NOT NULL)
      OR (p.status = 'installing' AND p.generation > 1))`)
    .where(sql<boolean>`(
      p.next_spec - 'revisions' = c.scope - 'revisions'
      OR (p.next_spec IS NULL AND p.digest = ${consent.digest}
          AND p.spec = c.scope - 'revisions' - 'machineId' - 'epoch' - 'ceilingRevision')
    )`)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("device_host_decisions")
            .select("id")
            .where("org_id", "=", d.orgId)
            .where("conversation_id", "=", d.conversationId)
            .where("kind", "=", "message")
            .where("turn_id", "=", messageId),
        ),
      ),
    )
    .executeTakeFirst();
  if (!rotation) return "clear";

  // One five-second window ahead, even near expiry. The independent expiry job remains
  // owed and the wake never reuses the id of the job that is currently running.
  const wake = rotation.wake;
  if (!wake) return "expired";
  await outbox.add({
    ...externalCallJob(
      { orgId: d.orgId, conversationId: d.conversationId, call: "start", seq: 1 },
      `rotation-${wake.getTime()}`,
    ),
    runAt: wake,
  });
  return "held";
}

export async function hasRestartingPlacement(
  db: KernelDb,
  d: ExternalCallJobData,
  conv: LocalDeliveryConversation,
  proof: SkippedHostStart | undefined,
): Promise<boolean> {
  if (!conv.device_id) return false;
  const row = await db
    .selectFrom("device_service_placements")
    .select("placement_id")
    .where("org_id", "=", d.orgId)
    .where("device_id", "=", conv.device_id)
    .where("account_id", "=", conv.account_id)
    .where("extension", "=", "local-agents")
    .where("service", "=", "agents")
    .where((eb) =>
      eb.or([
        eb("status", "in", ["sealed", "retiring", "retired"]),
        eb.and([eb("status", "=", "installing"), eb("rotation_from", "is not", null)]),
        ...(proof
          ? [
              eb.and([
                eb("status", "=", "ready"),
                eb("placement_id", "!=", proof.predecessor),
                eb("generation", "=", proof.generation + 1),
                eb("machine_id", "=", proof.machineId),
                eb("epoch", "=", proof.epoch),
                eb("digest", "=", proof.digest),
                sql<boolean>`spec = ${proof.plan}::jsonb`,
              ]),
            ]
          : []),
      ]),
    )
    .executeTakeFirst();
  return Boolean(row);
}

export type LocalErrorAction = "done" | "mark_delivered" | "drop" | "continue";

export async function classifyLocalMessageError(
  db: KernelDb,
  d: ExternalCallJobData,
  conv: LocalDeliveryConversation,
  localMessage: string,
  startedApproved: boolean,
  skippedStart: SkippedHostStart | undefined,
  err: unknown,
): Promise<LocalErrorAction> {
  const receipt = await localReceipt(db, d, localMessage);
  if (receipt === "approved" && !startedApproved) return "done";
  if (receipt === "accepted" || receipt === "already_handled") return "mark_delivered";
  // The host lock is released before the error reaches this handler. A
  // ready successor is relevant only to this exact skipped invocation.
  // Retain the cursor. Normal delivery checks the claim and authority again.
  const proof = receipt === "approved" ? skippedStart : undefined;
  const restarting = err instanceof DeviceAccessError && err.code === "host_service_restarting";
  if (receipt === "pending" || receipt === "retry") return "done";
  if (
    (!receipt || receipt === "approved") &&
    restarting &&
    (await hasRestartingPlacement(db, d, conv, proof))
  )
    return "done";
  if (receipt === "denied" || receipt === "uncertain" || receipt === "exhausted" || restarting)
    return "drop";
  return "continue";
}

/**
 * Only the kernel's dispatch claim controls retries, never the target's result. Recheck the turn,
 * owner and approval window on every delivery.
 */
export async function holdUnsentAnswerTx(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  d: ExternalCallJobData,
): Promise<boolean> {
  const pending = await db
    .selectFrom("device_host_decisions")
    .select("id")
    .where("org_id", "=", d.orgId)
    .where("id", "=", d.decisionId ?? "")
    .where("conversation_id", "=", d.conversationId)
    .where("kind", "=", "request")
    .where("request_id", "=", d.requestId ?? "")
    .where("decision", "is not", null)
    .where("closed_at", "is", null)
    .where("dispatched_at", "is", null)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .forUpdate()
    .executeTakeFirst();
  if (!pending) return false;
  const answerAttempt = (d.answerAttempt ?? 0) + 1;
  await outbox.add({
    ...externalCallJob({ ...d, answerAttempt }, `held-${answerAttempt}`),
    runAt: new Date(Date.now() + Math.min(1000 * answerAttempt, 10000)),
  });
  return true;
}
