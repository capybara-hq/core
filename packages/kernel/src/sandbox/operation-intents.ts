import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { ExecPresentation } from "./held-operations.js";
import type { KernelReadInvocation, KernelReadMethod } from "./kernel-read.js";
import type { SandboxAuthorityOperation } from "./operation-authority.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import {
  browseAdmission,
  kernelReadAdmission,
  preparationAdmission,
  readRulesAdmission,
} from "./operation-intents/admission.js";
import {
  hasConfirmedDestruction,
  hasLegacyEnrollment,
  instanceNeedsReplacement,
  recordInstanceDestruction,
  resolveOriginalHandle,
  retireDestroyedIntent,
  verifyIntentReply,
} from "./operation-intents/destruction.js";
import { beginOperation, checkCommandDispatch } from "./operation-intents/dispatch.js";
import {
  acknowledgeBackgroundIntent,
  deferIntentAttempt,
  expireIntentPayload,
  loadIntentResult,
  markIntentUnknown,
  type RecoverCommandKey,
  readIntent,
  readIntentByTag,
  recoverCommandIntent,
  settleIntent,
} from "./operation-intents/outcomes.js";
import {
  abandonIntent,
  acknowledgeIntentRevocation,
  adoptOwedStopIntent,
  listOwedRevocations,
  oweHolderRevocations,
  oweKillIntents,
  requeueOverdueStops,
  revokeHolderIntents,
  revokeIncarnationIntents,
} from "./operation-intents/revocation.js";
import type {
  OperationInstance,
  OperationIntent,
  OperationIntentsHost,
  OperationInvocation,
  RevokedIncarnation,
  VerifyPublication,
} from "./operation-intents/types.js";
import { OperationPayloads } from "./operation-payloads.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import type { SandboxUseContext } from "./use-context.js";

export { launchRefusedText, operationIdFor, operationResult } from "./operation-intents/results.js";
export {
  HOLDER_REVOKE,
  OPERATION_RECONCILE,
  type OperationFailure,
  type OperationFailureKind,
  type OperationInstance,
  type OperationIntent,
  type OperationInvocation,
  REVOKED_LAUNCH_REASON,
  type RevokedIncarnation,
} from "./operation-intents/types.js";
export { OPERATION_REVOKE } from "./operation-revoke.js";

/** No provider effects occur in this service. Each public mutation owns its transaction. */
@Injectable()
export class SandboxOperationIntents {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(SandboxOperationAuthority) private readonly authority: SandboxOperationAuthority,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OperationPayloads) private readonly payloads: OperationPayloads,
  ) {}

  /** Live adapter for submodules; reads dependencies lazily and routes seams through `this`. */
  private host(): OperationIntentsHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get txHost() {
        return self.txHost;
      },
      get locks() {
        return self.locks;
      },
      get epochs() {
        return self.epochs;
      },
      get authority() {
        return self.authority;
      },
      get outbox() {
        return self.outbox;
      },
      get payloads() {
        return self.payloads;
      },
      needsReplacement: (orgId, deviceId, createdAt) =>
        self.needsReplacement(orgId, deviceId, createdAt),
      confirmedDestruction: (row) => self.confirmedDestruction(row),
      legacyEnrollment: (row) => self.legacyEnrollment(row),
      originalHandle: (row) => self.originalHandle(row),
    };
  }

  async read(id: string): Promise<OperationIntent> {
    return readIntent(this.host(), id);
  }

  @Transactional({ propagation: "requires_new" })
  async browse(
    ctx: { orgId: string; deviceId: string; accountId: string },
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
    narrow?: { readRoots: readonly string[] },
  ) {
    return browseAdmission(this.host(), ctx, signal, verifyPublication, narrow);
  }

  @Transactional({ propagation: "requires_new" })
  async preparation(
    ctx: SandboxUseContext,
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
  ) {
    return preparationAdmission(this.host(), ctx, signal, verifyPublication);
  }

  @Transactional({ propagation: "requires_new" })
  async kernelRead(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
    method: KernelReadMethod,
    path: string,
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
  ) {
    return kernelReadAdmission(this.host(), ctx, read, method, path, signal, verifyPublication);
  }

  @Transactional({ propagation: "requires_new" })
  async readRules(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    method: SandboxAuthorityOperation,
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
  ) {
    return readRulesAdmission(this.host(), ctx, i, method, signal, verifyPublication);
  }

  /**
   * Lock live authority through dispatch commit. Only the inserting transaction may send the
   * command. A duplicate call, even on the same execution claim, can only read its outcome.
   */
  @Transactional({ propagation: "requires_new" })
  async begin(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    instance: OperationInstance,
    operation: "exec" | "backgroundStart" | "writeFile",
    input: unknown,
    holder: string,
    signal: AbortSignal,
  ) {
    return beginOperation(this.host(), ctx, i, instance, operation, input, holder, signal);
  }

  /**
   * Admission commits before provider I/O. A withdrawal may win that gap. Recheck
   * the exact command and its original grant, never substitute a new auto decision.
   */
  @Transactional({ propagation: "requires_new" })
  async checkCommandDispatch(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    row: OperationIntent,
    source: "auto" | "once",
    signal: AbortSignal,
  ) {
    return checkCommandDispatch(this.host(), ctx, i, row, source, signal);
  }

  @Transactional({ propagation: "requires_new" })
  async acknowledgeBackground(row: OperationIntent, startedAt: string | null): Promise<void> {
    return acknowledgeBackgroundIntent(this.host(), row, startedAt);
  }

  @Transactional({ propagation: "requires_new" })
  async settle(
    row: OperationIntent,
    result: unknown,
    presentation?: ExecPresentation,
  ): Promise<void> {
    return settleIntent(this.host(), row, result, presentation);
  }

  /** Recover only the admitted Bash call. No provider, instance or current grant is needed. */
  async recoverCommand(key: RecoverCommandKey) {
    return recoverCommandIntent(this.host(), key);
  }

  async result(row: OperationIntent): Promise<unknown> {
    return loadIntentResult(this.host(), row);
  }

  @Transactional({ propagation: "requires_new" })
  async unknown(row: OperationIntent): Promise<void> {
    return markIntentUnknown(this.host(), row);
  }

  @Transactional({ propagation: "requires_new" })
  async defer(row: OperationIntent, revoke: boolean): Promise<void> {
    return deferIntentAttempt(this.host(), row, revoke);
  }

  /** A lost job and a command that exhausted its retries are both still owed. */
  async requeueStops(signal?: AbortSignal) {
    return requeueOverdueStops(this.host(), signal);
  }

  /** A tag status cannot prove that a delayed start is fenced. Owe a tombstone as well. */
  @Transactional({ propagation: "requires_new" })
  async abandon(row: OperationIntent): Promise<void> {
    return abandonIntent(this.host(), row);
  }

  /** Joins the revoking transaction, under the grant writer's exclusive lock. */
  @Transactional({ propagation: "mandatory" })
  async oweKill(input: {
    orgId: string;
    deviceId: string;
    tags: readonly string[] | "all";
    reason: string;
  }) {
    return oweKillIntents(this.host(), input);
  }

  /** Never resume or reuse an instance with unaddressable or retired work. */
  async needsReplacement(orgId: string, deviceId: string, createdAt: Date) {
    return instanceNeedsReplacement(this.host(), orgId, deviceId, createdAt);
  }

  /** Only a fenced destruction of this exact cloud generation proves termination. */
  async confirmedDestruction(row: OperationIntent) {
    return hasConfirmedDestruction(this.host(), row);
  }

  // Called after the conditional journal update, in the same receipt transaction.
  // Destruction closes the obligation without proving the command ever exited.
  @Transactional({ propagation: "mandatory" })
  async retireDestroyed(row: OperationIntent) {
    return retireDestroyedIntent(this.host(), row);
  }

  async legacyEnrollment(row: OperationIntent) {
    return hasLegacyEnrollment(this.host(), row);
  }

  /** Only a matching current enrollment can answer for a dial-in command. */
  async originalHandle(row: OperationIntent) {
    return resolveOriginalHandle(this.host(), row);
  }

  /** A replacement may answer an in-flight call with a tombstone for a tag it never saw. */
  async verifyReply(row: OperationIntent) {
    return verifyIntentReply(this.host(), row);
  }

  async byTag(orgId: string, deviceId: string, tag: string) {
    return readIntentByTag(this.host(), orgId, deviceId, tag);
  }

  @Transactional({ propagation: "requires_new" })
  async acknowledgeRevocation(
    row: OperationIntent,
    proof?: "stopped",
    finish?: () => Promise<void>,
    // Only DB checks against the locked source. A failure rolls back the receipt too.
    verifyStop?: () => Promise<void>,
  ) {
    return acknowledgeIntentRevocation(this.host(), row, proof, finish, verifyStop);
  }

  /** Keep the consumed ID/hash and cleanup obligations; expired bytes cannot authorize replay. */
  @Transactional({ propagation: "requires_new" })
  async expirePayload(id: string, orgId: string): Promise<void> {
    return expireIntentPayload(this.host(), id, orgId);
  }

  /**
   * Owes the revocation of crashed holders' intents durably (permission runtime cutover B-1): one
   * outbox row per token under a deterministic job id, committed before the caller forgets the
   * holder records, so a revocation that then fails inline is retried by a worker. Two acquirers
   * that saw the same dead token owe one job.
   */
  @Transactional({ propagation: "requires_new" })
  async oweHolderRevocations(deviceId: string, tokens: readonly string[]): Promise<void> {
    return oweHolderRevocations(this.host(), deviceId, tokens);
  }

  /** Cleanup association only: a claimed dead holder can never authorize dispatch. */
  @Transactional({ propagation: "requires_new" })
  async revokeHolders(
    deviceId: string,
    tokens: readonly string[],
    expectedOrgId?: string,
  ): Promise<void> {
    return revokeHolderIntents(this.host(), deviceId, tokens, expectedOrgId);
  }

  /**
   * The exact cleanup of an incarnation nobody else holds (the caller has its exclusive lifecycle
   * lease: a resume from `suspended`, a failed limits change, a quarantine), replacing the broad
   * `killAll`: every admitted, dispatching and started-or-unknown intent of that instance
   * generation. Under the exclusive lease none of them has a live dispatcher (a shared holder can
   * not exist), including a crashed replica's whose holder record expired or was never written.
   * An acknowledged background task (`background-running`) keeps its starting grant.
   */
  @Transactional({ propagation: "requires_new" })
  async revokeIncarnation(deviceId: string, instance: RevokedIncarnation): Promise<void> {
    return revokeIncarnationIntents(this.host(), deviceId, instance);
  }

  /** Confirmed destruction wakes exact revokes even after a device deletion stopped their retries. */
  @Transactional({ propagation: "requires_new" })
  async recordDestruction(
    orgId: string,
    deviceId: string,
    instance: RevokedIncarnation,
  ): Promise<void> {
    return recordInstanceDestruction(this.host(), orgId, deviceId, instance);
  }

  async owedRevocations(deviceId: string, instance: RevokedIncarnation, limit?: number) {
    return listOwedRevocations(this.host(), deviceId, instance, limit);
  }

  /** A person's or tool's stop can outlive the replica which first tried it. */
  @Transactional()
  async adoptOwedStop(row: OperationIntent): Promise<boolean> {
    return adoptOwedStopIntent(this.host(), row);
  }
}
