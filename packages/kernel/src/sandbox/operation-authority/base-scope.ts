import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import { hasUnattendedTaskRun } from "../../automations/unattended.js";
import type {
  PermissionProfileStore,
  PermissionRoot,
} from "../../conversations/permission-profile-store.js";
import { assertComputer } from "../../devices/conversation-policy.js";
import { liveDelegation } from "../../devices/live-delegation.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { hostGrantable } from "../device-sandbox.js";
import type { ExecutionGrants } from "../operation-authority-types.js";
import { assertNetworkCapability, type OperationRulesService } from "../operation-rules.js";
import { authorityVectorFor } from "../permission-authority-epochs.js";
import type { PermissionCallRef, PermissionReviewSnapshot } from "../permission-call-types.js";
import type { AppliedEnvironment } from "../permission-context-types.js";
import {
  hostsWithinOuter,
  type PermissionFacts,
  permissionScopeHash,
} from "../permission-facts.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  installedNetwork,
  OWNER_ROOT_REFUSED,
  RUNTIME_CAUSE,
  resolveEscalationRefusal,
  resolveWriteDirectories,
  withheldScope,
  writableOf,
} from "./rules.js";
import type {
  BaseScope,
  BaseScopeInput,
  OperationAuthorityHost,
  SnapshotOptions,
  WithheldScope,
} from "./types.js";

/**
 * The one actor liveness predicate of owner browsing, the recorded permission context and the
 * managed device context writer: an active account that is still a member of a live org.
 */
export async function checkActiveMember(
  db: KernelDb,
  orgId: string,
  accountId: string,
): Promise<boolean> {
  const member = await db
    .selectFrom("memberships as m")
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .select("m.account_id")
    .where("m.org_id", "=", orgId)
    .where("m.account_id", "=", accountId)
    .where("a.status", "=", "active")
    .where("o.deleted_at", "is", null)
    .executeTakeFirst();
  return member !== undefined;
}

export async function readSubjectFor(
  profiles: PermissionProfileStore,
  ctx: SandboxUseContext,
): Promise<{ orgId: string; deviceId: string; rootConversationId: string }> {
  const root = await profiles.readOwnedRoot(
    ctx.orgId,
    ctx.holderConversationId,
    ctx.actor.accountId,
  );
  assertComputer(root);
  return { orgId: ctx.orgId, deviceId: ctx.deviceId, rootConversationId: root.id };
}

export async function readWorkingRootFor(
  profiles: PermissionProfileStore,
  rules: OperationRulesService,
  input: { orgId: string; deviceId: string; conversationId: string },
): Promise<string> {
  const root = await profiles.readRoot(input.orgId, input.conversationId);
  assertComputer(root);
  return (
    await rules.workingPlace({
      orgId: input.orgId,
      deviceId: input.deviceId,
      root,
      holderConversationId: input.conversationId,
    })
  ).workingRoot;
}

/**
 * The actual run of an operation or context read: still this conversation's, triggered by this
 * actor and not ended; true when it serves an automation run (an unattended child or wake
 * included). Shared by admission and the recorded permission context.
 */
export async function runScheduledLocked(
  db: KernelDb,
  conversationId: string,
  accountId: string,
  runId: string,
): Promise<boolean> {
  const run = await db
    .selectFrom("runs")
    .select(["conversation_id", "trigger_account_id", "automation_run_id", "status"])
    .where("id", "=", runId)
    .executeTakeFirst();
  if (
    !run ||
    run.conversation_id !== conversationId ||
    run.trigger_account_id !== accountId ||
    !["running", "queued", "waiting"].includes(run.status)
  )
    throw new ApiError("forbidden", "The operation run is no longer authorized");
  return run.automation_run_id !== null;
}

/**
 * The call-independent base authority of a device for one root (B1): the device's policy and
 * owner facts, its working root (the validated project binding, else the recorded or reported
 * workspace) and the restricted base hosts after the owner and organization ceilings, including
 * the run's network grants and an unattended run's explicit task grants. No call expansion, no
 * operation, no provider call. Admission and the recorded permission context both read it here.
 */
export async function readBaseScopeLocked(
  host: OperationAuthorityHost,
  input: BaseScopeInput,
): Promise<BaseScope> {
  const { orgId, deviceId } = input;
  const { policy, sandbox, hostCeiling, hostRefusal, description, owner, declarations } =
    await host.facts.readDevice(orgId, deviceId);
  // An incapable provider cannot enforce even an empty allowlist. Refuse before consulting
  // the workspace or installed evidence, while previews retain the unsupported verdict.
  if (input.admission) assertNetworkCapability(declarations, policy.network.kind);
  // Resolve once under the authority locks, even on a run's first command.
  const delegation = owner
    ? await liveDelegation(host.db.db, {
        orgId,
        deviceId,
        accountId: input.accountId,
        rootConversationId: input.root.id,
        runId: input.runId,
      })
    : undefined;
  const place = await host.rules.workingPlace(input);
  const { workingRoot, projectRoot } = place;
  const projectWriteAuthority = owner
    ? await host.rules.projectWriteAuthority(orgId, deviceId, place)
    : undefined;
  // A device with an owner: its one rule function, under the locks this transaction holds.
  const rules = owner
    ? await host.rules.rulesLocked({
        orgId,
        deviceId,
        rootConversationId: input.root.id,
        runId: input.runId,
        place,
        authority: { delegation, fullAccess: input.effectiveProfile === "full-access" },
        ...(projectWriteAuthority && { project: projectWriteAuthority }),
      })
    : null;
  const grant = input.runId
    ? await host.grants.forExec({ orgId, deviceId, runId: input.runId })
    : undefined;
  // The run's or task's explicit host grants within the per-call ceiling: carried as the exec's
  // grants under any open network too (redundant there, so a later narrowing keeps them working).
  const grantHosts = (grant?.hosts ?? []).filter((h) => hostGrantable(hostCeiling, h));
  return {
    policy,
    description,
    workingRoot,
    projectRoot,
    projectWriteAuthority:
      projectWriteAuthority?.state === "applied" ? undefined : projectWriteAuthority,
    rules,
    delegation,
    grant,
    grantHosts,
    sandbox,
    hostCeiling,
    hostRefusal,
  };
}

async function resolveSnapshotUnattended(
  db: KernelDb,
  ctx: SandboxUseContext,
  root: PermissionRoot,
  crossing: SnapshotOptions["crossing"],
): Promise<boolean> {
  if (root.automation_id !== null) return true;
  if (!ctx.actor.runId) return false;
  const scheduled = await runScheduledLocked(
    db,
    ctx.holderConversationId,
    ctx.actor.accountId,
    ctx.actor.runId,
  );
  if (!scheduled) return false;
  // Attended site actions use the root's profile even after a person joins a scheduled run.
  // Sandbox operation admission keeps its stricter scheduled-run policy.
  return crossing !== "site-access" || (await hasUnattendedTaskRun(db.db, ctx.actor.runId));
}

async function resolveSnapshotTaskApproval(
  db: KernelDb,
  ctx: SandboxUseContext,
  owner: boolean,
  unattended: boolean,
  opts: SnapshotOptions,
): Promise<boolean> {
  if (
    (opts.crossing !== "widening" && !opts.admission) ||
    !owner ||
    !unattended ||
    !ctx.actor.runId
  )
    return false;
  return Boolean(await hasUnattendedTaskRun(db.db, ctx.actor.runId));
}

function resolveSnapshotWithheld(
  availability: Awaited<ReturnType<PermissionFacts["view"]>>["availability"],
  base: BaseScope,
  applied: AppliedEnvironment | null,
): WithheldScope | null {
  // One verdict for every provider (B-16, B-15): a device without an instance yet is refused
  // here, but provisioning is not an admitted operation: the lifecycle lease creates the
  // instance and records its evidence before the first operation is admitted.
  const scope = withheldScope({
    availability,
    workingRoot: base.workingRoot,
    projectPath: base.projectRoot,
    applied,
  });
  if (scope) return scope;
  // The recorded context's verdict for an owner working root its machine refuses.
  if (
    base.rules &&
    !base.projectWriteAuthority &&
    !writableOf(base.rules).includes(base.workingRoot)
  )
    return { state: "unsupported", reason: OWNER_ROOT_REFUSED, cause: RUNTIME_CAUSE };
  return null;
}

function ownerPrivateHostsForSnapshot(
  view: Awaited<ReturnType<PermissionFacts["view"]>>,
  base: BaseScope,
): { owner: true; privateHosts: readonly string[] } | Record<string, never> {
  if (!base.rules) return {};
  const supportsPrivateHosts =
    view.availability.state === "supported" &&
    "declarations" in view.availability &&
    view.availability.declarations.privateHosts;
  return {
    owner: true,
    privateHosts: supportsPrivateHosts ? base.rules.privateHosts : [],
  };
}

function buildSnapshotResult(input: {
  ctx: SandboxUseContext;
  call: PermissionCallRef;
  view: Awaited<ReturnType<PermissionFacts["view"]>>;
  scopeRevision: string;
  authorityRevision: string;
  effectiveProfile: PermissionProfile;
  base: BaseScope;
  installed: ReturnType<typeof installedNetwork>;
  applied: AppliedEnvironment | null;
  unattended: boolean;
  taskApproval: boolean;
  withheld: WithheldScope | null;
  escalationRefusal: string | null;
}): PermissionReviewSnapshot {
  const { ctx, call, view, base, installed, applied, unattended, taskApproval, withheld } = input;
  const { policy, workingRoot, projectRoot, sandbox } = base;
  return {
    orgId: ctx.orgId,
    rootConversationId: view.rootConversationId,
    conversationId: ctx.holderConversationId,
    deviceId: ctx.deviceId,
    accountId: ctx.actor.accountId,
    runId: call.runId,
    callId: call.callId,
    profile: input.effectiveProfile,
    profileRevision: view.revision,
    scopeRevision: input.scopeRevision,
    authorityRevision: input.authorityRevision,
    workingRoot,
    projectRoot,
    // Match the admission snapshot. A cloud instance has no directory crossing inside it.
    baseWriteDirectories: resolveWriteDirectories(base.rules, sandbox.boundary, workingRoot),
    baseHosts: installed.hosts,
    ...ownerPrivateHostsForSnapshot(view, base),
    ...(base.projectWriteAuthority && { projectWriteAuthority: base.projectWriteAuthority }),
    network: sandbox.networkMode === "none" ? "none" : installed.kind,
    outsideSandboxCeiling: view.outsideSandboxCeiling,
    // The view keeps Full access only while its consent covers the device's ceilings.
    fullConsent: view.profile === "full-access",
    unattended,
    ...(taskApproval && { taskApproval }),
    ...((!unattended || taskApproval) && base.delegation && { delegation: base.delegation }),
    // The review and admission see the recorded context's verdict, never a wider one.
    availability: withheld ?? view.availability,
    admissionRefusal: withheld?.reason ?? null,
    outerNetwork: applied?.outerNetwork ?? null,
    escalationRefusal: input.escalationRefusal,
    // The target is not a grant. A separate ceiling controls per-call additions.
    policy,
    hostCeiling: base.hostCeiling,
    hostRefusal: base.hostRefusal,
  };
}

export async function readAuthoritySnapshot(
  host: OperationAuthorityHost,
  ctx: SandboxUseContext,
  call: PermissionCallRef,
  signal: AbortSignal,
  captureGrant?: (grant: ExecutionGrants | undefined) => void,
  opts: SnapshotOptions = {},
): Promise<PermissionReviewSnapshot> {
  signal.throwIfAborted();
  if (ctx.actor.runId && call.runId !== ctx.actor.runId)
    throw new ApiError("forbidden", "Permission call does not match its run");
  if (ctx.actor.conversationId !== ctx.holderConversationId)
    throw new ApiError("forbidden", "Operation actor does not match its conversation");
  const initial = await host.profiles.readOwnedRoot(
    ctx.orgId,
    ctx.holderConversationId,
    ctx.actor.accountId,
  );
  assertComputer(initial);
  await host.facts.view(ctx.orgId, ctx.actor.accountId, initial);
  const subject = {
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
    rootConversationId: initial.id,
  };
  await host.locks.acquire(subject, { kind: "admit" });
  // The recorded context's actor predicate: a disabled or removed actor is refused alike (B-19).
  // Both readers refuse in the same two steps with the same errors: the unlocked owned-root read
  // (`conversation.not_found`), then this backstop under the locks for an actor removed in
  // between (`forbidden`, the text `readContextLocked` and the managed writer throw). The
  // recorder maps both codes to its one `actor` run error: the model-facing refusal is the same.
  if (!(await host.isActiveMember(ctx.orgId, ctx.actor.accountId)))
    throw new ApiError("forbidden", "This run's actor is no longer authorized");
  await host.publication.assertCurrent();
  const root = await host.profiles.readOwnedRoot(
    ctx.orgId,
    ctx.holderConversationId,
    ctx.actor.accountId,
  );
  assertComputer(root);
  const view = await host.facts.view(ctx.orgId, ctx.actor.accountId, root);
  if (view.deviceId !== ctx.deviceId)
    throw new ApiError("device.not_found", "The conversation is not bound to this device");
  await host.facts.preview(
    ctx.orgId,
    ctx.actor.accountId,
    ctx.deviceId,
    root.project_name ?? undefined,
  );
  const unattended = await resolveSnapshotUnattended(host.db, ctx, root, opts.crossing);
  const effectiveProfile: PermissionProfile = unattended ? "request-approval" : view.profile;
  const base = await readBaseScopeLocked(host, {
    accountId: ctx.actor.accountId,
    effectiveProfile,
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
    root,
    holderConversationId: ctx.holderConversationId,
    runId: ctx.actor.runId,
    ...(opts.projectUsable && { projectUsable: opts.projectUsable }),
    ...(opts.admission && { admission: opts.admission }),
  });
  const applied = await host.facts.readAppliedEnvironmentLocked({
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
  });
  // Admission's hosts, as the recorded context names them: within an instance's applied outer
  // boundary.
  const installed = installedNetwork(base.policy.network, applied?.outerNetwork);
  const grantHosts = hostsWithinOuter(base.grantHosts, applied?.outerNetwork);
  captureGrant?.(
    base.grant
      ? {
          hosts: base.grant.hosts.filter((h) => grantHosts.includes(h)).sort(),
          source: { ...base.grant.source },
        }
      : undefined,
  );
  const taskApproval = await resolveSnapshotTaskApproval(
    host.db,
    ctx,
    view.owner,
    unattended,
    opts,
  );
  const withheld = resolveSnapshotWithheld(view.availability, base, applied);
  // Whether this call could run outside the sandbox (per-call escalation): the device's
  // outside-sandbox ceiling, which already holds the provider's support for it now.
  const escalationRefusal = resolveEscalationRefusal({
    unattended,
    taskApproval,
    withheld,
    outsideSandboxCeiling: view.outsideSandboxCeiling,
    sandbox: base.sandbox,
    description: base.description,
  });
  const vector = authorityVectorFor(await host.epochs.readLocked(subject), view.owner);
  signal.throwIfAborted();
  if (!view.scopeRevision)
    throw new ApiError("forbidden", "Device permission scope is unavailable");
  return buildSnapshotResult({
    ctx,
    call,
    view,
    scopeRevision: view.scopeRevision,
    authorityRevision: permissionScopeHash({ scopeRevision: view.scopeRevision, vector }),
    effectiveProfile,
    base,
    installed,
    applied,
    unattended,
    taskApproval,
    withheld,
    escalationRefusal,
  });
}

function hasRecordedToolCall(payload: unknown, callId: string): boolean {
  const content = (payload as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (v: unknown) =>
      v !== null &&
      typeof v === "object" &&
      "type" in v &&
      v.type === "tool_call" &&
      "id" in v &&
      v.id === callId,
  );
}

export async function readPreviewLocked(
  host: OperationAuthorityHost,
  ctx: SandboxUseContext,
  call: PermissionCallRef,
  signal: AbortSignal,
  crossing?: "site-access" | "widening",
): Promise<PermissionReviewSnapshot> {
  const snapshot = await host.snapshot(
    ctx,
    call,
    signal,
    undefined,
    crossing === undefined ? {} : { crossing },
  );
  // org-filter: snapshot verified ctx.holderConversationId in ctx.orgId above
  const messages = await host.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", ctx.holderConversationId)
    .where("run_id", "=", call.runId)
    .where("type", "=", "assistant_message")
    .execute();
  if (!messages.some((row) => hasRecordedToolCall(row.payload, call.callId)))
    throw new ApiError("forbidden", "The permission review has no recorded tool call");
  return snapshot;
}
