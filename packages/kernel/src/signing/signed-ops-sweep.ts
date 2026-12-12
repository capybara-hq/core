import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { SignedOps } from "./signed-ops.js";

const PERIOD_MS = 60_000;
const STALLED_SECONDS = 120;
const CONNECTED_SECONDS = 180;

/** Gives stalled deliveries a new job id even if BullMQ still keeps their previous job. */
@Injectable()
export class SignedOpsSweep {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SignedOps) private readonly ops: SignedOps,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval("device-signed-ops-sweep", () => PERIOD_MS)
  async sweep(signal?: AbortSignal): Promise<void> {
    await this.runOnce(signal);
  }

  async runOnce(signal?: AbortSignal): Promise<number> {
    // org-filter: deployment-wide scan for stalled signed deliveries, requeued in their orgs
    const devices = await asPlatform("find stalled signed operations on connected devices", () =>
      this.kdb.db
        .selectFrom("device_signed_ops as op")
        .innerJoin("devices as d", (join) =>
          join.onRef("d.id", "=", "op.device_id").onRef("d.org_id", "=", "op.org_id"),
        )
        .innerJoin("device_machines as m", (join) =>
          join.onRef("m.device_id", "=", "op.device_id").onRef("m.org_id", "=", "op.org_id"),
        )
        .distinctOn(["op.org_id", "op.device_id"])
        .select(["op.org_id", "op.device_id"])
        .where("op.acked_at", "is", null)
        .where("op.failed_reason", "is", null)
        .where("op.created_at", "<", sql<Date>`now() - make_interval(secs => ${STALLED_SECONDS})`)
        .where("d.deleted_at", "is", null)
        .where("d.logged_out_at", "is", null)
        .where("m.revoked_at", "is", null)
        .where(
          "m.last_seen_at",
          ">",
          sql<Date>`now() - make_interval(secs => ${CONNECTED_SECONDS})`,
        )
        .orderBy("op.org_id")
        .orderBy("op.device_id")
        .limit(500)
        .execute(),
    );
    const window = Math.floor(Date.now() / PERIOD_MS);
    for (const { org_id, device_id } of devices) {
      signal?.throwIfAborted();
      await withOrgScope(org_id, () => this.ops.requeuePending(org_id, device_id, window));
    }
    return devices.length;
  }
}
