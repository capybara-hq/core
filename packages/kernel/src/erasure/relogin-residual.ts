import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";

export type ReloginResidualRow = { orgId: string; deviceId: string; outcome: string };
export type ReloginResidualReport = {
  /** The rows a dry run lists (empty when applied). */
  rows: ReloginResidualRow[];
  found: number;
  erased: number;
  /** Rows that were no longer unattributable once their locks were held. */
  skipped: number;
};
export type ReloginResidualOptions = {
  /** Erase the rows. Without it nothing is written. */
  apply: boolean;
  /** Required with `apply`; recorded in the audit event. */
  reason?: string;
  /** Test seam: runs after a page is discovered and before its locks are taken. */
  afterDiscover?: () => Promise<void>;
};

type Found = { candidate_hash: string; org_id: string; device_id: string; outcome: string };

/**
 * A terminal decision whose personal device is gone: the same rule as the account sweep's
 * `unattributable` and `reloginAccountResidual`, for a decision aliased `r`.
 */
const unattributableDecision = sql`r.outcome <> 'pending' AND NOT EXISTS (
  SELECT FROM capybara.devices d
  WHERE d.org_id = r.org_id AND d.id = r.device_id AND d.owner_kind = 'personal')`;

/**
 * Operator reconciliation of unattributable terminal device replacement decisions, which block
 * every account erasure of the deployment (`reloginAccountResidual`). Erases only rows that are
 * still unattributable under their locks; attributable rows and pending decisions are never
 * touched. Pages of 128 by ascending candidate hash; each page takes the surviving devices by
 * ascending id, then the decisions by ascending hash, rechecks and deletes in one transaction
 * together with its audit event. The event holds counts and the reason, never a decision key.
 */
@Injectable()
export class ReloginResidual {
  constructor(
    @Inject(KernelDb) private readonly database: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  async run(opts: ReloginResidualOptions): Promise<ReloginResidualReport> {
    const reason = opts.reason?.trim() ?? "";
    if (opts.apply && !reason) throw new Error("Erasing residual decisions needs a reason");
    return asPlatform("reconcile unattributable device replacement decisions", async () => {
      const report: ReloginResidualReport = { rows: [], found: 0, erased: 0, skipped: 0 };
      let cursor = "";
      for (;;) {
        const page = opts.apply
          ? await this.erasePage(cursor, reason, opts.afterDiscover)
          : { found: await this.discover(cursor), erased: 0 };
        if (page.found.length === 0) return report;
        report.found += page.found.length;
        report.erased += page.erased;
        report.skipped += opts.apply ? page.found.length - page.erased : 0;
        if (!opts.apply) {
          for (const r of page.found)
            report.rows.push({ orgId: r.org_id, deviceId: r.device_id, outcome: r.outcome });
        }
        const last = page.found.at(-1);
        if (!last || page.found.length < PURGE_BATCH_SIZE) return report;
        cursor = last.candidate_hash;
      }
    });
  }

  private async discover(after: string): Promise<Found[]> {
    // org-filter: deployment-wide read finds unattributable decisions of every org.
    const { rows } = await asPlatform("list unattributable device replacement decisions", () =>
      sql<Found>`SELECT r.candidate_hash, r.org_id, r.device_id, r.outcome
        FROM capybara.device_relogin r
        WHERE ${unattributableDecision} AND r.candidate_hash > ${after}
        ORDER BY r.candidate_hash LIMIT ${PURGE_BATCH_SIZE}`.execute(this.database.db),
    );
    return rows;
  }

  @Transactional()
  private async erasePage(
    after: string,
    reason: string,
    afterDiscover: (() => Promise<void>) | undefined,
  ): Promise<{ found: Found[]; erased: number }> {
    const found = await this.discover(after);
    if (found.length === 0) return { found, erased: 0 };
    await afterDiscover?.();
    const db = this.database.db;
    const hashes = found.map((r) => r.candidate_hash);
    // Surviving devices of the page first (a non-personal row or a missing owner), by ascending
    // id, then the decisions by ascending hash. Never the reverse.
    // org-filter: deployment-wide lock of the devices that decisions of any org name.
    await asPlatform("lock devices named by unattributable decisions", () =>
      sql`SELECT FROM capybara.devices d
        WHERE (d.org_id, d.id) IN (SELECT * FROM unnest(
          ${found.map((r) => r.org_id)}::text[], ${found.map((r) => r.device_id)}::text[]))
        ORDER BY d.id COLLATE "C", d.org_id COLLATE "C" FOR NO KEY UPDATE`.execute(db),
    );
    // org-filter: deployment-wide lock of decisions of any org by their hashes.
    await asPlatform("lock unattributable device replacement decisions", () =>
      sql`SELECT FROM capybara.device_relogin
        WHERE candidate_hash = ANY(${hashes}::text[])
        ORDER BY candidate_hash FOR UPDATE`.execute(db),
    );
    // Recheck under the locks: the delete itself keeps only rows that are still unattributable.
    // org-filter: deployment-wide delete of the rechecked unattributable decisions of any org.
    const { rows: gone } = await asPlatform(
      "erase unattributable device replacement decisions",
      () =>
        sql<{ org_id: string }>`DELETE FROM capybara.device_relogin r
        WHERE r.candidate_hash = ANY(${hashes}::text[]) AND ${unattributableDecision}
        RETURNING r.org_id`.execute(db),
    );
    if (gone.length > 0) {
      await audit(db, {
        action: "device.relogin_residual_erased",
        detail: {
          reason,
          erased: gone.length,
          orgs: [...new Set(gone.map((r) => r.org_id))].sort(),
          via: "cli",
        },
      });
    }
    return { found, erased: gone.length };
  }
}
