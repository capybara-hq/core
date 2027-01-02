import { sql } from "kysely";
import { answerWindow } from "../../../device-access/host-decisions.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { externalCallJob, LOCAL_SEND_QUEUE } from "../external-calls.js";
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
  if (reason === "ready") {
    const answers = await db
      .selectFrom("device_host_decisions")
      .select([
        "id",
        "conversation_id",
        "request_id",
        sql<string>`decision->>'optionId'`.as("option"),
        sql<string>`pg_current_xact_id()::text`.as("generation"),
      ])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("kind", "=", "request")
      .where(answerWindow)
      .where(sql<boolean>`EXISTS (
        SELECT 1 FROM capybara.conversations c
        WHERE c.org_id=device_host_decisions.org_id AND c.id=device_host_decisions.conversation_id
          AND c.device_id=device_host_decisions.device_id AND c.account_id=device_host_decisions.account_id
          AND c.external->>'extension'='local-agents' AND c.deleted_at IS NULL AND c.archived_at IS NULL
      )`)
      .where("closed_at", "is", null)
      .where("dispatched_at", "is", null)
      .where(sql<string>`decision->>'decision'`, "in", ["deny", "cancel"])
      .execute();
    for (const row of answers) {
      if (row.conversation_id && row.request_id && row.option)
        await outbox.add(
          externalCallJob(
            {
              orgId,
              conversationId: row.conversation_id,
              call: "answer",
              decisionId: row.id,
              requestId: row.request_id,
              optionId: row.option,
              answerWake: true,
            },
            `wake-${row.generation}`,
          ),
        );
    }
  }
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
