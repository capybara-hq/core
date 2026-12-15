import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { recordOrphanExpiryFailure } from "../infra/metrics/kernel-metrics.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ErasureRequests } from "./requests.js";

const PAGE = 32;

@Injectable()
export class ErasureSweep {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("*/5 * * * *", { name: "data-erasure-sweep" })
  async run() {
    // This privacy deadline also applies while new erasure work is paused.
    try {
      // org-filter: deployment-wide candidate expiry cascades to the seven-field record.
      await asPlatform("expire abandoned device candidates", () => this.expireCandidates());
    } catch {
      recordOrphanExpiryFailure();
      this.log.warn("Device orphan expiry failed");
    }
    const settings = this.config.get().retention;
    if (!settings.erasureEnabled || !settings.destructiveEnabled) return;
    // org-filter: deployment-wide lookup of old tombstones and due erasure requests.
    const [orgs, stale] = await asPlatform("discover org tombstones and recover erasure work", () =>
      Promise.all([
        this.db
          .selectFrom("orgs")
          .select("id")
          .where("deleted_at", "is not", null)
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom("data_erasure_requests")
                  .select("id")
                  .where("kind", "=", "org")
                  .whereRef("target_id", "=", "orgs.id"),
              ),
            ),
          )
          .orderBy("deleted_at")
          .orderBy("id")
          .limit(PAGE)
          .execute(),
        this.db
          .selectFrom("data_erasure_requests")
          .select(["id", "org_id", "generation"])
          .where("stage", "!=", "done")
          .where("due_at", "<", sql<Date>`now() - interval '30 minutes'`)
          .orderBy("due_at")
          .orderBy("id")
          .limit(PAGE)
          .execute(),
      ]),
    );
    for (const { id } of orgs) await withOrgScope(id, () => this.enroll(id));
    for (const { id, org_id: orgId, generation } of stale) {
      if (orgId === null)
        await asPlatform("recover an account erasure", () => this.recover(id, generation));
      else await withOrgScope(orgId, () => this.recover(id, generation));
    }
    await asPlatform("expire scrubbed erasure receipts", () => this.expireReceipts());
  }

  @Transactional()
  private async enroll(orgId: string) {
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is not", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (org) await this.requests.enqueue("org", orgId);
  }

  @Transactional()
  private async recover(id: string, generation: number) {
    const request = await this.requests.claim(id, generation);
    if (request && request.stage !== "done")
      await this.requests.advance(request, request.stage, request.blocked_reason, new Date());
  }

  @Transactional()
  private async expireCandidates() {
    const result = await this.db
      .deleteFrom("device_orphan_tickets")
      .where("ticket", "in", (query) =>
        query
          .selectFrom("device_orphan_tickets")
          .select("ticket")
          .where("bucket", "<=", sql<Date>`now()`)
          .orderBy("bucket")
          .orderBy("ticket")
          .limit(PAGE)
          .forUpdate()
          .skipLocked(),
      )
      .executeTakeFirst();
    return result.numDeletedRows;
  }

  @Transactional()
  private async expireReceipts() {
    await this.db
      .deleteFrom("data_erasure_requests")
      .where("org_id", "is", null)
      .where("id", "in", (query) =>
        query
          .selectFrom("data_erasure_requests")
          .select("id")
          .where("org_id", "is", null)
          .where("stage", "=", "done")
          .where("completed_at", "<", sql<Date>`now() - interval '30 days'`)
          .orderBy("completed_at")
          .orderBy("id")
          .limit(PAGE)
          .forUpdate()
          .skipLocked(),
      )
      .execute();
  }
}
