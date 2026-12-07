import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { auditBrowserKillContainment } from "../audit/full-access.js";
import type { BrowserKillContainmentInput } from "../extensions/permissions.schemas.js";
import { ApiTokenService } from "../identity/api-tokens.js";
import { IdentityModule } from "../identity/identity.module.js";
import { SessionService } from "../identity/sessions.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { deletePushRegistrationsForSessions } from "../push/registration-cleanup.js";
import { SharesModule } from "../shares/shares.module.js";
import { SharesService } from "../shares/shares.service.js";
import { outsideExposureReport, readContainmentExposure } from "./kill-exposure.js";

@Injectable()
export class BrowserKillContainment {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly admin: SuperAdminLock,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(ApiTokenService) private readonly tokens: ApiTokenService,
    @Inject(SharesService) private readonly shares: SharesService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  async contain(
    actor: string,
    plugin: string,
    killId: string,
    input: BrowserKillContainmentInput,
  ): Promise<void> {
    // org-filter: deployment-wide security consent over the accounts and credentials in one report.
    const sessionIds = await asPlatform("Apply browser kill containment", () =>
      this.containIn(actor, plugin, killId, input),
    );
    try {
      await this.sessions.markRevoked(sessionIds);
    } catch (err) {
      this.log.warn("Failed to publish session revocation markers after browser kill containment", {
        reportId: input.reportId,
        err,
      });
    }
  }

  @Transactional()
  private async containIn(
    actor: string,
    plugin: string,
    killId: string,
    input: BrowserKillContainmentInput,
  ): Promise<string[]> {
    await this.admin.lockAndAuthorize(actor);
    const db = this.kdb.db;
    const exposure = await readContainmentExposure(db, plugin, killId, input.reportId);
    const { report } = exposure;
    const accounts = new Set(report.people.map((entry) => entry.accountId));
    const tokens = new Map(report.tokens.map((entry) => [entry.id, entry.accountId]));
    const shares = new Map(report.shares.map((entry) => [entry.id, entry.orgId]));
    const accountIds = [...new Set(input.accounts)].sort();
    const tokenIds = [...new Set(input.tokens)].sort();
    const shareIds = [...new Set(input.shares)].sort();
    if (
      accountIds.some((id) => !accounts.has(id)) ||
      tokenIds.some((id) => !tokens.has(id)) ||
      shareIds.some((id) => !shares.has(id))
    ) {
      throw outsideExposureReport();
    }

    const sessionIds = accountIds.length
      ? (
          await db
            .updateTable("sessions")
            .set({ revoked_at: sql<Date>`now()` })
            .where("account_id", "in", accountIds)
            .where("revoked_at", "is", null)
            .returning("id")
            .execute()
        ).map((row) => row.id)
      : [];
    await deletePushRegistrationsForSessions(db, sessionIds);
    if (input.embedNotBefore && accountIds.length > 0) {
      await db
        .updateTable("accounts")
        .set({ credentials_not_before: sql<Date>`now()` })
        .where("id", "in", accountIds)
        .execute();
    }

    const revokedTokens: string[] = [];
    for (const id of tokenIds) {
      const token = await db
        .selectFrom("api_tokens")
        .select(["id", "account_id"])
        .where("id", "=", id)
        .where("kind", "=", "personal")
        .where("org_id", "is", null)
        .where("revoked_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (token?.account_id == null || token.account_id !== tokens.get(id)) continue;
      await this.tokens.revoke(id, { accountId: token.account_id }, { actorAccountId: actor });
      revokedTokens.push(id);
    }

    const revokedShares: { id: string; orgId: string }[] = [];
    for (const id of shareIds) {
      const orgId = shares.get(id);
      if (orgId === undefined) continue;
      const revoked = await withOrgScope(orgId, () =>
        this.shares.revokeForContainment(orgId, actor, id),
      );
      if (revoked) revokedShares.push({ id, orgId });
    }

    await auditBrowserKillContainment(db, {
      actor,
      plugin,
      reportId: exposure.id,
      affectedOrgIds: report.affectedOrgIds,
      accountIds,
      tokenIds: revokedTokens,
      shares: revokedShares,
      revokedSessions: sessionIds.length,
      embedNotBefore: input.embedNotBefore,
    });
    return sessionIds;
  }
}

@Module({
  imports: [IdentityModule, SharesModule],
  providers: [BrowserKillContainment],
  exports: [BrowserKillContainment],
})
export class BrowserKillContainmentModule {}
