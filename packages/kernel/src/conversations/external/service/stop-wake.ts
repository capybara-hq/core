import { sql } from "kysely";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { LOCAL_SEND_QUEUE } from "../external-calls.js";

type Outbox = Pick<OutboxService, "add">;
export type StopWake = {
  orgId: string;
  conversationId: string;
  deviceId: string;
  seq: number;
  reason: "hello" | "ready" | "retry";
  attempt: number;
};

// A pending click, a repeated click and a blocked send share the same timer.
// A socket wake is independent of any running or delayed delivery.
export function oweStopCheck(
  outbox: Outbox,
  d: Pick<StopWake, "orgId" | "conversationId" | "deviceId" | "seq">,
) {
  const { orgId, conversationId, deviceId, seq } = d;
  return outbox.add<StopWake>({
    queue: LOCAL_SEND_QUEUE,
    name: "local-stop-wake",
    orgId,
    jobId: `stop-check-${conversationId}-${seq}`,
    data: { orgId, conversationId, deviceId, seq, reason: "retry", attempt: 1 },
    runAt: new Date(Date.now() + 60000),
  });
}

export async function wakeDeviceStops(
  db: KernelDb,
  outbox: Outbox,
  orgId: string,
  deviceId: string,
  reason: "hello" | "ready",
) {
  const { rows } = await sql<{ conversation_id: string; click_seq: string; tx: string }>`
    SELECT s.conversation_id,s.click_seq,pg_current_xact_id()::text AS tx
    FROM capybara.local_stop_intents s
    JOIN capybara.conversations c ON c.org_id=s.org_id AND c.id=s.conversation_id
    WHERE s.org_id=${orgId} AND c.device_id=${deviceId} AND s.pending_enrollment IS NOT NULL
      AND s.click_seq IS NOT NULL AND c.deleted_at IS NULL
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
