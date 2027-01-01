import { sql } from "kysely";
import { recentMachineCutoff } from "../../dial-in/last-seen.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { RESTART_CANCEL_JOB } from "./abandon.js";
import { RESTART_DELIVERY_JOB, type RestartDeliveryNotice } from "./proof.js";

interface RetryHost {
  db: KernelDb;
  transactions: TransactionHost;
  outbox: Pick<OutboxService, "add">;
}

// The existing worker sweep recovers lost notifications even if the socket
// never reconnects. Never poll the device, rebuild a decision or issue proof.
export async function reoweRestartDeliveries(host: RetryHost, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const window = sql<string>`floor(extract(epoch from now())/300)::text`;
  // org-filter: deployment-wide scan of committed decisions on recently connected machines. Each wakeup is rechecked in its org.
  const rows = await asPlatform("find outstanding restart delivery wakeups", () =>
    host.db.db
      .selectFrom("device_restart_attempts as a")
      .innerJoin("device_machines as m", (j) =>
        j
          .onRef("m.org_id", "=", "a.org_id")
          .onRef("m.id", "=", "a.machine_id")
          .onRef("m.device_id", "=", "a.device_id")
          .onRef("m.account_id", "=", "a.account_id")
          .on(sql<boolean>`m.boot_id=a.observed_boot_id::text`),
      )
      .innerJoin("device_restart_cursors as c", (j) =>
        j
          .onRef("c.org_id", "=", "a.org_id")
          .onRef("c.machine_id", "=", "a.machine_id")
          .onRef("c.service", "=", "a.service")
          .onRef("c.high_water", "=", "a.sequence")
          .onRef("c.authority_generation", "=", "a.authority_generation"),
      )
      .select(["a.org_id", "a.snapshot_id", "a.decision_id", window.as("bucket")])
      .where("a.phase", "in", ["delivering", "finishing"])
      .where("m.revoked_at", "is", null)
      .where("m.last_seen_at", ">", recentMachineCutoff)
      // Rotate the bounded batch so stuck devices cannot starve later decisions.
      .orderBy(sql`hashtextextended(a.snapshot_id::text,${window}::bigint)`)
      .limit(500)
      .execute(),
  );
  for (const row of rows) {
    signal?.throwIfAborted();
    const { org_id: orgId, snapshot_id: snapshotId, decision_id: decisionId } = row;
    if (!decisionId) continue;
    await withOrgScope(orgId, () =>
      host.transactions.run(async () => {
        const owed = await host.db.db
          .selectFrom("device_restart_attempts")
          .select("phase")
          .where("org_id", "=", orgId)
          .where("snapshot_id", "=", snapshotId)
          .where("decision_id", "=", decisionId)
          .where("phase", "in", ["delivering", "finishing"])
          .executeTakeFirst();
        if (!owed) return;
        const phase = owed.phase === "finishing" ? "finish" : "deliver";
        await host.outbox.add<RestartDeliveryNotice>({
          orgId,
          name: RESTART_DELIVERY_JOB,
          queue: MAINTENANCE_QUEUE_NAME,
          jobId: `device-restart-${phase}-${decisionId}-w${row.bucket}`,
          data: { orgId, snapshotId, decisionId },
        });
      }),
    );
  }
  await reoweCancellations(host, signal);
}

// No cancellation receipt exists. Retry only unexpired, explicitly abandoned
// preparations on recently seen machines. Use a separate bounded batch so a
// burst of abandonments cannot displace a committed decision.
async function reoweCancellations(host: RetryHost, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bucket = sql<string>`floor(extract(epoch from now())/300)::text`;
  // org-filter: deployment-wide scan for missed cancellation wakeups. Each pointer is rechecked under its tenant.
  const rows = await asPlatform("find unexpired restart cancellations", () =>
    host.db.db
      .selectFrom("device_restart_attempts as a")
      .innerJoin("device_machines as m", (j) =>
        j
          .onRef("m.org_id", "=", "a.org_id")
          .onRef("m.id", "=", "a.machine_id")
          .onRef("m.device_id", "=", "a.device_id")
          .onRef("m.account_id", "=", "a.account_id")
          .onRef("m.debt_commitment", "=", "a.pin"),
      )
      .select(["a.org_id", "a.snapshot_id", bucket.as("bucket")])
      .where("a.phase", "=", "abandoned")
      .where("a.service", "=", LOCAL_SERVICE)
      .where("a.expires_at", ">", sql<Date>`now()`)
      .where("m.revoked_at", "is", null)
      .where(sql<boolean>`m.consent->>'epoch'=a.epoch`)
      // A later verified prepare proves that this journal has moved on.
      // A reservation or an unacknowledged send alone proves nothing.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("device_restart_attempts as newer")
              .innerJoin("device_restart_challenges as challenge", (j) =>
                j
                  .onRef("challenge.org_id", "=", "newer.org_id")
                  .onRef("challenge.snapshot_id", "=", "newer.snapshot_id"),
              )
              .select("newer.snapshot_id")
              .whereRef("newer.org_id", "=", "a.org_id")
              .whereRef("newer.machine_id", "=", "a.machine_id")
              .whereRef("newer.service", "=", "a.service")
              .whereRef("newer.sequence", ">", "a.sequence")
              .where("challenge.phase", "=", "prepare")
              .where("challenge.verified_outcome", "=", "proof"),
          ),
        ),
      )
      .where("m.last_seen_at", ">", recentMachineCutoff)
      .orderBy(sql`hashtextextended(a.snapshot_id::text,${bucket}::bigint)`)
      .limit(100)
      .execute(),
  );
  for (const { org_id: orgId, snapshot_id: snapshotId, bucket: window } of rows) {
    signal?.throwIfAborted();
    await withOrgScope(orgId, () =>
      host.transactions.run(async () => {
        const pending = await host.db.db
          .selectFrom("device_restart_attempts")
          .select("snapshot_id")
          .where("org_id", "=", orgId)
          .where("snapshot_id", "=", snapshotId)
          .where("phase", "=", "abandoned")
          .where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .executeTakeFirst();
        if (!pending) return;
        await host.outbox.add({
          orgId,
          name: RESTART_CANCEL_JOB,
          queue: MAINTENANCE_QUEUE_NAME,
          jobId: `device-restart-cancel-${snapshotId}-w${window}`,
          data: { orgId, snapshotId },
        });
      }),
    );
  }
}
