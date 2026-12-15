import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { ConversationsService } from "../conversations/conversations.service.js";
import { BlobSweepJob } from "../files/blob-sweep.job.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { OrgLock } from "../orgs/org-lock.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import {
  hasOwedUsageReports,
  RetentionReportObligations,
} from "../retention/report-obligations.js";
import { modelUsageJobId } from "../runtime/usage-report-jobs.js";
import { revokeSharesIn } from "../shares/revoke.js";
import { StorageService } from "../storage/storage.service.js";
import { accountResidual } from "./account-residual.js";
import { CloudStaging } from "./cloud-staging.js";
import { AccountDeviceCleanup } from "./device-cleanup.js";
import { hasExternalDisposition, hasOpaqueExtensionHistory } from "./external-evidence.js";
import { eraseOrgBatch, orgCatalogDrift, orgResidual } from "./org-batches.js";
import { ErasureRequests, type ErasureRow } from "./requests.js";

const DAY = 86_400_000;
const RETRY_DELAY = 5 * 60_000;
const PREFIX_CLAIM_AGE = 60 * 60_000;

const Progress = z.object({
  plugins: z.array(z.string()).optional(),
  lifecyclePlugins: z.array(z.string()).optional(),
  storageIdentity: z.string().nullable().optional(),
});
type OrgProgress = z.infer<typeof Progress>;

@Injectable()
export class OrgErasure {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(OrgLock) private readonly lock: OrgLock,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(BlobSweepJob) private readonly blobs: BlobSweepJob,
    @Inject(CloudStaging) private readonly cloud: CloudStaging,
    @Inject(AccountDeviceCleanup) private readonly devices: AccountDeviceCleanup,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(RetentionReportObligations) private readonly reports: RetentionReportObligations,
  ) {}

  async run(id: string, generation: number, orgId: string) {
    let claimed: Awaited<ReturnType<OrgErasure["runStage"]>>;
    // I/O starts only after the claim or deployment handoff commits. The next
    // transaction must reclaim this same generation and recheck the tombstone.
    let rounds = 0;
    try {
      const usage = await this.prepareUsage(id, generation, orgId);
      claimed = await this.runStage(id, generation, orgId, usage);
      while (claimed && "cloud" in claimed) {
        rounds++;
        await claimed.cloud();
        claimed = await this.runStage(id, generation, orgId, usage);
      }
    } finally {
      kernelMeter()
        .createHistogram("capybara.device.erasure_staging_rounds", { unit: "1" })
        .record(rounds);
    }
    if (!claimed) return;

    try {
      await this.storage.deleteVerifiedOrg(orgId, claimed.plugins, claimed.storageIdentity);
    } catch (error) {
      await this.finishPrefix(id, generation, orgId, claimed.at, false);
      throw error;
    }
    await this.finishPrefix(id, generation, orgId, claimed.at, true);
  }

  private enabled() {
    const policy = this.config.get().retention;
    return policy.erasureEnabled && policy.destructiveEnabled;
  }

  private async lockTombstone(orgId: string) {
    await this.lock.lockForRemoval(orgId);
    return this.db
      .selectFrom("orgs")
      .select(["deleted_at", "storage_purge_claimed_at"])
      .where("id", "=", orgId)
      .where("deleted_at", "is not", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }

  private defer(row: ErasureRow, reason: string, dueAt = new Date(Date.now() + RETRY_DELAY)) {
    if (row.stage === "done") throw new Error("Completed erasure work cannot be deferred");
    return this.requests.advance(row, row.stage, reason, dueAt);
  }

  @Transactional()
  private async runStage(id: string, generation: number, orgId: string, usage?: string[]) {
    if (!this.enabled()) return;
    const work = await this.requests.claim(id, generation);
    if (work?.kind !== "org" || work.target_id !== orgId) return;
    const org = await this.lockTombstone(orgId);
    if (!org?.deleted_at) {
      await this.defer(work, "org-tombstone");
      return;
    }

    const drift = await orgCatalogDrift(this.db.db);
    if (drift) {
      await this.defer(work, drift);
      return;
    }
    const parsed = Progress.safeParse(work.progress ?? {});
    if (!parsed.success) {
      await this.defer(work, "erasure-progress");
      return;
    }
    const observedStorage = this.storage.erasureIdentity();
    if (
      !observedStorage ||
      (parsed.data.storageIdentity != null && observedStorage !== parsed.data.storageIdentity)
    ) {
      await this.defer(work, "storage-provider-changed");
      return;
    }
    if (work.stage !== "pending" && parsed.data.storageIdentity !== observedStorage) {
      await this.defer(work, "storage-provider-unverified");
      return;
    }
    switch (work.stage) {
      case "pending":
        await this.begin(work, orgId, parsed.data, observedStorage);
        break;
      case "roots":
        await this.roots(work, orgId, org.deleted_at);
        break;
      case "objects":
        return this.objects(work, orgId, org.deleted_at);
      case "rows":
        if (!(await this.clearUsageBatch(work, orgId, usage))) {
          await this.removeRows(work, orgId, "rows");
        }
        break;
      case "prefix": {
        if (
          org.storage_purge_claimed_at &&
          Date.now() - org.storage_purge_claimed_at.getTime() < PREFIX_CLAIM_AGE
        ) {
          await this.defer(work, "storage-claimed");
          return;
        }
        const at = new Date();
        await this.db
          .updateTable("orgs")
          .set({ storage_purge_claimed_at: at })
          .where("id", "=", orgId)
          .execute();
        return { at, plugins: parsed.data.plugins ?? [], storageIdentity: observedStorage };
      }
      case "late":
        await this.removeRows(work, orgId, "late");
        break;
    }
  }

  private async begin(
    work: ErasureRow,
    orgId: string,
    progress: OrgProgress,
    storageIdentity: string,
  ) {
    const verified = await hasExternalDisposition(
      this.db.db,
      work.id,
      "external-cleanup-unverified",
    );
    // An empty current install list says nothing about previously approved code's data.
    if (
      !verified &&
      (progress.plugins === undefined ||
        progress.storageIdentity == null ||
        progress.plugins.length > 0 ||
        (await hasOpaqueExtensionHistory(this.db.db)))
    ) {
      await this.defer(work, "external-cleanup-unverified");
      return;
    }
    const copiedSpecs = await this.db
      .selectFrom("conversations as c")
      .innerJoin("conversation_events as e", "e.conversation_id", "c.id")
      .where("c.org_id", "=", orgId)
      .where("e.type", "in", ["run_start", "model_call"])
      .select("e.seq")
      .limit(1)
      .executeTakeFirst();
    // Inspect catalog ownership even after uninstall and before any source versions disappear.
    const catalog = await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("owner_org_id", "=", orgId)
      .limit(1)
      .executeTakeFirst();
    const staging = await this.db
      .selectFrom("plugin_import_staging")
      .select("id")
      .where("org_id", "=", orgId)
      .limit(1)
      .executeTakeFirst();
    if (
      (copiedSpecs || catalog || staging) &&
      !(await hasExternalDisposition(this.db.db, work.id, "catalog-or-tool-ownership-unverified"))
    ) {
      await this.defer(work, "catalog-or-tool-ownership-unverified");
      return;
    }
    await this.requests.advance(work, "roots", null, new Date(), { ...progress, storageIdentity });
  }

  private async roots(work: ErasureRow, orgId: string, deletedAt: Date) {
    const root = await this.db
      .selectFrom("conversations")
      .select(["id", "account_id"])
      .where("org_id", "=", orgId)
      .where("parent_conversation_id", "is", null)
      .where("deleted_at", "is", null)
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (root) {
      await this.conversations.tombstoneForErasure(orgId, root.id, root.account_id, deletedAt);
      await this.requests.advance(work, "roots", null, new Date());
      return;
    }
    const remaining = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .limit(1)
      .executeTakeFirst();
    if (remaining) {
      await this.defer(work, "conversation-purge");
      return;
    }
    await this.requests.advance(work, "objects", null, new Date());
  }

  private async objects(work: ErasureRow, orgId: string, deletedAt: Date) {
    const dueAt = new Date(
      deletedAt.getTime() + Math.max(30, this.config.get().storage.purgeDeletedOrgsAfterDays) * DAY,
    );
    if (dueAt.getTime() > Date.now()) {
      await this.defer(work, "recovery-hold", dueAt);
      return;
    }

    const devices = await this.devices.verifyOrgBatch(orgId, this.cloud);
    if (devices.cloud) return { cloud: devices.cloud };
    if (devices.blocked) {
      await this.defer(work, devices.blocked);
      return;
    }
    if (!devices.done) {
      await this.requests.advance(work, "objects", null, new Date());
      return;
    }
    const shares = await this.db
      .selectFrom("file_shares")
      .select("id")
      .where("org_id", "=", orgId)
      .orderBy("id")
      .limit(PURGE_BATCH_SIZE)
      .forUpdate()
      .execute();
    if (shares.length) {
      const ids = shares.map(({ id }) => id);
      await revokeSharesIn(this.db.db, { orgId, shareIds: ids }, "conversation_deleted");
      await this.db
        .deleteFrom("file_shares")
        .where("org_id", "=", orgId)
        .where("id", "in", ids)
        .execute();
      await this.requests.advance(work, "objects", null, new Date());
      return;
    }
    const files = await this.db
      .selectFrom("files")
      .select("id")
      .where("org_id", "=", orgId)
      .where("status", "!=", "deleted")
      .orderBy("id")
      .limit(PURGE_BATCH_SIZE)
      .forUpdate()
      .execute();
    if (files.length) {
      await this.db
        .updateTable("files")
        .set({ status: "deleted", deleted_at: sql<Date>`now()`, expires_at: null })
        .where("org_id", "=", orgId)
        .where(
          "id",
          "in",
          files.map(({ id }) => id),
        )
        .execute();
      await this.requests.advance(work, "objects", null, new Date());
      return;
    }
    const swept = await this.blobs.sweepFencedOrgBatch(orgId, new Date());
    if (swept.blocked) {
      await this.defer(work, swept.blocked);
      return;
    }
    if (swept.filesDeleted || swept.blobsReleased) {
      await this.requests.advance(work, "objects", null, new Date());
      return;
    }
    const blob = await this.db
      .selectFrom("blobs")
      .select("id")
      .where("org_id", "=", orgId)
      .limit(1)
      .executeTakeFirst();
    if (blob) {
      await this.defer(work, "blob-deletion");
      return;
    }
    const expired = await this.db
      .updateTable("attachments")
      .set({ expires_at: sql<Date>`now()` })
      .where("org_id", "=", orgId)
      .where("id", "in", (eb) =>
        eb
          .selectFrom("attachments")
          .select("id")
          .where("org_id", "=", orgId)
          .where("conversation_id", "is", null)
          .where("expires_at", "is", null)
          .orderBy("id")
          .limit(PURGE_BATCH_SIZE),
      )
      .executeTakeFirst();
    if (expired.numUpdatedRows) {
      await this.requests.advance(work, "objects", null, new Date());
      return;
    }
    const attachment = await this.db
      .selectFrom("attachments")
      .select("id")
      .where("org_id", "=", orgId)
      .limit(1)
      .executeTakeFirst();
    if (attachment) {
      await this.defer(work, "attachment-deletion");
      return;
    }
    await this.requests.advance(work, "rows", null, new Date());
  }

  private async usagePage(orgId: string, lock = false) {
    return this.db
      .selectFrom("model_usage")
      .select(["id", "reported_at"])
      .where("org_id", "=", orgId)
      .orderBy("id")
      .limit(PURGE_BATCH_SIZE)
      .$if(lock, (q) => q.forUpdate())
      .execute();
  }

  private async prepareUsage(id: string, generation: number, orgId: string) {
    if (!this.enabled()) return;
    const eligible = await this.db
      .selectFrom("data_erasure_requests")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("generation", "=", generation)
      .where("stage", "=", "rows")
      .where("due_at", "<=", sql<Date>`now()`)
      .executeTakeFirst();
    if (!eligible) return;
    const page = await this.usagePage(orgId);
    const checked = page.filter((p) => p.reported_at !== null).map(({ id: usageId }) => usageId);
    const jobs = checked.map(modelUsageJobId);
    return (await this.reports.clear(orgId, jobs)) ? checked : [];
  }

  /** Rechecks marker and outbox evidence after the non-transactional queue check. */
  private async clearUsageBatch(work: ErasureRow, orgId: string, checked?: string[]) {
    const page = await this.usagePage(orgId, true);
    if (!page.length) return false;
    const verified = new Set(checked);
    const ids = page
      .filter((p) => verified.has(p.id) && p.reported_at !== null)
      .map(({ id }) => id);
    if (!ids.length || (await hasOwedUsageReports(this.db.db, orgId, ids.map(modelUsageJobId)))) {
      await this.defer(work, "usage-delivery");
      return true;
    }
    await this.db
      .deleteFrom("model_usage")
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .execute();
    await this.requests.advance(work, "rows", null, new Date());
    return true;
  }

  private async removeRows(work: ErasureRow, orgId: string, stage: "rows" | "late") {
    const result = await eraseOrgBatch(this.db.db, orgId, stage);
    if (result.blocked) {
      await this.defer(work, result.blocked);
      return;
    }
    if (result.removed || stage === "rows") {
      await this.requests.advance(work, result.removed ? stage : "prefix", null, new Date());
      return;
    }
    // A final UPDATE lock closes FK admission before checking the last dependencies.
    await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const guest = await this.eraseAnonymousGuest(orgId);
    if (guest) {
      await this.defer(work, guest);
      return;
    }
    const residual = await orgResidual(this.db.db, orgId);
    if (residual) {
      await this.defer(work, residual);
      return;
    }
    const completed = await asPlatform("scrub completed org erasure receipt", () =>
      this.requests.complete(work),
    );
    if (!completed) throw new Error("Erasure request changed during finalization");
    await this.db
      .deleteFrom("orgs")
      .where("id", "=", orgId)
      .where("deleted_at", "is not", null)
      .execute();
  }

  private async eraseAnonymousGuest(orgId: string) {
    const mapping = await this.db
      .selectFrom("org_anonymous_accounts")
      .select("account_id")
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!mapping) return;
    const { account_id: accountId } = mapping;
    const synthetic = await asPlatform(
      "verify the deleted org's loginless guest account",
      async () => {
        const account = await this.db
          .selectFrom("accounts")
          .select("id")
          .where("id", "=", accountId)
          .where("email", "is", null)
          .where("is_super_admin", "=", false)
          .forUpdate()
          .executeTakeFirst();
        return (
          account !== undefined &&
          (await accountResidual(this.db.db, accountId, orgId)) === undefined
        );
      },
    );
    if (!synthetic) return "anonymous-account-dependency";
    await this.db
      .deleteFrom("org_anonymous_accounts")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .execute();
    await this.db.deleteFrom("accounts").where("id", "=", accountId).execute();
  }

  @Transactional()
  private async finishPrefix(
    id: string,
    generation: number,
    orgId: string,
    at: Date,
    verified: boolean,
  ) {
    const work = await this.requests.claim(id, generation);
    if (work?.stage !== "prefix" || work.target_id !== orgId) return;
    const org = await this.lockTombstone(orgId);
    if (!org || org.storage_purge_claimed_at?.getTime() !== at.getTime()) return;
    await this.db
      .updateTable("orgs")
      .set({
        storage_purge_claimed_at: null,
        ...(verified ? { storage_purged_at: sql<Date>`now()` } : {}),
      })
      .where("id", "=", orgId)
      .execute();
    const progress = Progress.safeParse(work.progress);
    if (
      verified &&
      this.enabled() &&
      progress.success &&
      progress.data.storageIdentity === this.storage.erasureIdentity()
    )
      await this.requests.advance(work, "late", null, new Date());
    else await this.defer(work, "storage-unverified");
  }
}
