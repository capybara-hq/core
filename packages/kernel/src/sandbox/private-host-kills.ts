import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PRIVATE_HOST_REVOKE_JOB, type PrivateHostRevokeData } from "./private-hosts.js";
import { SandboxModule } from "./sandbox.module.js";
import { SandboxService } from "./sandbox.service.js";

/** The name of the owed private host kill sweep (`@LockedInterval`). */
export const PRIVATE_HOST_KILL_SWEEP_JOB = "device-private-host-kill-sweep";

/** How often the sweep runs. */
const SWEEP_PERIOD_MS = 5 * 60_000;

/**
 * How long a kill stays owed before the sweep owes its delivery again; also the window of the
 * sweep's job ids (one delivery per revoked host and window).
 */
export const PRIVATE_HOST_KILL_REOWE_AFTER_MS = 10 * 60_000;

/** How recently a machine was seen for the sweep to count it connected (as the host stop sweep). */
const CONNECTED_SEEN_MS = 3 * 60_000;

/** The revoked hosts one sweep owes again at most. */
const SWEEP_BATCH = 500;

/**
 * The kill a revoked private host owes (`DevicePrivateHosts.revoke`), owed until the device
 * acknowledges it: the row keeps the exec tags (`kill_tags`) and stays owed while
 * `kill_acked_at` is null. {@link deliver} is the `device-private-host-revoke` job's body; its
 * BullMQ retries are a fast path only. Every 5 minutes the sweep (a `@LockedInterval` under
 * `WorkerModule`, once per tick across replicas) owes the delivery again, under a new job id per
 * window, for every kill owed longer than {@link PRIVATE_HOST_KILL_REOWE_AFTER_MS} whose machine is
 * connected; a machine that is away gets it in the first window after it is back.
 */
@Injectable()
export class PrivateHostKills {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SandboxService) private readonly sandbox: Pick<SandboxService, "killTags">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  /**
   * Delivers one owed kill (in the row's org scope): the device's provider kills the recorded
   * tags, then the acknowledgement is stored. A kill already acknowledged, or a row that is gone
   * (its device deleted), does nothing. A refused or failed kill throws: the job is retried, and
   * once its retries are spent the row stays owed for the sweep.
   */
  async deliver(data: Pick<PrivateHostRevokeData, "orgId" | "deviceId" | "hostId">): Promise<void> {
    const row = await this.kdb.db
      .selectFrom("device_private_hosts")
      .select(["kill_tags"])
      .where("id", "=", data.hostId)
      .where("org_id", "=", data.orgId)
      .where("device_id", "=", data.deviceId)
      .where("revoked_at", "is not", null)
      .where("kill_acked_at", "is", null)
      // Only enrollment settlement or explicit retirement may clear legacy debt.
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("device_machines")
              .select("id")
              .where("org_id", "=", data.orgId)
              .where("device_id", "=", data.deviceId)
              .where("legacy_settlement_fence", "is not", null),
          ),
        ),
      )
      .executeTakeFirst();
    if (!row) return;
    await this.sandbox.killTags(
      data.orgId,
      data.deviceId,
      row.kill_tags ?? [],
      AbortSignal.timeout(30_000),
    );
    await this.kdb.db
      .updateTable("device_private_hosts")
      .set({ kill_acked_at: sql<Date>`now()` })
      .where("id", "=", data.hostId)
      .where("org_id", "=", data.orgId)
      .where("kill_acked_at", "is", null)
      // Only enrollment settlement or explicit retirement may clear legacy debt.
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("device_machines")
              .select("id")
              .where("org_id", "=", data.orgId)
              .where("device_id", "=", data.deviceId)
              .where("legacy_settlement_fence", "is not", null),
          ),
        ),
      )
      .execute();
  }

  @LockedInterval(PRIVATE_HOST_KILL_SWEEP_JOB, () => SWEEP_PERIOD_MS)
  async sweep(signal?: AbortSignal): Promise<void> {
    const n = await this.runOnce(signal);
    if (n > 0) this.log.warn("owed private host kills owed again", { hosts: n });
  }

  /** One sweep (the test seam): the number of revoked hosts whose kill was owed again. */
  async runOnce(signal?: AbortSignal): Promise<number> {
    // org-filter: deployment-wide scan for owed private host kills in every org; each delivery
    // is owed again in its own org's scope
    const rows = await asPlatform("find owed private host kills to deliver again", () =>
      this.kdb.db
        .selectFrom("device_private_hosts as p")
        .select(["p.id", "p.org_id", "p.device_id"])
        .where("p.revoked_at", "is not", null)
        .where("p.kill_acked_at", "is", null)
        .where(
          "p.revoked_at",
          "<",
          sql<Date>`now() - make_interval(secs => ${PRIVATE_HOST_KILL_REOWE_AFTER_MS / 1000})`,
        )
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("device_machines as m")
              .select(sql`1`.as("one"))
              .whereRef("m.device_id", "=", "p.device_id")
              .where("m.revoked_at", "is", null)
              .where(
                "m.last_seen_at",
                ">",
                sql<Date>`now() - make_interval(secs => ${CONNECTED_SEEN_MS / 1000})`,
              ),
          ),
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("device_machines as f")
                .select("f.id")
                .whereRef("f.org_id", "=", "p.org_id")
                .whereRef("f.device_id", "=", "p.device_id")
                .where("f.legacy_settlement_fence", "is not", null),
            ),
          ),
        )
        .orderBy("p.revoked_at")
        .limit(SWEEP_BATCH)
        .execute(),
    );
    const window = `w${Math.floor(Date.now() / PRIVATE_HOST_KILL_REOWE_AFTER_MS)}`;
    for (const r of rows) {
      signal?.throwIfAborted();
      await withOrgScope(r.org_id, () => this.oweAgain(r.org_id, r.device_id, r.id, window));
    }
    return rows.length;
  }

  @Transactional()
  private async oweAgain(
    orgId: string,
    deviceId: string,
    hostId: string,
    window: string,
  ): Promise<void> {
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: PRIVATE_HOST_REVOKE_JOB,
      jobId: `${PRIVATE_HOST_REVOKE_JOB}-${hostId}-${window}`,
      data: { orgId, deviceId, hostId } satisfies PrivateHostRevokeData,
      orgId,
    });
  }
}

/** {@link PrivateHostKills}: the revoke job's body and its sweep (imported by worker modules). */
@Module({
  imports: [SandboxModule],
  providers: [PrivateHostKills],
  exports: [PrivateHostKills],
})
export class PrivateHostKillsModule {}
