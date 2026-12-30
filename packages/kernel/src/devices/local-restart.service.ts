import { Inject, Injectable } from "@nestjs/common";
import {
  cancelRestartReview,
  confirmRestartReview,
  openRestartReview,
} from "../device-access/restart/review.js";
import { readRestartStatus } from "../device-access/restart/status.js";
import { DeviceTargets } from "../dial-in/targets.js";
import type { Principal } from "../identity/principal.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { OrgLock } from "../orgs/org-lock.js";
import { PermissionAuthorityEpochStore } from "../sandbox/permission-authority-epochs.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { staleDecision } from "./owner-consent.js";
import { OwnerLock } from "./owner-lock.js";

@Injectable()
export class LocalRestartService {
  constructor(
    @Inject(KernelDb) readonly db: KernelDb,
    @Inject(TransactionHost) readonly transactions: TransactionHost,
    @Inject(OutboxService) readonly outbox: OutboxService,
    @Inject(OrgLock) readonly orgs: OrgLock,
    @Inject(OwnerLock) readonly owners: OwnerLock,
    @Inject(PermissionConfigPublication) readonly publication: PermissionConfigPublication,
    @Inject(PermissionAuthorityEpochStore) readonly epochs: PermissionAuthorityEpochStore,
    @Inject(DeviceTargets) readonly targets: DeviceTargets,
  ) {}

  status(p: Principal, deviceId: string) {
    return readRestartStatus(this, p, deviceId);
  }

  // Each review operation starts its own transaction after checking the session
  // principal. Surface stale results only after invalidations have committed.
  async review(p: Principal, deviceId: string) {
    const view = await openRestartReview(this, p, deviceId);
    if (!view) throw staleDecision();
    return view;
  }
  async confirm(p: Principal, deviceId: string, reviewId: string) {
    if (!(await confirmRestartReview(this, p, deviceId, reviewId))) throw staleDecision();
    return { state: "confirming" as const };
  }
  async cancel(p: Principal, deviceId: string, reviewId: string) {
    if (!(await cancelRestartReview(this, p, deviceId, reviewId))) throw staleDecision();
  }
}
