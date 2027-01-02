import { type RawBuilder, sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { sha256Hex } from "../identity/hash.js";
import { LOCAL_SERVICE } from "./host-decisions.js";

// Bind a follow-up to the enrollment already read at ingress without publishing
// machine identifiers or epochs in its event. A new grant cannot undo withdrawal.
export const enrollmentKey = (machineId: string, epoch: string) =>
  sha256Hex(`${machineId}/${epoch}`);

// Only a withdrawal by the owner (including a local ceiling reduction), never
// approval of replacement files or the transient state of a placement.
export const withdrawnSince = (
  org: RawBuilder<unknown>,
  device: RawBuilder<unknown>,
  since: RawBuilder<unknown>,
) => sql<boolean>`EXISTS (
 SELECT 1 FROM capybara.device_owner_consents grant_row
 WHERE grant_row.org_id=${org} AND grant_row.device_id=${device}
   AND (grant_row.kind='hostServices' OR
    (grant_row.kind='service' AND grant_row.service=${LOCAL_SERVICE}))
   AND grant_row.revoked_reason IN ('owner','ceiling')
   AND grant_row.revoked_at>=${since})`;

export const withdrawn = withdrawnSince(
  sql`w.org_id`,
  sql`w.device_id`,
  sql`(SELECT e.created_at FROM capybara.conversation_events e
      WHERE e.org_id=w.org_id AND e.conversation_id=w.conversation_id AND e.seq=w.message_seq)`,
);

// LocalAdmissions already holds the device, authority and conversation locks
// and validates this exact message's mode/binding and the current placement.
export async function claimHeldSend(
  db: KernelSchemaDb,
  key: { orgId: string; conversationId: string; deviceId: string },
  placement: { machine_id: string; epoch: string },
  messageId: string,
  reject: () => Error,
) {
  const { orgId, conversationId, deviceId } = key;
  const result = await sql`
  UPDATE capybara.local_send_windows w SET state='claimed'
  WHERE w.org_id=${orgId} AND w.conversation_id=${conversationId}
    AND w.device_id=${deviceId} AND w.message_id=${messageId}
    AND w.enrollment=${enrollmentKey(placement.machine_id, placement.epoch)}
    AND (NOT w.deadline_active OR w.expires_at>clock_timestamp()) AND NOT ${withdrawn}
    AND EXISTS (SELECT 1 FROM capybara.conversations c WHERE c.org_id=${orgId}
      AND c.id=${conversationId} AND c.external_delivered_seq+1=w.delivery_seq)
  RETURNING w.message_id`.execute(db);
  if (!result.rows.length) throw reject();
}
