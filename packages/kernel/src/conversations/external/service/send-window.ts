import { sql } from "kysely";
import { lockHostAuthority } from "../../../device-access/host-gate.js";
import { withdrawn } from "../../../device-access/local-send-claim.js";
import { afterCommit } from "../../../infra/database/after-commit.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { PermissionAuthorityLock } from "../../../sandbox/permission-authority-lock.js";
import type { EventLog } from "../../event-log.js";
import { externalCallJob } from "../external-calls.js";
import { markDeliveredTx } from "./delivery.js";
import { hasValidLocalSendAuthority } from "./delivery-local.js";
import { recordSendResult, refused, type SendResult } from "./send-result.js";
import { oweWake, type SendWake } from "./send-wake.js";
import { type ExternalUserMessagePayload, notFound, startDropped } from "./shared.js";

type Scope = Pick<SendWake, "orgId" | "conversationId">;
type Destination = Scope & { deviceId: string };
type Services = {
  db: KernelDb;
  outbox: Pick<OutboxService, "add">;
  eventLog: Pick<EventLog, "appendIn" | "notify" | "publishChanged">;
};
type Check = Destination &
  (
    | { kind: "cancel"; accountId: string; messageId: string }
    | { kind: "delivery"; seq: number; offline: boolean | undefined }
    | {
        kind: "wake";
        seq: number;
        reason: SendWake["reason"];
        initial?: boolean;
        offline: boolean | undefined;
      }
  );
type Wait = {
  delivery_seq: string;
  message_seq: string;
  message_id: string;
  remaining: number | null;
  generation: string;
  invalid: boolean;
  signed_out: boolean;
  payload: ExternalUserMessagePayload;
  state: "waiting" | "claimed";
  blocked: boolean;
  refused: boolean;
};

// A stop creates a cancellable wait before the first connectivity probe.
export async function openWindows(
  { db, outbox }: Pick<Services, "db" | "outbox">,
  d: Destination,
  cursor: number,
  offline = true,
) {
  const { orgId, conversationId, deviceId } = d;
  const { rows } = await sql<{ delivery_seq: string; remaining: number }>`
 WITH added AS (
 INSERT INTO capybara.local_send_windows(org_id,conversation_id,device_id,delivery_seq,message_seq,message_id,enrollment,expires_at,deadline_active)
 SELECT e.org_id,e.conversation_id,${deviceId},(e.payload->>'deliverySeq')::bigint,e.seq,
        e.payload->>'messageId',e.payload->>'localEnrollment',clock_timestamp()+interval '10 minutes',${offline}
 FROM capybara.conversation_events e
 LEFT JOIN capybara.device_host_decisions m ON m.org_id=e.org_id AND m.conversation_id=e.conversation_id
    AND m.kind='message' AND m.turn_id=e.payload->>'messageId'
 WHERE e.org_id=${orgId} AND e.conversation_id=${conversationId} AND e.type='external_user_message'
    AND (e.payload->>'deliverySeq')::bigint>greatest(1,${cursor}::bigint) AND e.payload->>'localEnrollment' IS NOT NULL
    AND (m.id IS NULL OR (${refused}))
    AND NOT EXISTS(SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=e.org_id
      AND s.conversation_id=e.conversation_id AND s.message_seq=e.seq AND s.undispatched)
 ON CONFLICT DO NOTHING RETURNING delivery_seq,expires_at)
 SELECT delivery_seq,greatest(0,ceil(extract(epoch FROM expires_at-clock_timestamp())*1000))::int AS remaining FROM added ORDER BY delivery_seq
 `.execute(db.db);
  if (!offline && rows[0]) {
    await oweWake(
      outbox,
      {
        orgId,
        conversationId,
        deviceId,
        seq: Number(rows[0].delivery_seq),
        reason: "check",
        initial: true,
      },
      "initial",
    );
  } else
    for (const row of rows)
      await oweWake(
        outbox,
        { orgId, conversationId, deviceId, seq: Number(row.delivery_seq), reason: "expiry" },
        "initial",
        row.remaining,
      );
  return rows.length;
}

async function waits(db: KernelDb, { orgId, conversationId }: Scope) {
  return (
    await sql<Wait>`
 SELECT w.delivery_seq,w.message_seq,w.message_id,
   CASE WHEN m.id IS NOT NULL AND (${refused}) IS NOT TRUE THEN 'claimed' ELSE w.state END AS state,e.payload,
   CASE WHEN w.deadline_active THEN greatest(0,ceil(extract(epoch FROM w.expires_at-clock_timestamp())*1000))::int END AS remaining,
   pg_current_xact_id_if_assigned()::text AS generation,
   d.logged_out_at IS NOT NULL AS signed_out,
   d.id IS NULL OR d.deleted_at IS NOT NULL OR c.device_id IS DISTINCT FROM w.device_id
     OR w.enrollment IS DISTINCT FROM encode(sha256(convert_to(machine.id||'/'||(machine.consent->>'epoch'),'UTF8')),'hex')
     OR ${withdrawn} AS invalid,
   EXISTS(SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=w.org_id
     AND s.conversation_id=w.conversation_id AND s.pending_enrollment IS NOT NULL AND s.click_seq<w.message_seq) AS blocked,
   (${refused}) AS refused
 FROM capybara.local_send_windows w
 JOIN capybara.conversations c ON c.org_id=w.org_id AND c.id=w.conversation_id
 JOIN capybara.conversation_events e ON e.org_id=w.org_id AND e.conversation_id=w.conversation_id AND e.seq=w.message_seq
 LEFT JOIN capybara.devices d ON d.org_id=w.org_id AND d.id=w.device_id AND d.owner_account_id=c.account_id
 LEFT JOIN capybara.device_machines machine ON machine.org_id=w.org_id AND machine.device_id=w.device_id
   AND machine.account_id=c.account_id AND machine.revoked_at IS NULL
 LEFT JOIN capybara.device_host_decisions m ON m.org_id=w.org_id AND m.conversation_id=w.conversation_id
   AND m.kind='message' AND m.turn_id=w.message_id
 WHERE w.org_id=${orgId} AND w.conversation_id=${conversationId} AND w.delivery_seq>c.external_delivered_seq
 ORDER BY w.delivery_seq`.execute(db.db)
  ).rows;
}

async function invalid(db: KernelDb, d: Scope, w: Wait): Promise<SendResult | undefined> {
  if (w.remaining === 0) return "expired";
  if (w.signed_out) return "signed_out";
  if (
    w.invalid ||
    !(await hasValidLocalSendAuthority(
      db,
      { orgId: d.orgId, conversationId: d.conversationId, call: "send" },
      w.payload.localAuthority,
    ))
  )
    return "unavailable";
}

export async function visibleWaits(db: KernelDb, d: Scope) {
  const visible = [];
  for (const w of await waits(db, d))
    if (w.state === "waiting" && !(await invalid(db, d, w)))
      visible.push({ messageId: w.message_id, remainingMs: w.remaining });
  return visible;
}

async function close(
  deps: Services,
  { orgId, conversationId }: Scope,
  w: Wait,
  outcome: SendResult,
) {
  const { db, eventLog, outbox } = deps;
  await sql`INSERT INTO capybara.local_stop_intents(org_id,conversation_id,message_seq,undispatched)
 VALUES (${orgId},${conversationId},${w.message_seq},true)
 ON CONFLICT(org_id,conversation_id,message_seq) DO UPDATE SET undispatched=true`.execute(db.db);
  const seq = await recordSendResult(eventLog, conversationId, w.message_id, outcome);
  if (
    !(await markDeliveredTx(
      db,
      outbox,
      { orgId, conversationId, call: "send" },
      Number(w.delivery_seq),
    ))
  )
    await db
      .deleteFrom("local_send_windows")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("message_id", "=", w.message_id)
      .execute();
  afterCommit(async () => {
    if (seq !== null) await eventLog.notify(conversationId, seq);
    await eventLog.publishChanged(conversationId, "external_state");
  });
}

export async function archiveSendWindows(deps: Services, d: Scope) {
  await deps.db
    .updateTable("local_stop_intents")
    .set({ pending_enrollment: null })
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("pending_enrollment", "is not", null)
    .execute();
  for (const w of await waits(deps.db, d))
    if (w.state === "waiting" || w.refused) await close(deps, d, w, "archived");
  // An in-flight claim retains its receipt, never an actionable wait.
  await deps.db
    .deleteFrom("local_send_windows")
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .execute();
}

async function previousResult(
  db: KernelDb,
  { orgId, conversationId, messageId }: Extract<Check, { kind: "cancel" }>,
) {
  const result = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("idem_key", "=", `local-send:${messageId}`)
    .executeTakeFirst();
  if (result) return (result.payload as { outcome: SendResult }).outcome;
  const claim = await db
    .selectFrom("device_host_decisions")
    .select("id")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "message")
    .where("turn_id", "=", messageId)
    .executeTakeFirst();
  if (claim) return "started" as const;
  throw notFound();
}

async function scheduleCheck({ db, outbox }: Services, d: Destination, w: Wait) {
  const { orgId, conversationId, deviceId } = d;
  // Confirm the first snapshot once: a reconnect may have committed before
  // the wait became visible. Thereafter only one staggered fallback per head.
  const next = await sql<{ delay: number; generation: string }>`
 UPDATE capybara.local_send_windows SET wake_at=clock_timestamp()+
   (CASE WHEN wake_at IS NULL AND deadline_active THEN 0.5+random() ELSE 50+random()*20 END)*interval '1 second'
 WHERE org_id=${orgId} AND conversation_id=${conversationId} AND message_id=${w.message_id}
   AND (wake_at IS NULL OR wake_at<=clock_timestamp()+interval '50 milliseconds')
 RETURNING ceil(extract(epoch FROM wake_at-clock_timestamp())*1000)::int AS delay,
 pg_current_xact_id()::text AS generation`.execute(db.db);
  const row = next.rows[0];
  if (row)
    await oweWake(
      outbox,
      { orgId, conversationId, deviceId, seq: Number(w.delivery_seq), reason: "check" },
      row.generation,
      row.delay,
    );
}

// The conversation lock serializes clock changes with admission and cancellation.
// Unknown connectivity preserves both a running deadline and an untimed wait.
async function updateDeadline(deps: Services, d: Exclude<Check, { kind: "cancel" }>, w: Wait) {
  if (d.offline === undefined || d.offline === (w.remaining !== null)) return;
  const { orgId, conversationId, deviceId } = d;
  const {
    rows: [row],
  } = await sql<{ generation: string; remaining: number }>`
    UPDATE capybara.local_send_windows SET deadline_active=${d.offline},
      expires_at=clock_timestamp()+interval '10 minutes'
    WHERE org_id=${orgId} AND conversation_id=${conversationId} AND message_id=${w.message_id}
    RETURNING pg_current_xact_id()::text AS generation,
      ceil(extract(epoch FROM expires_at-clock_timestamp())*1000)::int AS remaining`.execute(
    deps.db.db,
  );
  if (!row) return;
  w.remaining = d.offline ? row.remaining : null;
  if (d.offline)
    await oweWake(
      deps.outbox,
      { orgId, conversationId, deviceId, seq: Number(w.delivery_seq), reason: "expiry" },
      row.generation,
      row.remaining,
    );
  afterCommit(() => deps.eventLog.publishChanged(conversationId, "external_state"));
}

async function review(deps: Services, d: Exclude<Check, { kind: "cancel" }>, w: Wait) {
  const { orgId, conversationId, deviceId } = d;
  if (w.state === "claimed" && !w.refused) return "proceed";
  const reason = await invalid(deps.db, d, w);
  if (reason) {
    await close(deps, d, w, reason);
    return "advanced";
  }
  const timed = w.remaining !== null;
  await updateDeadline(deps, d, w);
  if (
    timed &&
    w.remaining !== null &&
    d.kind === "wake" &&
    d.reason === "expiry" &&
    Number(w.delivery_seq) === d.seq
  ) {
    await oweWake(
      deps.outbox,
      { orgId, conversationId, deviceId, seq: d.seq, reason: "expiry" },
      w.generation,
      w.remaining + 1,
    );
  }
  if (w.state === "claimed" && (d.offline || w.blocked)) {
    await deps.db
      .updateTable("local_send_windows")
      .set({ state: "waiting" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("message_id", "=", w.message_id)
      .execute();
    afterCommit(() => deps.eventLog.publishChanged(conversationId, "external_state"));
  }
  if (d.offline === undefined && w.remaining !== null) return "held";
  return d.offline || w.blocked ? "held" : "proceed";
}

export async function checkSendTx(
  deps: Services & { authority: PermissionAuthorityLock },
  d: Check,
) {
  const { db } = deps;
  const { orgId, conversationId } = d;
  await lockHostAuthority(db.db, deps.authority, d);
  const c = await db
    .selectFrom("conversations")
    .select(["external_delivered_seq", "account_id", "archived_at", "deleted_at"])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!c || c.deleted_at || c.archived_at || startDropped(c)) {
    if (d.kind === "cancel") throw notFound();
    // A pre-upgrade replica could archive or tombstone without removing the wait.
    await db
      .deleteFrom("local_send_windows")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .execute();
    return "advanced";
  }
  const cursor = Number(c.external_delivered_seq);
  if (d.kind === "delivery" && d.seq !== cursor + 1) return "advanced";
  if (d.kind === "wake")
    await db
      .deleteFrom("local_send_windows")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("delivery_seq", "<=", c.external_delivered_seq)
      .execute();
  if (d.kind === "delivery" && d.offline && (await openWindows(deps, d, cursor)))
    afterCommit(() => deps.eventLog.publishChanged(conversationId, "external_state"));
  const rows = await waits(db, d);
  if (d.kind === "cancel") {
    if (c.account_id !== d.accountId) throw notFound();
    const w = rows.find((w) => w.message_id === d.messageId);
    if (!w || w.state === "claimed") return previousResult(db, d);
    const outcome = (await invalid(db, d, w)) ?? "cancelled";
    await close(deps, d, w, outcome);
    return outcome;
  }
  return reviewQueue(deps, d, rows, cursor + 1);
}

async function reviewQueue(
  deps: Services,
  d: Exclude<Check, { kind: "cancel" }>,
  rows: Wait[],
  head: number,
) {
  const { orgId, conversationId } = d;
  let result: "held" | "proceed" | "advanced" = d.seq === head ? "proceed" : "advanced";
  for (const w of rows) {
    const decision = await review(deps, d, w);
    if (Number(w.delivery_seq) !== head) {
      if (w === rows[0] && decision === "held") await scheduleCheck(deps, d, w);
      continue;
    }
    result = decision;
    if (decision === "held" || (d.kind === "wake" && decision === "proceed"))
      await scheduleCheck(deps, d, w);
    if (
      d.kind === "wake" &&
      decision === "proceed" &&
      d.reason !== "expiry" &&
      !d.initial &&
      !d.offline
    )
      await deps.outbox.add(
        externalCallJob({ orgId, conversationId, seq: head, call: "send" }, "resume"),
      );
  }
  return result;
}
