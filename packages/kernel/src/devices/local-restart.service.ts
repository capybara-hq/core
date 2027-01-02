import { LOCAL_RESTART_MAX_FRAME_BYTES } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { abandonRestart } from "../device-access/restart/abandon.js";
import { ownerRestartEnabled, prepareRestartIntent } from "../device-access/restart/intent.js";
import { checkRestartReadiness } from "../device-access/restart/readiness.js";
import { requestRestartRecheck } from "../device-access/restart/recheck.js";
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

// Keep every owner operation closed until eligibility and confirmation ship together.
function requireOwnerRestart() {
  if (!ownerRestartEnabled()) throw staleDecision();
}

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

  async status(p: Principal, deviceId: string) {
    if (!ownerRestartEnabled()) return { state: "none" as const };
    return readRestartStatus(this, p, deviceId);
  }

  async prepare(p: Principal, deviceId: string) {
    requireOwnerRestart();
    const intent = await prepareRestartIntent(this, p, deviceId);
    if (!intent) throw staleDecision();
    return intent;
  }

  async check(p: Principal, deviceId: string, snapshotId: string) {
    requireOwnerRestart();
    const result = await checkRestartReadiness(this, p, deviceId, snapshotId);
    if (!result) throw staleDecision();
    return result;
  }

  async recheck(p: Principal, deviceId: string, snapshotId: string, phase: "prepare" | "observe") {
    requireOwnerRestart();
    if (!(await requestRestartRecheck(this, p, deviceId, snapshotId, phase))) throw staleDecision();
  }

  async abandon(p: Principal, deviceId: string, snapshotId: string) {
    requireOwnerRestart();
    // Cancellation owes delivery even when the device is disconnected. The
    // codec limit here sizes stored material; dispatch checks the actual link.
    const host = { ...this, maxBytes: LOCAL_RESTART_MAX_FRAME_BYTES };
    if (!(await abandonRestart(host, p, deviceId, snapshotId))) throw staleDecision();
  }

  // Each review operation starts its own transaction after checking the session
  // principal. Surface stale results only after invalidations have committed.
  async review(p: Principal, deviceId: string) {
    requireOwnerRestart();
    const view = await openRestartReview(this, p, deviceId);
    if (!view) throw staleDecision();
    return view;
  }
  async confirm(p: Principal, deviceId: string, reviewId: string) {
    requireOwnerRestart();
    if (!(await confirmRestartReview(this, p, deviceId, reviewId))) throw staleDecision();
    return { state: "confirming" as const };
  }
  async cancel(p: Principal, deviceId: string, reviewId: string) {
    requireOwnerRestart();
    if (!(await cancelRestartReview(this, p, deviceId, reviewId))) throw staleDecision();
  }
}
