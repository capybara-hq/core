import { randomUUID } from "node:crypto";
import {
  deviceExecTag,
  type OperationRules,
  parseOperationRules,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import {
  assertManagedArtifactAdmitted,
  OutsideExecSubjectMismatch,
  type OutsideSandboxExec,
  outsideExecSubject,
} from "../../background/launch.js";
import { bindExec } from "../../devices/grant-exec.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../../devices/project-confirmation.js";
import { assertDeviceAvailable } from "../../devices/withdrawal-fence.js";
import type { ManagedStartArgs } from "../held-operations.js";
import { describeOperationPayload } from "../operation-payloads.js";
import { authorityVectorFor } from "../permission-authority-epochs.js";
import { permissionScopeHash } from "../permission-facts.js";
import { withinDirectory } from "../review/permission-candidate.js";
import type { SandboxUseContext } from "../use-context.js";
import { resolveInvocation } from "./admission.js";
import { denied, stopRequested } from "./helpers.js";
import { operationIdFor } from "./results.js";
import {
  OPERATION_RECONCILE,
  type OperationInstance,
  type OperationIntent,
  type OperationIntentsHost,
  type OperationInvocation,
  type ResolvedAdmission,
  type ResolvedInvocation,
} from "./types.js";

async function assertWriteAndOutsideRules(
  method: "exec" | "background" | "writeFile",
  rules: OperationRules,
  current: ResolvedAdmission,
  input: unknown,
): Promise<void> {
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
  if (!rules.outsideSandbox) return;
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

async function assertBoundInstance(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  i: OperationInvocation,
  instance: OperationInstance,
  current: ResolvedAdmission,
): Promise<{ created_at: Date }> {
  const bound = await host.db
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
  if (!current.machine && (await host.needsReplacement(ctx.orgId, ctx.deviceId, bound.created_at)))
    denied("This instance has unresolved work and must be replaced");
  // Legacy ordinals counted reads. A call with any legacy intent cannot be
  // renumbered safely, even if the old process has since been stopped.
  const legacy = await host.db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", ctx.orgId)
    .where("run_id", "=", i.claim.runId)
    .where("call_id", "=", i.callId)
    .where("legacy", "=", true)
    .executeTakeFirst();
  if (legacy) denied("A legacy operation already consumed this call");
  return bound;
}

async function readExistingIntent(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  i: OperationInvocation,
  instance: OperationInstance,
  current: ResolvedAdmission,
  bound: { created_at: Date },
  method: "exec" | "background" | "writeFile",
  hash: string,
  id: string,
): Promise<OperationIntent> {
  const row = await host.db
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
  return row;
}

async function bindBackgroundDispatch(
  host: OperationIntentsHost,
  r: OperationIntent,
  invocation: OperationInvocation,
  b: ManagedStartArgs,
  authority: ResolvedInvocation,
): Promise<void> {
  const bound = await host.db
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

async function scheduleExpiry(host: OperationIntentsHost, row: OperationIntent): Promise<void> {
  await host.outbox.add({
    queue: "cap-kernel-maintenance",
    name: OPERATION_RECONCILE,
    jobId: `${OPERATION_RECONCILE}-expiry-${row.operation_id}-${row.retain_until.getTime()}`,
    data: { operationId: row.operation_id, orgId: row.org_id },
    orgId: row.org_id,
    runAt: row.retain_until,
  });
}

/**
 * Lock live authority through dispatch commit. Only the inserting transaction may send the
 * command. A duplicate call, even on the same execution claim, can only read its outcome.
 */
export async function beginOperation(
  host: OperationIntentsHost,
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
  const current = await resolveInvocation(host, ctx, i, operation, signal);
  const rules = await instance.verifyPublication(parseOperationRules(current.rules));
  await assertWriteAndOutsideRules(method, rules, current, input);
  const vector = authorityVectorFor(
    await host.epochs.readLocked({
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      rootConversationId: i.claim.rootId,
    }),
    current.owner,
  );
  const bound = await assertBoundInstance(host, ctx, i, instance, current);
  const tag = deviceExecTag(Date.now(), randomUUID());
  const inserted = await host.db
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
    const row = await readExistingIntent(host, ctx, i, instance, current, bound, method, hash, id);
    return { row, fresh: false };
  }
  const ownerCommand = current.owner && method !== "writeFile";
  if (ownerCommand) await bindExec(host.db.db, inserted, rules, current.workSource);
  if (method === "background") {
    await bindBackgroundDispatch(host, inserted, i, input as ManagedStartArgs, current);
  }
  await scheduleExpiry(host, inserted);
  await host.outbox.add({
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

/**
 * Admission commits before provider I/O. A withdrawal may win that gap. Recheck
 * the exact command and its original grant, never substitute a new auto decision.
 */
export async function checkCommandDispatch(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  i: OperationInvocation,
  row: OperationIntent,
  source: "auto" | "once",
  signal: AbortSignal,
): Promise<void> {
  const current = await resolveInvocation(
    host,
    ctx,
    i,
    row.method === "background" ? "backgroundStart" : "exec",
    signal,
  );
  const { orgId, deviceId } = ctx;
  await assertDeviceAvailable(host.db.db, orgId, deviceId);
  const vector = authorityVectorFor(
    await host.epochs.readLocked({ orgId, deviceId, rootConversationId: i.claim.rootId }),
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
  const live = await host.db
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
  if (source !== "auto") return;
  const grant = current.workSource.grant;
  if (!grant) return denied("The automatic grant was withdrawn before dispatch");
  const dependency = await host.db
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
