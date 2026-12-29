import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { ConversationsService } from "../conversations/conversations.service.js";
import { BlobObjects } from "../files/blob-objects.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLock } from "../orgs/org-lock.js";
import { StorageService } from "../storage/storage.service.js";
import { accountErasureBatch, accountRootBatch } from "./account-batches.js";
import {
  type AccountFileIntent,
  accountFileBatch,
  accountFileIntentSchema,
  verifyAccountFileObjects,
} from "./account-files.js";
import { accountHistoryPage, accountResidual } from "./account-residual.js";
import { AccountDeviceCleanup } from "./device-cleanup.js";
import { hasExternalDisposition, hasOpaqueExtensionHistory } from "./external-evidence.js";
import { purgeReloginPage } from "./relogin.js";
import { ErasureRequests, type ErasureRow } from "./requests.js";

const RECHECK_MS = 5 * 60_000;
const DAY = 24 * 60 * 60_000;
const IN_FLIGHT_WINDOW_MS = DAY;
const HistoryKey = z.object({ conversationId: z.string(), seq: z.string().regex(/^\d+$/) });
const Progress = z.object({
  inaccessibleSince: z.iso.datetime(),
  storageIdentity: z.string(),
  afterOrg: z.string().optional(),
  file: accountFileIntentSchema.optional(),
  historyComplete: z.boolean().optional(),
  historyCursor: z.object({ end: HistoryKey, after: HistoryKey.optional() }).optional(),
});
type AccountExternal =
  | { kind: "final" }
  | { kind: "avatar"; accountId: string; storageIdentity: string }
  | { kind: "file"; accountId: string; intent: AccountFileIntent; storageIdentity: string };

@Injectable()
export class AccountErasure {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(OrgLock) private readonly lock: OrgLock,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(BlobObjects) private readonly objects: BlobObjects,
    @Inject(AccountDeviceCleanup) private readonly devices: AccountDeviceCleanup,
  ) {}

  async run(id: string, generation: number) {
    return asPlatform("worker entry for an opaque account erasure request", async () => {
      const history = await this.prepareHistory(id, generation);
      const action = await this.runStage(id, generation, history);
      if (!action) return;
      if (action.kind === "final") return this.finishAccount(id, generation);
      if (action.kind === "file") {
        try {
          await withOrgScope(action.intent.orgId, () =>
            this.storage.verifyErasureObjects(
              action.intent.orgId,
              action.storageIdentity,
              (store) => verifyAccountFileObjects(store, this.objects, action.intent),
            ),
          );
        } catch (error) {
          await this.fileResult(id, generation, action, false);
          throw error;
        }
        await this.fileResult(id, generation, action, true);
        return;
      }
      const { accountId } = action;
      try {
        await this.storage.deleteVerifiedAccountAvatars(accountId, action.storageIdentity);
      } catch (error) {
        await this.avatarResult(id, generation, accountId, false);
        throw error;
      }
      await this.avatarResult(id, generation, accountId, true);
    });
  }

  private enabled() {
    const enabled = this.config.get().retention;
    return enabled.erasureEnabled && enabled.destructiveEnabled;
  }

  private defer(row: ErasureRow, reason: string, dueAt = new Date(Date.now() + RECHECK_MS)) {
    if (row.stage === "done") throw new Error("Completed erasure work cannot be deferred");
    return this.requests.advance(row, row.stage, reason, dueAt);
  }

  private async prepareHistory(id: string, generation: number) {
    if (!this.enabled()) return;
    const work = await this.db
      .selectFrom("data_erasure_requests")
      .select(["target_id", "progress"])
      .where("id", "=", id)
      .where("org_id", "is", null)
      .where("kind", "=", "account")
      .where("generation", "=", generation)
      .where("stage", "=", "account-final")
      .where("due_at", "<=", sql<Date>`now()`)
      .executeTakeFirst();
    if (!work?.target_id) return;
    const progress = Progress.safeParse(work.progress);
    if (!progress.success || progress.data.historyComplete) return;
    return accountHistoryPage(this.db.db, work.target_id, progress.data.historyCursor);
  }

  @Transactional()
  private async runStage(
    id: string,
    generation: number,
    history: Awaited<ReturnType<typeof accountHistoryPage>> | undefined,
  ): Promise<AccountExternal | undefined> {
    if (!this.enabled()) return;
    const work = await this.requests.claim(id, generation);
    if (work?.kind !== "account" || !work.target_id) return;
    const accountId = work.target_id;
    const account = await this.db
      .selectFrom("accounts")
      .select(["id", "updated_at"])
      .where("id", "=", accountId)
      .where("status", "=", "disabled")
      .where("erasure_requested", "=", true)
      .executeTakeFirst();
    if (!account) {
      await this.defer(work, "account-fence");
      return;
    }

    const observedStorage = this.storage.erasureIdentity();
    const storedStorage = z
      .object({ storageIdentity: z.string().nullable().optional() })
      .safeParse(work.progress ?? {});
    if (
      !storedStorage.success ||
      !observedStorage ||
      (storedStorage.data.storageIdentity != null &&
        storedStorage.data.storageIdentity !== observedStorage)
    ) {
      await this.defer(work, "storage-provider-changed");
      return;
    }
    if (work.stage === "pending") {
      await this.runPendingStage(
        work,
        account,
        observedStorage,
        storedStorage.data.storageIdentity == null,
      );
      return;
    }

    const progress = Progress.safeParse(work.progress);
    if (!progress.success || progress.data.storageIdentity !== observedStorage) {
      await this.defer(work, "account-erasure-progress");
      return;
    }
    if (work.stage === "account-orgs") {
      return this.runAccountOrgsStage(work, accountId, progress.data, observedStorage);
    }
    if (work.stage === "account-external")
      return { kind: "avatar", accountId, storageIdentity: observedStorage };
    if (work.stage !== "account-final") return;
    return this.runAccountFinalStage(work, accountId, progress.data, history);
  }

  private async runPendingStage(
    work: ErasureRow,
    account: { id: string; updated_at: Date },
    observedStorage: string,
    unknownStorage: boolean,
  ): Promise<void> {
    const incomplete = new Date(account.updated_at.getTime() + IN_FLIGHT_WINDOW_MS);
    if (incomplete.getTime() > Date.now()) {
      await this.defer(work, "account-admission-drain", incomplete);
      return;
    }
    if (!(await this.externalEvidence(work, account.id, unknownStorage))) {
      await this.defer(work, "external-cleanup-unverified");
      return;
    }
    await this.requests.advance(work, "account-orgs", null, new Date(), {
      inaccessibleSince: account.updated_at.toISOString(),
      storageIdentity: observedStorage,
    });
  }

  private async runAccountOrgsStage(
    work: ErasureRow,
    accountId: string,
    progress: z.infer<typeof Progress>,
    observedStorage: string,
  ): Promise<AccountExternal | undefined> {
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .$if(progress.afterOrg !== undefined, (q) => q.where("id", ">", progress.afterOrg as string))
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (!org) {
      await this.requests.advance(work, "account-external", null, new Date());
      return;
    }
    const batch = await withOrgScope(org.id, () =>
      this.orgBatch(org.id, accountId, new Date(progress.inaccessibleSince), progress.file),
    );
    if (batch.blocked) {
      await this.defer(work, batch.blocked);
      return;
    }
    if (batch.external && batch.intent && batch.intent.phase === progress.file?.phase)
      return { kind: "file", accountId, intent: batch.intent, storageIdentity: observedStorage };
    await this.requests.advance(work, "account-orgs", null, new Date(), {
      ...progress,
      ...(batch.intent && { file: batch.intent }),
      ...(batch.done && { afterOrg: org.id }),
    });
  }

  private async runAccountFinalStage(
    work: ErasureRow,
    accountId: string,
    progress: z.infer<typeof Progress>,
    history: Awaited<ReturnType<typeof accountHistoryPage>> | undefined,
  ): Promise<AccountExternal | undefined> {
    if (!progress.historyComplete) {
      if (!history) return;
      await this.requests.advance(
        work,
        "account-final",
        null,
        new Date(),
        {
          ...progress,
          historyComplete: history.next === undefined,
          historyCursor: history.next,
        },
        history.hit ? ["third-party-conversation-content"] : undefined,
      );
      return;
    }
    if (await this.clearFinalRows(work, accountId)) return { kind: "final" };
  }

  private async externalEvidence(work: ErasureRow, accountId: string, unknownStorage: boolean) {
    if (await hasExternalDisposition(this.db.db, work.id, "external-cleanup-unverified"))
      return true;
    if (unknownStorage) return false;
    const [identity, extensions] = await Promise.all([
      this.db
        .selectFrom("identities")
        .select("account_id")
        .where("account_id", "=", accountId)
        .where("source", "!=", "local")
        .limit(1)
        .executeTakeFirst(),
      hasOpaqueExtensionHistory(this.db.db),
    ]);
    return identity === undefined && !extensions;
  }

  private async orgBatch(
    orgId: string,
    accountId: string,
    inaccessibleSince: Date,
    priorFile?: AccountFileIntent,
  ): Promise<{ done?: boolean; blocked?: string; intent?: AccountFileIntent; external?: true }> {
    await this.lock.lockForRemoval(orgId);
    const org = await this.db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!org) return { done: true };
    // Replacement decisions go first, while the devices, machines, memberships and sessions
    // that prove their owner still exist.
    const relogin = await purgeReloginPage(this.db.db, orgId, accountId);
    if (relogin.blocked) return { blocked: relogin.blocked };
    if (relogin.removed) return { done: false };

    const cutoff = new Date(Date.now() - this.config.get().files.deletedRetentionDays * DAY);
    const file = await accountFileBatch(this.db.db, orgId, accountId, cutoff, priorFile);
    if (!file.done && file.blocked !== "account-file-conversations") return file;

    const roots = await accountRootBatch(this.db.db, orgId, accountId);
    if (roots.blocked) return { blocked: roots.blocked };
    if (roots.removed) return { done: false };
    const root = await this.db
      .selectFrom("conversations")
      .select(["id", "deleted_at"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("parent_conversation_id", "is", null)
      .orderBy("deleted_at", (o) => o.nullsFirst())
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (root) {
      if (root.deleted_at) return { blocked: "conversation-purge" };
      await this.conversations.tombstoneForErasure(orgId, root.id, accountId, inaccessibleSince);
      return { done: false };
    }
    if (!file.done) return file;
    const batch = await accountErasureBatch(this.db.db, accountId, orgId);
    if (batch.blocked) return { blocked: batch.blocked };
    if (batch.removed) return { done: false };
    return this.devices.batch(orgId, accountId);
  }

  @Transactional()
  private async fileResult(
    id: string,
    generation: number,
    action: Extract<AccountExternal, { kind: "file" }>,
    verified: boolean,
  ) {
    const work = await this.requests.claim(id, generation);
    if (work?.stage !== "account-orgs" || work.target_id !== action.accountId) return;
    const parsed = Progress.safeParse(work.progress);
    if (
      !parsed.success ||
      parsed.data.file?.id !== action.intent.id ||
      parsed.data.file.phase !== action.intent.phase
    )
      return;
    if (
      !verified ||
      !this.enabled() ||
      parsed.data.storageIdentity !== this.storage.erasureIdentity()
    ) {
      await this.defer(work, "account-file-storage-unverified");
      return;
    }
    const { file, ...progress } = parsed.data;
    await this.requests.advance(
      work,
      work.stage,
      null,
      new Date(),
      file.phase === "staging" ? { ...progress, file: { ...file, phase: "release" } } : progress,
    );
  }

  @Transactional()
  private async avatarResult(id: string, generation: number, accountId: string, verified: boolean) {
    const work = await this.requests.claim(id, generation);
    if (work?.stage !== "account-external" || work.target_id !== accountId) return;
    const parsed = Progress.safeParse(work.progress);
    if (
      verified &&
      this.enabled() &&
      parsed.success &&
      parsed.data.storageIdentity === this.storage.erasureIdentity()
    ) {
      await this.requests.advance(work, "account-final", null, new Date());
    } else {
      await this.defer(work, "avatar-storage-unverified");
    }
  }

  private async clearFinalRows(work: ErasureRow, accountId: string): Promise<boolean> {
    const avatarBatch = await this.db
      .deleteFrom("account_avatar_uploads")
      .where("account_id", "=", accountId)
      .where("id", "in", (query) =>
        query
          .selectFrom("account_avatar_uploads")
          .select("id")
          .where("account_id", "=", accountId)
          .orderBy("id")
          .limit(32)
          .forUpdate(),
      )
      .executeTakeFirst();
    if (avatarBatch.numDeletedRows > 0n) {
      await this.requests.advance(work, "account-final", null, new Date());
      return false;
    }
    const batch = await accountErasureBatch(this.db.db, accountId, null);
    if (batch.blocked) {
      await this.defer(work, batch.blocked);
      return false;
    }
    if (batch.removed) {
      await this.requests.advance(work, "account-final", null, new Date());
      return false;
    }
    return true;
  }

  // Check typed references before taking the account lock. PostgreSQL checks FK deltas during
  // DELETE and aborts a serializable snapshot if a concurrent writer introduced a reference.
  @Transactional({ isolationLevel: "serializable" })
  private async finishAccount(id: string, generation: number) {
    if (!this.enabled()) return;
    const work = await this.requests.claim(id, generation);
    if (work?.kind !== "account" || work.stage !== "account-final" || !work.target_id) return;
    const progress = Progress.safeParse(work.progress);
    if (
      !progress.success ||
      !progress.data.historyComplete ||
      progress.data.storageIdentity !== this.storage.erasureIdentity()
    )
      return;
    const accountId = work.target_id;
    const residual = await accountResidual(this.db.db, accountId);
    if (residual) {
      await this.defer(work, residual);
      return;
    }
    const erased = await this.db
      .deleteFrom("accounts")
      .where("id", "=", accountId)
      .where("status", "=", "disabled")
      .where("erasure_requested", "=", true)
      .returning("id")
      .executeTakeFirst();
    if (!erased) {
      await this.defer(work, "account-fence");
      return;
    }
    if (!(await this.requests.complete(work)))
      throw new Error("Account receipt changed during erasure");
  }
}
