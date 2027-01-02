import { type ConversationTarget, DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { ExternalRef } from "../../../db/kernel-schema.js";
import { recordUndispatchedSend } from "../../../device-access/host-decisions.js";
import type { SkippedHostStart } from "../../../device-access/person-handles.js";
import type { ExtensionPointDefaults, PointProvider } from "../../../extensions/point-defaults.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../../infra/database/org-scope.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../../log.js";
import type { DeviceCallAuthority } from "../../../sandbox/device-call-authority.js";
import type { EventLog } from "../../event-log.js";
import { type ExternalCallJobData, externalCallJob, TARGET_POINT } from "../external-calls.js";
import {
  classifyLocalMessageError,
  isLocalAnswerDecisionDeliverable,
  localReceipt,
  precheckLocalMessage,
  stoppedTurnFinished,
} from "./delivery-local.js";
import { recordSendResult, refused } from "./send-result.js";
import { oweWake } from "./send-wake.js";
import {
  callTargetProvider,
  EXTERNAL_CALL_TIMEOUT_MS,
  EXTERNAL_STALL_MS,
  type ExternalUserMessagePayload,
  errMsg,
  findUserMessage,
  recentSendRefusal,
  STALL_BATCH,
  START_DROPPED_SEQ,
  startDropped,
} from "./shared.js";

export type OweMessageSuffix = "tail" | `stall${number}`;

export interface DeliveryConversationRow {
  held?: boolean;
  account_id: string;
  device_id: string | null;
  project_name: string | null;
  project_path: string | null;
  external: ExternalRef;
  external_delivered_seq: string;
  external_state: string;
  deleted_at: Date | null;
  archived_at: Date | null;
}

export interface DeliveryPlan {
  conv: DeliveryConversationRow;
  ext: ExternalRef;
  fields: { orgId: string; conversationId: string; call: ExternalCallJobData["call"] };
  cursor: number;
  seq: number;
  message: ExternalUserMessagePayload | undefined;
  stopGuard?: import("./stop-recovery.js").StopGuard;
  localStop: boolean;
  localMessage: string | undefined;
  startedApproved: boolean;
  skipped: { start?: SkippedHostStart };
}

export type PreparedDelivery =
  | { kind: "delay"; delayUntil: number }
  | { kind: "held" }
  | { kind: "done" }
  | { kind: "mark_delivered"; seq: number }
  | { kind: "drop"; seq: number }
  | { kind: "call"; plan: DeliveryPlan };

/**
 * After a delivery released the conversation's lock: when the next message after the cursor is
 * written (a delivery of it may have found the lock held and ended), owes it once more as a
 * `-tail` job. Nothing for a deleted conversation or one whose start was dropped.
 */
export async function oweTailIfDeliverable(
  db: KernelDb,
  d: ExternalCallJobData,
  oweMessage: (
    orgId: string,
    conversationId: string,
    seq: number,
    suffix: OweMessageSuffix,
  ) => Promise<void>,
  held = false,
): Promise<void> {
  const conv = await db
    .selectFrom("conversations")
    .select(["external_delivered_seq", "external_state", "archived_at", "external"])
    .where("id", "=", d.conversationId)
    .where("org_id", "=", d.orgId)
    .where("kind", "=", "external")
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!conv || startDropped(conv)) return;
  if (conv.archived_at && conv.external?.extension === "local-agents") return;
  const next = Number(conv.external_delivered_seq) + 1;
  if (held && next === d.seq) return;
  const later = next > 1 && next < (d.seq ?? 0) && conv.external?.extension === "local-agents";
  if (!(await findUserMessage(db, d.orgId, d.conversationId, next, later))) return;
  await oweMessage(d.orgId, d.conversationId, next, "tail");
}

/** Owes the delivery of message `seq` (the start for seq 1) under the given id suffix. */
export async function oweMessageTx(
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  conversationId: string,
  seq: number,
  suffix: OweMessageSuffix,
): Promise<void> {
  await outbox.add(
    externalCallJob({ orgId, conversationId, call: seq === 1 ? "start" : "send", seq }, suffix),
  );
}

/**
 * The stall sweep (`ExternalCallsSweepJob`): every live external conversation whose next
 * undelivered message is older than {@link EXTERNAL_STALL_MS} (its job lost, or failed for good
 * before the cursor moved) gets that delivery owed again, under one id per stall window. Returns
 * how many were owed.
 */
export async function resumeStalledDeliveries(
  db: KernelDb,
  log: KernelLogger,
  oweMessage: (
    orgId: string,
    conversationId: string,
    seq: number,
    suffix: OweMessageSuffix,
  ) => Promise<void>,
  signal?: AbortSignal,
): Promise<number> {
  // org-filter: deployment-wide scan for stalled external deliveries, in every org; each one is
  // owed again in its own org's scope
  const stalled = await asPlatform("find stalled external conversation deliveries", () =>
    sql<{ org_id: string; id: string; next: string }>`
      SELECT c.org_id, c.id, c.external_delivered_seq + 1 AS next
      FROM capybara.conversations c
      WHERE c.kind = 'external' AND c.deleted_at IS NULL
        AND (c.archived_at IS NULL OR c.external->>'extension'<>'local-agents')
        AND NOT EXISTS (SELECT 1 FROM capybara.local_send_windows w WHERE w.org_id=c.org_id AND w.conversation_id=c.id
           AND w.delivery_seq=c.external_delivered_seq+1 AND w.state='waiting' AND w.wake_at>clock_timestamp()-interval '5 minutes'
           AND (NOT w.deadline_active OR w.expires_at>clock_timestamp()))
        AND c.external_delivered_seq <> ${START_DROPPED_SEQ}
        AND EXISTS (
          SELECT 1 FROM capybara.conversation_events e
          WHERE e.conversation_id = c.id AND e.org_id = c.org_id
            AND e.type = 'external_user_message'
            AND (e.payload->>'deliverySeq')::bigint = c.external_delivered_seq + 1
            AND NOT (c.external_delivered_seq>0 AND c.external->>'extension'='local-agents' AND ${recentSendRefusal})
            AND e.created_at < now() - make_interval(secs => ${EXTERNAL_STALL_MS / 1000}))
      ORDER BY c.id
      LIMIT ${STALL_BATCH}`.execute(db.db),
  );
  const windowId = Math.floor(Date.now() / EXTERNAL_STALL_MS);
  for (const r of stalled.rows) {
    signal?.throwIfAborted();
    await withOrgScope(r.org_id, () =>
      oweMessage(r.org_id, r.id, Number(r.next), `stall${windowId}`),
    );
    log.warn("external conversation delivery stalled; owed again", {
      orgId: r.org_id,
      conversationId: r.id,
      seq: Number(r.next),
    });
  }
  return stalled.rows.length;
}

type SendCheck = (deviceId: string, held: boolean) => Promise<"proceed" | "advanced" | "held">;

async function localPreflight(
  db: KernelDb,
  d: ExternalCallJobData,
  conv: DeliveryConversationRow,
  message: ExternalUserMessagePayload | undefined,
  localMessage: string,
  check: SendCheck | undefined,
): Promise<
  Exclude<PreparedDelivery, { kind: "call" }> | { kind: "proceed"; startedApproved: boolean }
> {
  const seq = d.seq ?? 0;
  if (d.call === "send" && message?.localEnrollment && conv.device_id) {
    if (message.undispatched) return { kind: "mark_delivered", seq };
    const state = await check?.(conv.device_id, !!conv.held);
    if (state === "held") return { kind: "held" };
    if (state === "advanced") return { kind: "done" };
  }
  // A pending stop blocks dispatch, but only the lease probe above can establish
  // that a previously online input now needs an offline deadline.
  if (message?.stopPending) return { kind: "held" };
  const result = await precheckLocalMessage(db, d, localMessage, message, conv.device_id);
  if (result.kind === "proceed" || result.kind === "delay") return result;
  if (result.kind === "done") return { kind: conv.held ? "held" : "done" };
  return { kind: result.kind, seq };
}

export async function prepareDelivery(
  db: KernelDb,
  log: KernelLogger,
  d: ExternalCallJobData,
  check?: SendCheck,
): Promise<PreparedDelivery> {
  const row = await db
    .selectFrom("conversations")
    .select([
      "account_id",
      "device_id",
      "project_name",
      "project_path",
      "external",
      "external_delivered_seq",
      "external_state",
      "deleted_at",
      "archived_at",
      sql<boolean>`EXISTS(SELECT 1 FROM capybara.local_send_windows w WHERE w.org_id=${d.orgId}
      AND w.conversation_id=${d.conversationId} AND w.delivery_seq=${d.seq ?? 0})`.as("held"),
    ])
    .where("id", "=", d.conversationId)
    .where("org_id", "=", d.orgId)
    .where("kind", "=", "external")
    .executeTakeFirst();
  const fields = { orgId: d.orgId, conversationId: d.conversationId, call: d.call };
  if (!row || row.external === null) {
    log.warn("external call dropped: the conversation is gone", fields);
    return { kind: "done" };
  }
  const conv: DeliveryConversationRow = { ...row, external: row.external };
  if (shouldSkipConversation(conv, d, fields, log)) return { kind: "done" };
  const cursor = Number(conv.external_delivered_seq);
  const seq = d.seq ?? 0;
  const loaded = await loadDeliveryMessage(db, log, d, fields, cursor, seq);
  if (!loaded.ok) return { kind: "done" };
  const ext = conv.external;
  const localStop = ext.extension === "local-agents" && d.call === "stop";
  if (localStop && (await stoppedTurnFinished(db, d))) return { kind: "done" };
  const localMessage = ext.extension === "local-agents" ? loaded.message?.messageId : undefined;
  let startedApproved = false;
  if (localMessage) {
    const preflight = await localPreflight(db, d, conv, loaded.message, localMessage, check);
    if (preflight.kind !== "proceed") return preflight;
    startedApproved = preflight.startedApproved;
  }
  if (ext.extension === "local-agents" && d.call === "answer") {
    if (!(await isLocalAnswerDecisionDeliverable(db, d, conv))) return { kind: "done" };
  }
  return {
    kind: "call",
    plan: {
      conv,
      ext,
      fields,
      cursor,
      seq,
      message: loaded.message,
      localStop,
      localMessage,
      startedApproved,
      skipped: {},
    },
  };
}

function shouldSkipConversation(
  conv: DeliveryConversationRow,
  d: ExternalCallJobData,
  fields: { orgId: string; conversationId: string; call: ExternalCallJobData["call"] },
  log: KernelLogger,
): boolean {
  if (d.call !== "deleted" && conv.deleted_at !== null) return true;
  if (
    conv.external.extension === "local-agents" &&
    conv.archived_at &&
    d.call !== "deleted" &&
    d.call !== "stop"
  )
    return true;
  if (d.call !== "deleted" && startDropped(conv)) {
    log.info("external call dropped: the conversation never started", fields);
    return true;
  }
  return false;
}

async function loadDeliveryMessage(
  db: KernelDb,
  log: KernelLogger,
  d: ExternalCallJobData,
  fields: { orgId: string; conversationId: string; call: ExternalCallJobData["call"] },
  cursor: number,
  seq: number,
): Promise<{ ok: true; message: ExternalUserMessagePayload | undefined } | { ok: false }> {
  if (d.call !== "start" && d.call !== "send") return { ok: true, message: undefined };
  if (seq <= cursor) return { ok: false };
  if (seq > cursor + 1) {
    log.info("external send waits for the one before it", { ...fields, seq, cursor });
    return { ok: false };
  }
  const message = await findUserMessage(db, d.orgId, d.conversationId, seq);
  if (!message) {
    log.error("external call dropped: its message is not in the log", { ...fields, seq });
    return { ok: false };
  }
  return { ok: true, message };
}

export async function resolveDeliveryProvider(
  points: Pick<ExtensionPointDefaults, "providerOf">,
  d: ExternalCallJobData,
  cursor: number,
  ext: ExternalRef,
): Promise<PointProvider<ConversationTarget>> {
  if ((d.call === "answer" || d.call === "stop") && cursor < 1)
    throw new Error("the conversation's start is not delivered yet");
  const provider = await points.providerOf<ConversationTarget>(
    d.orgId,
    TARGET_POINT,
    ext.extension,
  );
  if (!provider)
    throw new Error(`${ext.extension} does not serve conversation-target@1 in the org`);
  return provider;
}

export async function dispatchTargetCall(
  db: KernelDb,
  config: KernelConfigService,
  provider: PointProvider<ConversationTarget>,
  d: ExternalCallJobData,
  plan: DeliveryPlan,
  authority: DeviceCallAuthority | null,
  signal: AbortSignal,
): Promise<void> {
  const { conv, ext, message, localStop, localMessage, startedApproved, skipped } = plan;
  const who = {
    orgId: d.orgId,
    accountId: conv.account_id,
    deviceId: conv.device_id,
    invocation: {
      conversationId: d.conversationId,
      call: d.call,
      messageId: message?.messageId,
      decisionId: d.decisionId,
      ...(localStop && (plan.stopGuard ?? { stopFinished: () => stoppedTurnFinished(db, d) })),
      ...(localMessage &&
        d.call === "start" &&
        startedApproved && {
          onSkippedStart: (evidence: SkippedHostStart) => {
            skipped.start = evidence;
          },
        }),
    },
    ...(authority !== null && { authority }),
  };
  const at = { conversationId: d.conversationId, deviceId: conv.device_id };
  const toolsTimeoutMs = config.get().tools.timeoutMs;
  const timeoutMs =
    d.call === "stop" ? toolsTimeoutMs : Math.max(EXTERNAL_CALL_TIMEOUT_MS, toolsTimeoutMs);
  await callTargetProvider(
    provider,
    who,
    (a) => {
      switch (d.call) {
        case "start": {
          const m = message as NonNullable<typeof message>;
          return provider.impl.start({
            ...a,
            ...at,
            targetKey: ext.targetKey,
            project:
              conv.project_name !== null && conv.project_path !== null
                ? { name: conv.project_name, path: conv.project_path }
                : null,
            ...ext.options,
            text: m.text,
            messageId: m.messageId,
          });
        }
        case "send": {
          const m = message as NonNullable<typeof message>;
          return provider.impl.send({
            ...a,
            ...at,
            text: m.text,
            messageId: m.messageId,
            interrupt: m.interrupt,
          });
        }
        case "answer":
          return provider.impl.answer({
            ...a,
            ...at,
            requestId: d.requestId ?? "",
            optionId: d.optionId ?? "",
          });
        case "stop":
          return provider.impl.stop({ ...a, ...at });
        case "deleted":
          return provider.impl.deleted({ ...a, ...at });
      }
    },
    timeoutMs,
    signal,
  );
}

export interface DeliveryOutcomeDeps {
  db: KernelDb;
  log: KernelLogger;
  holdUnsentAnswer: (d: ExternalCallJobData) => Promise<boolean>;
  markDelivered: (d: ExternalCallJobData, seq: number) => Promise<boolean>;
  dropAndNotify: (d: ExternalCallJobData, seq: number, blockedMessage?: string) => Promise<void>;
}

export async function handleDeliveryError(
  deps: DeliveryOutcomeDeps,
  d: ExternalCallJobData,
  plan: DeliveryPlan,
  err: unknown,
  last: boolean,
): Promise<void> {
  const { conv, ext, fields, seq, localStop, localMessage, startedApproved, skipped } = plan;
  if (
    ext.extension === "local-agents" &&
    d.call === "answer" &&
    d.decisionId &&
    (await deps.holdUnsentAnswer(d))
  )
    return;
  if (localMessage) {
    const action = await classifyLocalMessageError(
      deps.db,
      d,
      conv,
      localMessage,
      startedApproved,
      skipped.start,
      err,
      plan.message?.localEnrollment,
    );
    if (action === "done") return;
    if (action === "mark_delivered") {
      await deps.markDelivered(d, seq);
      return;
    }
    if (action === "drop") {
      const blocked =
        err instanceof DeviceAccessError && err.code === "host_service_stop_unconfirmed";
      if (blocked) await deps.dropAndNotify(d, seq, localMessage);
      else await deps.dropAndNotify(d, seq);
      return;
    }
  }
  if (!last) throw err;
  if (localStop) {
    if (!d.stopRecovery)
      deps.log.warn("local stop delivery exhausted its attempts", { ...fields, seq });
    return;
  }
  deps.log.error("external call dropped after its retries", {
    ...fields,
    seq,
    err: errMsg(err),
  });
  if (d.call === "deleted") return;
  await deps.dropAndNotify(d, seq);
}

export async function finalizeDeliverySuccess(
  deps: DeliveryOutcomeDeps,
  d: ExternalCallJobData,
  plan: DeliveryPlan,
  last: boolean,
  check: SendCheck,
): Promise<"held" | undefined> {
  const { ext, seq, localMessage, startedApproved } = plan;
  if (ext.extension === "local-agents" && d.call === "answer" && d.decisionId)
    await deps.holdUnsentAnswer(d);
  if (d.call !== "start" && d.call !== "send") return;
  if (!localMessage) {
    await deps.markDelivered(d, seq);
    return;
  }
  // The receipt, not the target's return value, proves acceptance.
  const receipt = await localReceipt(deps.db, d, localMessage);
  if (receipt === "accepted" || receipt === "already_handled") {
    await deps.markDelivered(d, seq);
    return;
  }
  if (receipt === "approved" && !startedApproved) return;

  // A target may return before admission or after handling a refusal.
  // The transaction rechecks for an absent claim or a closed negative receipt.
  if (
    plan.message?.localEnrollment &&
    plan.conv.device_id &&
    (receipt === undefined ||
      receipt === "retry" ||
      receipt === "pending" ||
      receipt === "exhausted")
  ) {
    const state = await check(plan.conv.device_id, !!plan.conv.held);
    if (state === "held") return "held";
    if (state === "advanced") return;
  }
  if (receipt === "pending") return;
  if (receipt === "retry") {
    if (d.call === "start") return;
    if (!last) throw new Error("Local message refused before execution");
  }
  await deps.dropAndNotify(d, seq);
}

/**
 * Marks message `seq` delivered: the cursor moves to it (only from `seq - 1`), then, under the
 * row lock that move took (a send takes it before choosing its seq), the next message, if one is
 * written, is owed again under `-next`: its own job may have run and waited before this commit.
 */
export async function markDeliveredTx(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  d: ExternalCallJobData,
  seq: number,
): Promise<boolean> {
  const moved = await db
    .updateTable("conversations")
    .set({ external_delivered_seq: seq })
    .where("id", "=", d.conversationId)
    .where("org_id", "=", d.orgId)
    .where("external_delivered_seq", "=", String(seq - 1))
    .returning(
      sql<boolean>`EXISTS(SELECT 1 FROM capybara.local_send_windows w WHERE w.org_id=${d.orgId}
     AND w.conversation_id=${d.conversationId} AND w.delivery_seq<=${seq})`.as("clean"),
    )
    .executeTakeFirst();
  if (!moved) return false;
  if (moved.clean) {
    await db
      .deleteFrom("local_send_windows")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("delivery_seq", "<=", String(seq))
      .execute();
    // A batch of expirations must not fan out into interactive send jobs.
    const next = await db
      .selectFrom("local_send_windows")
      .select("device_id")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("delivery_seq", "=", String(seq + 1))
      .executeTakeFirst();
    if (next) {
      await oweWake(
        outbox,
        {
          orgId: d.orgId,
          conversationId: d.conversationId,
          deviceId: next.device_id,
          seq: seq + 1,
          reason: "check",
        },
        "next",
      );
      return true;
    }
  }
  if (await findUserMessage(db, d.orgId, d.conversationId, seq + 1))
    await outbox.add(
      externalCallJob(
        { orgId: d.orgId, conversationId: d.conversationId, call: "send", seq: seq + 1 },
        "next",
      ),
    );
  return true;
}

async function dropSend(
  db: KernelDb,
  eventLog: Pick<EventLog, "appendIn">,
  outbox: Pick<OutboxService, "add">,
  d: ExternalCallJobData,
  seq: number,
  blockedMessage?: string,
) {
  const c = await db
    .selectFrom("conversations")
    .select("external_delivered_seq")
    .where("org_id", "=", d.orgId)
    .where("id", "=", d.conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!c || Number(c.external_delivered_seq) !== seq - 1) return null;
  const w = await db
    .selectFrom("local_send_windows")
    .select([
      "message_id",
      sql<boolean>`deadline_active AND expires_at<=clock_timestamp()`.as("expired"),
    ])
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("delivery_seq", "=", String(seq))
    .executeTakeFirst();
  const messageId = w?.message_id ?? blockedMessage;
  const receipt = messageId && (await localReceipt(db, d, messageId));
  if (receipt === "pending" || !(await markDeliveredTx(db, outbox, d, seq))) return null;
  if (receipt === "accepted" || receipt === "already_handled") return null;
  await recordUndispatchedSend(db.db, d, { deliverySeq: seq });
  if (
    blockedMessage &&
    blockedMessage === messageId &&
    !w?.expired &&
    (!receipt || receipt === "retry")
  )
    return recordSendResult(eventLog, d.conversationId, blockedMessage, "unavailable", true);
  if (!w && blockedMessage && receipt === "uncertain")
    return recordSendResult(eventLog, d.conversationId, blockedMessage, "uncertain");
  if (!w) return;
  if (receipt === "uncertain")
    return recordSendResult(eventLog, d.conversationId, w.message_id, "uncertain");
  return recordSendResult(
    eventLog,
    d.conversationId,
    w.message_id,
    w.expired ? "expired" : "unavailable",
  );
}

// The cursor is already -1. Never advance it or schedule another send.
// Preserve ambiguous claims and use the start failure as the final log notification.
async function closeDroppedStart(
  db: KernelDb,
  eventLog: Pick<EventLog, "appendIn">,
  d: ExternalCallJobData,
) {
  const { orgId, conversationId } = d;
  await db
    .updateTable("local_stop_intents")
    .set({ pending_enrollment: null })
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("pending_enrollment", "is not", null)
    .execute();
  const { rows } = await sql<{ message_id: string }>`
    WITH removed AS (
      DELETE FROM capybara.local_send_windows WHERE org_id=${orgId} AND conversation_id=${conversationId}
      RETURNING message_id,state)
    SELECT e.payload->>'messageId' AS message_id FROM capybara.conversation_events e
    LEFT JOIN removed w ON w.message_id=e.payload->>'messageId'
    LEFT JOIN capybara.device_host_decisions m ON m.org_id=e.org_id AND m.conversation_id=e.conversation_id
      AND m.kind='message' AND m.turn_id=e.payload->>'messageId'
    WHERE e.org_id=${orgId} AND e.conversation_id=${conversationId} AND e.type='external_user_message'
      AND (e.payload->>'deliverySeq')::bigint>1
      AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=e.org_id
        AND s.conversation_id=e.conversation_id AND s.message_seq=e.seq AND s.undispatched)
      AND ((w.state IS DISTINCT FROM 'claimed' AND m.id IS NULL) OR (${refused}))
    ORDER BY e.seq`.execute(db.db);
  for (const row of rows)
    await recordSendResult(eventLog, conversationId, row.message_id, "unavailable");
}

/**
 * A call dropped after its retries. A dropped `send` still moves the cursor (the next message is
 * not held behind it), the state goes back to `idle`. A dropped `start` moves the cursor from 0
 * to {@link START_DROPPED_SEQ} and ends the conversation (`ended`): no later message is ever
 * delivered as a `send` to a session that never started, and the person's sends are refused
 * (`conversation.external_ended`).
 * The log gets an `external_turn` `failed` saying which. Returns the seq to notify (null:
 * nothing written).
 */
export async function dropDeliveryTx(
  db: KernelDb,
  eventLog: Pick<EventLog, "appendIn">,
  outbox: Pick<OutboxService, "add">,
  d: ExternalCallJobData,
  seq: number,
  blockedMessage?: string,
): Promise<number | null> {
  const started = d.call !== "start";
  if (d.call === "send") {
    const result = await dropSend(db, eventLog, outbox, d, seq, blockedMessage);
    if (result !== undefined) return result;
  }
  const row = await db
    .selectFrom("conversations")
    .select(["id", "external"])
    .where("id", "=", d.conversationId)
    .where("org_id", "=", d.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  let update = db
    .updateTable("conversations")
    .set({ external_state: started ? "idle" : "ended" })
    .where("id", "=", d.conversationId)
    .where("org_id", "=", d.orgId);
  if (!started)
    update = update
      .set({ external_delivered_seq: START_DROPPED_SEQ })
      .where("external_delivered_seq", "=", "0");
  const changed = await update.executeTakeFirst();
  // a start delivered meanwhile (a concurrent delivery moved the cursor) is not dropped
  if (!started && Number(changed.numUpdatedRows) === 0) return null;
  if (!started && row.external?.extension === "local-agents")
    await closeDroppedStart(db, eventLog, d);
  // Take the conversation lock before closing reviews, as Stop does. Once the
  // start is definitively dropped, even an unexpired review cannot resume it.
  if (!started)
    await db
      .updateTable("device_host_decisions")
      .set({ closed_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("kind", "=", "start")
      .where("closed_at", "is", null)
      .execute();
  const receipt =
    !started && blockedMessage ? await localReceipt(db, d, blockedMessage) : undefined;
  const blocked =
    !started && blockedMessage && (!receipt || receipt === "approved" || receipt === "retry");
  const [event] = await eventLog.appendIn(d.conversationId, [
    {
      type: "external_turn",
      payload: {
        state: "failed",
        ...(blocked && { stopUnconfirmed: true }),
        code: started ? "target_unavailable" : "start_failed",
      },
    },
  ]);
  return event?.seq ?? null;
}

export async function dropAndNotifyDelivery(
  eventLog: Pick<EventLog, "notify" | "publishChanged">,
  dropIn: (d: ExternalCallJobData, seq: number, blockedMessage?: string) => Promise<number | null>,
  d: ExternalCallJobData,
  seq: number,
  blockedMessage?: string,
): Promise<void> {
  const toSeq = await dropIn(d, seq, blockedMessage);
  if (toSeq === null) return;
  await notifyDroppedDelivery(eventLog, d.conversationId, toSeq);
}

export async function notifyDroppedDelivery(
  eventLog: Pick<EventLog, "notify" | "publishChanged">,
  conversationId: string,
  toSeq: number,
) {
  // Clients read the conversation state separately from the failed turn event.
  await eventLog.notify(conversationId, toSeq);
  await eventLog.publishChanged(conversationId, "external_state");
}
