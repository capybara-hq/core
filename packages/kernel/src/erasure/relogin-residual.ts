import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import { ownershipConflict } from "./relogin.js";

export type ReloginResidualRow = {
  orgId: string;
  deviceId: string;
  outcome: string;
  /** A surviving binding of another org, device or owner disagrees: left for review. */
  conflict: boolean;
};
export type ReloginResidualReport = {
  /** The rows a dry run lists (empty when applied). */
  rows: ReloginResidualRow[];
  found: number;
  erased: number;
  /** Rows with a cross-org or ownership conflict (the org purge refuses them too). */
  conflicts: number;
  /** Rows that became attributable once their locks were held. */
  attributable: number;
  /** Rows another process deleted meanwhile. */
  gone: number;
};
export type ReloginResidualOptions = {
  /** Erase the rows. Without it nothing is written. */
  apply: boolean;
  /** Required with `apply`; recorded in the audit event. */
  reason?: string;
};

export type Found = { candidate_hash: string; org_id: string; device_id: string; outcome: string };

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
  /** Test seam: runs with the discovered page, before its locks are taken. */
  readonly seams: { afterDiscover?: (page: readonly Found[]) => Promise<void> } = {};

  constructor(
    @Inject(KernelDb) private readonly database: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  async run(opts: ReloginResidualOptions): Promise<ReloginResidualReport> {
    const reason = opts.reason?.trim() ?? "";
    if (opts.apply && !reason) throw new Error("Erasing residual decisions needs a reason");
    return asPlatform("reconcile unattributable device replacement decisions", async () => {
      const report: ReloginResidualReport = {
        rows: [],
        found: 0,
        erased: 0,
        conflicts: 0,
        attributable: 0,
        gone: 0,
      };
      let cursor = "";
      for (;;) {
        const page = opts.apply
          ? await this.erasePage(cursor, reason)
          : await this.listPage(cursor);
        if (page.found.length === 0) return report;
        report.found += page.found.length;
        report.erased += page.erased;
        report.conflicts += page.conflicts;
        report.attributable += page.attributable;
        report.gone += page.gone;
        report.rows.push(...page.rows);
        const last = page.found.at(-1);
        if (!last || page.found.length < PURGE_BATCH_SIZE) return report;
        cursor = last.candidate_hash;
      }
    });
  }

  /** The hashes of the page whose surviving bindings disagree, as the org purge decides it. */
  private async conflicted(rows: readonly Found[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const r of rows) {
      if (await ownershipConflict(this.database.db, r.org_id, [r.candidate_hash]))
        out.add(r.candidate_hash);
    }
    return out;
  }

  private async listPage(after: string) {
    const found = await this.discover(after);
    const conflicted = await this.conflicted(found);
    return {
      found,
      erased: 0,
      conflicts: conflicted.size,
      attributable: 0,
      gone: 0,
      rows: found.map((r) => ({
        orgId: r.org_id,
        deviceId: r.device_id,
        outcome: r.outcome,
        conflict: conflicted.has(r.candidate_hash),
      })),
    };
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
  private async erasePage(after: string, reason: string) {
    const found = await this.discover(after);
    const none = { found, erased: 0, conflicts: 0, attributable: 0, gone: 0, rows: [] };
    if (found.length === 0) return none;
    await this.seams.afterDiscover?.(found);
    const db = this.database.db;
    const first = await this.conflicted(found);
    const open = found.filter((r) => !first.has(r.candidate_hash));
    if (open.length === 0) return { ...none, conflicts: first.size };
    const hashes = open.map((r) => r.candidate_hash);
    // Surviving devices of the page first, by ascending id, then the decisions by ascending
    // hash. Never the reverse.
    // org-filter: deployment-wide lock of the devices that decisions of any org name.
    await asPlatform("lock devices named by unattributable decisions", () =>
      sql`SELECT FROM capybara.devices d
        WHERE (d.org_id, d.id) IN (SELECT * FROM unnest(
          ${open.map((r) => r.org_id)}::text[], ${open.map((r) => r.device_id)}::text[]))
        ORDER BY d.id COLLATE "C", d.org_id COLLATE "C" FOR NO KEY UPDATE`.execute(db),
    );
    // org-filter: deployment-wide lock of decisions of any org by their hashes.
    const locked = await asPlatform("lock unattributable device replacement decisions", () =>
      sql<Found>`SELECT candidate_hash, org_id, device_id, outcome FROM capybara.device_relogin
        WHERE candidate_hash = ANY(${hashes}::text[])
        ORDER BY candidate_hash FOR UPDATE`.execute(db),
    );
    // Recheck under the locks: the conflicts again, then the delete keeps only rows that are
    // still unattributable.
    const second = await this.conflicted(locked.rows);
    const keep = locked.rows.filter((r) => !second.has(r.candidate_hash));
    const keepHashes = keep.map((r) => r.candidate_hash);
    // org-filter: deployment-wide delete of the rechecked unattributable decisions of any org.
    const { rows: gone } = keepHashes.length
      ? await asPlatform("erase unattributable device replacement decisions", () =>
          sql<{ org_id: string }>`DELETE FROM capybara.device_relogin r
            WHERE r.candidate_hash = ANY(${keepHashes}::text[]) AND ${unattributableDecision}
            RETURNING r.org_id`.execute(db),
        )
      : { rows: [] };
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
    return {
      ...none,
      erased: gone.length,
      conflicts: first.size + second.size,
      attributable: keep.length - gone.length,
      gone: open.length - locked.rows.length,
    };
  }
}
