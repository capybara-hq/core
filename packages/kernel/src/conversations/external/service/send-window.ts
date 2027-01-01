import { type Selectable, sql } from "kysely";
import type { LocalSendWindowsTable } from "../../../db/kernel-schema.js";
import { currentTreeAuthority } from "../../../device-access/host-decisions.js";
import { lockHostAuthority } from "../../../device-access/host-gate.js";
import { afterCommit } from "../../../infra/database/after-commit.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { PermissionAuthorityLock } from "../../../sandbox/permission-authority-lock.js";
import type { EventLog } from "../../event-log.js";
import { currentCeiling, enrolled } from "../external-actions.js";
import { type ExternalCallJobData, externalCallJob } from "../external-calls.js";
import { markDeliveredTx } from "./delivery.js";
import { recordSendResult, type SendResult } from "./send-result.js";
import { notFound } from "./shared.js";

type Window = Selectable<LocalSendWindowsTable>;
type Scope = { orgId: string; conversationId: string };
type Services = {
  db: KernelDb;
  outbox: Pick<OutboxService, "add">;
  eventLog: Pick<EventLog, "appendIn" | "notify" | "publishChanged">;
};

type Probe = { deviceId: string | null; online: boolean; serves: boolean; busy: boolean };

export async function sendDestination(db: KernelDb, d: ExternalCallJobData) {
  if (d.call !== "send" || !d.seq) return;
  return db
    .selectFrom("local_send_windows as w")
    .innerJoin("conversations as c", "c.id", "w.conversation_id")
    .select(["c.device_id", "w.state"])
    .where("w.org_id", "=", d.orgId)
    .where("c.org_id", "=", d.orgId)
    .where("w.conversation_id", "=", d.conversationId)
    .where("w.delivery_seq", "=", String(d.seq))
    .executeTakeFirst();
}

// The grant and the message's original authority must both still exist.
// Actual dispatch always goes through the target and LocalAdmissions again.
async function authorized(db: KernelDb, w: Window) {
  const { rows } = await sql<{ epoch: string; consent: unknown; consent_revision: number }>`
    SELECT p.epoch,m.consent,m.consent_revision
    FROM capybara.conversations c
    JOIN capybara.memberships member ON member.org_id=c.org_id AND member.account_id=c.account_id
    JOIN capybara.accounts owner_account ON owner_account.id=c.account_id AND owner_account.status='active'
    JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
      AND e.seq=${w.message_seq} AND e.type='external_user_message' AND e.payload->>'messageId'=${w.message_id}
    JOIN capybara.device_service_placements p ON p.org_id=c.org_id AND p.device_id=c.device_id
      AND p.account_id=c.account_id AND p.extension='local-agents' AND p.service='agents'
      AND p.machine_id::text=${w.machine_id} AND p.epoch=${w.epoch}
    ${enrolled}
    WHERE c.org_id=${w.org_id} AND c.id=${w.conversation_id}
      AND c.external->>'extension'='local-agents' AND c.external_state<>'ended'
      AND NOT EXISTS (SELECT 1 FROM capybara.device_owner_consents prior
        WHERE prior.org_id=c.org_id AND prior.device_id=c.device_id AND prior.account_id=c.account_id
          AND prior.machine_id=m.id AND prior.epoch=p.epoch AND prior.revoked_at>=e.created_at
          AND (prior.kind='hostServices' OR prior.service='local-agents.agents'))
      AND (c.project_path IS NULL OR EXISTS (SELECT 1 FROM capybara.device_projects project
        WHERE project.device_id=c.device_id AND project.name=c.project_name
          AND project.path=c.project_path AND project.confirmed_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM capybara.device_withdrawals x WHERE x.org_id=c.org_id
        AND x.state<>'complete' AND (x.scope='org' OR x.provider=dev.provider))
      AND (EXISTS (SELECT 1 FROM capybara.device_person_modes mode
        WHERE mode.org_id=c.org_id AND mode.account_id=c.account_id AND mode.device_id=c.device_id
          AND mode.conversation_id=c.id AND mode.id::text=e.payload#>>'{localAuthority,modeId}'
          AND mode.revoked_at IS NULL AND mode.agent=c.external->>'targetKey'
          AND mode.root=coalesce(c.project_path,'~/.capybara/workspace/' || c.device_id))
        OR EXISTS (SELECT 1 FROM capybara.device_work_bindings b
          WHERE b.org_id=c.org_id AND b.device_id=c.device_id AND b.account_id=c.account_id
            AND b.conversation_id=c.id AND b.status='running' AND b.service='local-agents.agents'
            AND b.id::text=e.payload#>>'{localAuthority,bindingId}'
            AND b.revision::text=e.payload#>>'{localAuthority,revision}' AND ${currentTreeAuthority}))
  `.execute(db.db);
  return rows.some(currentCeiling);
}

function scope(w: Window) {
  return { orgId: w.org_id, conversationId: w.conversation_id };
}
function job(w: Window): ExternalCallJobData {
  return { ...scope(w), seq: Number(w.delivery_seq), call: "send" };
}
function update(db: KernelDb, w: Window) {
  return db
    .updateTable("local_send_windows")
    .where("org_id", "=", w.org_id)
    .where("conversation_id", "=", w.conversation_id)
    .where("delivery_seq", "=", w.delivery_seq);
}

// Conversation locked first. A non-head result stays closed until its predecessor
// advances. The durable stop fence survives removal of the window at the cursor.
async function close(deps: Services, w: Window, outcome: SendResult) {
  const { db, eventLog, outbox } = deps;
  const { conversationId } = scope(w);
  await update(db, w).set({ state: "closed" }).execute();
  await sql`
    INSERT INTO capybara.local_stop_intents(org_id,conversation_id,message_seq,undispatched)
    VALUES (${w.org_id},${conversationId},${w.message_seq},true)
    ON CONFLICT(org_id,conversation_id,message_seq) DO UPDATE SET undispatched=true
  `.execute(db.db);
  const seq = await recordSendResult(eventLog, conversationId, w.message_id, outcome);
  await markDeliveredTx(db, outbox, job(w), Number(w.delivery_seq));
  afterCommit(async () => {
    if (seq !== null) await eventLog.notify(conversationId, seq);
    await eventLog.publishChanged(conversationId, "external_state");
  });
}

async function hold(deps: Services, w: Window, head: boolean, offline: boolean) {
  const { db, eventLog, outbox } = deps;
  if (offline && w.state !== "waiting") {
    await update(db, w).set({ state: "waiting" }).execute();
    afterCommit(() => eventLog.publishChanged(w.conversation_id, "external_state"));
    await outbox.add({
      ...externalCallJob(job(w), "expiry"),
      runAt: new Date(w.expires_at.getTime() + 1),
    });
  }
  if (!head) return;
  // One wake chain per queue head. Duplicate, tail and stall jobs share it.
  const next = await update(db, w)
    .where(
      sql<boolean>`wake_at IS NULL OR wake_at <= clock_timestamp() + interval '100 milliseconds'`,
    )
    .where(sql<boolean>`expires_at > clock_timestamp() + interval '1 second'`)
    .set({
      wake_at: sql<Date>`clock_timestamp()+CASE
      WHEN expires_at>clock_timestamp()+interval '16 seconds' THEN interval '15 seconds'
      ELSE interval '1 second' END`,
    })
    .returning("wake_at")
    .executeTakeFirst();
  if (next?.wake_at)
    await outbox.add({
      ...externalCallJob(job(w), `offline-${next.wake_at.getTime()}`),
      runAt: next.wake_at,
    });
}

async function claimed(db: KernelDb, d: Scope, messageId: string) {
  return db
    .selectFrom("device_host_decisions")
    .select("id")
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("kind", "=", "message")
    .where("turn_id", "=", messageId)
    .executeTakeFirst();
}

export async function checkSendTx(
  deps: Services & { authority: PermissionAuthorityLock },
  d: Scope,
  input:
    | (Probe & { seq: number })
    | { deviceId: string | null; accountId: string; messageId: string },
): Promise<SendResult | "started" | "held" | "proceed"> {
  const { db } = deps;
  const { orgId, conversationId } = d;
  const { deviceId } = input;
  if (deviceId) await lockHostAuthority(db.db, deps.authority, { orgId, deviceId });
  const c = await db
    .selectFrom("conversations")
    .select(["account_id", "device_id", "external_delivered_seq", "archived_at"])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!c || ("accountId" in input && c.account_id !== input.accountId)) throw notFound();
  const query = db
    .selectFrom("local_send_windows")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .forUpdate();
  const w = await ("seq" in input
    ? query.where("delivery_seq", "=", String(input.seq))
    : query.where("message_id", "=", input.messageId)
  ).executeTakeFirst();
  if ("messageId" in input) {
    if (await claimed(db, d, input.messageId)) return "started";
    if (!w || w.state === "closed") return previousResult(db, d, input.messageId);
    if (w.state !== "waiting") throw notFound();
  }
  if (!w) return "held";
  if (w.state === "closed") {
    await markDeliveredTx(db, deps.outbox, job(w), Number(w.delivery_seq));
    return "held";
  }
  if (w.state === "claimed" || (await claimed(db, d, w.message_id))) return "proceed";
  const invalid = await invalidReason(db, w, c, input);
  if (invalid || "messageId" in input) {
    const outcome = invalid ?? "cancelled";
    await close(deps, w, outcome);
    return outcome;
  }
  const head = Number(c.external_delivered_seq) + 1 === input.seq;
  if (input.online && !input.busy && head) return "proceed";
  await hold(deps, w, head, !input.online);
  return "held";
}

async function previousResult(db: KernelDb, d: Scope, id: string): Promise<SendResult> {
  const result = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("idem_key", "=", `local-send:${id}`)
    .executeTakeFirst();
  if (!result) throw notFound();
  return (result.payload as { outcome: SendResult }).outcome;
}

async function invalidReason(
  db: KernelDb,
  w: Window,
  c: { device_id: string | null; archived_at: Date | null },
  input: { deviceId: string | null; serves?: boolean },
): Promise<SendResult | undefined> {
  if (c.archived_at) return "archived";
  const device = await db
    .selectFrom("devices")
    .select("logged_out_at")
    .where("org_id", "=", w.org_id)
    .where("id", "=", c.device_id ?? "")
    .executeTakeFirst();
  if (device?.logged_out_at) return "signed_out";
  if (
    !device ||
    input.deviceId !== c.device_id ||
    input.serves === false ||
    !(await authorized(db, w))
  )
    return "unavailable";
  const live = await db
    .selectFrom("local_send_windows")
    .select("message_id")
    .where("org_id", "=", w.org_id)
    .where("conversation_id", "=", w.conversation_id)
    .where("message_id", "=", w.message_id)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .executeTakeFirst();
  if (!live) return "expired";
}

export async function archiveSendWindows(deps: Services, d: Scope) {
  const rows = await deps.db
    .selectFrom("local_send_windows")
    .selectAll()
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", d.conversationId)
    .where("state", "in", ["queued", "waiting"])
    .orderBy("delivery_seq")
    .forUpdate()
    .execute();
  for (const row of rows)
    if (!(await claimed(deps.db, d, row.message_id))) await close(deps, row, "archived");
}
