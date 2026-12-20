import { createHash, randomUUID } from "node:crypto";
import {
  deviceExecTag,
  isSandboxOperationOutcomeUnknownError,
  type OperationRules,
  outsideSandboxConsentOf,
  parseExecResult,
  parseOperationRules,
  rootsOf,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  ToolError,
  type ToolErrorKind,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Expression, ExpressionBuilder, Selectable, SqlBool } from "kysely";
import { sql } from "kysely";
import {
  assertManagedArtifactAdmitted,
  OutsideExecSubjectMismatch,
  type OutsideSandboxExec,
  outsideExecSubject,
} from "../background/launch.js";
import { STOP_CLAIM_TTL_MS } from "../background/store.js";
import type { KernelDatabase, SandboxOperationIntentsTable } from "../db/kernel-schema.js";
import { bindExec, trackExec } from "../devices/grant-exec.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../devices/project-confirmation.js";
import { settleStop, tagStopTarget } from "../devices/stop-evidence.js";
import { assertDeviceAvailable } from "../devices/withdrawal-fence.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { ExecutionClaim } from "../runtime/run-execution.js";
import type { ExecPresentation, ManagedStartArgs } from "./held-operations.js";
import type { KernelReadInvocation, KernelReadMethod } from "./kernel-read.js";
import { replayedNetworkNotSent } from "./network-republish.js";
import type { SandboxAuthorityOperation } from "./operation-authority.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import { describeOperationPayload, OperationPayloads } from "./operation-payloads.js";
import { OPERATION_REVOKE } from "./operation-revoke.js";
import { outsideSandboxConsentText } from "./outside-consent-text.js";
import {
  authorityVectorFor,
  PermissionAuthorityEpochStore,
} from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { permissionScopeHash } from "./permission-facts.js";
import { DeviceRequestNotSentError } from "./request-not-sent.js";
import { withinDirectory } from "./review/permission-candidate.js";
import type { SandboxUseContext } from "./use-context.js";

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

/** Supplied only by the executing tool worker, never tool/model arguments. */
export interface OperationInvocation {
  claim: ExecutionClaim;
  callId: string;
  ordinal: number;
  deadlineMs: number;
}
/** Called after locking authority, before persisting or returning the rules. */
type VerifyPublication = (rules: OperationRules) => Promise<OperationRules>;
export interface OperationInstance {
  verifyPublication: VerifyPublication;
  provider: string;
  providerVersion: string;
  handle: SandboxHandle;
  generation: string;
}
const stopClaimed = sql<boolean>`(stopping_at IS NOT NULL AND stopping_at >= now() - ${STOP_CLAIM_TTL_MS}::integer * interval '1 millisecond')`;
/** A live stop claim, or a recorded cancellation request (it outlives the claim's TTL). */
const stopRequested = sql<boolean>`(${stopClaimed} OR cancel_requested_at IS NOT NULL)`;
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
): string {
  // the machine owner's consent refusal: its reason's text, read from the head only (#1556 e2)
  const denial =
    kind === "denied" && message !== undefined ? new SandboxScopeDeniedError(message) : undefined;
  const consent = outsideSandboxConsentOf(denial);
  if (consent) return outsideSandboxConsentText(consent);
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
      throw refused;
    }
    if (f.kind === "not_sent")
      throw replayedNetworkNotSent(f.message) ?? new DeviceRequestNotSentError(f.message);
    if (f.kind === "unsupported") throw new SandboxScopeDeniedError(f.message);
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
type Resolved = Awaited<ReturnType<SandboxOperationAuthority["resolveInvocation"]>>;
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
  ) {}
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

  /** Even a revoked enrollment's outstanding upgrade fence blocks the device. */
  private async enrollment(orgId: string, deviceId: string, admission = true) {
    const machines = await this.db
      .selectFrom("device_machines")
      .select(["id", "revoked_at", "legacy_settlement_fence"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where((eb) =>
        eb.or([eb("revoked_at", "is", null), eb("legacy_settlement_fence", "is not", null)]),
      )
      .execute();
    if (machines.some((m) => m.legacy_settlement_fence !== null))
      denied("Update and restart capybara-device, or restart your computer.");
    if (admission && machines[0]) {
      const old = await this.db
        .selectFrom("sandbox_operation_intents")
        .select("operation_id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("state", "=", "revoked")
        .where("revoke_acknowledged", "=", false)
        .where("owner_acknowledged_uncertain", "=", false)
        .where("instance_machine_id", "is not", null)
        .where("instance_machine_id", "!=", machines[0].id)
        .executeTakeFirst();
      if (old)
        denied("Retire unresolved commands on the previous enrollment before using this device");
    }
    return machines[0]?.id ?? null;
  }

  @Transactional({ propagation: "requires_new" })
  async browse(
    ctx: { orgId: string; deviceId: string; accountId: string },
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
    narrow?: { readRoots: readonly string[] },
  ) {
    const admission = await this.authority.resolveBrowseAdmission(ctx, signal, narrow);
    await this.enrollment(ctx.orgId, ctx.deviceId);
    return { ...admission, rules: await verifyPublication(admission.rules) };
  }

  @Transactional({ propagation: "requires_new" })
  async preparation(
    ctx: SandboxUseContext,
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
  ) {
    const current = await this.authority.resolve(ctx, "stat", signal);
    this.locks.assertHeld("device", ctx.deviceId);
    await this.enrollment(ctx.orgId, ctx.deviceId);
    return {
      rootConversationId: current.rootConversationId,
      rules: await verifyPublication(current.rules),
    };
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
    const c = read.claim;
    if (
      c.orgId !== ctx.orgId ||
      c.conversationId !== ctx.holderConversationId ||
      c.runId !== ctx.actor.runId
    )
      denied("The kernel read does not match its run start");
    const { rules } = await this.authority.resolveKernelRead(ctx, read, method, path, signal);
    this.locks.assertHeld("root", c.rootId);
    await this.assertKernelReadRun(ctx, read);
    await this.enrollment(ctx.orgId, ctx.deviceId);
    return verifyPublication(parseOperationRules(rules));
  }

  @Transactional({ propagation: "requires_new" })
  async readRules(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    method: SandboxAuthorityOperation,
    signal: AbortSignal,
    verifyPublication: VerifyPublication,
  ) {
    const current = await this.resolve(ctx, i, method, signal);
    if (current.rules.outsideSandbox) denied("File operations cannot run outside the sandbox");
    return verifyPublication(parseOperationRules(current.rules));
  }

  private async resolve(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    method: SandboxAuthorityOperation,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const current = await this.authority.resolveInvocation(
      ctx,
      method,
      { runId: i.claim.runId, callId: i.callId },
      signal,
    );
    this.locks.assertHeld("device", ctx.deviceId);
    this.locks.assertHeld("root", i.claim.rootId);
    await this.assertClaim(ctx, i);
    if (current.rootConversationId !== i.claim.rootId)
      denied("The operation root no longer matches the execution claim");
    const deadline = Math.min(current.admitBeforeMs, i.deadlineMs);
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
      denied("Operation admission deadline elapsed");
    const machine = await this.enrollment(ctx.orgId, ctx.deviceId);
    if (current.owner && !machine) denied("The device enrollment is unavailable");
    return { ...current, deadline, machine };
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
    const method = operation === "backgroundStart" ? "background" : operation;
    const id = operationIdFor(i);
    const hash = permissionScopeHash({
      method,
      inputDigest: describeOperationPayload(input).digest,
    });
    const current = await this.resolve(ctx, i, operation, signal);
    const rules = await instance.verifyPublication(parseOperationRules(current.rules));
    const project = current.projectWriteAuthority;
    if (project && method === "writeFile" && rules.writeRoots !== "instance") {
      const path = (input as { path: string }).path;
      if (
        withinDirectory(path, project.path) &&
        !rules.writeRoots.some((root) => withinDirectory(path, root))
      )
        denied(PROJECT_CONFIRMATION_REQUIRED);
    }
    const start = input as ManagedStartArgs;
    if (method === "background") assertManagedArtifactAdmitted(rules, start);
    if (rules.outsideSandbox) {
      if (method === "writeFile") denied("A file write cannot run outside the sandbox");
      const subject = await outsideExecSubject({
        ...(input as OutsideSandboxExec),
        ...(method === "background" && {
          background: {
            taskId: start.taskId,
            outputPath: start.outputPath,
            retainUntilMs: start.retainUntilMs,
          },
        }),
      });
      if (subject !== current.outsideSubject) throw new OutsideExecSubjectMismatch();
    }
    const vector = authorityVectorFor(
      await this.epochs.readLocked({
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        rootConversationId: i.claim.rootId,
      }),
      current.owner,
    );
    const bound = await this.db
      .selectFrom("device_instances")
      .select(["handle", "created_at"])
      .where("org_id", "=", ctx.orgId)
      .where("device_id", "=", ctx.deviceId)
      .where("provider", "=", instance.provider)
      .where("status", "=", "running")
      .executeTakeFirst();
    if (
      !bound?.handle ||
      bound.handle.id !== instance.handle.id ||
      String(bound.created_at.getTime()) !== instance.generation
    )
      return denied("The held instance is no longer current");
    if (
      !current.machine &&
      (await this.needsReplacement(ctx.orgId, ctx.deviceId, bound.created_at))
    )
      denied("This instance has unresolved work and must be replaced");
    // Legacy ordinals counted reads. A call with any legacy intent cannot be
    // renumbered safely, even if the old process has since been stopped.
    const legacy = await this.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("org_id", "=", ctx.orgId)
      .where("run_id", "=", i.claim.runId)
      .where("call_id", "=", i.callId)
      .where("legacy", "=", true)
      .executeTakeFirst();
    if (legacy) denied("A legacy operation already consumed this call");
    const tag = deviceExecTag(Date.now(), randomUUID());
    const inserted = await this.db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: id,
        org_id: ctx.orgId,
        account_id: ctx.actor.accountId,
        device_id: ctx.deviceId,
        root_conversation_id: i.claim.rootId,
        conversation_id: ctx.holderConversationId,
        run_id: i.claim.runId,
        call_id: i.callId,
        ordinal: i.ordinal,
        method,
        input_hash: hash,
        // Reserve one archive identity per operation before either worker can spill.
        ...(method === "exec" && {
          input: JSON.stringify({
            outputId: randomUUID(),
            timeoutMs: (input as { timeoutMs: number }).timeoutMs,
          }),
        }),
        tag,
        granted_hosts: JSON.stringify(current.grantedHosts),
        rules: JSON.stringify(rules),
        epochs: JSON.stringify(vector),
        provider: instance.provider,
        provider_version: instance.providerVersion,
        instance_id: instance.handle.id,
        instance_handle: JSON.stringify(instance.handle),
        instance_created_at: bound.created_at,
        instance_machine_id: current.machine,
        deadline: new Date(current.deadline),
        retain_until: new Date(current.deadline + 86400000),
        execution_id: i.claim.executionId,
        holder_token: holder,
        state: "dispatching",
      })
      .onConflict((oc) => oc.column("operation_id").doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!inserted) {
      const row = await this.db
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("org_id", "=", ctx.orgId)
        .where("device_id", "=", ctx.deviceId)
        .where("operation_id", "=", id)
        .executeTakeFirstOrThrow();
      if (
        row.legacy ||
        row.instance_id !== instance.handle.id ||
        row.provider !== instance.provider ||
        row.instance_machine_id !== current.machine ||
        row.instance_created_at?.getTime() !== bound.created_at.getTime()
      )
        throw new SandboxOperationOutcomeUnknownError(
          "The original operation cannot be repeated on this instance",
        );
      if (
        row.account_id !== ctx.actor.accountId ||
        row.conversation_id !== ctx.holderConversationId ||
        row.root_conversation_id !== i.claim.rootId ||
        row.method !== method ||
        row.input_hash !== hash
      )
        denied("Stable operation identity was reused with different input");
      return { row, fresh: false };
    }
    const ownerCommand = current.owner && method !== "writeFile";
    if (ownerCommand) await bindExec(this.db.db, inserted, rules, current.workSource);
    if (method === "background") await this.bindBackgroundDispatch(inserted, i, start, current);
    await this.scheduleExpiry(inserted);
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-${id}`,
      orgId: ctx.orgId,
      data: { operationId: id, orgId: ctx.orgId },
      runAt: new Date(inserted.deadline.getTime() + 5_000),
    });
    signal.throwIfAborted();
    if (current.deadline <= Date.now()) denied("Operation admission deadline elapsed");
    return {
      row: inserted,
      fresh: true,
      ...(ownerCommand && { authoritySource: current.workSource.authoritySource }),
    };
  }

  /** Admission commits before provider I/O. A withdrawal may win that gap. Recheck
   * the exact command and its original grant, never substitute a new auto decision. */
  @Transactional({ propagation: "requires_new" })
  async checkCommandDispatch(
    ctx: SandboxUseContext,
    i: OperationInvocation,
    row: OperationIntent,
    source: "auto" | "once",
    signal: AbortSignal,
  ) {
    const current = await this.resolve(
      ctx,
      i,
      row.method === "background" ? "backgroundStart" : "exec",
      signal,
    );
    const { orgId, deviceId } = ctx;
    await assertDeviceAvailable(this.db.db, orgId, deviceId);
    const vector = authorityVectorFor(
      await this.epochs.readLocked({ orgId, deviceId, rootConversationId: i.claim.rootId }),
      true,
    );
    if (
      !current.owner ||
      !current.machine ||
      current.machine !== row.instance_machine_id ||
      current.workSource.authoritySource !== source ||
      permissionScopeHash(vector) !== permissionScopeHash(row.epochs)
    )
      denied("Device authority changed before dispatch");
    const live = await this.db
      .selectFrom("sandbox_operation_intents as op")
      .innerJoin("device_instances as instance", (j) =>
        j
          .onRef("instance.org_id", "=", "op.org_id")
          .onRef("instance.device_id", "=", "op.device_id")
          .onRef("instance.provider", "=", "op.provider"),
      )
      .select(["instance.handle", "instance.created_at"])
      .where("op.org_id", "=", orgId)
      .where("op.device_id", "=", deviceId)
      .where("op.operation_id", "=", row.operation_id)
      .where("op.state", "=", "dispatching")
      .where("op.tag", "=", row.tag)
      .where("op.execution_id", "=", i.claim.executionId)
      .where("op.instance_id", "=", row.instance_id)
      .where("op.instance_machine_id", "=", current.machine)
      .where("instance.status", "=", "running")
      .executeTakeFirst();
    if (
      !live?.handle ||
      live.handle.id !== row.instance_id ||
      live.created_at.getTime() !== row.instance_created_at?.getTime()
    )
      denied("The command or its instance was withdrawn before dispatch");
    if (source === "auto") {
      const grant = current.workSource.grant;
      if (!grant) return denied("The automatic grant was withdrawn before dispatch");
      const dependency = await this.db
        .selectFrom("device_work_bindings as b")
        .innerJoin("device_work_dependencies as d", (j) =>
          j.onRef("d.org_id", "=", "b.org_id").onRef("d.binding_id", "=", "b.id"),
        )
        .select("b.id")
        .where("b.org_id", "=", orgId)
        .where("b.device_id", "=", deviceId)
        .where("b.account_id", "=", ctx.actor.accountId)
        .where("b.instance_id", "=", row.instance_id)
        .where("b.machine_id", "=", current.machine)
        .where("b.epoch", "=", grant.scope.epoch)
        .where("b.tag", "=", row.tag)
        .where("b.status", "=", "dispatching")
        .where("d.authority_kind", "=", "delegation")
        .where("d.authority_id", "=", grant.id)
        .where("d.revision", "=", grant.revision)
        .executeTakeFirst();
      if (!dependency) denied("The automatic grant binding changed before dispatch");
    }
  }
  private async bindBackgroundDispatch(
    r: OperationIntent,
    invocation: OperationInvocation,
    b: ManagedStartArgs,
    authority: Resolved,
  ) {
    const bound = await this.db
      .updateTable("background_tasks")
      .set({
        launch_state: "dispatched",
        input_digest: r.input_hash,
        run_execution_id: invocation.claim.executionId,
        task_tag: r.tag,
        instance_id: r.instance_id,
        instance_provider: r.provider,
        instance_provider_version: r.provider_version,
        instance_generation: String(r.instance_created_at?.getTime()),
        profile_revision: authority.profileRevision,
        ceiling_revision: authority.ceilingRevision,
        permission_grant_id: authority.permissionGrantId,
        network_authority:
          authority.executionGrants === null ? null : JSON.stringify(authority.executionGrants),
      })
      .where("id", "=", b.taskId)
      .where("operation_id", "=", r.operation_id)
      .where("org_id", "=", r.org_id)
      .where("device_id", "=", r.device_id)
      .where("run_id", "=", invocation.claim.runId)
      .where("call_id", "=", invocation.callId)
      .where("launch_state", "=", "pending")
      .where("status", "=", "running")
      .where("command", "=", b.command)
      .where("working_root", "=", b.cwd)
      .where("output_path", "=", b.outputPath)
      .where("retain_until", "=", new Date(b.retainUntilMs))
      .where(sql<boolean>`NOT ${stopRequested}`)
      .executeTakeFirst();

    if (bound.numUpdatedRows !== 1n)
      denied("The background task reservation changed or was stopped before dispatch");
  }

  /** All writes after I/O match the original server-selected identity, even after replacement. */
  private exact(row: OperationIntent) {
    return this.db
      .updateTable("sandbox_operation_intents")
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("operation_id", "=", row.operation_id)
      .where("tag", "=", row.tag)
      .where("provider", "=", row.provider)
      .where("execution_id", "=", row.execution_id)
      .where("instance_id", "is not distinct from", row.instance_id)
      .where("instance_created_at", "is not distinct from", row.instance_created_at)
      .where("instance_machine_id", "is not distinct from", row.instance_machine_id);
  }

  @Transactional({ propagation: "requires_new" })
  async acknowledgeBackground(row: OperationIntent, startedAt: string | null): Promise<void> {
    if (row.legacy || !row.instance_id || row.method !== "background")
      throw new Error("Invalid background dispatch");
    const ref = JSON.stringify({ instanceId: row.instance_id, tag: row.tag, startedAt });
    const updated = await this.exact(row)
      .set({
        state: "background-running",
        execution_ref: ref,
        outcome_unknown: false,
        updated_at: new Date(),
      })
      .where("state", "in", ["dispatching", "started-or-unknown"])
      .executeTakeFirst();
    if (!updated.numUpdatedRows) return;
    await trackExec(this.db.db, row, "background-running");
    const task = await this.db
      .updateTable("background_tasks")
      .set({
        launch_state: "acknowledged",
        execution_ref: ref,
        sandbox_created_at: row.instance_created_at,
      })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("operation_id", "=", row.operation_id)
      .where("instance_id", "=", row.instance_id)
      .where("task_tag", "=", row.tag)
      .where("status", "=", "running")
      .where("launch_state", "=", "dispatched")
      .where(sql<boolean>`NOT ${stopRequested}`)
      .executeTakeFirst();
    if (!task.numUpdatedRows) await this.cancel(row, "cancelled");
  }

  @Transactional({ propagation: "requires_new" })
  async settle(
    row: OperationIntent,
    result: unknown,
    presentation?: ExecPresentation,
  ): Promise<void> {
    const updated = await this.exact(row)
      .set({
        state: "completed",
        outcome_unknown: false,
        updated_at: new Date(),
      })
      .where("state", "in", ["dispatching", "started-or-unknown"])
      .where("legacy", "=", false)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) return;
    await trackExec(this.db.db, row, "stopped");
    if (row.method === "background") {
      if (!result || typeof result !== "object" || !("$failure" in result))
        throw new Error("A background launch must be acknowledged");
      const failure = result.$failure as OperationFailure;
      await this.db
        .updateTable("background_tasks")
        .set({
          status: "failed",
          launch_state: "terminal",
          finished_at: new Date(),
          lost_reason: `launch refused: ${launchRefusedText(failure.kind, failure.message)}`,
          stopping_at: null,
        })
        .where("org_id", "=", row.org_id)
        .where("device_id", "=", row.device_id)
        .where("operation_id", "=", row.operation_id)
        .where("task_tag", "=", row.tag)
        .where("status", "=", "running")
        .execute();
    }
    const payload =
      row.retain_until.getTime() <= Date.now()
        ? JSON.stringify({ $expired: true })
        : await this.payloads.save(row.operation_id, "result", result);
    await this.exact(row)
      .set({
        result: payload,
        ...(presentation && { input: JSON.stringify({ ...(row.input as object), presentation }) }),
      })
      .execute();
  }

  /** Recover only the admitted Bash call. No provider, instance or current grant is needed. */
  async recoverCommand(key: {
    orgId: string;
    accountId: string;
    conversationId: string;
    runId: string;
    callId: string;
  }) {
    // Bash has a single mutating invocation. Reads do not consume an ordinal.
    const id = operationIdFor({ claim: key, callId: key.callId, ordinal: 0 });
    const row = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", key.orgId)
      .where("account_id", "=", key.accountId)
      .where("conversation_id", "=", key.conversationId)
      .where("run_id", "=", key.runId)
      .where("call_id", "=", key.callId)
      .where("operation_id", "=", id)
      .where("method", "in", ["exec", "background"])
      .executeTakeFirst();
    if (!row || row.state === "pending" || row.state === "admitted") return;
    const uncertain = { kind: "uncertain" } as const;
    if (row.legacy || row.outcome_unknown || row.state === "revoked") return uncertain;
    if (
      row.method === "background" &&
      row.state === "background-running" &&
      row.execution_ref?.tag === row.tag
    ) {
      const task = await this.db
        .selectFrom("background_tasks")
        .select(["id", "description", "output_path"])
        .where("org_id", "=", key.orgId)
        .where("conversation_id", "=", key.conversationId)
        .where("run_id", "=", key.runId)
        .where("call_id", "=", key.callId)
        .where("operation_id", "=", id)
        .where("task_tag", "=", row.tag)
        .executeTakeFirst();
      return task ? { kind: "background" as const, task } : uncertain;
    }
    if (row.state !== "completed" || !row.instance_handle) return uncertain;
    let value: unknown;
    try {
      value = await this.payloads.load(id, "result", row.result);
    } catch (error) {
      if (isSandboxOperationOutcomeUnknownError(error)) return uncertain;
      throw error;
    }
    if (value && typeof value === "object" && "$failure" in value) {
      const failure = value.$failure as OperationFailure;
      if (failure.kind === "not_sent") return;
      if (failure.kind !== "failed")
        return {
          kind: "refused" as const,
          consent: outsideSandboxConsentOf(new SandboxScopeDeniedError(failure.message)),
        };
      return { kind: "failed" as const, message: failure.message };
    }
    if (row.method !== "exec" || !value || typeof value !== "object" || "$expired" in value)
      return uncertain;
    const { timeoutMs, presentation, outputId } =
      (row.input as {
        timeoutMs?: number;
        presentation?: ExecPresentation;
        outputId?: string;
      } | null) ?? {};
    // An approval can force a spill below the usual output threshold. Only the
    // archive reserved by this invocation is evidence that the spill happened.
    const archive = outputId
      ? await this.db
          .selectFrom("tool_outputs")
          .select(["id", "content", "size_chars as sizeChars", "line_count as lineCount"])
          .where("org_id", "=", key.orgId)
          .where("conversation_id", "=", key.conversationId)
          .where("call_id", "=", key.callId)
          .where("id", "=", outputId)
          .where("expires_at", ">", sql<Date>`now()`)
          .executeTakeFirst()
      : undefined;
    return {
      kind: "completed" as const,
      archive,
      result: parseExecResult(operationResult(value)),
      workspace: rootsOf(row.instance_handle).workspace,
      presentation,
      timeoutMs,
    };
  }

  async result(row: OperationIntent): Promise<unknown> {
    if (row.legacy || row.outcome_unknown || row.state !== "completed")
      throw new SandboxOperationOutcomeUnknownError(
        "This operation may have run. Its outcome is unknown. Do not retry it.",
      );
    return operationResult(await this.payloads.load(row.operation_id, "result", row.result));
  }

  @Transactional({ propagation: "requires_new" })
  async unknown(row: OperationIntent): Promise<void> {
    const changed = await this.exact(row)
      .set({ state: "started-or-unknown", outcome_unknown: true, updated_at: new Date() })
      .where("state", "=", "dispatching")
      .executeTakeFirst();
    if (changed.numUpdatedRows) await trackExec(this.db.db, row, "started-or-unknown");
    if (changed.numUpdatedRows)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_RECONCILE,
        jobId: `${OPERATION_RECONCILE}-${row.operation_id}-unknown`,
        orgId: row.org_id,
        data: { operationId: row.operation_id, orgId: row.org_id },
      });
  }

  @Transactional({ propagation: "requires_new" })
  async defer(row: OperationIntent, revoke: boolean): Promise<void> {
    const key = revoke ? "revoke_attempt" : "reconcile_attempt";
    // An exhausted stop stays owed. Only a wake or the bounded sweep retries it from here.
    if (revoke && row.revoke_attempt >= 8) return;
    const attempt = row[key] + 1;
    const changed = await this.exact(row)
      .set({ [key]: attempt, updated_at: new Date() })
      .where(key, "=", row[key])
      .where("state", "in", revoke ? ["revoked"] : ["dispatching", "started-or-unknown"])
      .where("owner_acknowledged_uncertain", "=", false)
      .where("revoke_acknowledged", "=", false)
      .executeTakeFirst();
    if (!changed.numUpdatedRows) return;
    if (revoke && attempt >= 8) return;
    const name = revoke ? OPERATION_REVOKE : OPERATION_RECONCILE;
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name,
      jobId: `${name}-${row.operation_id}-retry-${attempt}`,
      orgId: row.org_id,
      data: { operationId: row.operation_id, orgId: row.org_id, attempt },
      runAt: new Date(Date.now() + Math.min(30000 * 2 ** Math.min(attempt - 1, 10), 3600000)),
    });
  }

  /** A lost job and a command that exhausted its retries are both still owed. */
  async requeueStops(signal?: AbortSignal) {
    // org-filter: deployment-wide scan of overdue stops. Each job carries its own org.
    return asPlatform("requeue overdue sandbox stops", () =>
      this.txHost.run(async () => {
        const now = new Date();
        const rows = await this.db
          .selectFrom("sandbox_operation_intents")
          .select(["operation_id", "org_id", "revoke_attempt"])
          .where("state", "=", "revoked")
          .where("owner_acknowledged_uncertain", "=", false)
          .where("revoke_acknowledged", "=", false)
          // A legacy ID cannot be sent as a command tag. Only a recorded destruction
          // can make progress here. Enrolled work belongs to the gateway and owner.
          .where((eb) =>
            eb.or([
              eb("legacy", "=", false),
              eb.and([
                eb("instance_machine_id", "is", null),
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("device_machines as m")
                      .select("m.id")
                      .whereRef("m.org_id", "=", "sandbox_operation_intents.org_id")
                      .whereRef("m.device_id", "=", "sandbox_operation_intents.device_id"),
                  ),
                ),
                eb.exists(
                  eb
                    .selectFrom("device_instance_destructions as d")
                    .select("d.device_id")
                    .whereRef("d.device_id", "=", "sandbox_operation_intents.device_id")
                    .whereRef("d.provider", "=", "sandbox_operation_intents.provider")
                    .where(
                      "d.instance_generation",
                      "=",
                      sql<string>`trunc(extract(epoch from sandbox_operation_intents.instance_created_at)*1000)::text`,
                    )
                    .where("d.confirmed", "=", true),
                ),
              ]),
            ]),
          )
          .where("updated_at", "<", new Date(now.getTime() - 3_600_000))
          .orderBy("updated_at")
          .limit(100)
          .forUpdate()
          .skipLocked()
          .execute();
        for (const row of rows) {
          signal?.throwIfAborted();
          await this.db
            .updateTable("sandbox_operation_intents")
            .set({ updated_at: now })
            .where("operation_id", "=", row.operation_id)
            .where("org_id", "=", row.org_id)
            .execute();
          await this.outbox.add({
            queue: "cap-kernel-maintenance",
            name: OPERATION_REVOKE,
            jobId: [
              OPERATION_REVOKE,
              row.operation_id,
              "sweep",
              Math.floor(now.getTime() / 3_600_000),
            ].join("-"),
            orgId: row.org_id,
            data: { operationId: row.operation_id, orgId: row.org_id, attempt: row.revoke_attempt },
          });
        }
        return rows.length;
      }),
    );
  }

  /** A tag status cannot prove that a delayed start is fenced. Owe a tombstone as well. */
  @Transactional({ propagation: "requires_new" })
  async abandon(row: OperationIntent): Promise<void> {
    if (row.method === "writeFile") {
      await this.exact(row)
        .set({ state: "completed", outcome_unknown: true, updated_at: new Date() })
        .where("state", "in", ["dispatching", "started-or-unknown"])
        .execute();
      return;
    }
    await this.cancel(row, "unconfirmed", true);
  }
  private async cancel(row: OperationIntent, reason: string, unconfirmedOnly = false) {
    const changed = await this.exact(row)
      .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
      .where(
        "state",
        "in",
        unconfirmedOnly
          ? ["dispatching", "started-or-unknown"]
          : ["dispatching", "started-or-unknown", "background-running"],
      )
      .executeTakeFirst();
    if (!changed.numUpdatedRows) return;
    await trackExec(this.db.db, row, "stopping");
    if (row.method === "background") {
      await this.db
        .updateTable("background_tasks")
        .set({
          launch_state: "cancel-pending",
          cancel_requested_at: sql`coalesce(cancel_requested_at,now())`,
        })
        .where("org_id", "=", row.org_id)
        .where("device_id", "=", row.device_id)
        .where("operation_id", "=", row.operation_id)
        .where("task_tag", "=", row.tag)
        .where("launch_state", "in", ["acknowledged", "dispatched"])
        .execute();
    }
    await this.enqueueStop(row, reason);
  }
  private async enqueueStop(row: OperationIntent, reason: string) {
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${row.operation_id}`,
      orgId: row.org_id,
      data: { orgId: row.org_id, operationId: row.operation_id, reason },
    });
  }

  /** Joins the revoking transaction, under the grant writer's exclusive lock. */
  @Transactional({ propagation: "mandatory" })
  async oweKill(input: {
    orgId: string;
    deviceId: string;
    tags: readonly string[] | "all";
    reason: string;
  }) {
    this.locks.assertHeld("device", input.deviceId, true);
    if (input.tags !== "all" && !input.tags.length) return;
    let q = this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", input.orgId)
      .where("device_id", "=", input.deviceId)
      .where("legacy", "=", false)
      .where("method", "in", ["exec", "background"])
      .where("state", "in", ["dispatching", "started-or-unknown", "background-running"]);
    if (input.tags !== "all") q = q.where("tag", "in", input.tags);
    for (const row of await q.orderBy("operation_id").forUpdate().execute())
      await this.cancel(row, input.reason);
  }

  /** Never resume or reuse an instance with unaddressable or retired work. */
  async needsReplacement(orgId: string, deviceId: string, createdAt: Date) {
    const unbound = await this.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where("owner_acknowledged_uncertain", "=", false)
      .where("instance_created_at", "is", null)
      .executeTakeFirst();
    if (unbound) denied("Retire unresolved legacy work before using this device");
    return !!(await this.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where((eb) =>
        eb.or([eb("legacy", "=", true), eb("owner_acknowledged_uncertain", "=", true)]),
      )
      .where("instance_created_at", "=", createdAt)
      .executeTakeFirst());
  }

  /** Only a fenced destruction of this exact cloud generation proves termination. */
  async confirmedDestruction(row: OperationIntent) {
    if (row.instance_machine_id || !row.instance_created_at || (await this.legacyEnrollment(row)))
      return false;
    return !!(await this.db
      .selectFrom("device_instance_destructions")
      .select("device_id")
      .where("device_id", "=", row.device_id)
      .where("provider", "=", row.provider)
      .where("instance_generation", "=", String(row.instance_created_at.getTime()))
      .where("confirmed", "=", true)
      .executeTakeFirst());
  }

  // Called after the conditional journal update, in the same receipt transaction.
  // Destruction closes the obligation without proving the command ever exited.
  @Transactional({ propagation: "mandatory" })
  async retireDestroyed(row: OperationIntent) {
    if (!(await this.confirmedDestruction(row))) throw new Error("Destruction evidence changed");
    const marker = await this.db
      .selectFrom("device_provider_stop_evidence")
      .select(["obligation_id", "allocation_id"])
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("source_kind", "=", "operation")
      .where("source_id", "=", row.operation_id)
      .where("target_kind", "=", "tag")
      .where("target_id", "=", row.tag)
      .where("settled_at", "is", null)
      .where("retired_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!marker) return;
    if (!marker.allocation_id || !row.instance_id) throw new Error("Missing original allocation");
    await this.db
      .selectFrom("device_provider_allocations")
      .select("allocation_id")
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("allocation_id", "=", marker.allocation_id)
      .where("resource_role", "=", "instance")
      .where("provider", "=", row.provider)
      .where("engine_resource_id", "=", row.instance_id)
      .where("state", "=", "retired")
      .forShare()
      .executeTakeFirstOrThrow();
    await this.exact(row)
      .set({ outcome_unknown: true })
      .returning("operation_id")
      .executeTakeFirstOrThrow();
    await this.db
      .updateTable("device_provider_stop_evidence")
      .set({ retired_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", row.org_id)
      .where("obligation_id", "=", marker.obligation_id)
      .where("settled_at", "is", null)
      .where("retired_at", "is", null)
      .returning("obligation_id")
      .executeTakeFirstOrThrow();
  }

  async legacyEnrollment(row: OperationIntent) {
    return !!(await this.db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .executeTakeFirst());
  }

  /** Only a matching current enrollment can answer for a dial-in command. */
  async originalHandle(row: OperationIntent) {
    if (
      !row.instance_handle ||
      !row.instance_id ||
      row.instance_handle.id !== row.instance_id ||
      !row.instance_created_at
    )
      throw new Error("The original device instance is unavailable");
    if (row.legacy) throw new Error("A legacy operation ID cannot identify a v2 command");
    if (row.instance_machine_id !== (await this.enrollment(row.org_id, row.device_id, false)))
      throw new Error("The original enrollment is unavailable");
    return row.instance_handle;
  }

  /** A replacement may answer an in-flight call with a tombstone for a tag it never saw. */
  async verifyReply(row: OperationIntent) {
    if (row.instance_machine_id !== null) await this.originalHandle(row);
  }

  async byTag(orgId: string, deviceId: string, tag: string) {
    return this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("tag", "=", tag)
      .where("method", "in", ["exec", "background"])
      .executeTakeFirstOrThrow();
  }

  @Transactional({ propagation: "requires_new" })
  async acknowledgeRevocation(
    row: OperationIntent,
    proof?: "stopped",
    finish?: () => Promise<void>,
    // Only DB checks against the locked source. A failure rolls back the receipt too.
    verifyStop?: () => Promise<void>,
  ) {
    const updated = await this.exact(row)
      .where("account_id", "=", row.account_id)
      .where("method", "=", row.method)
      .where("legacy", "=", row.legacy)
      .set({ revoke_acknowledged: true, updated_at: new Date() })
      .where("owner_acknowledged_uncertain", "=", false)
      .where("revoke_acknowledged", "=", false)
      .where("state", "=", "revoked")
      .executeTakeFirst();
    if (!updated.numUpdatedRows) return false;
    await verifyStop?.();
    const binding = await trackExec(this.db.db, { ...row, revoke_acknowledged: true }, "stopped");
    if (proof === "stopped" && binding) {
      const target = tagStopTarget(binding, row);
      if (target) {
        // Enrollment writers lock the machine before the journal. We already hold the
        // journal, so check a snapshot here to avoid reversing that order. A later epoch
        // change cannot invalidate a stop verified against the original enrollment.
        const current = await this.db
          .selectFrom("device_machines")
          .select("id")
          .where("org_id", "=", row.org_id)
          .where("device_id", "=", row.device_id)
          .where("id", "=", target.machine_id)
          .where("revoked_at", "is", null)
          .where("legacy_settlement_fence", "is", null)
          .where(sql<boolean>`consent->>'epoch' = ${target.epoch}`)
          .executeTakeFirst();
        if (!current) throw new Error("The original enrollment changed during stop delivery");
        await settleStop(this.db.db, target);
      }
    }
    await finish?.();
    return true;
  }

  private async scheduleExpiry(row: OperationIntent): Promise<void> {
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_RECONCILE,
      jobId: `${OPERATION_RECONCILE}-expiry-${row.operation_id}-${row.retain_until.getTime()}`,
      data: { operationId: row.operation_id, orgId: row.org_id },
      orgId: row.org_id,
      runAt: row.retain_until,
    });
  }
  /** Keep the consumed ID/hash and cleanup obligations; expired bytes cannot authorize replay. */
  @Transactional({ propagation: "requires_new" })
  async expirePayload(id: string, orgId: string): Promise<void> {
    const expired = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ input: "null", result: JSON.stringify({ $expired: true }), updated_at: new Date() })
      .where("operation_id", "=", id)
      .where("org_id", "=", orgId)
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
        data: { deviceId, token, orgId: device?.org_id },
        ...(device && { orgId: device.org_id }),
      });
  }
  /** Cleanup association only: a claimed dead holder can never authorize dispatch. */
  @Transactional({ propagation: "requires_new" })
  async revokeHolders(
    deviceId: string,
    tokens: readonly string[],
    expectedOrgId?: string,
  ): Promise<void> {
    if (!tokens.length) return;
    await this.revokeMatching(
      deviceId,
      (eb) =>
        eb.and([
          eb("holder_token", "in", [...tokens]),
          eb("state", "in", ["admitted", "dispatching", "started-or-unknown"]),
        ]),
      expectedOrgId,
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
        eb("instance_created_at", "=", new Date(Number(instance.generation))),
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
    expectedOrgId?: string,
  ): Promise<void> {
    // org-filter: reads the device's own org to lock its subject; deviceId is the lifecycle
    // holder's leased device, not caller input
    const device = await this.db
      .selectFrom("devices")
      .select("org_id")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!device || (expectedOrgId !== undefined && device.org_id !== expectedOrgId)) return;
    await this.locks.acquire({ orgId: device.org_id, deviceId }, { kind: "admit" });
    const rows = await this.db
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
      .where("device_id", "=", deviceId)
      .where("org_id", "=", device.org_id)
      .where(where)
      .returningAll()
      .execute();
    for (const row of rows) await trackExec(this.db.db, row, "stopping");
    // A revoked start never gets its exact ref: its task would keep running and hold its
    // `maxTasks` slot forever. It ends now, in the revocation's transaction; the exact revoke (the
    // operation tombstone) stays owed below, so the possibly launched process is still cancelled.
    const starts = rows.filter((r) => r.method === "background").map((r) => r.operation_id);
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
        data: { operationId: row.operation_id, orgId: device.org_id },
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
      .where("instance_created_at", "=", new Date(Number(instance.generation)))
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where("owner_acknowledged_uncertain", "=", false)
      .execute();
    for (const { operation_id: operationId } of rows)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-${operationId}-destroyed`,
        data: { operationId, orgId },
        orgId,
      });
  }

  async owedRevocations(deviceId: string, instance: RevokedIncarnation, limit?: number) {
    let q = this.db
      .selectFrom("sandbox_operation_intents as i")
      .selectAll("i")
      .where("i.device_id", "=", deviceId)
      .where("i.provider", "=", instance.provider)
      .where("i.instance_created_at", "=", new Date(Number(instance.generation)))
      .where("i.method", "in", ["exec", "background"])
      .where("i.revoke_acknowledged", "=", false)
      .where("i.owner_acknowledged_uncertain", "=", false)
      .where((eb) =>
        eb.or([
          eb("i.state", "=", "revoked"),
          eb.and([
            eb("i.state", "=", "background-running"),
            eb.exists(
              eb
                .selectFrom("background_tasks as t")
                .select("t.id")
                .whereRef("t.org_id", "=", "i.org_id")
                .whereRef("t.device_id", "=", "i.device_id")
                .whereRef("t.operation_id", "=", "i.operation_id")
                .where("t.launch_state", "=", "cancel-pending"),
            ),
          ]),
        ]),
      )
      .orderBy("i.created_at");
    if (limit !== undefined) q = q.limit(limit);
    return q.execute();
  }
  /** A person's or tool's stop can outlive the replica which first tried it. */
  @Transactional()
  async adoptOwedStop(row: OperationIntent): Promise<boolean> {
    const updated = await this.exact(row)
      .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
      .where("method", "=", "background")
      .where("legacy", "=", false)
      .where("state", "in", ["background-running", "dispatching", "started-or-unknown"])
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("background_tasks as t")
            .select("t.id")
            .where("t.org_id", "=", row.org_id)
            .where("t.operation_id", "=", row.operation_id)
            .where("t.device_id", "=", row.device_id)
            .where("t.task_tag", "=", row.tag)
            .where("t.launch_state", "=", "cancel-pending"),
        ),
      )
      .executeTakeFirst();
    if (updated.numUpdatedRows) await trackExec(this.db.db, row, "stopping");
    return updated.numUpdatedRows > 0n;
  }
}
