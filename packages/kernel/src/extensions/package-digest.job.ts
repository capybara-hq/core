import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionBlobs, packageSha512 } from "./blobs.js";

export const PACKAGE_SHA512_BACKFILL_JOB = "extension-package-sha512-backfill";
/** Packages read per page, and pages per tick: each read is a full archive, bounded by `packages.maxBytes`. */
export const PACKAGE_SHA512_BACKFILL_BATCH = 50;
const PACKAGE_SHA512_BACKFILL_PAGES = 4;
const PACKAGE_SHA512_BACKFILL_PERIOD_MS = 10 * 60_000;

/**
 * Fills `extension_packages.sha512` for packages stored before migration 0235 (plan task 1.2b), so
 * every install resolves its revision grant by `(version, sha512)`. New packages get it at ingest.
 *
 * Idempotent and once per tick across replicas (`@LockedInterval`, worker role): each row is
 * written only while still NULL, from bytes `ExtensionBlobs.get` verified against the sha256. A
 * package whose bytes cannot be read stays NULL and is retried on the next tick; the admission
 * decision reports it as an unknown digest meanwhile. Once every row is filled a tick is one empty
 * query.
 */
@Injectable()
export class PackageDigestBackfillJob {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(PACKAGE_SHA512_BACKFILL_JOB, () => PACKAGE_SHA512_BACKFILL_PERIOD_MS, {
    runOnStart: true,
  })
  async backfill(stop?: AbortSignal): Promise<void> {
    await this.fill(stop);
  }

  /** One pass of the backfill (the locked tick runs it); returns what it filled and could not. */
  async fill(
    stop?: AbortSignal,
    /** Tests only: the cursor the tick starts at (random otherwise). */
    start = randomBytes(32).toString("hex"),
  ): Promise<{ filled: number; failed: number }> {
    const state = { read: 0, filled: 0, failed: 0 };
    // Each tick starts at a random point of the sha256 order and wraps around, so packages whose
    // bytes cannot be read never use up every tick's budget ahead of the same rows: every row is
    // reached within a few ticks however many are unreadable.
    const budget = PACKAGE_SHA512_BACKFILL_BATCH * PACKAGE_SHA512_BACKFILL_PAGES;
    for (const half of ["after", "upto"] as const) {
      await this.fillHalf(half, start, budget, state, stop);
    }
    if (state.filled > 0 || state.failed > 0) {
      this.log.info("extension package sha512 backfill", {
        filled: state.filled,
        failed: state.failed,
      });
    }
    return { filled: state.filled, failed: state.failed };
  }

  private async fillHalf(
    half: "after" | "upto",
    start: string,
    budget: number,
    state: { read: number; filled: number; failed: number },
    stop?: AbortSignal,
  ): Promise<void> {
    let after = half === "after" ? start : "";
    while (state.read < budget && !stop?.aborted) {
      const limit = Math.min(PACKAGE_SHA512_BACKFILL_BATCH, budget - state.read);
      let query = this.kdb.db
        .selectFrom("extension_packages")
        .select("sha256")
        .where("sha512", "is", null)
        .where("sha256", ">", after);
      if (half === "upto") query = query.where("sha256", "<=", start);
      const rows = await query.orderBy("sha256").limit(limit).execute();
      for (const { sha256 } of rows) {
        if (stop?.aborted) break;
        after = sha256;
        state.read += 1;
        await this.fillPackageSha512(sha256, state);
      }
      if (rows.length < limit) break;
    }
  }

  private async fillPackageSha512(
    sha256: string,
    state: { filled: number; failed: number },
  ): Promise<void> {
    let sha512: string;
    try {
      sha512 = packageSha512(await this.blobs.get(sha256));
    } catch (err) {
      state.failed += 1;
      this.log.warn("cannot read a stored extension package to record its sha512", {
        sha256,
        err,
      });
      return;
    }
    const result = await this.kdb.db
      .updateTable("extension_packages")
      .set({ sha512 })
      .where("sha256", "=", sha256)
      .where("sha512", "is", null)
      .executeTakeFirst();
    if (result.numUpdatedRows > 0n) state.filled += 1;
  }
}
