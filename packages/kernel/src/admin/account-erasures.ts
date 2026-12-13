import { Inject, Injectable } from "@nestjs/common";
import { ErasureRequests } from "../erasure/requests.js";
import { ApiError } from "../errors.js";
import { AccountsService } from "../identity/accounts.js";
import { SessionService } from "../identity/sessions.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { StorageService } from "../storage/storage.service.js";

@Injectable()
export class AccountErasures {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  async status(workId: string) {
    const row = await this.requests.status(workId);
    if (row?.kind !== "account") throw new ApiError("not_found", "Erasure request not found");
    return row;
  }

  @Transactional()
  async accept(accountId: string, actor: string) {
    const retention = this.config.get().retention;
    if (!retention.erasureEnabled || !retention.destructiveEnabled) {
      throw new ApiError("conflict", "Account erasure is not enabled on this deployment");
    }
    // org-filter: deployment-wide a super admin checks ownership in every surviving org.
    return asPlatform(
      "Accept an account erasure and protect its surviving organizations",
      async () => {
        // Owner changes lock the org row. Acquire every known one before the super-admin lock.
        const owned = () =>
          this.db
            .selectFrom("orgs")
            .innerJoin("memberships as m", "m.org_id", "orgs.id")
            .where("m.account_id", "=", accountId)
            .where("m.role", "=", "owner")
            .where("orgs.deleted_at", "is", null);
        const locked = await owned()
          .select("orgs.id")
          .orderBy("orgs.id")
          .forNoKeyUpdate("orgs")
          .execute();
        // Reserve level 5 before taking level 6, as in the account update prelude.
        await this.accounts.lockMachineRows(accountId);
        await this.admins.lockAndAuthorize(actor);
        const existing = await this.requests.active("account", accountId);
        if (existing) return existing;

        // Disabling takes the permission authority lock, revokes credentials, and holds the target
        // account row. A concurrent grant to the account must finish before this write or wait for it.
        const { revokedSessionIds } = await this.accounts.updateAccount(
          accountId,
          { status: "disabled" },
          actor,
          undefined,
          {
            auditDetail: { erasureRequested: true },
          },
        );
        afterCommit(() => this.sessions.markRevoked(revokedSessionIds));
        const current = await owned().select("orgs.id").execute();
        const known = new Set(locked.map((row) => row.id));
        if (current.some((row) => !known.has(row.id))) {
          throw new ApiError(
            "conflict",
            "Organization ownership changed; retry the erasure request",
          );
        }
        const lastOwner = await owned()
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom("memberships as other")
                  .innerJoin("accounts as a", "a.id", "other.account_id")
                  .select("a.id")
                  .whereRef("other.org_id", "=", "orgs.id")
                  .where("other.role", "=", "owner")
                  .where("a.status", "=", "active")
                  .where("a.id", "!=", accountId),
              ),
            ),
          )
          .select("orgs.id")
          .executeTakeFirst();
        if (lastOwner)
          throw new ApiError(
            "org.last_owner",
            "Transfer ownership to another active owner before erasing this account",
          );
        await this.db
          .updateTable("accounts")
          .set({ erasure_requested: true })
          .where("id", "=", accountId)
          .execute();
        return this.requests.enqueue("account", accountId, {
          storageIdentity: this.storage.erasureIdentity(),
        });
      },
    );
  }
}
