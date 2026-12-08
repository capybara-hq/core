import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import {
  publisherCheckTransient,
  requireMarketplacePublisher,
} from "../catalog/marketplace-fetch.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../catalog/publisher-policy.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { type KernelFetch, KernelFetchOwner } from "../net/kernel-fetch-owner.js";
import { PLUGINS_RECONCILE_TOPIC } from "./lifecycle-topics.js";

export const PUBLISHER_PROOF_RECHECK_JOB = "extension-publisher-proof-recheck";
const PUBLISHER_PROOF_RECHECK_PERIOD_MS = 15 * 60_000;
/**
 * A definite failure (no provenance, another signer, digest or name) is not fetched again before
 * this long: the registry's answer rarely changes. A transient one (network, timeout, 5xx) is
 * retried on the next tick.
 */
export const PUBLISHER_PROOF_RETRY_MS = 6 * 60 * 60_000;
/** Revisions checked per tick (each is one bounded attestation fetch). */
const PUBLISHER_PROOF_BATCH = 20;

type PublisherProofRow = {
  item_id: string;
  version: string;
  integrity: string | null;
  package_name: string | null;
};

/**
 * Records the publisher proof of installed official-marketplace revisions imported before the
 * kernel recorded one (kernel rc.165 made it an admission condition). Admission itself never
 * fetches: this worker job (`@LockedInterval`, once per tick across replicas, run at start) fetches
 * the npm publish and workflow attestations of exactly `name@version`, verifies them with the same
 * code an import uses against the bundled trust root and the recorded integrity, and writes the
 * proof into the revision's `source_detail` in one conditional statement (only while still
 * missing, so a concurrent upgrade or a second run changes nothing). Every replica then admits the
 * revision on its next convergence. A revision that cannot be verified (no attestations, other
 * signer, other digest) keeps being refused with the "publisher proof missing" reason; the failure
 * is recorded and retried after {@link PUBLISHER_PROOF_RETRY_MS}, a network or registry hiccup on
 * the next tick. Under the super admin's pin-only choice nothing is fetched.
 */
@Injectable()
export class PublisherProofRecheckJob {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(PUBLISHER_PROOF_RECHECK_JOB, () => PUBLISHER_PROOF_RECHECK_PERIOD_MS, {
    runOnStart: true,
  })
  async recheck(stop?: AbortSignal): Promise<void> {
    await this.run(stop);
  }

  /** One pass (the locked tick runs it); returns how many proofs it recorded and how many failed. */
  async run(stop?: AbortSignal): Promise<{ recorded: number; failed: number }> {
    const db = this.kdb.db;
    if ((await officialPublisherProofMode(db)) === "pin-only") return { recorded: 0, failed: 0 };
    const now = Date.now();
    const rows = await db
      .selectFrom("extension_installs")
      .innerJoin("catalog_items", "catalog_items.id", "extension_installs.catalog_item_id")
      .innerJoin("catalog_item_versions as revision", (join) =>
        join
          .onRef("revision.item_id", "=", "catalog_items.id")
          .onRef("revision.extension_sha256", "=", "extension_installs.sha256")
          .onRef("revision.version", "=", "extension_installs.version"),
      )
      .select([
        "revision.item_id",
        "revision.version",
        "revision.integrity",
        "catalog_items.package_name",
      ])
      .where("extension_installs.source", "=", "catalog")
      .where("catalog_items.marketplace_id", "=", OFFICIAL_MARKETPLACE_ID)
      .where("revision.source", "=", "marketplace")
      .where("revision.integrity", "is not", null)
      .where("catalog_items.package_name", "is not", null)
      .where(sql<boolean>`NOT (coalesce(revision.source_detail, '{}'::jsonb) ? 'publisherProof')`)
      .where(
        sql<boolean>`coalesce(revision.source_detail -> 'publisherProofCheck' ->> 'retryAt', '') <= ${new Date(now).toISOString()}`,
      )
      .orderBy("revision.item_id")
      .limit(PUBLISHER_PROOF_BATCH)
      .execute();
    let recorded = 0;
    let failed = 0;
    // the pass's registry requests share connections; closed when the pass ends
    const transport = new KernelFetchOwner();
    try {
      await this.recheckRows(rows, transport.fetch, stop, (proof) => {
        if (proof) recorded += 1;
        else failed += 1;
      });
    } finally {
      transport.close();
    }
    if (recorded > 0) {
      this.log.info("recorded official publisher proofs of installed revisions", { recorded });
      await this.bus.publish(PLUGINS_RECONCILE_TOPIC, {});
    }
    return { recorded, failed };
  }

  private async recheckRows(
    rows: readonly PublisherProofRow[],
    fetch: KernelFetch,
    stop: AbortSignal | undefined,
    counted: (recorded: boolean) => void,
  ): Promise<void> {
    const db = this.kdb.db;
    for (const row of rows) {
      if (stop?.aborted) break;
      const revision = {
        name: row.package_name as string,
        version: row.version,
        integrity: row.integrity as string,
      };
      let detail: Record<string, unknown>;
      try {
        detail = {
          publisherProof: await requireMarketplacePublisher(
            this.config.get(),
            revision,
            stop,
            fetch,
          ),
        };
        counted(true);
      } catch (err) {
        if (stop?.aborted) break;
        counted(false);
        const reason = err instanceof Error ? err.message : String(err);
        const transient = publisherCheckTransient(err);
        this.log.warn("cannot verify the official publisher of an installed revision", {
          plugin: revision.name,
          version: revision.version,
          reason,
          transient,
        });
        const failedAt = Date.now();
        detail = {
          publisherProofCheck: {
            failedAt: new Date(failedAt).toISOString(),
            reason,
            transient,
            retryAt: new Date(
              transient ? failedAt : failedAt + PUBLISHER_PROOF_RETRY_MS,
            ).toISOString(),
          },
        };
      }
      // One conditional statement is its own transaction: nothing else is written with it, and the
      // condition keeps a proof an upgrade or another pass recorded meanwhile.
      await db
        .updateTable("catalog_item_versions")
        .set({
          source_detail: sql`(coalesce(source_detail, '{}'::jsonb) - 'publisherProofCheck') || ${JSON.stringify(detail)}::jsonb`,
        })
        .where("item_id", "=", row.item_id)
        .where("version", "=", row.version)
        .where("integrity", "=", revision.integrity)
        .where(sql<boolean>`NOT (coalesce(source_detail, '{}'::jsonb) ? 'publisherProof')`)
        .execute();
    }
  }
}
