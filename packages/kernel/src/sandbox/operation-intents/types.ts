import type { OperationRules, SandboxHandle, ToolErrorKind } from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { SandboxOperationIntentsTable } from "../../db/kernel-schema.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { ExecutionClaim } from "../../runtime/run-execution.js";
import type { SandboxOperationAuthority } from "../operation-authority.js";
import type { OperationPayloads } from "../operation-payloads.js";
import type { PermissionAuthorityEpochStore } from "../permission-authority-epochs.js";
import type { PermissionAuthorityLock } from "../permission-authority-lock.js";

export const OPERATION_RECONCILE = "sandbox-operation-reconcile";

/**
 * The owed revocation of one crashed holder's intents (`revokeHolders`), written before its holder
 * record is forgotten, under the job id `sandbox-holder-revoke-<deviceId>-<token>`.
 */
export const HOLDER_REVOKE = "sandbox-holder-revoke";

/**
 * Why a revoked background launch ended (`lost_reason`; `lostReasonText` renders it): its launch
 * was revoked before its start was confirmed (the replica starting it stopped, or its instance was
 * cleaned up). The process may have started; its exact revoke stays owed.
 */
export const REVOKED_LAUNCH_REASON = "launch_revoked";

/** The instance whose operations an exact cleanup covers: its provider and generation. */
export interface RevokedIncarnation {
  provider: string;
  generation: string;
}

export type OperationIntent = Selectable<SandboxOperationIntentsTable>;

/** Supplied only by the executing tool worker, never tool/model arguments. */
export interface OperationInvocation {
  claim: ExecutionClaim;
  callId: string;
  ordinal: number;
  deadlineMs: number;
}

/** Called after locking authority, before persisting or returning the rules. */
export type VerifyPublication = (rules: OperationRules) => Promise<OperationRules>;

export interface OperationInstance {
  verifyPublication: VerifyPublication;
  provider: string;
  providerVersion: string;
  handle: SandboxHandle;
  generation: string;
}

/**
 * A definite failure recorded as an operation's result: `denied` and `unsupported` refusals,
 * `not_sent` (the request was refused before it was sent, its connection changed:
 * `DeviceRequestNotSentError`), which is never an unknown outcome either, and `failed`: the
 * provider's own typed answer that the operation finished and failed (a `ToolError`, #903),
 * replayed as that `ToolError` with its `toolKind`.
 */
export type OperationFailureKind = "denied" | "unsupported" | "not_sent" | "failed";

export interface OperationFailure {
  kind: OperationFailureKind;
  message: string;
  /** The answered `ToolError`'s kind (`failed` only). */
  toolKind?: ToolErrorKind;
}

export type ResolvedInvocation = Awaited<
  ReturnType<SandboxOperationAuthority["resolveInvocation"]>
>;

export type ResolvedAdmission = ResolvedInvocation & {
  deadline: number;
  machine: string | null;
};

/**
 * Live adapter exposing `SandboxOperationIntents` dependencies and spied method seams to
 * submodules. Cross-method calls route through `this` on the service instance so `@Transactional`
 * boundaries and `vi.spyOn` test seams keep working identically.
 */
export interface OperationIntentsHost {
  readonly db: KernelDb;
  readonly txHost: TransactionHost;
  readonly locks: PermissionAuthorityLock;
  readonly epochs: PermissionAuthorityEpochStore;
  readonly authority: SandboxOperationAuthority;
  readonly outbox: OutboxService;
  readonly payloads: OperationPayloads;

  needsReplacement(orgId: string, deviceId: string, createdAt: Date): Promise<boolean>;
  confirmedDestruction(row: OperationIntent): Promise<boolean>;
  legacyEnrollment(row: OperationIntent): Promise<boolean>;
  originalHandle(row: OperationIntent): Promise<SandboxHandle>;
}
