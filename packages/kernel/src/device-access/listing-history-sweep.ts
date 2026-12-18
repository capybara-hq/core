import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";

/** The name of the listing change history sweep (`@LockedCron`). */
export const LISTING_HISTORY_SWEEP_JOB = "device-listing-history-sweep";

/**
 * How long a row of a gone entity is kept after its last change: longer than any invocation that
 * can still hold a binding (the route budget is 30 s, a tool deadline is shorter than an hour).
 */
export const LISTING_HISTORY_RETAIN_SECONDS = 60 * 60;

/** The rows one statement deletes at most. */
const SWEEP_BATCH = 1000;
/** The statements one sweep runs at most; the rest waits for the next hour. */
const SWEEP_ROUNDS = 50;

/**
 * Removes the `device_listing_changes` rows whose entity is gone (isolated device access routes
 * design, "Retention"): a conversation or device that no longer exists, or a `grant-rows` key
 * whose root conversation or device no longer exists, once their last change is older than
 * {@link LISTING_HISTORY_RETAIN_SECONDS}. `provider` rows are a small fixed set and stay. Keys are
 * UUIDs (or built from them) and never reused, so no later entity binds to a removed key. A reader
 * still bound to one sees seq 0: when it had captured more, its history check refuses; when it had
 * captured 0 (no row at bind), the history alone does not, and the lookup and live checks refuse
 * the gone conversation or device. No binding lives that long anyway: an invocation holds one for
 * at most `TOOL_TIMEOUT_MAX_MS` (10 min), under the hour of retention.
 *
 * Hourly (a `@LockedCron`, once per tick across replicas, under `WorkerModule`): a row becomes
 * removable only an hour after its last change, so a more frequent sweep would find little more,
 * and an hourly one keeps the gone rows to about two hours of deletions.
 */
@Injectable()
export class ListingHistorySweepJob {
  constructor(
    @Inject(KernelDb) private readonly kdb: Pick<KernelDb, "db">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("41 * * * *", { name: LISTING_HISTORY_SWEEP_JOB })
  async sweep(signal?: AbortSignal): Promise<void> {
    const n = await this.runOnce(signal);
    if (n > 0) this.log.debug("listing change rows of gone entities removed", { rows: n });
  }

  /** One sweep (the test seam): the number of rows removed. */
  async runOnce(signal?: AbortSignal): Promise<number> {
    let total = 0;
    for (let round = 0; round < SWEEP_ROUNDS; round++) {
      signal?.throwIfAborted();
      // org-filter: deployment-wide retention of listing change rows whose entity is gone, in
      // every org (ids are global, so existence is checked by id alone)
      const removed = await asPlatform("remove listing change rows of gone entities", () =>
        this.removeBatch(),
      );
      total += removed;
      if (removed < SWEEP_BATCH) break;
    }
    return total;
  }

  private async removeBatch(): Promise<number> {
    const { numAffectedRows } = await sql`
      DELETE FROM capybara.device_listing_changes AS l
      WHERE (l.org_id, l.kind, l.key) IN (
        SELECT c.org_id, c.kind, c.key FROM capybara.device_listing_changes AS c
        WHERE c.kind <> 'provider'
          AND c.changed_at < now() - make_interval(secs => ${LISTING_HISTORY_RETAIN_SECONDS})
          AND CASE c.kind
            WHEN 'conversation' THEN NOT EXISTS (
              SELECT FROM capybara.conversations WHERE id = c.key)
            WHEN 'device' THEN NOT EXISTS (SELECT FROM capybara.devices WHERE id = c.key)
            WHEN 'grant-rows' THEN
              NOT EXISTS (SELECT FROM capybara.conversations WHERE id = split_part(c.key, '/', 1))
              OR NOT EXISTS (SELECT FROM capybara.devices WHERE id = split_part(c.key, '/', 2))
            ELSE false
          END
        LIMIT ${SWEEP_BATCH}
      )`.execute(this.kdb.db);
    return Number(numAffectedRows ?? 0);
  }
}
