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
import type { KernelLogger } from "../../../log.js";
import type { EventLog } from "../../event-log.js";
import { type ExternalCallJobData, externalCallJob } from "../external-calls.js";
import { stoppedTurnFinishedAt } from "./delivery-local.js";
import { refused } from "./send-result.js";
import { DELIVERY_LOCK_TTL_MS, startDropped } from "./shared.js";

type Scope = { orgId: string; conversationId: string };
type Services = {
  db: KernelDb;
  outbox: Pick<OutboxService, "add">;
  eventLog?: Pick<EventLog, "publishChanged">;
};
type Runtime = Services & {
  log: Pick<KernelLogger, "warn">;
  txHost: TransactionHost;
  locks: Pick<LockService, "acquire">;
  relay: Pick<DialInRelay, "online">;
};

export async function deviceOffline(relay: Runtime["relay"], deviceId: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const check = relay.online(deviceId);
    check.catch(() => {});
    const online = await Promise.race([
      check,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 250);
      }),
    ]);
    return online === undefined ? undefined : !online;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// Service acknowledgements and restart wakes enter without a conversation
// lock. Only the former can settle by click position alone.
export async function settleClick(deps: Services, d: Scope, acknowledgedSeq?: number) {
  await deps.db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", d.orgId)
    .where("id", "=", d.conversationId)
    .forUpdate()
    .executeTakeFirst();
  return clearStops(deps, d, acknowledgedSeq);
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
  if (!rows.length) return false;
  if (eventLog) afterCommit(() => eventLog.publishChanged(conversationId, "external_state"));
  const {
    rows: [next],
  } = await sql<{ seq: string; tx: string }>`
    SELECT c.external_delivered_seq+1 AS seq,pg_current_xact_id()::text AS tx FROM capybara.conversations c
    JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
      AND e.type='external_user_message' AND (e.payload->>'deliverySeq')::bigint=c.external_delivered_seq+1
    WHERE c.org_id=${orgId} AND c.id=${conversationId} AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.external_delivered_seq>0
      AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=c.org_id
        AND s.conversation_id=c.id AND s.pending_enrollment IS NOT NULL AND s.click_seq<e.seq)
    LIMIT 1`.execute(db.db);
  if (next)
    await outbox.add(
      // A second stop can settle while the first wake is still active in BullMQ.
      externalCallJob(
        { orgId, conversationId, seq: Number(next.seq), call: "send" },
        `after-stop-${next.tx}`,
      ),
    );
  return true;
}

async function inspect(deps: Runtime, d: ExternalCallJobData, lock: boolean) {
  const { db } = deps;
  const { orgId, conversationId, seq } = d;
  const c = await db
    .selectFrom("conversations")
    .select([
      "account_id",
      "device_id",
      "deleted_at",
      "archived_at",
      "external",
      "external_delivered_seq",
    ])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .$if(lock, (q) => q.forUpdate())
    .executeTakeFirst();
  if (c?.external?.extension !== "local-agents") return d.stopDeviceId ? null : "ordinary";
  if (seq === undefined || startDropped(c)) return null;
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
        AND e.type='external_user_message' AND e.seq>s.click_seq AND (${refused}) IS NOT TRUE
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
    if (!d.stopDeviceId && intent && !intent.finished && !intent.later && !c.deleted_at)
      return "ordinary";
    return null;
  }
  const deviceId = c.device_id;
  if (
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
  const review = () =>
    deps.txHost.run(async () => {
      const destination = await inspect(deps, d, true);
      if (!destination && d.seq !== undefined) await clearStops(deps, d, d.seq);
      return destination;
    });
  try {
    const deviceId = await review();
    if (!deviceId) return;
    if (deviceId !== "ordinary" && (await deviceOffline(deps.relay, deviceId))) return;
    linked.signal.throwIfAborted();
    let invalidated = false;
    let acknowledged = false;
    try {
      await dispatch(linked.signal, {
        // The gate holds the placement. Never acquire a conversation lock
        // here. The pending click fences later claims until settlement.
        stopFinished: async () => {
          if (linked.signal.aborted) return true;
          invalidated = (await inspect(deps, d, false)) !== deviceId;
          return invalidated;
        },
        stopAcknowledged: async () => {
          linked.signal.throwIfAborted();
          if (deviceId === "ordinary") return;
          await deps.txHost.run(() => settleClick(deps, d, d.seq));
          acknowledged = true;
        },
      });
      if (d.stopRecovery === "last" && !acknowledged && !invalidated)
        deps.log.warn("local stop recovery exhausted without a device reply", {
          conversationId: d.conversationId,
          seq: d.seq,
        });
    } finally {
      // A rejected gate rolls back its own transaction. Revalidate under the
      // conversation lock before retiring an obsolete click.
      if (invalidated) await review();
    }
  } finally {
    linked.dispose();
    await lock.release();
  }
}
