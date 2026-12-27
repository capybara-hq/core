import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { COMMAND_ASK_TEXT_MAX_CHARS } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import { clipText } from "../../extensions/hooks.js";
import type { PermissionCandidate } from "../../sandbox/permission-call-types.js";
import { isSessionGrantableRule } from "../../sandbox/review/types.js";
import {
  deviceOwnerOf,
  hintApproval,
  latestForCall,
  lockConversationRow,
  ownerEvidence,
} from "./helpers.js";
import {
  type ApprovalsDeps,
  COMMAND_ASK_SPEC_HASH,
  commandAskToolKey,
  toRecord,
} from "./records.js";
import type { ApprovalRecord, CommandAskDetail, CommandAskInput } from "./types.js";

export function validateCommandAsk(input: CommandAskInput): void {
  const d = input.detail;
  if (input.scopes.length === 0 || !input.scopes.includes("once")) {
    throw new Error('a command ask offers at least "once"');
  }
  if (input.scopes.includes("session") && !isSessionGrantableRule(d.rule)) {
    throw new Error(
      'a command ask offers "session" only for a concrete rule, never a catch-all or a classifier ask',
    );
  }
  if (d.command.length === 0 || d.reason.length === 0) {
    throw new Error("a command ask names the command and the review's reason");
  }
}

async function assertCommandCandidateBinding(
  deps: ApprovalsDeps,
  input: CommandAskInput,
  candidate: PermissionCandidate,
): Promise<void> {
  const b = candidate.binding;
  if (
    b.orgId !== input.orgId ||
    b.conversationId !== input.conversationId ||
    b.runId !== input.runId ||
    b.callId !== input.callId ||
    b.accountId !== input.requestedFor ||
    b.deviceId !== input.detail.deviceId
  )
    throw new ApiError("forbidden", "The approval does not match its exact permission candidate");
  if (!deps.permissionGrants) throw new Error("Permission grants are unavailable");
  await deps.permissionGrants.assertCurrent(b);
}

async function supersedeShorterTimeoutCommand(
  deps: ApprovalsDeps,
  input: CommandAskInput,
  existing: ApprovalRecord,
): Promise<void> {
  const reason = "The command needs a shorter timeout to fit the run's deadline.";
  const revision = input.detail.permissionCandidate?.binding.profileRevision ?? 0;
  await deps.db.db
    .updateTable("approvals")
    .set({
      status: "superseded",
      superseded_reason: reason,
      superseded_revision: revision,
    })
    .where("org_id", "=", input.orgId)
    .where("id", "=", existing.id)
    .where("status", "=", "pending")
    .execute();
  await deps.eventLog.appendIn(existing.conversationId, [
    {
      type: "approval_decided",
      runId: existing.runId,
      idemKey: `approval_decided:${existing.id}`,
      payload: {
        approvalId: existing.id,
        callId: existing.callId,
        decision: "superseded",
        byAccountId: null,
        reason,
        revision,
      },
    },
  ]);
  hintApproval(deps, existing);
}

function commandCandidateDetailFields(
  candidate: PermissionCandidate | undefined,
): Partial<CommandAskDetail> {
  if (!candidate) return {};
  return {
    permissionScope: candidate.permissionScope,
    candidateHash: candidate.candidateHash,
    ...(candidate.targetPath
      ? { targetPath: candidate.targetPath, path: candidate.targetPath }
      : {}),
    ...(candidate.escalation ? { escalation: candidate.escalation } : {}),
  };
}

function commandRequestedCandidatePayload(detail: CommandAskDetail) {
  const candidate = detail.permissionCandidate;
  if (!candidate) return {};
  return {
    permissionScope: candidate.permissionScope,
    candidateHash: candidate.candidateHash,
    ...(candidate.targetPath ? { targetPath: candidate.targetPath } : {}),
    // an escalation shows its justification and the directory the command runs in
    ...(candidate.escalation
      ? {
          escalation: candidate.escalation,
          ...(detail.workingRoot !== undefined && { workingRoot: detail.workingRoot }),
        }
      : {}),
  };
}

export async function requestCommandInCore(
  deps: ApprovalsDeps,
  input: CommandAskInput,
): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
  if (input.detail.permissionCandidate) {
    await assertCommandCandidateBinding(deps, input, input.detail.permissionCandidate);
  }
  const hours = deps.config.get().tools.approvalTimeoutHours;
  const t = deps.db.db;
  await lockConversationRow(deps, input.orgId, input.conversationId);
  // only the device's owner is ever asked: never another account the caller names
  const owner = await deviceOwnerOf(deps, input.orgId, input.detail.deviceId);
  if (owner === null || owner !== input.requestedFor) {
    throw new Error(
      `a command ask is for the owner of a live device of the org (device ${input.detail.deviceId})`,
    );
  }
  const existing = await latestForCall(deps, input.runId, input.callId, "command");
  if (
    existing !== null &&
    existing.status !== "superseded" &&
    (!input.detail.permissionCandidate ||
      existing.command?.permissionCandidate?.candidateHash ===
        input.detail.permissionCandidate.candidateHash)
  )
    return { record: existing, toSeq: null };
  const shorterTimeout =
    existing?.command?.outsideExec &&
    input.detail.outsideExec &&
    input.detail.outsideExec.timeoutMs < existing.command.outsideExec.timeoutMs;
  if (existing?.status === "pending" && shorterTimeout) {
    await supersedeShorterTimeoutCommand(deps, input, existing);
  }
  const last = await t
    .selectFrom("approvals")
    .select(sql<number | null>`max(attempt)`.as("attempt"))
    .where("org_id", "=", input.orgId)
    .where("run_id", "=", input.runId)
    .where("call_id", "=", input.callId)
    .executeTakeFirst();
  const approvalId = randomUUID();
  const candidate = input.detail.permissionCandidate;
  const evidence = (await deps.devices.needsOwnerDecision(input.orgId, input.detail.deviceId))
    ? await ownerEvidence(
        deps,
        input.orgId,
        input.detail.deviceId,
        input.requestedFor,
        input.runId,
        candidate?.scopeKind === "sandbox-escalation",
      )
    : undefined;
  const {
    sessionConfirmed: _confirmed,
    machineId: _machine,
    epoch: _epoch,
    ceilingRevision: _revision,
    ...askDetail
  } = input.detail;
  const detail: CommandAskDetail = {
    ...askDetail,
    ...evidence,
    ...commandCandidateDetailFields(candidate),
  };
  const row = await t
    .insertInto("approvals")
    .values({
      id: approvalId,
      org_id: input.orgId,
      conversation_id: input.conversationId,
      run_id: input.runId,
      call_id: input.callId,
      attempt: input.attempt ?? Number(last?.attempt ?? 0) + 1,
      kind: "command",
      detail: JSON.stringify(detail),
      tool_key: commandAskToolKey(detail.kind),
      spec_hash: COMMAND_ASK_SPEC_HASH,
      connector_id: null,
      input: JSON.stringify({}),
      requested_for: input.requestedFor,
      approver_role: null,
      scopes: evidence ? ["once"] : [...new Set(input.scopes)],
      scope: null,
      decided_by: null,
      expires_at: evidence
        ? sql<Date>`now()+interval '10 minutes'`
        : sql<Date>`now()+${hours}::integer*interval '1 hour'`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const rec = toRecord(row);
  hintApproval(deps, rec);
  const written = await deps.eventLog.appendIn(rec.conversationId, [
    {
      type: "approval_requested",
      runId: rec.runId,
      idemKey: `approval_requested:${rec.id}`,
      payload: {
        step: input.step,
        callId: rec.callId,
        approvalId: rec.id,
        toolKey: rec.toolKey,
        expiresAt: rec.expiresAt,
        command: {
          ...commandRequestedCandidatePayload(detail),
          ...(detail.directoryScope !== undefined && { directoryScope: detail.directoryScope }),
          kind: detail.kind,
          // the profile the call was reviewed under: the card words the ask from it, never from
          // the kernel's English reason
          ...(detail.permissionCandidate && {
            profile: detail.permissionCandidate.binding.profile,
          }),
          // the approval's detail holds the whole command; the event is display only and clamped
          command: clipText(detail.command, COMMAND_ASK_TEXT_MAX_CHARS),
          ...(detail.path !== undefined && { path: detail.path }),
          rule: detail.rule,
          reason: clipText(detail.reason, COMMAND_ASK_TEXT_MAX_CHARS),
          mode: detail.mode,
        },
        requestedFor: rec.requestedFor,
        approverRole: null,
      },
    },
  ]);
  return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
}
