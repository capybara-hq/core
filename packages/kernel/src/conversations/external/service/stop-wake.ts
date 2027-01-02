import { sql } from "kysely";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { externalCallJob, LOCAL_SEND_QUEUE } from "../external-calls.js";

type Outbox = Pick<OutboxService, "add">;
export type StopWake = {
  orgId: string;
  conversationId: string;
  deviceId: string;
  seq: number;
  reason: "hello" | "ready" | "retry" | "restart";
  attempt: number;
};

export function stopCheckId(conversationId: string, seq: number | string, last = false) {
  return `stop-check-${conversationId}-${seq}${last ? "-last" : ""}`;
}

// A pending click, a repeated click and a blocked send share the same timer.
// A socket wake is independent of any running or delayed delivery.
export function oweStopCheck(
  outbox: Outbox,
  d: Pick<StopWake, "orgId" | "conversationId" | "deviceId" | "seq">,
  attempt: 1 | 10 = 1,
) {
  const { orgId, conversationId, deviceId, seq } = d;
  return outbox.add<StopWake>({
    queue: LOCAL_SEND_QUEUE,
    name: "local-stop-wake",
    orgId,
    jobId: stopCheckId(conversationId, seq, attempt === 10),
    data: { orgId, conversationId, deviceId, seq, reason: "retry", attempt },
    runAt: new Date(Date.now() + 60000),
  });
}

export async function wakeDeviceStops(
  db: KernelDb,
  outbox: Outbox,
  orgId: string,
  deviceId: string,
  trigger: "hello" | "ready" | readonly string[],
) {
  const reason = typeof trigger === "string" ? trigger : "restart";
  const trees =
    typeof trigger === "string"
      ? sql``
      : sql`AND EXISTS (
    SELECT 1 FROM capybara.device_work_bindings b WHERE b.org_id=c.org_id AND b.device_id=c.device_id
      AND b.conversation_id=c.id AND b.tree_id=ANY(${trigger}::text[]))`;
  const { rows } = await sql<{ conversation_id: string; click_seq: string; tx: string }>`
    SELECT s.conversation_id,s.click_seq,pg_current_xact_id()::text AS tx
    FROM capybara.local_stop_intents s
    JOIN capybara.conversations c ON c.org_id=s.org_id AND c.id=s.conversation_id
    WHERE s.org_id=${orgId} AND c.device_id=${deviceId} AND s.pending_enrollment IS NOT NULL
      AND s.click_seq IS NOT NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL ${trees}
  `.execute(db.db);
  for (const row of rows) {
    const conversationId = row.conversation_id,
      seq = Number(row.click_seq);
    if (reason === "ready") await oweStopCheck(outbox, { orgId, conversationId, deviceId, seq });
    await outbox.add<StopWake>({
      queue: LOCAL_SEND_QUEUE,
      name: "local-stop-wake",
      orgId,
      jobId: `stop-${reason}-${conversationId}-${seq}-${row.tx}`,
      data: { orgId, conversationId, deviceId, seq, reason, attempt: 0 },
    });
  }
}

// This queue also owns expiration. Only hand off a still-owed call here.
// The external worker rechecks the click under lock before dispatch.
export async function handOffStop(db: KernelDb, outbox: Outbox, wake: StopWake) {
  const { orgId, conversationId, deviceId, seq, attempt } = wake;
  const owed = await db
    .selectFrom("local_stop_intents")
    .select(sql<string>`pg_current_xact_id()::text`.as("tx"))
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("click_seq", "=", String(seq))
    .where("pending_enrollment", "is not", null)
    .executeTakeFirst();
  if (!owed) return false;
  await outbox.add(
    externalCallJob(
      {
        orgId,
        conversationId,
        seq,
        call: "stop",
        stopDeviceId: deviceId,
        stopRecovery: attempt === 10 ? "last" : "wake",
      },
      `wake-${owed.tx}`,
    ),
  );
  // Free the shared timer id before the last check starts. A blocked
  // message arriving during that check can then start another budget.
  if (attempt === 9) await oweStopCheck(outbox, wake, 10);
  return true;
}
