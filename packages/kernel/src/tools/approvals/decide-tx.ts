import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { directChatSql } from "../../agents/direct.js";
import { agentIdOf } from "../../conversations/conversation-agent.js";
import { assertOutsideEnableSafe } from "../../devices/outside-switch.js";
import { requireEnrollment, staleDecision } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { checkPersonValue, type PersonFieldSpec } from "../../platform/person-fields.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import { isSessionGrantableRule } from "../../sandbox/review/types.js";
import { auditDecision, type DecisionRunContext } from "./decide-audit.js";
import { applyPrivateDecision } from "./decide-network.js";
import { hintApproval, lockConversationOf, ownerEvidence, roleOf } from "./helpers.js";
import {
  type ApprovalsDeps,
  COMMAND_ASK_SPEC_HASH,
  type CommandDecision,
  canHandle,
  type DecideOutcome,
  type GitDecision,
  inputsNotExpected,
  type NetworkDecision,
  notFound,
  toRecord,
} from "./records.js";
import { allowRepoIn, keepTrialGitGrant, keepTrialGrant } from "./trial-grants.js";
import type {
  ApprovalRecord,
  ApprovalScope,
  CommandAskDetail,
  CommandNetworkAskDetail,
  DecisionInput,
  DecisionVia,
  GitAskDetail,
  NetworkAskDetail,
  SecureInputDetail,
  ServiceNetworkAskDetail,
} from "./types.js";

type DeviceOwnerAsk = CommandAskDetail | CommandNetworkAskDetail | ServiceNetworkAskDetail;

async function processSecureInputs(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  before: ApprovalRecord,
  lockedDetail: unknown,
  person: PersonFieldSpec[],
  body: DecisionInput,
  actorTokenId: string | undefined,
  via: DecisionVia,
): Promise<{ leaked: string[] } | { inputsProvided: string[] }> {
  if (actorTokenId !== undefined) {
    throw new ApiError(
      "auth.session_required",
      "Values for this approval are entered in a signed-in web session, not with a personal access token.",
    );
  }
  if (via === "im") {
    throw new ApiError(
      "auth.session_required",
      "This approval asks for values entered on the web; it cannot be approved from IM.",
    );
  }
  if (before.requestedFor !== accountId) throw notFound();
  const inputs = body.inputs ?? {};
  const asked = new Set(person.map((f) => f.path));
  if (Object.keys(inputs).some((p) => !asked.has(p))) throw inputsNotExpected();
  const problems = person.flatMap((f) => {
    const v = Object.hasOwn(inputs, f.path) ? inputs[f.path] : undefined;
    const problem = v === undefined ? `${f.label.en} is required.` : checkPersonValue(f, v);
    return problem === null ? [] : [{ path: f.path, problem }];
  });
  if (problems.length > 0) {
    throw new ApiError("approval.inputs_invalid", "Some entered values are not valid.", [
      { fields: problems },
    ]);
  }
  // a read in the decision's transaction: one indexed scan of the conversation tree per value
  const leaked = await deps.leakCheck.leaked(before.conversationId, inputs);
  if (leaked.length > 0) {
    await deps.db.db
      .updateTable("approvals")
      .set({
        detail: JSON.stringify({
          ...(lockedDetail as SecureInputDetail),
          leakedFields: [...new Set([...(before.leakedFields ?? []), ...leaked])],
        } satisfies SecureInputDetail),
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    return { leaked };
  }
  await deps.sealed.sealIn(
    {
      approvalId: id,
      recipientAccountId: accountId,
      conversationId: before.conversationId,
      runId: before.runId,
      callId: before.callId,
    },
    inputs,
  );
  return { inputsProvided: person.map((f) => f.path) };
}

function resolveDecisionScope(
  approved: boolean,
  body: DecisionInput,
  network?: NetworkDecision,
  git?: GitDecision,
  command?: CommandDecision,
): ApprovalScope | null {
  if (!approved) return null;
  if (git !== undefined) return git.outcome ?? "once";
  if (command !== undefined) return command.scope ?? "once";
  if (network === undefined) return body.scope ?? "once";
  return network.outcome ?? "once";
}

function assertScopeAllowed(
  before: ApprovalRecord,
  scope: ApprovalScope | null,
  command?: CommandDecision,
): void {
  // Role-escalated approvals apply only once: recording a standing grant under the initiator
  // would let them bypass the role requirement later.
  if (scope !== null && scope !== "once" && before.requestedFor === null) {
    throw new ApiError(
      "validation_failed",
      'Only scope "once" is allowed for role-escalated approvals',
      [{ path: "scope", message: 'Only "once" is allowed for role-escalated approvals' }],
    );
  }
  // the scopes stored with the approval (an org / platform operation: "once" only), whatever
  // the client offered
  if (scope !== null && !before.scopes.includes(scope)) {
    throw new ApiError(
      "approval.scope_not_allowed",
      `Scope "${scope}" is not allowed for this approval; allowed: ${before.scopes.join(", ")}`,
    );
  }
  // "Allow similar in this session" remembers one concrete rule class: a catch-all (`unsure.*`) or
  // a classifier ask (no rule) never writes a `command:` grant, even from a row offered it before
  // the fix.
  if (
    command !== undefined &&
    scope === "session" &&
    !isSessionGrantableRule(before.command?.rule ?? null)
  ) {
    throw new ApiError(
      "approval.scope_not_allowed",
      'Scope "session" is not allowed for a command with no concrete rule',
    );
  }
}

function deviceAskOf(before: ApprovalRecord): DeviceOwnerAsk | undefined {
  if (before.command) return before.command;
  if (before.detail && "class" in before.detail && before.detail.class === "private") {
    return before.detail;
  }
  return undefined;
}

async function verifyOwnerDeviceDecision(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  before: ApprovalRecord,
  deviceAsk: DeviceOwnerAsk,
  confirmedByOwner: boolean,
  scope: ApprovalScope | null,
): Promise<void> {
  if (!confirmedByOwner || (before.command && scope !== "once")) {
    throw new ApiError(
      "auth.session_required",
      "Review this device operation in your signed-in session.",
    );
  }
  if (
    !before.command &&
    !(await deps.devices.supportsOwnerOperation(orgId, deviceAsk.deviceId, "privateHosts"))
  )
    throw staleDecision();
  if (!deviceAsk.machineId || !deviceAsk.epoch || !deviceAsk.ceilingRevision) throw staleDecision();
  const t = deps.db.db;
  const who = { orgId, deviceId: deviceAsk.deviceId, accountId };
  const current = await requireEnrollment(t, who, {
    machineId: deviceAsk.machineId,
    epoch: deviceAsk.epoch,
    ceilingRevision: deviceAsk.ceilingRevision,
  });
  const checked = await ownerEvidence(
    deps,
    orgId,
    deviceAsk.deviceId,
    accountId,
    before.runId,
    !!before.command?.escalation,
  );
  if (!before.command?.escalation) return;
  if (
    !before.command.outsideExec ||
    !before.command.outsideSubject ||
    !current.ceiling.outsideSandbox ||
    !("consentRevision" in checked) ||
    checked.consentRevision !== before.command.consentRevision ||
    checked.enableOutsideSandbox !== before.command.enableOutsideSandbox
  )
    throw staleDecision();
  if (!checked.enableOutsideSandbox) return;
  await assertOutsideEnableSafe(t, who, checked);
  const decision = { ...who, source: "session", approvalId: id, kind: "outsideSandbox" };
  await t
    .insertInto("device_owner_consents")
    .values({
      id: randomUUID(),
      org_id: orgId,
      account_id: accountId,
      device_id: deviceAsk.deviceId,
      machine_id: deviceAsk.machineId,
      epoch: deviceAsk.epoch,
      kind: "outsideSandbox",
      revision: checked.consentRevision + 1,
      decision: JSON.stringify(decision),
    })
    .execute();
  await audit(t, {
    orgId,
    actorAccountId: accountId,
    action: "device.owner_consent_changed",
    target: deviceAsk.deviceId,
    detail: decision,
  });
}

function approvedNetworkDetail(
  detail: NetworkAskDetail,
  network: NetworkDecision,
  ownerDecision: boolean | undefined,
): NetworkAskDetail {
  if (detail.kind === "loopback") {
    return { ...detail, outcome: "session" };
  }
  if (detail.kind === "site") {
    return {
      ...detail,
      outcome: network.outcome === "session" ? "session" : "once",
    };
  }
  return {
    ...detail,
    grantedHosts: network.granted,
    ...(network.rememberedHostId !== undefined && {
      rememberedHostId: network.rememberedHostId,
    }),
    sessionConfirmed: ownerDecision === true,
    outcome: network.outcome === "always" ? "always" : "once",
  };
}

function buildUpdatedDetail(
  before: ApprovalRecord,
  lockedDetail: unknown,
  ownerDecision: boolean | undefined,
  confirmedByOwner: boolean,
  approved: boolean,
  scope: ApprovalScope | null,
  network?: NetworkDecision,
  git?: GitDecision,
): string | undefined {
  if (ownerDecision && before.command) {
    return JSON.stringify({ ...before.command, sessionConfirmed: true });
  }
  if (approved && before.kind === "tool" && confirmedByOwner && scope === "once") {
    return JSON.stringify({ ...(lockedDetail as object | null), sessionConfirmed: true });
  }
  if (network?.outcome != null && before.detail !== null) {
    // what took effect; run grants read grantedHosts (a loopback port ask: its grant row)
    return JSON.stringify(approvedNetworkDetail(before.detail, network, ownerDecision));
  }
  if (git?.outcome != null && before.git !== null) {
    return JSON.stringify({ ...before.git, outcome: git.outcome } satisfies GitAskDetail);
  }
  return undefined;
}

async function recordSessionGrant(
  deps: ApprovalsDeps,
  before: ApprovalRecord,
  ctx: DecisionRunContext,
  command?: CommandDecision,
): Promise<void> {
  const t = deps.db.db;
  // a sub-agent's grant is the root conversation's (agent map spec §7): the root and every
  // agent of its tree, at any depth, are not asked again for the same call. A command ask
  // remembers the rule hit, not the command (auto mode spec §5.4, P-D2).
  const isCommand = command !== undefined;
  const specHash = isCommand ? COMMAND_ASK_SPEC_HASH : before.specHash;
  const connectorId = isCommand ? null : before.connectorId;
  await t
    .insertInto("conversation_tool_grants")
    .values({
      conversation_id:
        ctx.parent_conversation_id === null
          ? before.conversationId
          : await rootConversationOf(t, ctx.parent_conversation_id),
      tool_key: isCommand ? `command:${before.command?.rule ?? ""}` : before.toolKey,
      spec_hash: specHash,
      connector_id: connectorId,
    })
    .onConflict((oc) =>
      oc.columns(["conversation_id", "tool_key"]).doUpdateSet({
        spec_hash: specHash,
        connector_id: connectorId,
      }),
    )
    .execute();
}

async function recordAlwaysGrant(
  deps: ApprovalsDeps,
  orgId: string,
  before: ApprovalRecord,
  ctx: DecisionRunContext,
): Promise<void> {
  if (before.requestedFor === null) return;
  await deps.db.db
    .insertInto("tool_grants")
    .values({
      org_id: orgId,
      account_id: before.requestedFor,
      // a run's conversation always has an agent (an external one has no runs)
      agent_id: agentIdOf(ctx),
      tool_key: before.toolKey,
      spec_hash: before.specHash,
      connector_id: before.connectorId,
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "account_id", "agent_id", "tool_key"]).doUpdateSet({
        spec_hash: before.specHash,
        connector_id: before.connectorId,
        created_at: sql<Date>`now()`,
      }),
    )
    .execute();
}

async function recordDecisionGrants(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  before: ApprovalRecord,
  ctx: DecisionRunContext,
  approved: boolean,
  scope: ApprovalScope | null,
  network?: NetworkDecision,
  git?: GitDecision,
  command?: CommandDecision,
): Promise<void> {
  if (approved && before.command?.permissionCandidate) {
    if (!deps.permissionGrants) throw new Error("Permission grants are unavailable");
    // a device with an owner: an approved directory is the conversation's (written,
    // audited and its root epoch bumped here); anything else is a grant of this one call
    const candidate = before.command.permissionCandidate;
    const decision = { approvalId: id, decidedBy: accountId };
    if (!(await deps.permissionGrants.grantDirectoriesLocked(candidate, { ...decision }))) {
      await deps.permissionGrants.issueLocked(candidate, { source: "human", ...decision });
    }
  }
  // Grants bind the approved definition hash and source connector (a reinstalled connector with
  // the same slug has a new id and does not inherit prior grants).
  if (network !== undefined) {
    // a network ask grants nothing of the tool kind: its run grant is the row itself (`once`);
    // `always` added the hosts to the device's list in the decision's prelude
  } else if (git !== undefined) {
    // a git ask's run grant is the row itself; `always` is the actor's standing allow for the
    // repository on the connector (a row the connector's deletion removes with it)
    if (git.outcome === "always" && before.git !== null && before.connectorId !== null) {
      await allowRepoIn(
        deps,
        orgId,
        before.connectorId,
        accountId,
        before.git.host,
        before.git.repo,
      );
    }
  } else if (scope === "session") {
    await recordSessionGrant(deps, before, ctx, command);
  } else if (scope === "always") {
    await recordAlwaysGrant(deps, orgId, before, ctx);
  }
  const isToolApproval =
    approved &&
    scope !== null &&
    network === undefined &&
    git === undefined &&
    command === undefined;
  if (isToolApproval) {
    await keepTrialGrant(deps, before, accountId);
  }
  // "Allow once" of a push in a trial run: the task's grant for that repository; a standing
  // allow needs none (the member's policy already allows it)
  if (git?.outcome === "once") await keepTrialGitGrant(deps, before, accountId);
}

async function lockAndValidatePending(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  network?: NetworkDecision,
  git?: GitDecision,
  command?: CommandDecision,
) {
  const t = deps.db.db;
  // lock order: the conversation, the approval, then the run (as a stop of the waiting run)
  if (!(await lockConversationOf(deps, id, orgId))) throw notFound();
  const locked = await t
    .selectFrom("approvals")
    .selectAll()
    .select(sql<boolean>`expires_at <= now()`.as("expired"))
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .forUpdate()
    .executeTakeFirst();
  if (!locked) throw notFound();
  const ctx = await t
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .select([
      "runs.trigger_account_id",
      directChatSql.as("is_direct"),
      "conversations.agent_id",
      "conversations.parent_conversation_id",
    ])
    .where("runs.id", "=", locked.run_id)
    .executeTakeFirstOrThrow();
  const before = toRecord(locked);
  const role = await roleOf(deps, orgId, accountId);
  if (!canHandle(before, ctx.trigger_account_id, accountId, role)) throw notFound();
  if (before.status !== "pending") {
    throw new ApiError("approval.already_decided", "Approval has already been decided");
  }
  if (locked.expired) {
    throw new ApiError("approval.already_decided", "Approval has expired");
  }
  // a network ask is decided only through decideNetwork (its policy op went first), a git ask
  // only through decideGit, a command ask only through decideCommand
  if (
    (before.kind === "network") !== (network !== undefined) ||
    (before.kind === "git") !== (git !== undefined) ||
    (before.kind === "command") !== (command !== undefined)
  ) {
    throw new Error(`approval ${id} is of kind ${before.kind}`);
  }
  if (before.command?.permissionCandidate) {
    if (!deps.permissionGrants) throw new Error("Permission grants are unavailable");
    await deps.permissionGrants.assertCurrent(before.command.permissionCandidate.binding);
  }
  return { locked, ctx, before };
}

async function checkOwnerDeviceDecision(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  before: ApprovalRecord,
  approved: boolean,
  confirmedByOwner: boolean,
  scope: ApprovalScope | null,
): Promise<boolean | undefined> {
  const deviceAsk = deviceAskOf(before);
  const ownerDecision =
    approved &&
    deviceAsk &&
    (Boolean(deviceAsk.machineId) ||
      (await deps.devices.needsOwnerDecision(orgId, deviceAsk.deviceId)));
  if (ownerDecision && deviceAsk) {
    await verifyOwnerDeviceDecision(
      deps,
      orgId,
      id,
      accountId,
      before,
      deviceAsk,
      confirmedByOwner,
      scope,
    );
  }
  return ownerDecision;
}

/**
 * Transactional decision core: lock order conversation -> approval -> run (the resume).
 * Refuses (`approval.already_decided`, `approval.not_found`, ...) before any write.
 * Must run inside `@Transactional({ propagation: "mandatory" })`.
 */
export async function decideTxCore(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  network?: NetworkDecision,
  git?: GitDecision,
  command?: CommandDecision,
  via: DecisionVia = "web",
  sessionAccountId?: string,
): Promise<DecideOutcome> {
  const { locked, ctx, before } = await lockAndValidatePending(
    deps,
    orgId,
    id,
    accountId,
    network,
    git,
    command,
  );
  const approved = body.decision === "approve";
  if (approved && before.orgAskRevisions && actorTokenId !== undefined) {
    throw new ApiError(
      "auth.session_required",
      "A fixed organization ask must be confirmed by a person",
    );
  }
  // only a secure input request takes values
  const person = before.kind === "secure_input" ? before.personFields : undefined;
  if (body.inputs !== undefined && (person === undefined || !approved)) {
    throw inputsNotExpected();
  }
  // a secure input (platform web parity spec §4.2, §4.3, R5; profiles govern every approval R4):
  // submitted only by its person, in a web session, with every asked value, valid and never seen in the
  // conversation; the values are sealed before the status changes. A deny takes no values.
  let inputsProvided: string[] | undefined;
  if (person !== undefined && approved) {
    const res = await processSecureInputs(
      deps,
      orgId,
      id,
      accountId,
      before,
      locked.detail,
      person,
      body,
      actorTokenId,
      via,
    );
    if ("leaked" in res) return res;
    inputsProvided = res.inputsProvided;
  }
  const reason = approved ? undefined : body.reason?.trim() || undefined;
  const scope = resolveDecisionScope(approved, body, network, git, command);
  assertScopeAllowed(before, scope, command);
  const confirmedByOwner =
    via === "web" &&
    actorTokenId === undefined &&
    sessionAccountId === accountId &&
    before.requestedFor === accountId;
  const ownerDecision = await checkOwnerDeviceDecision(
    deps,
    orgId,
    id,
    accountId,
    before,
    approved,
    confirmedByOwner,
    scope,
  );
  if (approved && network?.privateDetail) {
    await applyPrivateDecision(deps, before, accountId, network, body.digest);
  }
  const updatedDetail = buildUpdatedDetail(
    before,
    locked.detail,
    ownerDecision,
    confirmedByOwner,
    approved,
    scope,
    network,
    git,
  );
  const updated = await deps.db.db
    .updateTable("approvals")
    .set({
      status: approved ? "approved" : "denied",
      scope,
      ...(updatedDetail !== undefined && { detail: updatedDetail }),
      decided_by: accountId,
      decided_at: sql<Date>`now()`,
      deny_reason: reason ?? null,
    })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .returningAll()
    .executeTakeFirstOrThrow();
  hintApproval(deps, before);
  if (ownerDecision && network && before.detail)
    await deps.networks?.invalidate(orgId, before.detail.deviceId, before.conversationId);
  await recordDecisionGrants(
    deps,
    orgId,
    id,
    accountId,
    before,
    ctx,
    approved,
    scope,
    network,
    git,
    command,
  );
  const written = await deps.eventLog.appendIn(before.conversationId, [
    {
      type: "approval_decided",
      runId: before.runId,
      idemKey: `approval_decided:${id}`,
      payload: {
        approvalId: id,
        callId: before.callId,
        decision: approved ? "approved" : "denied",
        ...(scope !== null && { scope }),
        byAccountId: accountId,
        ...(reason !== undefined && { reason }),
        ...(inputsProvided !== undefined && { inputsProvided }),
      },
    },
  ]);
  await auditDecision(deps, {
    orgId,
    id,
    accountId,
    actorTokenId,
    before,
    ctx,
    approved,
    scope,
    reason,
    inputsProvided,
    body,
    network,
    git,
    command,
  });
  // the run last (lock order: the decided row, then `runs`); a still-running run is resumed by
  // its suspend's re-check
  await deps.resumes.resumeIn(before.runId, id);
  return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
}
