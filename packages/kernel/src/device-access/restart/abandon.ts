import { sql } from "kysely";
import { z } from "zod";
import { staleDecision } from "../../devices/owner-consent.js";
import { audit } from "../../identity/audit.js";
import type { Principal } from "../../identity/principal.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { restartClock } from "./probe.js";
import { invalidateRestartReview, lockRestartSession, restartActor } from "./review.js";
import { readRestartSnapshot } from "./snapshot.js";

type AbandonHost = RestartProjectionHost & {
  transactions: TransactionHost;
  outbox: Pick<OutboxService, "add">;
  maxBytes: number;
};

export const RESTART_CANCEL_JOB = "device-restart-cancel";

// Explicit, irreversible abandonment only. Dismissing a review must never
// invoke this action. Neither the owner nor the notification supplies evidence.
export async function abandonRestart(
  host: AbandonHost,
  principal: Principal,
  deviceId: string,
  snapshotId: string,
) {
  const who = restartActor(principal, deviceId);
  if (!z.uuidv4().safeParse(snapshotId).success || snapshotId !== snapshotId.toLowerCase())
    return false;
  const { orgId, accountId } = who.owner;
  return host.transactions.run(async () => {
    const db = host.db.db;
    const snapshot = await readRestartSnapshot(host, who.owner, snapshotId, host.maxBytes);
    if (
      !snapshot ||
      snapshot.decisionId !== null ||
      !(
        snapshot.phase === "preparing" ||
        snapshot.phase === "prepared" ||
        snapshot.phase === "observed"
      )
    )
      return false;
    const review = await db
      .selectFrom("device_restart_reviews")
      .select("review_id")
      .where("org_id", "=", orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("invalidated_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    const expires = await lockRestartSession(host, who);
    const started = await restartClock(db);
    if (review) await invalidateRestartReview(host, orgId, snapshotId, review.review_id);
    await db
      .updateTable("device_restart_challenges")
      .set({
        closed_at: sql<Date>`greatest(issued_at, date_trunc('milliseconds',clock_timestamp()))`,
      })
      .where("org_id", "=", orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "in", ["prepare", "observe", "confirm"])
      .where("closed_at", "is", null)
      .execute();
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: "abandoned" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId)
      .where("snapshot_id", "=", snapshotId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "=", snapshot.phase)
      .where("decision_id", "is", null)
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
    await audit(db, {
      orgId,
      actorAccountId: accountId,
      action: "device.local_agent.restart_abandoned",
      target: deviceId,
      detail: { snapshotId, service: LOCAL_SERVICE, treeCount: snapshot.work.treeIds.length },
    });
    await host.outbox.add({
      name: RESTART_CANCEL_JOB,
      queue: MAINTENANCE_QUEUE_NAME,
      jobId: `device-restart-cancel-${snapshotId}`,
      orgId,
      data: { orgId, snapshotId },
    });
    const final = await restartClock(db);
    if (final < started || final >= Math.min(expires, snapshot.scope.expiresAt))
      throw staleDecision();
    return true;
  });
}
