import { Inject, Injectable } from "@nestjs/common";
import { OwnerLock } from "../devices/owner-lock.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { OrgLock } from "../orgs/org-lock.js";
import { PermissionAuthorityEpochStore } from "../sandbox/permission-authority-epochs.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import type { RestartGatewayHost } from "./gateway/restart-gateway.js";

@Injectable()
export class GatewayRestarts implements RestartGatewayHost {
  constructor(
    @Inject(OutboxService) readonly outbox: OutboxService,
    @Inject(KernelDb) readonly db: KernelDb,
    @Inject(TransactionHost) readonly transactions: TransactionHost,
    @Inject(OrgLock) readonly orgs: OrgLock,
    @Inject(OwnerLock) readonly owners: OwnerLock,
    @Inject(PermissionAuthorityEpochStore) readonly epochs: PermissionAuthorityEpochStore,
    @Inject(PermissionConfigPublication) readonly publication: PermissionConfigPublication,
  ) {}
}
