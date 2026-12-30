import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { oweHostServicesDelivery } from "./host-service-stop.js";
import { reoweRestartDeliveries } from "./restart/retry.js";

/** The name of the owed host service stop sweep (`@LockedCron`). */
export const HOST_SERVICES_STOP_SWEEP_JOB = "device-host-services-stop-sweep";

/**
 * How old an owed stop is before the sweep owes its delivery again; also the window of the sweep's
 * job ids (one delivery per device and window).
 */
export const HOST_STOP_REOWE_AFTER_MS = 10 * 60_000;

/**
 * How recently a machine was seen for the sweep to count it connected (`device_machines`
 * `last_seen_at`, written at most once a minute while its connection carries traffic or pings).
 */
const CONNECTED_SEEN_MS = 3 * 60_000;

/** The devices one sweep owes again at most. */
const SWEEP_BATCH = 500;

/**
 * The owed host service stop sweep, every 5 minutes (a `@LockedCron`, once per tick across
 * replicas, under `WorkerModule`): owes the delivery again of every device whose stop has been
 * owed longer than {@link HOST_STOP_REOWE_AFTER_MS} while its machine stays connected (a delivery
 * job that ran out of retries, or a reconnect's delivery folded into a job still kept) and of
 * every deleted device that still has an owed stop (its delivery settles it: the device's program
 * stopped its host services when its machine was closed or refused). A machine that is
 * away gets its delivery on its next connect (`DialInMachines.recordConnect`).
 */
@Injectable()
export class HostServiceStopSweepJob {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("*/5 * * * *", { name: HOST_SERVICES_STOP_SWEEP_JOB })
  async sweep(signal?: AbortSignal): Promise<void> {
    const n = await this.runOnce(signal);
    await reoweRestartDeliveries(
      { db: this.kdb, transactions: this.txHost, outbox: this.outbox },
      signal,
    );
    // debug only: a stop the device's provider cannot deliver (`capability_missing`) stays owed
    // and is owed again every window while its machine stays connected; each delivery logs its
    // own failure (a warning the first time for such a stop)
    if (n > 0) this.log.debug("owed host service stops owed again", { devices: n });
  }

  /** One sweep (the test seam): the number of devices whose delivery was owed again. */
  async runOnce(signal?: AbortSignal): Promise<number> {
    // org-filter: deployment-wide scan for owed host service stops, in every org; each delivery is
    // owed again in its own org's scope
    const rows = await asPlatform("find owed host service stops to deliver again", () =>
      this.kdb.db
        .selectFrom("device_host_services as h")
        .innerJoin("devices as d", (j) =>
          j.onRef("d.id", "=", "h.device_id").onRef("d.org_id", "=", "h.org_id"),
        )
        .select(["h.org_id", "h.device_id"])
        .distinct()
        .where("h.stop_owed_at", "is not", null)
        .where(
          "h.stop_owed_at",
          "<",
          sql<Date>`now() - make_interval(secs => ${HOST_STOP_REOWE_AFTER_MS / 1000})`,
        )
        .where((eb) =>
          eb.or([
            eb("d.deleted_at", "is not", null),
            eb.exists(
              eb
                .selectFrom("device_machines as m")
                .select(sql`1`.as("one"))
                .whereRef("m.device_id", "=", "h.device_id")
                .where("m.revoked_at", "is", null)
                .where(
                  "m.last_seen_at",
                  ">",
                  sql<Date>`now() - make_interval(secs => ${CONNECTED_SEEN_MS / 1000})`,
                ),
            ),
          ]),
        )
        .limit(SWEEP_BATCH)
        .execute(),
    );
    const window = `w${Math.floor(Date.now() / HOST_STOP_REOWE_AFTER_MS)}`;
    for (const r of rows) {
      signal?.throwIfAborted();
      await withOrgScope(r.org_id, () => this.oweAgain(r.org_id, r.device_id, window));
    }
    return rows.length;
  }

  @Transactional()
  private async oweAgain(orgId: string, deviceId: string, window: string): Promise<void> {
    await oweHostServicesDelivery(this.outbox, { orgId, deviceId }, window);
  }
}
