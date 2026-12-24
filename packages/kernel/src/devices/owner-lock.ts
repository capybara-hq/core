import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLock } from "../orgs/org-lock.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { deviceNotFound } from "./errors.js";
import type { DeviceOwner } from "./owner-consent.js";

@Injectable()
export class OwnerLock {
  constructor(
    @Inject(DeviceProviders) private readonly providers: DeviceProviders,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgs: OrgLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}
  async declarations({ orgId, deviceId }: DeviceOwner) {
    const row = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!row?.provider) throw deviceNotFound();
    const declarations = this.providers.declarations(row.provider);
    if (!declarations.owner) throw deviceNotFound();
    return declarations;
  }
  @Transactional({ propagation: "mandatory" })
  async lock({ orgId, accountId, deviceId }: DeviceOwner, includeRevoked = false) {
    await this.orgs.lockAndAuthorize(orgId, accountId, "approvals.decide");
    const device = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!device) throw deviceNotFound();
    await this.ceilings.lock({ orgId, deviceId }, "device");
    return this.db
      .selectFrom("device_machines")
      .select([
        "id",
        "account_id",
        "revoked_at",
        "legacy_settlement_fence",
        sql<boolean>`legacy_retirement IS NOT NULL`.as("archived"),
        sql<string | null>`legacy_retirement->>'fence'`.as("archivedFence"),
        sql<boolean>`coalesce(debt_snapshot LIKE 'complete:%', false)`.as("completed"),
        "legacy_settlement_boot_id",
        "consent",
        "consent_revision",
        "pending_ceiling_reductions",
      ])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .$if(!includeRevoked, (q) =>
        q.where((eb) =>
          eb.or([eb("revoked_at", "is", null), eb("legacy_settlement_fence", "is not", null)]),
        ),
      )
      .orderBy("id")
      .forUpdate()
      .execute();
  }
}
