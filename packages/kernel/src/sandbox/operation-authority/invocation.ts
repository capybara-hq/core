import { SandboxScopeDeniedError, validatePrivateHost } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { coversExpansion, type LiveDelegation } from "../../devices/live-delegation.js";
import { requireEnrollment, serverAllows } from "../../devices/owner-consent.js";
import { PROJECT_CONFIRMATION_REQUIRED } from "../../devices/project-confirmation.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { hostGrantable } from "../device-sandbox.js";
import { coversHost } from "../modes.js";
import {
  EscalationGrantMissingError,
  type ExecutionGrants,
  isExecutionMethod,
  parseStartingExecutionGrants,
  type StartingExecutionGrants,
} from "../operation-authority-types.js";
import { confirmedOwnerCall } from "../permission-call-grants.js";
import type { PermissionCallRef, PermissionReviewSnapshot } from "../permission-call-types.js";
import { hostsWithinOuter } from "../permission-facts.js";
import {
  normalizePermissionExpansion,
  runtimeWriteRootRefusal,
  withinDirectory,
} from "../review/permission-candidate.js";
import type { SandboxUseContext } from "../use-context.js";
import { buildOperationScope } from "./rules.js";
import type { AdmissionGrant, OperationAuthorityHost, SandboxAuthorityOperation } from "./types.js";

interface StartedToolCallPayload {
  toolKey?: string;
  specHash?: string;
  permissionInput?: {
    callInputHash: string;
    resolvedInputHash: string;
    outsideSubject?: string;
    sandbox?: "escalated";
  };
}

async function readStartedToolCall(
  db: KernelDb,
  conversationId: string,
  call: PermissionCallRef,
): Promise<StartedToolCallPayload> {
  // org-filter: snapshot verified ctx.holderConversationId in ctx.orgId above
  const started = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("run_id", "=", call.runId)
    .where("type", "=", "tool_call_started")
    .where(sql<string>`payload->>'callId'`, "=", call.callId)
    .executeTakeFirst();
  if (!started) throw new ApiError("forbidden", "The operation has no canonical started call");
  return started.payload as StartedToolCallPayload;
}

async function findAdmissionGrant(
  host: OperationAuthorityHost,
  f: PermissionReviewSnapshot,
  payload: StartedToolCallPayload,
): Promise<AdmissionGrant | null> {
  const callInputHash = payload.permissionInput?.callInputHash;
  const resolvedInputHash = payload.permissionInput?.resolvedInputHash;
  if (
    !payload.toolKey ||
    !payload.specHash ||
    callInputHash === undefined ||
    resolvedInputHash === undefined
  )
    return null;
  return host.callGrants.findForAdmission(
    {
      orgId: f.orgId,
      rootConversationId: f.rootConversationId,
      conversationId: f.conversationId,
      deviceId: f.deviceId,
      accountId: f.accountId,
      runId: f.runId,
      callId: f.callId,
      profile: f.profile,
      profileRevision: f.profileRevision,
      scopeRevision: f.scopeRevision,
      authorityRevision: f.authorityRevision,
      toolKey: payload.toolKey,
      specHash: payload.specHash,
      callInputHash,
      resolvedInputHash,
    },
    payload.permissionInput?.outsideSubject,
  );
}

function exceedsHostCeiling(f: PermissionReviewSnapshot, host: string): boolean {
  if (f.hostCeiling) return !hostGrantable(f.hostCeiling, host);
  return (
    f.policy.network.kind !== "open-public" &&
    !f.policy.network.hosts.some((pattern) => coversHost(pattern, host))
  );
}

function assertExpansionWithinCeiling(
  f: PermissionReviewSnapshot,
  grant: AdmissionGrant | null,
  escalated: boolean,
): void {
  if (escalated || !grant || grant.scopeKind === "sandbox-escalation") return;
  normalizePermissionExpansion(grant.expansion, f);
  // Never a system runtime or socket directory as a write root, whatever approved it.
  const runtime = grant.expansion.writeDirectories
    .map((root) => runtimeWriteRootRefusal(root))
    .find((refusal) => refusal !== null);
  if (runtime) throw new ApiError("forbidden", runtime);
  if (grant.expansion.hosts.some((host) => exceedsHostCeiling(f, host)))
    throw new ApiError("forbidden", "Permission expansion exceeds the current ceiling");
}

function resolveDelegatedGrant(
  f: PermissionReviewSnapshot,
  grant: AdmissionGrant | null,
  escalated: boolean,
): LiveDelegation | undefined {
  if (!f.owner || !grant || grant.source === "human") return undefined;
  const covered =
    (escalated || grant.scopeKind === "directories-and-hosts") &&
    coversExpansion(f.delegation, escalated, grant.expansion);
  if (!covered)
    throw new SandboxScopeDeniedError("The live delegation no longer covers this call.");
  return f.delegation;
}

async function assertOutsideSandboxConsent(
  db: KernelDb,
  f: PermissionReviewSnapshot,
  outsideSubject: string | undefined,
  escalated: boolean,
): Promise<void> {
  if (!escalated) return;
  const allowed =
    f.owner &&
    outsideSubject &&
    (await serverAllows(
      db.db,
      { orgId: f.orgId, deviceId: f.deviceId, accountId: f.accountId },
      "outsideSandbox",
    ));
  if (!allowed)
    throw new EscalationGrantMissingError(
      "This device needs current outside-sandbox consent for the exact command.",
    );
}

function assertProjectWriteConfirmed(
  f: PermissionReviewSnapshot,
  grant: AdmissionGrant | null,
): void {
  const project = f.projectWriteAuthority;
  if (
    project?.state === "missing" &&
    grant?.expansion.writeDirectories.some(
      (path) => withinDirectory(path, project.path) || withinDirectory(project.path, path),
    )
  )
    throw new SandboxScopeDeniedError(PROJECT_CONFIRMATION_REQUIRED);
}

function buildStartingExecutionGrants(
  operation: SandboxAuthorityOperation,
  call: PermissionCallRef,
  accountId: string,
  networkGrant: ExecutionGrants | undefined,
  expansionHosts: readonly string[],
): { hosts: string[]; executionGrants: StartingExecutionGrants | null } {
  if (!isExecutionMethod(operation)) return { hosts: [], executionGrants: null };
  const hosts = [...new Set([...(networkGrant?.hosts ?? []), ...expansionHosts])].sort();
  if (hosts.length === 0) {
    return {
      hosts,
      executionGrants: parseStartingExecutionGrants({ version: 1, grants: null }),
    };
  }
  // The accepted per-call addition takes source precedence over the run/task envelope.
  const source = expansionHosts.length
    ? { kind: "run", id: call.runId, accountId }
    : networkGrant?.source;
  return {
    hosts,
    executionGrants: parseStartingExecutionGrants({ version: 1, grants: { hosts, source } }),
  };
}

async function verifyOwnerCommandApproval(
  db: KernelDb,
  f: PermissionReviewSnapshot,
  operation: SandboxAuthorityOperation,
  grant: AdmissionGrant | null,
): Promise<boolean> {
  if (!f.owner || !isExecutionMethod(operation) || grant || f.taskApproval) return false;
  // A command approved directly by its owner can have no expansion grant (for example,
  // an in-scope sensitive command). Its decision remains independent of conversation auto.
  // Command cards use a synthetic tool spec. Match the latest attempt of the
  // canonical run and call, as Approvals.commandForCall does in the review pipeline.
  const card = await db
    .selectFrom("approvals")
    .select(["status", "requested_for", "decided_by", "scope", "detail"])
    .where("org_id", "=", f.orgId)
    .where("conversation_id", "=", f.conversationId)
    .where("run_id", "=", f.runId)
    .where("call_id", "=", f.callId)
    .where("kind", "=", "command")
    .orderBy("attempt", "desc")
    .executeTakeFirst();
  if (card?.status !== "approved") return false;
  if (
    card.requested_for !== f.accountId ||
    card.decided_by !== f.accountId ||
    card.scope !== "once" ||
    (card.detail as { deviceId?: string } | null)?.deviceId !== f.deviceId
  )
    throw new SandboxScopeDeniedError("The command lacks this owner's one-time approval.");
  await requireEnrollment(
    db.db,
    { orgId: f.orgId, deviceId: f.deviceId, accountId: f.accountId },
    await confirmedOwnerCall(card.detail, false),
  );
  return true;
}

function assertRequestedEscalation(
  requested: "escalated" | undefined,
  operation: SandboxAuthorityOperation,
  escalated: boolean,
  escalationRefusal: string | null | undefined,
): void {
  // A call that asked to run outside the sandbox runs escalated or not at all: a missed grant
  // (the device, ceiling or scope changed since the approval) or a ceiling that no longer allows
  // it is a pre-effect refusal, never a sandboxed run.
  if (requested !== "escalated" || !isExecutionMethod(operation)) return;
  if (escalated && !escalationRefusal) return;
  throw new EscalationGrantMissingError(
    escalationRefusal
      ? `Sandbox escalation is unavailable: ${escalationRefusal}`
      : "The call's sandbox escalation grant no longer matches",
  );
}

function computeExpansionAdditions(
  f: PermissionReviewSnapshot,
  grant: AdmissionGrant | null,
): { expansionHosts: string[]; privateAdditions: string[] } {
  const grantHosts = grant?.expansion.hosts ?? [];
  // An accepted host addition the applied instance outer boundary does not cover cannot be
  // reached: cut like the base hosts, so admission never names more than the context (B-15);
  // an open sandbox network needs none, and an instance-boundary device takes none per call.
  const expansionHosts =
    f.network === "allowlist" && f.outerNetwork?.kind === "host-environment"
      ? hostsWithinOuter(grantHosts, f.outerNetwork ?? undefined)
      : [];
  // A device with an owner: an accepted host addition that is a single private host joins the
  // call's private hosts (its internet is open, so a public one needs none).
  const privateAdditions = f.owner
    ? grantHosts.filter((h) => validatePrivateHost(h).length === 0)
    : [];
  return { expansionHosts, privateAdditions };
}

function resolveWorkSource(input: {
  f: PermissionReviewSnapshot;
  operation: SandboxAuthorityOperation;
  grant: AdmissionGrant | null;
  delegated: LiveDelegation | undefined;
  escalated: boolean;
  approvedCommand: boolean;
}) {
  const { f, operation, grant, delegated, escalated, approvedCommand } = input;
  const automatic =
    f.taskApproval ||
    (grant ? grant.source !== "human" : f.profile !== "request-approval" && !approvedCommand);
  const authoritySource: "auto" | "once" = automatic ? "auto" : "once";
  if (f.owner && isExecutionMethod(operation) && automatic && !f.delegation)
    throw new SandboxScopeDeniedError("Automatic execution requires a live grant for this target.");
  // An escalation grant is provenance of its command only, never of a native method's base scope.
  const permissionGrantId =
    grant && (grant.scopeKind !== "sandbox-escalation" || escalated) ? grant.id : null;
  const delegatedGrant = delegated && grant ? grant : null;
  return {
    permissionGrantId,
    workSource: {
      authoritySource,
      grant: f.delegation,
      unattended: f.unattended,
      outside: !!delegated && escalated,
      directories: delegatedGrant ? [...delegatedGrant.expansion.writeDirectories] : [],
      hosts: delegatedGrant ? [...delegatedGrant.expansion.hosts] : [],
    },
  };
}

export async function resolveInvocationAdmission(
  host: OperationAuthorityHost,
  ctx: SandboxUseContext,
  operation: SandboxAuthorityOperation,
  call: PermissionCallRef,
  signal: AbortSignal,
) {
  let networkGrant: ExecutionGrants | undefined;
  const f = await host.snapshot(
    ctx,
    call,
    signal,
    (grant) => {
      networkGrant = grant;
    },
    { admission: true },
  );
  const payload = await readStartedToolCall(host.db, ctx.holderConversationId, call);
  const grant = await findAdmissionGrant(host, f, payload);
  // Outside the sandbox for this exact call's command only (a native method of the same call
  // keeps the base scope), under any profile: Full access auto-grants it, never skips the grant.
  const escalated = grant?.scopeKind === "sandbox-escalation" && isExecutionMethod(operation);
  assertRequestedEscalation(
    payload.permissionInput?.sandbox,
    operation,
    escalated,
    f.escalationRefusal,
  );
  assertExpansionWithinCeiling(f, grant, escalated);
  const { expansionHosts, privateAdditions } = computeExpansionAdditions(f, grant);
  const delegated = resolveDelegatedGrant(f, grant, escalated);
  await assertOutsideSandboxConsent(host.db, f, payload.permissionInput?.outsideSubject, escalated);
  assertProjectWriteConfirmed(f, grant);

  const scope = buildOperationScope(
    ctx,
    operation,
    {
      ...f,
      baseWriteDirectories: [
        ...f.baseWriteDirectories,
        ...(grant?.expansion.writeDirectories ?? []),
      ],
      baseHosts: [...f.baseHosts, ...expansionHosts],
      privateHosts: [...(f.privateHosts ?? []), ...privateAdditions],
    },
    escalated,
  );
  const { hosts, executionGrants } = buildStartingExecutionGrants(
    operation,
    call,
    ctx.actor.accountId,
    networkGrant,
    expansionHosts,
  );
  const approvedCommand = await verifyOwnerCommandApproval(host.db, f, operation, grant);
  const { permissionGrantId, workSource } = resolveWorkSource({
    f,
    operation,
    grant,
    delegated,
    escalated,
    approvedCommand,
  });
  return {
    ...scope,
    owner: f.owner === true,
    permissionGrantId,
    workSource,
    ...(escalated && { outsideSubject: payload.permissionInput?.outsideSubject }),
    grantedHosts: hosts,
    executionGrants,
    ...(f.projectWriteAuthority && { projectWriteAuthority: f.projectWriteAuthority }),
  };
}
