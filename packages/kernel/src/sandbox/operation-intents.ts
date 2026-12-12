import { createHash, randomUUID } from "node:crypto";
import {
  outsideSandboxConsentOf,
  parseSandboxBrowseScope,
  parseSandboxExecutionRef,
  parseSandboxOperationScope,
  type SandboxExecutionRef,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  signedApprovalRefusalOf,
  ToolError,
  type ToolErrorKind,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Expression, ExpressionBuilder, Selectable, SqlBool } from "kysely";
import { sql } from "kysely";
import {
  OutsideExecSubjectMismatch,
  type OutsideSandboxExec,
  outsideExecSubject,
} from "../background/launch.js";
import { STOP_CLAIM_TTL_MS } from "../background/store.js";
import { EventLog } from "../conversations/event-log.js";
import type { KernelDatabase, SandboxOperationIntentsTable } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { ExecutionClaim } from "../runtime/run-execution.js";
import { coversExpansion } from "../signing/live-delegation.js";
import { ProjectWriteRefusal } from "../signing/project-signature-state.js";
import type { ManagedStartArgs } from "./held-operations.js";
import type { KernelReadInvocation, KernelReadMethod } from "./kernel-read.js";
import type { SandboxAuthorityOperation } from "./operation-authority.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import {
  describeOperationPayload,
  OperationPayloads,
  payloadReference,
} from "./operation-payloads.js";
import {
  MANAGED_REVOKE_ATTEMPTS,
  OPERATION_REVOKE,
  type ResumeStopProof,
} from "./operation-revoke.js";
import { outsideSandboxConsentText } from "./outside-consent-text.js";
import {
  authorityVectorFor,
  PermissionAuthorityEpochStore,
} from "./permission-authority-epochs.js";
import { type AuthoritySubject, PermissionAuthorityLock } from "./permission-authority-lock.js";
import { permissionScopeHash } from "./permission-facts.js";
import { DeviceRequestNotSentError } from "./request-not-sent.js";
import { withinDirectory } from "./review/permission-candidate.js";
import { SIGNATURE_REFUSAL_TEXT } from "./signature-refusal-text.js";
import type { SandboxUseContext } from "./use-context.js";

export class PermissionAdmissionStale extends Error {}

export const OPERATION_RECONCILE = "sandbox-operation-reconcile";
export { OPERATION_REVOKE } from "./operation-revoke.js";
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

type RevocationRetry = { row: OperationIntent; exhausted: () => Promise<void> } | { retry: number };
/** Supplied only by the executing tool worker, never tool/model arguments. */
export interface OperationInvocation {
  claim: ExecutionClaim;
  callId: string;
  ordinal: number;
  deadlineMs: number;
}
export interface OperationInstance {
  provider: string;
  providerVersion: string;
  generation: string;
}
/**
 * The task fields a backgroundStart's dispatch binds: the reservation persisted before dispatch
 * must match the exact start input, so the stable input hash covers the artifact and deadlines.
 */
export interface BackgroundDispatchBinding {
  taskId: string;
  workingRoot: string;
  outputPath: string;
  retainUntilMs: number;
  /** The held instance's handle id; the typed start result must name it. */
  instanceId: string;
}
/** What acknowledging a start did: live running authority, or an owed exact cancellation. */
export type BackgroundAcknowledgement = "acknowledged" | "cancel-pending";
const stopClaimed = sql<boolean>`(stopping_at IS NOT NULL AND stopping_at >= now() - ${STOP_CLAIM_TTL_MS}::integer * interval '1 millisecond')`;
/** A live stop claim, or a recorded cancellation request (it outlives the claim's TTL). */
const stopRequested = sql<boolean>`(${stopClaimed} OR cancel_requested_at IS NOT NULL)`;
/** {@link stopRequested} for a task row already read. */
const stopRequestedOf = (task: {
  stopping_at: Date | null;
  cancel_requested_at: Date | null;
}): boolean =>
  task.cancel_requested_at !== null ||
  (task.stopping_at !== null && task.stopping_at.getTime() >= Date.now() - STOP_CLAIM_TTL_MS);
export function operationIdFor(
  i: Pick<OperationInvocation, "callId" | "ordinal"> & { claim: Pick<ExecutionClaim, "runId"> },
): string {
  return createHash("sha256")
    .update(JSON.stringify([i.claim.runId, i.callId, i.ordinal]))
    .digest("hex");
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
  consentOffered?: boolean;
  kind: OperationFailureKind;
  message: string;
  /** The answered `ToolError`'s kind (`failed` only). */
  toolKind?: ToolErrorKind;
}
/**
 * Why a managed background start was refused, as `background_tasks.lost_reason` keeps it after
 * `launch refused: ` (TaskOutput, TaskList, the HTTP task view and the Platform tool show it):
 * kernel text by the failure's kind only, never the provider's own message, which stays in the
 * operation's recorded result and the dispatcher's log.
 */
export function launchRefusedText(
  kind: OperationFailureKind | undefined,
  message?: string,
  consentOffered = false,
): string {
  // the machine owner's consent refusal: its reason's text, read from the head only (#1556 e2)
  const denial =
    kind === "denied" && message !== undefined ? new SandboxScopeDeniedError(message) : undefined;
  const signature = signedApprovalRefusalOf(denial);
  if (signature) return SIGNATURE_REFUSAL_TEXT[signature.reason];
  const consent = outsideSandboxConsentOf(denial);
  if (consent) return outsideSandboxConsentText(consent, consentOffered);
  switch (kind) {
    case "not_sent":
      return "the device's machine reconnected before the start was sent; retry the call";
    case "denied":
      return "the command or its output file is outside what this conversation may use on the device; choose a working directory this conversation may write to";
    case "unsupported":
      return "the device refused it because it cannot enforce its sandbox limits; ask the device's owner to update its device program (or a super admin to update its device plugin), or continue without the device";
    case "failed":
      return "the device answered that the start failed; check the command and its working directory, then retry the call";
    default:
      return "the device refused the start; check that the device is connected, then retry the call";
  }
}
export function operationResult(value: unknown): unknown {
  if (value && typeof value === "object" && "$expired" in value)
    throw new SandboxOperationOutcomeUnknownError(
      "The retained operation result has expired; this consumed identity cannot run again",
    );
  if (value && typeof value === "object" && "$failure" in value) {
    const f = (value as { $failure: OperationFailure }).$failure;
    if (f.kind === "denied") {
      const refused = new SandboxScopeDeniedError(f.message);
      throw f.consentOffered ? Object.assign(refused, { outsideConsentOffered: true }) : refused;
    }
    if (f.kind === "not_sent") throw new DeviceRequestNotSentError(f.message);
    if (f.kind === "unsupported") throw new SandboxPermissionUnsupportedError(f.message);
    if (f.kind === "failed") throw new ToolError(f.message, { kind: f.toolKind ?? "error" });
  }
  return hydrateOperationBytes(value);
}
function hydrateOperationBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(hydrateOperationBytes);
  if (value && typeof value === "object") {
    if ("$bytes" in value && typeof value.$bytes === "string" && Object.keys(value).length === 1)
      return new Uint8Array(Buffer.from(value.$bytes, "base64"));
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, hydrateOperationBytes(v)]),
    );
  }
  return value;
}
const subjectOf = (r: OperationIntent): AuthoritySubject => ({
  orgId: r.org_id,
  deviceId: r.device_id,
  ...(r.root_conversation_id ? { rootConversationId: r.root_conversation_id } : {}),
});
const denied = (message: string): never => {
  throw new SandboxScopeDeniedError(message);
};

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
    @Inject(EventLog) private readonly events: Pick<EventLog, "publishChanged">,
  ) {}
  @Transactional({ propagation: "requires_new" })
  async auditSignatureRefusal(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
    error: unknown,
  ) {
    const refusal = signedApprovalRefusalOf(error);
    if (!refusal) return;
    await audit(this.db.db, {
      orgId: ctx.orgId,
      target: ctx.deviceId,
      actorAccountId: ctx.actor.accountId,
      action: "device.signature_refused",
      detail: { ...refusal, operationId: operationIdFor(invocation), source: "admission" },
    });
  }

  /** Current run claim plus its actual tool_call_started row authorize an internal invocation identity. */
  private async assertClaim(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
  ): Promise<void> {
    const c = invocation.claim;
    if (
      !Number.isSafeInteger(invocation.ordinal) ||
      invocation.ordinal < 0 ||
      c.orgId !== ctx.orgId ||
      c.conversationId !== ctx.holderConversationId ||
      c.runId !== ctx.actor.runId
    )
      denied("Operation invocation does not match its executing run");
    const run = await this.db
      .selectFrom("runs")
      .select(["execution_id", "trigger_account_id", "status"])
      .where("id", "=", c.runId)
      .where("conversation_id", "=", c.conversationId)
      .forShare()
      .executeTakeFirst();
    if (
      !run ||
      run.execution_id !== c.executionId ||
      run.trigger_account_id !== ctx.actor.accountId ||
      run.status !== "running"
    )
      denied("The tool execution claim is no longer current");
    // org-filter: c.conversationId is the fenced run's conversation in ctx.orgId
    const call = await this.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", c.conversationId)
      .where("run_id", "=", c.runId)
      .where("type", "=", "tool_call_started")
      .where(sql<string>`payload->>'callId'`, "=", invocation.callId)
      .executeTakeFirst();
    if (!call) denied("The operation has no recorded tool invocation");
  }
  @Transactional({ propagation: "requires_new" })
  async pending(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
    instance: OperationInstance,
    method: SandboxAuthorityOperation,
    input: unknown,
    holderTag: string,
    signal: AbortSignal,
  ): Promise<OperationIntent> {
    signal.throwIfAborted();
    const id = operationIdFor(invocation);
    const described = describeOperationPayload(input);
    const payload = payloadReference("input", described);
    const hash = permissionScopeHash({ method, inputDigest: described.digest });
    const previous = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", ctx.orgId)
      .executeTakeFirst();
    if (previous) {
      this.assertIdentity(previous, ctx, instance, method, hash);
      if (
        previous.state === "pending" &&
        (previous.execution_id !== invocation.claim.executionId ||
          previous.deadline.getTime() <= Date.now())
      )
        denied("Pending operation claim changed or admission deadline elapsed");
      if (previous.state !== "pending") {
        await this.locks.acquire(subjectOf(previous), { kind: "admit" });
        await this.assertClaim(ctx, invocation);
        return previous;
      }
    }
    // resolve joins this transaction and holds every shared ancestor through the insert commit.
    const {
      scope: resolved,
      permissionGrantId,
      delegatedOutsideSubject,
      grantedHosts,
      executionGrants,
      projectWriteAuthority,
    } = await this.authority.resolveInvocation(
      ctx,
      method,
      { runId: invocation.claim.runId, callId: invocation.callId },
      signal,
    );
    if (
      projectWriteAuthority &&
      method === "writeFile" &&
      typeof input === "object" &&
      input !== null &&
      "path" in input &&
      typeof input.path === "string" &&
      withinDirectory(input.path, projectWriteAuthority.path) &&
      resolved.rules?.writeRoots !== "instance" &&
      !resolved.rules?.writeRoots.some((root) => withinDirectory(input.path as string, root))
    ) {
      throw new ProjectWriteRefusal(projectWriteAuthority);
    }
    if (resolved.rules?.outsideSandbox) {
      const args = input as OutsideSandboxExec &
        Pick<ManagedStartArgs, "taskId" | "outputPath" | "retainUntilMs">;
      const subject = await outsideExecSubject({
        ...args,
        ...(method === "backgroundStart" && {
          background: {
            taskId: args.taskId,
            outputPath: args.outputPath,
            retainUntilMs: args.retainUntilMs,
          },
        }),
      });
      if (
        !resolved.rules.approvals?.some(
          (approval) =>
            (approval.statement.kind === "outside-sandbox" &&
              approval.statement.subject === subject) ||
            (subject === delegatedOutsideSubject &&
              coversExpansion(approval, true, { writeDirectories: [], hosts: [] })),
        )
      )
        throw new OutsideExecSubjectMismatch();
    }
    await this.assertClaim(ctx, invocation);
    if (resolved.rootConversationId !== invocation.claim.rootId)
      denied("The operation root no longer matches the execution claim");
    const deadline = Math.min(
      resolved.admitBeforeMs,
      invocation.deadlineMs,
      previous?.deadline.getTime() ?? Infinity,
    );
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
      denied("Operation admission deadline elapsed");
    const scope = parseSandboxOperationScope({
      ...resolved,
      operationId: id,
      tag: id,
      admitBeforeMs: deadline,
    });
    // a device with an owner (its scope carries rules) binds no platform or org epoch
    const vector = authorityVectorFor(
      await this.epochs.readLocked({
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        rootConversationId: scope.rootConversationId,
      }),
      scope.rules !== undefined,
    );
    await this.db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: id,
        org_id: ctx.orgId,
        account_id: ctx.actor.accountId,
        device_id: ctx.deviceId,
        root_conversation_id: scope.rootConversationId,
        conversation_id: ctx.holderConversationId,
        run_id: invocation.claim.runId,
        call_id: invocation.callId,
        ordinal: invocation.ordinal,
        method,
        input_hash: hash,
        permission_grant_id: permissionGrantId,
        granted_hosts: JSON.stringify(grantedHosts),
        execution_grants: executionGrants === null ? null : JSON.stringify(executionGrants),
        admission_hash: permissionScopeHash({
          method,
          inputDigest: described.digest,
          scope,
          executionGrants,
        }),
        input: payload,
        scope: JSON.stringify(scope),
        epochs: JSON.stringify(vector),
        provider: instance.provider,
        provider_version: instance.providerVersion,
        instance_generation: instance.generation,
        deadline: new Date(deadline),
        retain_until: new Date(deadline + 86_400_000),
        execution_id: invocation.claim.executionId,
        holder_token: holderTag,
      })
      .onConflict((oc) => oc.column("operation_id").doNothing())
      .execute();
    if (previous?.state === "pending")
      await this.db
        .updateTable("sandbox_operation_intents")
        .set({
          input: payload,
          scope: JSON.stringify(scope),
          permission_grant_id: permissionGrantId,
          granted_hosts: JSON.stringify(grantedHosts),
          execution_grants: executionGrants === null ? null : JSON.stringify(executionGrants),
          admission_hash: permissionScopeHash({
            method,
            inputDigest: described.digest,
            scope,
            executionGrants,
          }),
          epochs: JSON.stringify(vector),
          deadline: new Date(deadline),
          retain_until: new Date(deadline + 86_400_000),
          updated_at: new Date(),
        })
        .where("operation_id", "=", id)
        .where("org_id", "=", ctx.orgId)
        .where("state", "=", "pending")
        .execute();
    const row = await this.read(id);
    this.assertIdentity(row, ctx, instance, method, hash);
    if (row.state === "pending") await this.payloads.save(id, "input", input, described);
    await this.scheduleExpiry(row);
    return row;
  }
  /** Owner-native reads have their own admission, without a manufactured conversation or run. */
  @Transactional({ propagation: "requires_new" })
  async admitBrowse(
    ctx: { orgId: string; deviceId: string; accountId: string },
    instance: OperationInstance,
    method: "stat" | "list" | "scan",
    input: unknown,
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ): Promise<OperationIntent> {
    const { scope, owner } = await this.authority.resolveBrowseAdmission(ctx, signal, narrow);
    const described = describeOperationPayload(input);
    const payload = payloadReference("input", described);
    // a device with an owner binds no platform or org epoch: no platform or org setting reaches
    // its browse (`reachNarrowed`)
    const vector = authorityVectorFor(
      await this.epochs.readLocked({ orgId: ctx.orgId, deviceId: ctx.deviceId }),
      owner,
    );
    const row = await this.db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: scope.operationId,
        org_id: ctx.orgId,
        account_id: ctx.accountId,
        device_id: ctx.deviceId,
        root_conversation_id: null,
        conversation_id: null,
        run_id: null,
        call_id: null,
        ordinal: 0,
        method,
        input_hash: permissionScopeHash({ method, inputDigest: described.digest }),
        admission_hash: permissionScopeHash({ method, inputDigest: described.digest, scope }),
        input: payload,
        scope: JSON.stringify(scope),
        epochs: JSON.stringify(vector),
        provider: instance.provider,
        provider_version: instance.providerVersion,
        instance_generation: instance.generation,
        deadline: new Date(scope.admitBeforeMs),
        retain_until: new Date(scope.admitBeforeMs + 86_400_000),
        state: "admitted",
        execution_id: scope.operationId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${row.operation_id}`,
      data: { operationId: row.operation_id },
      orgId: ctx.orgId,
      runAt: row.deadline,
    });
    await this.payloads.save(row.operation_id, "input", input, described);
    await this.scheduleExpiry(row);
    return row;
  }
  /**
   * The run of a kernel read (permission activation L2): the run must still be the claim's
   * execution, triggered by the actor and in the state its purpose reads in, checked in PG under
   * the authority locks the caller already holds. `project_root` reads before its run's first
   * model call (`queued`); `write_base` reads while its run streams a `Write` (`running`);
   * `git_root` reads while its run reviews a call (`running`).
   */
  private async assertKernelReadRun(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
  ): Promise<void> {
    const c = read.claim;
    const status =
      read.purpose === "project_root"
        ? "queued"
        : read.purpose === "write_base" || read.purpose === "git_root"
          ? "running"
          : denied("Unknown kernel read purpose");
    const run = await this.db
      .selectFrom("runs")
      .select(["execution_id", "trigger_account_id", "status"])
      .where("id", "=", c.runId)
      .where("conversation_id", "=", c.conversationId)
      .forShare()
      .executeTakeFirst();
    if (
      !run ||
      run.execution_id !== c.executionId ||
      run.trigger_account_id !== ctx.actor.accountId ||
      run.status !== status
    )
      denied("The kernel read's execution claim is no longer current");
  }
  /**
   * Admits one kernel read (Hook 1), modelled on {@link admitBrowse}: a random operation id per
   * read, so nothing is a consumed identity and a retried run start reads again; the run is
   * recorded for audit (`run_id`, no `call_id`). The scope is the profile scope narrowed to the
   * one path the read may reach (`SandboxOperationAuthority.resolveKernelRead`); the claim is
   * re-checked under the admit lock ({@link assertKernelReadRun}). The read's `holderTag` is its
   * lease token, so a dead holder's read is revoked with the holder.
   */
  @Transactional({ propagation: "requires_new" })
  async admitKernelRead(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
    instance: OperationInstance,
    method: KernelReadMethod,
    input: { path: string },
    holderTag: string,
    signal: AbortSignal,
  ): Promise<OperationIntent> {
    signal.throwIfAborted();
    const c = read.claim;
    if (
      c.orgId !== ctx.orgId ||
      c.conversationId !== ctx.holderConversationId ||
      c.runId !== ctx.actor.runId
    )
      denied("The kernel read does not match its run start");
    // resolve takes the authority locks of the root subject and holds them through the insert
    const scope = await this.authority.resolveKernelRead(ctx, read, method, input.path, signal);
    if (scope.rootConversationId !== c.rootId)
      denied("The kernel read's root no longer matches the execution claim");
    await this.assertKernelReadRun(ctx, read);
    const described = describeOperationPayload(input);
    const payload = payloadReference("input", described);
    // a device with an owner (its scope carries rules) binds no platform or org epoch
    const vector = authorityVectorFor(
      await this.epochs.readLocked({
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        rootConversationId: scope.rootConversationId,
      }),
      scope.rules !== undefined,
    );
    const row = await this.db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: scope.operationId,
        org_id: ctx.orgId,
        account_id: ctx.actor.accountId,
        device_id: ctx.deviceId,
        root_conversation_id: scope.rootConversationId,
        conversation_id: ctx.holderConversationId,
        run_id: c.runId,
        call_id: null,
        ordinal: 0,
        method,
        input_hash: permissionScopeHash({ method, inputDigest: described.digest }),
        admission_hash: permissionScopeHash({ method, inputDigest: described.digest, scope }),
        input: payload,
        scope: JSON.stringify(scope),
        epochs: JSON.stringify(vector),
        provider: instance.provider,
        provider_version: instance.providerVersion,
        instance_generation: instance.generation,
        deadline: new Date(scope.admitBeforeMs),
        retain_until: new Date(scope.admitBeforeMs + 86_400_000),
        state: "admitted",
        execution_id: c.executionId,
        holder_token: holderTag,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${row.operation_id}`,
      data: { operationId: row.operation_id },
      orgId: ctx.orgId,
      runAt: row.deadline,
    });
    await this.payloads.save(row.operation_id, "input", input, described);
    await this.scheduleExpiry(row);
    return row;
  }
  /**
   * Claims an admitted kernel read for dispatch: under the admit lock, the run claim is checked
   * again, the row must be this read's (same actor, conversation, run and execution, no tool
   * call) and still admitted before its deadline, and the authority is resolved again: a scope
   * that changed since admission refuses.
   */
  @Transactional({ propagation: "requires_new" })
  async claimKernelRead(
    ctx: SandboxUseContext,
    read: KernelReadInvocation,
    id: string,
    method: KernelReadMethod,
    input: { path: string },
  ): Promise<OperationIntent> {
    const initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    const c = read.claim;
    await this.assertKernelReadRun(ctx, read);
    const row = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      row.org_id !== ctx.orgId ||
      row.device_id !== ctx.deviceId ||
      row.account_id !== ctx.actor.accountId ||
      row.conversation_id !== ctx.holderConversationId ||
      row.run_id !== c.runId ||
      row.call_id !== null ||
      row.execution_id !== c.executionId ||
      row.method !== method ||
      row.input_hash !==
        permissionScopeHash({ method, inputDigest: describeOperationPayload(input).digest })
    )
      denied("The kernel read admission does not match this read");
    if (row.state !== "admitted" || row.deadline.getTime() <= Date.now())
      denied("Kernel read admission was revoked or expired");
    const fresh = await this.authority.resolveKernelRead(
      ctx,
      read,
      method,
      input.path,
      new AbortController().signal,
    );
    const admitted = parseSandboxOperationScope(row.scope);
    if (
      permissionScopeHash(fresh.filesystem) !== permissionScopeHash(admitted.filesystem) ||
      permissionScopeHash(fresh.rules) !== permissionScopeHash(admitted.rules) ||
      fresh.profileRevision !== admitted.profileRevision ||
      fresh.ceilingRevision !== admitted.ceilingRevision
    )
      denied("Authority changed before the kernel read was dispatched");
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "dispatching", updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", row.org_id)
      .execute();
    return { ...row, state: "dispatching" };
  }
  @Transactional({ propagation: "requires_new" })
  async claimBrowse(
    ctx: { orgId: string; deviceId: string; accountId: string },
    id: string,
  ): Promise<OperationIntent> {
    await this.locks.acquire({ orgId: ctx.orgId, deviceId: ctx.deviceId }, { kind: "admit" });
    // org-filter: org_id is compared with ctx.orgId right below (denied on a mismatch); the id is
    // the one admitBrowse returned to the kernel caller
    const row = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      row.org_id !== ctx.orgId ||
      row.device_id !== ctx.deviceId ||
      row.account_id !== ctx.accountId ||
      row.run_id !== null
    )
      denied("The browse admission does not match this owner");
    if (row.state !== "admitted" || row.deadline.getTime() <= Date.now())
      denied("Browse admission was revoked or expired");
    // checked again with the read roots it was admitted with (a project's root narrows them), so
    // a ceiling that moved since then refuses the browse instead of widening or keeping it
    const admitted = parseSandboxBrowseScope(row.scope);
    const fresh = await this.authority.resolveBrowse(ctx, new AbortController().signal, {
      readRoots: admitted.readRoots,
    });
    if (JSON.stringify(fresh.readRoots) !== JSON.stringify(admitted.readRoots))
      denied("Authority changed before the browse was dispatched");
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "dispatching", updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", row.org_id)
      .execute();
    return { ...row, state: "dispatching" };
  }
  private assertIdentity(
    r: OperationIntent,
    ctx: SandboxUseContext,
    instance: OperationInstance,
    method: SandboxAuthorityOperation,
    hash: string,
  ): void {
    if (
      r.org_id !== ctx.orgId ||
      r.account_id !== ctx.actor.accountId ||
      r.device_id !== ctx.deviceId ||
      r.conversation_id !== ctx.holderConversationId ||
      r.method !== method ||
      r.input_hash !== hash
    )
      denied("Stable operation identity was reused with different input");
    if (
      r.provider !== instance.provider ||
      r.provider_version !== instance.providerVersion ||
      r.instance_generation !== instance.generation
    )
      throw new SandboxOperationOutcomeUnknownError(
        "The recorded operation belongs to another instance; do not repeat it",
      );
  }
  async read(id: string): Promise<OperationIntent> {
    // org-filter: operation ids are kernel-minted (operationIdFor over the run claim, or a random
    // scope id) and reach here only from the tool worker, the sandbox lifecycle and the kernel's
    // reconcile and revoke jobs; no route or tool input names one
    return this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .executeTakeFirstOrThrow();
  }
  @Transactional({ propagation: "requires_new" })
  async admit(ctx: SandboxUseContext, invocation: OperationInvocation): Promise<OperationIntent> {
    const id = operationIdFor(invocation),
      initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    await this.assertClaim(ctx, invocation);
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (r.state === "revoked") {
      if (r.outcome_unknown)
        throw new SandboxOperationOutcomeUnknownError(
          "Operation authority was revoked after dispatch; its outcome remains unknown",
        );
      denied("Operation authority was revoked");
    }
    if (r.state !== "pending") return r;
    if (r.deadline.getTime() <= Date.now()) denied("Operation admission deadline elapsed");
    const current = authorityVectorFor(
      await this.epochs.readLocked(subjectOf(r)),
      (r.scope as { rules?: unknown }).rules !== undefined,
    );
    if (permissionScopeHash(current) !== permissionScopeHash(r.epochs))
      throw new PermissionAdmissionStale(
        "Authority changed before admission; refresh this pending method only",
      );
    if (r.deadline.getTime() <= Date.now()) denied("Operation admission deadline elapsed");
    // Re-read live access/project/tool state, not only the profile epoch.
    const {
      scope: fresh,
      permissionGrantId,
      grantedHosts,
      executionGrants,
    } = await this.authority.resolveInvocation(
      ctx,
      r.method,
      { runId: invocation.claim.runId, callId: invocation.callId },
      new AbortController().signal,
    );
    if (
      permissionGrantId !== r.permission_grant_id ||
      permissionScopeHash(executionGrants) !== permissionScopeHash(r.execution_grants) ||
      permissionScopeHash(grantedHosts) !== permissionScopeHash(r.granted_hosts) ||
      permissionScopeHash(fresh.filesystem) !==
        permissionScopeHash(parseSandboxOperationScope(r.scope).filesystem) ||
      permissionScopeHash(fresh.network) !==
        permissionScopeHash(parseSandboxOperationScope(r.scope).network) ||
      permissionScopeHash(fresh.rules) !==
        permissionScopeHash(parseSandboxOperationScope(r.scope).rules) ||
      fresh.ceilingRevision !== r.scope.ceilingRevision ||
      fresh.profileRevision !== parseSandboxOperationScope(r.scope).profileRevision
    )
      throw new PermissionAdmissionStale(
        "Authority changed before admission; refresh this pending method only",
      );
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "admitted", updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .execute();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${id}`,
      data: { operationId: id },
      orgId: r.org_id,
      runAt: r.deadline,
    });
    return { ...r, state: "admitted" };
  }
  @Transactional({ propagation: "requires_new" })
  async claimDispatch(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
    holderTag: string,
    background?: BackgroundDispatchBinding,
  ): Promise<OperationIntent> {
    const id = operationIdFor(invocation),
      initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    await this.assertClaim(ctx, invocation);
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (r.state === "completed" || r.state === "background-running") return r;
    if (r.state === "revoked") {
      if (r.outcome_unknown)
        throw new SandboxOperationOutcomeUnknownError(
          "Operation authority was revoked after dispatch; its outcome remains unknown",
        );
      denied("Operation authority was revoked");
    }
    // Reconciliation on another current execution may only ask the provider about the SAME ID.
    if (r.state !== "admitted")
      throw new SandboxOperationOutcomeUnknownError(
        "Operation already dispatched; reconcile its recorded identity before continuing",
      );
    if (r.deadline.getTime() <= Date.now()) denied("Operation admission deadline elapsed");
    if (r.method === "backgroundStart" || background) {
      if (r.method !== "backgroundStart" || !background)
        return denied("A background start needs its exact task reservation");
      if (!(await this.bindBackgroundDispatch(r, invocation, background))) {
        // Pre-effect: the reservation was stopped or settled first. Nothing was dispatched.
        await this.db
          .updateTable("sandbox_operation_intents")
          .set({ state: "revoked", outcome_unknown: false, updated_at: new Date() })
          .where("operation_id", "=", id)
          .where("org_id", "=", r.org_id)
          .execute();
        return { ...r, state: "revoked", outcome_unknown: false };
      }
    }
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({
        state: "dispatching",
        execution_id: invocation.claim.executionId,
        holder_token: holderTag,
        updated_at: new Date(),
      })
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .execute();
    return {
      ...r,
      state: "dispatching",
      execution_id: invocation.claim.executionId,
      holder_token: holderTag,
    };
  }
  /**
   * Binds a managed task's reservation to its admitted start in the dispatch transaction: the
   * operation, per-method input hash, run claim, task-owned tag, exact instance and generation,
   * starting profile/ceiling revisions, grant locator and network authority. Conditional on the
   * reservation still being `pending`, running and not claimed by a stop, and on the persisted
   * working root, artifact and retention matching the start input. False: nothing dispatches; a
   * stop's claim settles the reservation as `stopped`.
   */
  private async bindBackgroundDispatch(
    r: OperationIntent,
    invocation: OperationInvocation,
    b: BackgroundDispatchBinding,
  ): Promise<boolean> {
    const scope = parseSandboxOperationScope(r.scope);
    const bound = await this.db
      .updateTable("background_tasks")
      .set({
        launch_state: "dispatched",
        input_digest: r.input_hash,
        run_execution_id: invocation.claim.executionId,
        task_tag: scope.tag,
        instance_id: b.instanceId,
        instance_provider: r.provider,
        instance_provider_version: r.provider_version,
        instance_generation: r.instance_generation,
        profile_revision: scope.profileRevision,
        ceiling_revision: scope.ceilingRevision,
        permission_grant_id: r.permission_grant_id,
        network_authority: r.execution_grants === null ? null : JSON.stringify(r.execution_grants),
      })
      .where("id", "=", b.taskId)
      .where("operation_id", "=", r.operation_id)
      .where("org_id", "=", r.org_id)
      .where("device_id", "=", r.device_id)
      .where("run_id", "=", invocation.claim.runId)
      .where("call_id", "=", invocation.callId)
      .where("launch_state", "=", "pending")
      .where("status", "=", "running")
      .where("working_root", "=", b.workingRoot)
      .where("output_path", "=", b.outputPath)
      .where("retain_until", "=", new Date(b.retainUntilMs))
      .where(sql<boolean>`NOT ${stopRequested}`)
      .executeTakeFirst();
    if (Number(bound.numUpdatedRows) > 0) return true;
    await this.db
      .updateTable("background_tasks")
      .set({
        status: "stopped",
        launch_state: "terminal",
        finished_at: new Date(),
        stopping_at: null,
      })
      .where("id", "=", b.taskId)
      .where("org_id", "=", r.org_id)
      .where("operation_id", "=", r.operation_id)
      .where("launch_state", "=", "pending")
      .where("status", "=", "running")
      .where(stopRequested)
      .execute();
    return false;
  }
  /**
   * Records a typed start result. A current dispatch (the same execution claim, or a recovery
   * claim) moves the intent to `background-running` and the task to `acknowledged` together; the
   * intent stays live revocable authority and is never completed like a foreground call. When a
   * writer revoked the intent first, or a stop claimed the task, the ref is attached to the
   * already owed cancellation (`cancel-pending`) and the exact revoke is enqueued; the revoked
   * intent is never resurrected. The launching run need not still be running.
   */
  @Transactional({ propagation: "requires_new" })
  async acknowledgeBackground(
    id: string,
    executionId: string,
    result: SandboxExecutionRef,
    instanceId: string,
  ): Promise<BackgroundAcknowledgement> {
    const initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const ref = parseSandboxExecutionRef(result);
    // the ref's generation is the provider's own (device-local's machine names its bound
    // generation, #765): the exact instance is the intent's generation and the held handle's id
    if (
      r.method !== "backgroundStart" ||
      ref.operationId !== r.operation_id ||
      ref.instanceId !== instanceId
    )
      throw new SandboxOperationOutcomeUnknownError(
        "The start result does not name this operation's exact instance; reconcile the same identity",
      );
    if (r.execution_ref && permissionScopeHash(r.execution_ref) !== permissionScopeHash(ref))
      throw new SandboxOperationOutcomeUnknownError(
        "The start result conflicts with the recorded execution; reconcile the same identity",
      );
    const task = await this.db
      .selectFrom("background_tasks")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .forUpdate()
      .executeTakeFirst();
    if (!task || task.instance_id !== instanceId)
      throw new SandboxOperationOutcomeUnknownError(
        "The start result has no matching task reservation; reconcile the same identity",
      );
    const refJson = JSON.stringify(ref);
    if (r.state === "background-running") {
      if (task.launch_state !== "acknowledged")
        throw new SandboxOperationOutcomeUnknownError("The task record diverged from its start");
      return "acknowledged";
    }
    // A repeat of the same ref never reopens an already delivered stop.
    if (r.state === "revoked" && r.execution_ref !== null) return "cancel-pending";
    const live =
      ["dispatching", "started-or-unknown"].includes(r.state) && r.execution_id === executionId;
    if (!live && r.state !== "revoked")
      throw new SandboxOperationOutcomeUnknownError(
        "The start is not held by this dispatch; reconcile the same identity",
      );
    const stopped =
      task.status !== "running" || task.launch_state !== "dispatched" || stopRequestedOf(task);
    if (live && !stopped) {
      await this.db
        .updateTable("sandbox_operation_intents")
        .set({
          state: "background-running",
          execution_ref: refJson,
          outcome_unknown: false,
          updated_at: new Date(),
        })
        .where("operation_id", "=", id)
        .where("org_id", "=", r.org_id)
        .execute();
      await this.db
        .updateTable("background_tasks")
        .set({
          launch_state: "acknowledged",
          execution_ref: refJson,
          sandbox_created_at: new Date(Number(r.instance_generation)),
        })
        .where("id", "=", task.id)
        .where("org_id", "=", r.org_id)
        .execute();
      return "acknowledged";
    }
    // Revoked by a writer, or stopped by a person or tool: the cancellation is owed for this ref.
    // A newly attached ref owes its own exact revoke, even if an earlier one was acknowledged.
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({
        state: "revoked",
        execution_ref: refJson,
        revoke_acknowledged: false,
        updated_at: new Date(),
      })
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .execute();
    await this.db
      .updateTable("background_tasks")
      .set({
        launch_state: "cancel-pending",
        execution_ref: refJson,
        sandbox_created_at: new Date(Number(r.instance_generation)),
        cancel_requested_at: sql<Date>`COALESCE(cancel_requested_at, now())`,
        // the stop's claim has done its work: the poller owes the exact stop of this ref now
        stopping_at: null,
      })
      .where("id", "=", task.id)
      .where("org_id", "=", r.org_id)
      .where("launch_state", "in", ["dispatched", "cancel-pending"])
      .execute();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${id}-ack`,
      data: { orgId: r.org_id, operationId: id, attempt: r.revoke_attempt },
      orgId: r.org_id,
    });
    return "cancel-pending";
  }
  /**
   * A task-specific recovery claim for a start whose acknowledgement was lost: a new durable
   * execution identity (never a borrowed run or holder token) that may only ask the provider about
   * the same operation and input. Only a start its dispatcher itself left `started-or-unknown` is
   * taken over; a `dispatching` one still has a live (or not yet proven dead) holder. A task a stop
   * claimed, or that is no longer a running dispatched task, is never started: the intent is
   * revoked and the exact revoke (the operation tombstone) owed instead. Null: nothing to start.
   */
  @Transactional({ propagation: "requires_new" })
  async claimBackgroundRecovery(id: string): Promise<OperationIntent | null> {
    const initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      r.method !== "backgroundStart" ||
      r.state !== "started-or-unknown" ||
      r.retain_until.getTime() <= Date.now()
    )
      return null;
    const task = await this.db
      .selectFrom("background_tasks")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .forUpdate()
      .executeTakeFirst();
    if (!task) {
      await this.revokeUnknownLocked(r, "recover");
      return null;
    }
    if (!(await this.dispatchStillWanted(r, task, "recover"))) return null;
    const executionId = `recovery-${randomUUID()}`;
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ execution_id: executionId, outcome_unknown: true, updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .execute();
    return { ...r, execution_id: executionId, outcome_unknown: true };
  }
  /**
   * Whether a possibly dispatched start (its task row locked by the caller) may still be sent to
   * the provider: its task still runs `dispatched` and no stop asked for it. Otherwise nothing is
   * started: the intent is revoked with an unknown outcome, the exact revoke (the operation
   * tombstone) owed, and a running dispatched task becomes `cancel-pending`.
   */
  private async dispatchStillWanted(
    r: OperationIntent,
    task: { id: string; status: string; launch_state: string } & Parameters<
      typeof stopRequestedOf
    >[0],
    why: string,
  ): Promise<boolean> {
    const live = task.status === "running" && task.launch_state === "dispatched";
    if (live && !stopRequestedOf(task)) return true;
    await this.revokeUnknownLocked(r, why);
    if (live)
      await this.db
        .updateTable("background_tasks")
        .set({
          launch_state: "cancel-pending",
          cancel_requested_at: sql<Date>`COALESCE(cancel_requested_at, now())`,
        })
        .where("id", "=", task.id)
        .where("org_id", "=", r.org_id)
        .execute();
    return false;
  }
  /** Revokes a possibly dispatched start; its outcome stays unknown and the exact revoke owed. */
  private async revokeUnknownLocked(r: OperationIntent, why: string): Promise<void> {
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({
        state: "revoked",
        outcome_unknown: true,
        revoke_acknowledged: false,
        updated_at: new Date(),
      })
      .where("operation_id", "=", r.operation_id)
      .where("org_id", "=", r.org_id)
      .execute();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${r.operation_id}-${why}`,
      data: { operationId: r.operation_id },
      orgId: r.org_id,
    });
  }
  /**
   * The kernel refused a start before dispatching it (the artifact or runtime checks on the
   * admitted scope): recorded as a pre-effect failure, the reservation settled `failed`. Only an
   * `admitted` intent of the current claim; anything else is left as it is.
   */
  @Transactional({ propagation: "requires_new" })
  async refusePreDispatch(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
    failure: OperationFailure,
  ): Promise<void> {
    const id = operationIdFor(invocation),
      initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    await this.assertClaim(ctx, invocation);
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (r.state !== "admitted") return;
    await this.settleFailureLocked(r, failure, "pending");
  }
  /**
   * The provider refused a recovered start with a typed pre-effect error for this exact operation
   * (it owns the identity, so a launched operation would have returned its ref): a failure.
   */
  @Transactional({ propagation: "requires_new" })
  async settleBackgroundRefusal(
    id: string,
    executionId: string,
    failure: OperationFailure,
  ): Promise<void> {
    const initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .where("execution_id", "=", executionId)
      .where("state", "=", "started-or-unknown")
      .forUpdate()
      .executeTakeFirst();
    if (r) await this.settleFailureLocked(r, failure, "dispatched");
  }
  private async settleFailureLocked(
    r: OperationIntent,
    failure: OperationFailure,
    from: "pending" | "dispatched",
  ): Promise<void> {
    const payload = await this.payloads.save(r.operation_id, "result", { $failure: failure });
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "completed", result: payload, outcome_unknown: false, updated_at: new Date() })
      .where("operation_id", "=", r.operation_id)
      .where("org_id", "=", r.org_id)
      .execute();
    await this.db
      .updateTable("background_tasks")
      .set({
        status: "failed",
        launch_state: "terminal",
        finished_at: new Date(),
        lost_reason: `launch refused: ${launchRefusedText(failure.kind, failure.message, failure.consentOffered)}`,
        stopping_at: null,
      })
      .where("operation_id", "=", r.operation_id)
      .where("org_id", "=", r.org_id)
      .where("launch_state", "=", from)
      .where("status", "=", "running")
      .execute();
  }
  /**
   * Gives up on an unknown start (its retention ended, or the kernel would not send it again): the
   * task becomes terminal `lost` (`launch_unknown`), freeing its slot of `maxTasks`, while the
   * intent is revoked with an unknown outcome so the exact revoke (the operation tombstone) stays
   * owed. A reservation that never dispatched settles as a pre-effect failure instead, and a task
   * already stopped by an acknowledged operation revoke has its record settled.
   */
  @Transactional({ propagation: "requires_new" })
  async abandonBackgroundLaunch(id: string, why: string): Promise<void> {
    const initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (r.method !== "backgroundStart") return;
    const task = await this.db
      .selectFrom("background_tasks")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .forUpdate()
      .executeTakeFirst();
    if (r.state === "pending" || r.state === "admitted") {
      await this.db
        .updateTable("sandbox_operation_intents")
        .set({ state: "revoked", outcome_unknown: false, updated_at: new Date() })
        .where("operation_id", "=", id)
        .where("org_id", "=", r.org_id)
        .execute();
      if (task?.launch_state === "pending")
        await this.db
          .updateTable("background_tasks")
          .set({
            status: "failed",
            launch_state: "terminal",
            finished_at: new Date(),
            lost_reason: "launch_abandoned",
            stopping_at: null,
          })
          .where("id", "=", task.id)
          .where("org_id", "=", r.org_id)
          .where("status", "=", "running")
          .execute();
      return;
    }
    if (r.state === "dispatching" || r.state === "started-or-unknown")
      await this.revokeUnknownLocked(r, why);
    else if (r.state === "revoked" && !r.revoke_acknowledged)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-${id}-${why}`,
        data: { operationId: id },
        orgId: r.org_id,
      });
    // only a task without an exact ref: an acknowledged one is settled by its consumers
    if (
      task &&
      task.status === "running" &&
      task.execution_ref === null &&
      (task.launch_state === "dispatched" || task.launch_state === "cancel-pending")
    )
      await this.db
        .updateTable("background_tasks")
        .set({
          status: "lost",
          launch_state: "terminal",
          finished_at: new Date(),
          lost_reason: "launch_unknown",
          stopping_at: null,
        })
        .where("id", "=", task.id)
        .where("org_id", "=", r.org_id)
        .execute();
    // a finished task whose stop was verified by its acknowledged operation revoke only (no ref
    // ever attached): nothing is owed any more once its start can no longer be acknowledged
    if (
      task &&
      task.status !== "running" &&
      task.execution_ref === null &&
      task.launch_state === "cancel-pending" &&
      r.state === "revoked" &&
      r.revoke_acknowledged
    )
      await this.db
        .updateTable("background_tasks")
        .set({ launch_state: "terminal" })
        .where("id", "=", task.id)
        .where("org_id", "=", r.org_id)
        .where("launch_state", "=", "cancel-pending")
        .where("execution_ref", "is", null)
        .execute();
  }
  /** The recorded input of an operation (for a same-identity retry only). */
  async input(row: OperationIntent): Promise<unknown> {
    return hydrateOperationBytes(await this.payloads.load(row.operation_id, "input", row.input));
  }
  /**
   * A deferred recovery check: a new deterministic persisted attempt with exponential backoff
   * (30 s doubling, at most an hour), while the start is still unresolved and retained. The
   * retention expiry job settles what is never resolved.
   */
  @Transactional({ propagation: "requires_new" })
  async deferBackgroundRecovery(id: string): Promise<void> {
    // org-filter: by the kernel-minted operation id of the reconcile job's payload (written by this
    // service), not caller input
    const row = await this.db
      .updateTable("sandbox_operation_intents")
      .set((eb) => ({ reconcile_attempt: eb("reconcile_attempt", "+", 1), updated_at: new Date() }))
      .where("operation_id", "=", id)
      .where("method", "=", "backgroundStart")
      .where("state", "in", ["dispatching", "started-or-unknown"])
      .where("retain_until", ">", new Date())
      .returning(["org_id", "reconcile_attempt", "retain_until"])
      .executeTakeFirst();
    if (!row) return;
    const delay = Math.min(30_000 * 2 ** Math.min(row.reconcile_attempt - 1, 20), 3_600_000);
    const runAt = new Date(Math.min(Date.now() + delay, row.retain_until.getTime()));
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${id}-recover-${row.reconcile_attempt}`,
      data: { operationId: id },
      orgId: row.org_id,
      runAt,
    });
  }
  @Transactional({ propagation: "requires_new" })
  async complete(
    id: string,
    executionId: string,
    result: unknown,
    /**
     * A kernel read's purpose: required for a row with a run and no tool call (a kernel read),
     * whose run state it decides; never defaulted, so a caller that forgets it fails loudly.
     */
    kernelRead?: KernelReadInvocation["purpose"],
  ): Promise<void> {
    const initial = await this.read(id);
    if (initial.run_id !== null) {
      // a kernel read (no tool call) serves a run start, which reads while its run is queued, or a
      // write base, which reads while its run is running
      let status: "queued" | "running" = "running";
      if (initial.call_id === null) {
        if (kernelRead === "project_root") status = "queued";
        else if (kernelRead !== "write_base" && kernelRead !== "git_root")
          throw new Error("A kernel read's completion must name its purpose");
      }
      const run = await this.db
        .selectFrom("runs")
        .select("id")
        .where("id", "=", initial.run_id)
        .where("execution_id", "=", executionId)
        .where("status", "=", status)
        .forShare()
        .executeTakeFirst();
      if (!run) return;
    }
    const row = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .where("execution_id", "=", executionId)
      .where("state", "in", ["dispatching", "started-or-unknown"])
      .forUpdate()
      .executeTakeFirst();
    if (!row) return;
    const failure =
      result && typeof result === "object" && "$failure" in result
        ? (result as { $failure: OperationFailure }).$failure
        : null;
    const refusal =
      failure?.kind === "denied"
        ? signedApprovalRefusalOf(new SandboxScopeDeniedError(failure.message))
        : undefined;
    if (refusal) {
      await audit(this.db.db, {
        orgId: row.org_id,
        target: row.device_id,
        actorAccountId: row.account_id,
        action: "device.signature_refused",
        detail: { ...refusal, operationId: row.operation_id, source: "provider" },
      });
    }
    if (row.method === "backgroundStart") {
      // A start's success is acknowledged as live authority, never completed like foreground.
      if (!failure) throw new Error("A background start result must be acknowledged");
      await this.db
        .updateTable("background_tasks")
        .set({
          status: "failed",
          launch_state: "terminal",
          finished_at: new Date(),
          lost_reason: `launch refused: ${launchRefusedText(failure.kind, failure.message, failure.consentOffered)}`,
          stopping_at: null,
        })
        .where("operation_id", "=", id)
        .where("org_id", "=", row.org_id)
        .where("launch_state", "=", "dispatched")
        .where("status", "=", "running")
        .execute();
    }
    const payload =
      row.retain_until.getTime() <= Date.now()
        ? JSON.stringify({ $expired: true })
        : await this.payloads.save(id, "result", result);
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "completed", result: payload, outcome_unknown: false, updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", row.org_id)
      .execute();
  }
  async result(row: OperationIntent): Promise<unknown> {
    return operationResult(await this.payloads.load(row.operation_id, "result", row.result));
  }
  /**
   * The dispatcher with `executionId` gave up on its dispatch: its outcome is unknown. Fenced by
   * the execution, so a superseded dispatcher never clears a newer retry's `dispatching` marker
   * (without `executionId`: the orphan cleanup of the reconcile job).
   */
  @Transactional({ propagation: "requires_new" })
  async unknown(id: string, executionId?: string): Promise<void> {
    // org-filter: by the kernel-minted operation id held by its dispatcher or the reconcile job,
    // not caller input
    let q = this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "started-or-unknown", outcome_unknown: true, updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("state", "=", "dispatching");
    if (executionId !== undefined) q = q.where("execution_id", "=", executionId);
    await q.execute();
  }
  /** Recovery never borrows a holder token. Only a new live run claim can reconcile by ID. */
  @Transactional({ propagation: "requires_new" })
  async claimReconciliation(
    ctx: SandboxUseContext,
    invocation: OperationInvocation,
    instance: OperationInstance,
    method: SandboxAuthorityOperation,
    input: unknown,
    holderTag: string,
  ): Promise<OperationIntent> {
    const id = operationIdFor(invocation),
      initial = await this.read(id);
    await this.locks.acquire(subjectOf(initial), { kind: "admit" });
    await this.assertClaim(ctx, invocation);
    const r = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", id)
      .where("org_id", "=", initial.org_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    this.assertIdentity(
      r,
      ctx,
      instance,
      method,
      permissionScopeHash({ method, inputDigest: describeOperationPayload(input).digest }),
    );
    if (r.state === "completed" || r.state === "background-running") return r;
    if (r.state === "revoked") {
      if (r.outcome_unknown)
        throw new SandboxOperationOutcomeUnknownError(
          "Operation authority was revoked after dispatch; its outcome remains unknown",
        );
      denied("Operation authority was revoked");
    }
    if (
      !["dispatching", "started-or-unknown"].includes(r.state) ||
      r.execution_id === invocation.claim.executionId
    )
      throw new SandboxOperationOutcomeUnknownError(
        "Reconciliation requires a newly claimed run execution",
      );
    if (r.method === "backgroundStart") {
      // A stop asked for since the first dispatch: never send the start again, owe its revoke.
      const task = await this.db
        .selectFrom("background_tasks")
        .selectAll()
        .where("operation_id", "=", id)
        .where("org_id", "=", r.org_id)
        .forUpdate()
        .executeTakeFirst();
      if (!task) await this.revokeUnknownLocked(r, "retry");
      if (!task || !(await this.dispatchStillWanted(r, task, "retry")))
        return { ...r, state: "revoked", outcome_unknown: true };
    }
    // A background start in flight again is `dispatching` under this holder (as at first
    // dispatch), so scheduled recovery leaves it to this dispatcher until it gives up (`unknown`)
    // or its holder is found dead (`revokeHolders`).
    const state = r.method === "backgroundStart" ? "dispatching" : "started-or-unknown";
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({
        execution_id: invocation.claim.executionId,
        holder_token: holderTag,
        state,
        updated_at: new Date(),
      })
      .where("operation_id", "=", id)
      .where("org_id", "=", r.org_id)
      .execute();
    return {
      ...r,
      execution_id: invocation.claim.executionId,
      state,
      holder_token: holderTag,
    };
  }
  private async scheduleExpiry(row: OperationIntent): Promise<void> {
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-expiry-${row.operation_id}-${row.retain_until.getTime()}`,
      data: { operationId: row.operation_id },
      runAt: row.retain_until,
    });
  }
  /** Keep the consumed ID/hash and cleanup obligations; expired bytes cannot authorize replay. */
  @Transactional({ propagation: "requires_new" })
  async expirePayload(id: string): Promise<void> {
    // org-filter: by the kernel-minted operation id of the expiry job's payload (written by this
    // service), not caller input
    const expired = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ input: "null", result: JSON.stringify({ $expired: true }), updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("retain_until", "<=", new Date())
      .returning("operation_id")
      .executeTakeFirst();
    if (expired) await this.payloads.expire(id);
  }
  /**
   * Owes the revocation of crashed holders' intents durably (permission runtime cutover B-1): one
   * outbox row per token under a deterministic job id, committed before the caller forgets the
   * holder records, so a revocation that then fails inline is retried by a worker. Two acquirers
   * that saw the same dead token owe one job.
   */
  @Transactional({ propagation: "requires_new" })
  async oweHolderRevocations(deviceId: string, tokens: readonly string[]): Promise<void> {
    if (!tokens.length) return;
    // the device's org, as every intent outbox row carries it: the org's deletion removes them
    // org-filter: reads the device's own org for the outbox rows; deviceId is the lifecycle
    // holder's leased device, not caller input
    const device = await this.db
      .selectFrom("devices")
      .select("org_id")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    for (const token of tokens)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: HOLDER_REVOKE,
        jobId: `${HOLDER_REVOKE}-${deviceId}-${token}`,
        data: { deviceId, token },
        ...(device && { orgId: device.org_id }),
      });
  }
  /** Cleanup association only: a claimed dead holder can never authorize dispatch. */
  @Transactional({ propagation: "requires_new" })
  async revokeHolders(deviceId: string, tokens: readonly string[]): Promise<void> {
    if (!tokens.length) return;
    await this.revokeMatching(deviceId, (eb) =>
      eb.and([
        eb("holder_token", "in", [...tokens]),
        eb("state", "in", ["admitted", "dispatching", "started-or-unknown"]),
      ]),
    );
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
    await this.revokeMatching(deviceId, (eb) =>
      eb.and([
        eb("provider", "=", instance.provider),
        eb("instance_generation", "=", instance.generation),
        eb("state", "in", ["admitted", "dispatching", "started-or-unknown"]),
      ]),
    );
  }
  /** Revokes the device's intents `where` selects and owes each its exact revoke job. */
  private async revokeMatching(
    deviceId: string,
    where: (
      eb: ExpressionBuilder<KernelDatabase, "sandbox_operation_intents">,
    ) => Expression<SqlBool>,
  ): Promise<void> {
    // org-filter: reads the device's own org to lock its subject; deviceId is the lifecycle
    // holder's leased device, not caller input
    const device = await this.db
      .selectFrom("devices")
      .select("org_id")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!device) return;
    await this.locks.acquire({ orgId: device.org_id, deviceId }, { kind: "admit" });
    const rows = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
      .where("device_id", "=", deviceId)
      .where("org_id", "=", device.org_id)
      .where(where)
      .returning(["operation_id", "method"])
      .execute();
    // A revoked start never gets its exact ref: its task would keep running and hold its
    // `maxTasks` slot forever. It ends now, in the revocation's transaction; the exact revoke (the
    // operation tombstone) stays owed below, so the possibly launched process is still cancelled.
    const starts = rows.filter((r) => r.method === "backgroundStart").map((r) => r.operation_id);
    if (starts.length > 0)
      await this.db
        .updateTable("background_tasks")
        .set({
          status: "lost",
          launch_state: "terminal",
          finished_at: new Date(),
          lost_reason: REVOKED_LAUNCH_REASON,
          stopping_at: null,
        })
        .where("operation_id", "in", starts)
        .where("org_id", "=", device.org_id)
        .where("status", "=", "running")
        .where("execution_ref", "is", null)
        .where("launch_state", "in", ["pending", "dispatched", "cancel-pending"])
        .execute();
    for (const row of rows)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-${row.operation_id}`,
        data: { operationId: row.operation_id },
        orgId: device.org_id,
      });
  }
  /** Confirmed destruction wakes exact revokes even after a device deletion stopped their retries. */
  @Transactional({ propagation: "requires_new" })
  async recordDestruction(
    orgId: string,
    deviceId: string,
    instance: RevokedIncarnation,
  ): Promise<void> {
    await this.db
      .insertInto("device_instance_destructions")
      .values({
        device_id: deviceId,
        provider: instance.provider,
        instance_generation: instance.generation,
        confirmed: true,
      })
      .onConflict((oc) =>
        oc
          .columns(["device_id", "provider", "instance_generation"])
          .doUpdateSet({ confirmed: true }),
      )
      .execute();
    const rows = await this.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("provider", "=", instance.provider)
      .where("instance_generation", "=", instance.generation)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .execute();
    for (const { operation_id: operationId } of rows)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-${operationId}-destroyed`,
        data: { operationId },
        orgId,
      });
  }

  /**
   * The revoked, unacknowledged operation revokes owed on one instance generation (oldest first,
   * at most `limit`), which a lifecycle holder delivers before anything else runs there. A
   * launched background start is left to its exact stop by the revoke job.
   */
  async owedRevocations(
    deviceId: string,
    instance: RevokedIncarnation,
    limit: number,
  ): Promise<{ operationId: string; deadline: Date; method: OperationIntent["method"] }[]> {
    // org-filter: by the leased device of the lifecycle holder (SandboxService under its exclusive
    // lease), not caller input
    const rows = await this.db
      .selectFrom("sandbox_operation_intents")
      .select(["operation_id", "deadline", "method"])
      .where("device_id", "=", deviceId)
      .where("provider", "=", instance.provider)
      .where("instance_generation", "=", instance.generation)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where((eb) =>
        eb.or([
          eb("method", "!=", "backgroundStart"),
          eb.and([
            eb("execution_ref", "is", null),
            eb("revoke_attempt", "<", MANAGED_REVOKE_ATTEMPTS),
          ]),
        ]),
      )
      .orderBy("created_at")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      operationId: r.operation_id,
      deadline: r.deadline,
      method: r.method,
    }));
  }
  /** A person's or tool's stop can outlive the replica which first tried it. */
  @Transactional()
  async adoptOwedStop(row: OperationIntent): Promise<boolean> {
    const updated = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
      .where("org_id", "=", row.org_id)
      .where("operation_id", "=", row.operation_id)
      .where("state", "=", "background-running")
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("background_tasks as t")
            .select("t.id")
            .where("t.org_id", "=", row.org_id)
            .where("t.operation_id", "=", row.operation_id)
            .where("t.launch_state", "=", "cancel-pending"),
        ),
      )
      .executeTakeFirst();
    return updated.numUpdatedRows > 0n;
  }

  /** Hand authoritative pre-resume evidence to the worker before admitting new work. */
  @Transactional({ propagation: "requires_new" })
  async recordResumeProof(
    orgId: string,
    operationId: string,
    proof: ResumeStopProof,
    repair = 0,
  ): Promise<void> {
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${operationId}-proof-${permissionScopeHash(proof)}-${repair}`,
      data: { orgId, operationId, proof, ...(repair > 0 && { repair }) },
      orgId,
      ...(repair > 0 && {
        runAt: new Date(Date.now() + Math.min(30_000 * 2 ** Math.min(repair - 1, 20), 3_600_000)),
      }),
    });
  }

  /** The intent lock orders proof settlement with exhaustion, late ref attachment, and stops. */
  @Transactional({ propagation: "requires_new" })
  async applyResumeProof(
    orgId: string,
    operationId: string,
    proof: ResumeStopProof,
    settle: () => Promise<void>,
  ): Promise<void> {
    const row = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("operation_id", "=", operationId)
      .where("device_id", "=", proof.deviceId)
      .where("provider", "=", proof.provider)
      .where("instance_generation", "=", proof.instanceGeneration)
      .where("method", "=", "backgroundStart")
      .where("state", "in", ["revoked", "background-running"])
      .where("revoke_acknowledged", "=", false)
      .forUpdate()
      .executeTakeFirst();
    if (!row || permissionScopeHash(row.execution_ref) !== permissionScopeHash(proof.ref)) return;
    if (row.state === "background-running" && !(await this.adoptOwedStop(row))) return;
    await settle();
    await this.acknowledgeRevocationIn(operationId);
  }

  /**
   * A disconnected or still-pending revoke remains owed; every retry is a new deterministic
   * persisted attempt, backing off from 30 seconds to one hour. After device or org deletion,
   * only recorded destruction can settle the operation. Recording it wakes a suppressed retry.
   * If settlement itself fails, the proof keeps its retry owed even after deletion.
   */
  @Transactional({ propagation: "requires_new" })
  async deferRevocation(id: string, delivery?: RevocationRetry): Promise<void> {
    const managed = delivery && "row" in delivery ? delivery : undefined;
    const retry = delivery && "retry" in delivery ? delivery.retry : undefined;
    let update = this.db
      .updateTable("sandbox_operation_intents")
      .set((eb) => ({
        reconcile_attempt: eb("reconcile_attempt", "+", 1),
        ...(managed && { revoke_attempt: eb("revoke_attempt", "+", 1) }),
        updated_at: new Date(),
      }))
      .where("operation_id", "=", id)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where((eb) =>
        eb.or([
          // A released dead letter must be parked again even after the subject was deleted.
          eb.val((managed?.row.revoke_attempt ?? retry ?? 0) >= MANAGED_REVOKE_ATTEMPTS),
          eb.and([
            retry === undefined
              ? eb.val(true)
              : eb.or([eb("method", "!=", "backgroundStart"), eb("revoke_attempt", "=", retry)]),
            eb.exists(
              eb
                .selectFrom("devices as d")
                .innerJoin("orgs as o", "o.id", "d.org_id")
                .select("d.id")
                .whereRef("d.id", "=", "sandbox_operation_intents.device_id")
                .where("d.deleted_at", "is", null)
                .where("o.deleted_at", "is", null),
            ),
          ]),
          eb.exists(
            eb
              .selectFrom("device_instance_destructions as d")
              .select("d.device_id")
              .where("d.confirmed", "=", true)
              .whereRef("d.device_id", "=", "sandbox_operation_intents.device_id")
              .whereRef("d.provider", "=", "sandbox_operation_intents.provider")
              .whereRef(
                "d.instance_generation",
                "=",
                "sandbox_operation_intents.instance_generation",
              ),
          ),
        ]),
      );
    if (managed)
      update = update
        .where("org_id", "=", managed.row.org_id)
        .where("revoke_attempt", "=", managed.row.revoke_attempt);
    const row = await update
      .returning(["org_id", "reconcile_attempt", "revoke_attempt"])
      .executeTakeFirst();
    if (!row) return;
    const attempt = managed ? row.revoke_attempt : row.reconcile_attempt;
    const job = {
      queue: "cap-kernel-maintenance" as const,
      name: OPERATION_REVOKE,
      jobId:
        retry !== undefined
          ? `${OPERATION_REVOKE}-${id}-check-${row.reconcile_attempt}`
          : managed
            ? `${OPERATION_REVOKE}-${id}-attempt-${attempt}`
            : `${OPERATION_REVOKE}-${id}-${attempt}`,
      orgId: row.org_id,
      data: {
        operationId: id,
        orgId: row.org_id,
        ...(managed && { attempt }),
        ...(retry !== undefined && { attempt: retry }),
      },
    } as const;
    if (managed && attempt >= MANAGED_REVOKE_ATTEMPTS) {
      if (managed.row.revoke_attempt >= MANAGED_REVOKE_ATTEMPTS)
        await this.removeDeadRevocation(id, row.org_id, managed.row.revoke_attempt);
      await managed.exhausted();
      await this.updateStopReason(id, row.org_id, "stop_unconfirmed");
      await this.outbox.addDead(
        job,
        attempt,
        "The device did not confirm the exact background stop. Check the command on the device.",
      );
      return;
    }
    await this.outbox.add({
      ...job,
      runAt: new Date(Date.now() + Math.min(30_000 * 2 ** Math.min(attempt - 1, 20), 3_600_000)),
    });
  }
  @Transactional({ propagation: "requires_new" })
  async acknowledgeRevocation(
    id: string,
    opts?: { withoutRef?: boolean; destroyed?: boolean },
  ): Promise<void> {
    await this.acknowledgeRevocationIn(id, opts);
  }

  private async acknowledgeRevocationIn(
    id: string,
    opts?: { withoutRef?: boolean; destroyed?: boolean },
  ): Promise<void> {
    // org-filter: by the kernel-minted operation id of the revoke job's payload (written by this
    // service), not caller input
    const settled = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ revoke_acknowledged: true, updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("state", "=", "revoked")
      .$if(opts?.withoutRef === true, (q) => q.where("execution_ref", "is", null))
      .returning(["org_id", "method", "revoke_attempt"])
      .executeTakeFirst();
    if (
      settled?.method === "backgroundStart" &&
      settled.revoke_attempt >= MANAGED_REVOKE_ATTEMPTS
    ) {
      await this.updateStopReason(
        id,
        settled.org_id,
        opts?.destroyed ? "sandbox_gone" : "stop_confirmed",
      );
      await this.removeDeadRevocation(id, settled.org_id, settled.revoke_attempt);
    }
  }

  private async removeDeadRevocation(id: string, orgId: string, attempt: number): Promise<void> {
    await this.db
      .deleteFrom("outbox")
      .where("org_id", "=", orgId)
      .where("queue", "=", "cap-kernel-maintenance")
      .where("job_name", "=", OPERATION_REVOKE)
      .where("job_id", "=", `${OPERATION_REVOKE}-${id}-attempt-${attempt}`)
      .where("dead_at", "is not", null)
      .execute();
  }

  /** Reclassify a lost task without appending a second finish or waking its conversation. */
  private async updateStopReason(
    id: string,
    orgId: string,
    reason: "stop_unconfirmed" | "stop_confirmed" | "sandbox_gone",
  ): Promise<void> {
    const updated = await this.db
      .updateTable("background_tasks")
      .set({
        lost_reason: reason,
        ...(reason === "sandbox_gone" && { launch_state: "terminal" }),
        ...(reason === "stop_confirmed" && {
          launch_state: sql<
            "terminal" | "cancel-pending"
          >`CASE WHEN execution_ref IS NOT NULL THEN 'terminal' ELSE launch_state END`,
        }),
      })
      .where("operation_id", "=", id)
      .where("org_id", "=", orgId)
      .where("status", "=", "lost")
      .where(
        "lost_reason",
        reason === "stop_unconfirmed" ? "is distinct from" : "=",
        "stop_unconfirmed",
      )
      .returning(["conversation_id", "sandbox_conversation_id"])
      .executeTakeFirst();
    if (updated)
      afterCommit(async () => {
        for (const conversation of new Set([
          updated.conversation_id,
          updated.sandbox_conversation_id,
        ]))
          await this.events.publishChanged(conversation, "background");
      });
  }
}
