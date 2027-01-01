import { sql } from "kysely";
import { enrollmentKey } from "../../../device-access/local-send-claim.js";
import { readEnrollment } from "../../../devices/owner-consent.js";
import type { DialInRelay } from "../../../dial-in/relay.js";
import { afterCommit } from "../../../infra/database/after-commit.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../../infra/database/transaction-host.js";
import type { LockService } from "../../../infra/lock/lock.service.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import { linkSignals } from "../../../linked-signal.js";
import type { EventLog } from "../../event-log.js";
import { type ExternalCallJobData, externalCallJob } from "../external-calls.js";
import { stoppedTurnFinishedAt } from "./delivery-local.js";
import { DELIVERY_LOCK_TTL_MS } from "./shared.js";

type Scope = { orgId: string; conversationId: string };
type Services = {
  db: KernelDb;
  outbox: Pick<OutboxService, "add">;
  eventLog?: Pick<EventLog, "publishChanged">;
};
type Runtime = Services & {
  txHost: TransactionHost;
  locks: Pick<LockService, "acquire">;
  relay: Pick<DialInRelay, "online">;
};

export async function deviceOffline(relay: Runtime["relay"], deviceId: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const check = relay.online(deviceId);
    check.catch(() => {});
    return (
      (await Promise.race([
        check,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 250);
        }),
      ])) === false
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Closing an accepted claim when fencing a tree was not completion proof.
// Revisit it in the exact receipt transaction, under the device lock. The
// receipt path publishes its own state hint. Only pending clicks need a lock.
export async function clearConfirmedTreeStops(
  deps: Pick<Services, "db" | "outbox">,
  orgId: string,
  deviceId: string,
  treeIds: readonly string[],
) {
  const { rows } = await sql<{ id: string }>`
    SELECT c.id FROM capybara.conversations c
    WHERE c.org_id=${orgId} AND c.device_id=${deviceId}
      AND EXISTS(SELECT 1 FROM capybara.local_stop_intents s
        WHERE s.org_id=c.org_id AND s.conversation_id=c.id AND s.pending_enrollment IS NOT NULL)
      AND EXISTS(SELECT 1 FROM capybara.device_work_bindings b
        WHERE b.org_id=c.org_id AND b.device_id=c.device_id AND b.conversation_id=c.id
          AND b.tree_id=ANY(${treeIds}::text[]) AND b.stopped_at IS NOT NULL)
    ORDER BY c.id FOR UPDATE OF c`.execute(deps.db.db);
  for (const { id } of rows) await clearStops(deps, { orgId, conversationId: id });
}

// The caller holds the conversation. A settlement is permission to deliver
// the next input, never a synthetic end or an indication of process death.
export async function clearStops(deps: Services, d: Scope, seq?: number) {
  const { db, eventLog, outbox } = deps;
  const { orgId, conversationId } = d;
  const match =
    seq === undefined
      ? stoppedTurnFinishedAt(orgId, conversationId, sql`s.click_seq`)
      : sql`s.click_seq=${seq}`;
  const { rows } = await sql`
    UPDATE capybara.local_stop_intents s SET pending_enrollment=NULL
    WHERE org_id=${orgId} AND conversation_id=${conversationId} AND pending_enrollment IS NOT NULL
      AND ${match} RETURNING click_seq`.execute(db.db);
  if (!rows.length) return;
  if (eventLog) afterCommit(() => eventLog.publishChanged(conversationId, "external_state"));
  const {
    rows: [next],
  } = await sql<{ seq: string }>`
    SELECT c.external_delivered_seq+1 AS seq FROM capybara.conversations c
    JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
      AND e.type='external_user_message' AND (e.payload->>'deliverySeq')::bigint=c.external_delivered_seq+1
    WHERE c.org_id=${orgId} AND c.id=${conversationId} AND c.archived_at IS NULL AND c.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=c.org_id
        AND s.conversation_id=c.id AND s.pending_enrollment IS NOT NULL AND s.click_seq<e.seq)
    LIMIT 1`.execute(db.db);
  if (next)
    await outbox.add(
      externalCallJob({ orgId, conversationId, seq: Number(next.seq), call: "send" }, "after-stop"),
    );
}

async function inspect(deps: Runtime, d: ExternalCallJobData, ack: boolean) {
  const { db } = deps;
  const { orgId, conversationId, seq } = d;
  const c = await db
    .selectFrom("conversations")
    .select([
      "account_id",
      "device_id",
      "deleted_at",
      "archived_at",
      "external_state",
      "external_delivered_seq",
      "external",
    ])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (c?.external?.extension !== "local-agents") return d.stopDeviceId ? null : "ordinary";
  if (seq === undefined) return null;
  const {
    rows: [intent],
  } = await sql<{
    pending_enrollment: string | null;
    finished: boolean;
    later: boolean;
    withdrawn: boolean;
  }>`
   SELECT s.pending_enrollment,${stoppedTurnFinishedAt(orgId, conversationId, seq)} AS finished,
    EXISTS(SELECT 1 FROM capybara.conversation_events e JOIN capybara.device_host_decisions m
      ON m.org_id=e.org_id AND m.conversation_id=e.conversation_id AND m.kind='message'
        AND m.turn_id=e.payload->>'messageId'
      WHERE e.org_id=s.org_id AND e.conversation_id=s.conversation_id
        AND e.type='external_user_message' AND e.seq>s.click_seq
        AND (s.pending_enrollment IS NOT NULL OR NOT EXISTS(
          SELECT 1 FROM capybara.local_stop_intents dropped
          WHERE dropped.org_id=e.org_id AND dropped.conversation_id=e.conversation_id
            AND dropped.message_seq=e.seq AND dropped.undispatched))) AS later,
    EXISTS(SELECT 1 FROM capybara.device_owner_consents g
      JOIN capybara.conversation_events input ON input.org_id=g.org_id AND input.conversation_id=s.conversation_id
        AND input.seq=s.message_seq
      WHERE g.org_id=s.org_id AND g.device_id=${c.device_id} AND g.account_id=${c.account_id}
        AND (g.kind='hostServices' OR (g.kind='service' AND g.service='local-agents.agents'))
        AND g.revoked_reason IN ('owner','ceiling') AND g.revoked_at>=input.created_at) AS withdrawn
   FROM capybara.local_stop_intents s WHERE s.org_id=${orgId} AND s.conversation_id=${conversationId}
     AND s.click_seq=${seq}`.execute(db.db);
  if (!intent?.pending_enrollment) {
    if (
      !d.stopDeviceId &&
      intent &&
      !intent.finished &&
      !intent.later &&
      !c.deleted_at &&
      (c.external_state === "idle" || Number(c.external_delivered_seq) === 0 || c.archived_at)
    )
      return "ordinary";
    return null;
  }
  const deviceId = c.device_id;
  if (
    !ack &&
    deviceId &&
    (!d.stopDeviceId || d.stopDeviceId === deviceId) &&
    !c.deleted_at &&
    !c.archived_at &&
    !intent.finished &&
    !intent.later &&
    !intent.withdrawn
  ) {
    const current = await readEnrollment(db.db, { orgId, deviceId, accountId: c.account_id });
    if (
      current?.ceiling.hostServices &&
      enrollmentKey(current.machineId, current.ceiling.epoch) === intent.pending_enrollment
    )
      return deviceId;
  }
  await clearStops(deps, d, seq);
  return null;
}

export type StopGuard = {
  stopFinished: () => Promise<boolean>;
  stopAcknowledged: () => Promise<void>;
};

// Stop competes only with other stops. It must not queue behind a blocked
// start or send. The click row fences admission while we wait for the reply.
export async function deliverStop(
  deps: Runtime,
  d: ExternalCallJobData,
  signal: AbortSignal,
  dispatch: (signal: AbortSignal, guard?: StopGuard) => Promise<unknown>,
) {
  const lock = await deps.locks.acquire(`external-stop-${d.conversationId}`, {
    ttlMs: DELIVERY_LOCK_TTL_MS,
    waitMs: 0,
    signal,
  });
  if (!lock) return "busy";
  const linked = linkSignals([signal, lock.lost]);
  const review = (ack = false) => deps.txHost.run(() => inspect(deps, d, ack));
  try {
    const deviceId = await review();
    if (!deviceId) return;
    if (deviceId === "ordinary") {
      await dispatch(linked.signal);
      return;
    }
    if (await deviceOffline(deps.relay, deviceId)) return "pending";
    linked.signal.throwIfAborted();
    const guard = {
      stopFinished: async () => linked.signal.aborted || (await review()) !== deviceId,
      stopAcknowledged: async () => {
        linked.signal.throwIfAborted();
        await review(true);
      },
    };
    await dispatch(linked.signal, guard);
    return (await review()) ? "pending" : undefined;
  } finally {
    linked.dispose();
    await lock.release();
  }
}
