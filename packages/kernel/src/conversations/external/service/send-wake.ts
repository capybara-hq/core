import { sql } from "kysely";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { LOCAL_SEND_QUEUE } from "../external-calls.js";
import { wakeDeviceStops } from "./stop-wake.js";

export interface SendWake {
  orgId: string;
  conversationId: string;
  deviceId: string;
  seq: number;
  initial?: boolean;
  due?: string;
  stopSeq?: string;
  reason: "hello" | "ready" | "check" | "expiry";
}

export function oweWake(
  outbox: Pick<OutboxService, "add">,
  data: SendWake,
  generation: string,
  delay = 0,
) {
  return outbox.add({
    orgId: data.orgId,
    queue: LOCAL_SEND_QUEUE,
    name: "local-send-wake",
    jobId: `wake-${data.conversationId}-${data.seq}-${data.reason}-${generation}`,
    data,
    ...(delay > 0 && { runAt: new Date(Date.now() + delay) }),
  });
}

// One head per conversation. Different transactions (and hello vs ready) must
// not coalesce with an already running check of an earlier connection.
export async function wakeDeviceSends(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  deviceId: string,
  reason: "hello" | "ready",
) {
  await wakeDeviceStops(db, outbox, orgId, deviceId, reason);
  const { rows } = await sql<{ conversation_id: string; seq: string; generation: string }>`
 SELECT conversation_id,min(delivery_seq) AS seq,pg_current_xact_id()::text AS generation
 FROM capybara.local_send_windows WHERE org_id=${orgId} AND device_id=${deviceId}
 GROUP BY conversation_id`.execute(db.db);
  for (const row of rows)
    await oweWake(
      outbox,
      { orgId, deviceId, conversationId: row.conversation_id, seq: Number(row.seq), reason },
      row.generation,
    );
}
