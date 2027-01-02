import { sql } from "kysely";
import { unattendedTaskRunOf } from "../../automations/unattended.js";
import { APPROVAL_DENY_REASON_MAX_CHARS } from "../../conversations/events.js";
import { coversExpansion, liveDelegation } from "../../devices/live-delegation.js";
import { clipText } from "../../extensions/hooks.js";
import { audit } from "../../identity/audit.js";
import { commandSubject, hintApproval, lockConversationOf } from "./helpers.js";
import { privateCommandReview } from "./private-command.js";
import { type ApprovalsDeps, networkAskHosts, notFound, toRecord } from "./records.js";
import type { ApprovalRecord, CommandNetworkAskDetail, NetworkAskDetail } from "./types.js";

export interface PrivateAskAutoDecision {
  approve: boolean;
  source: "review-model" | "full-access" | "task-grant";
  reason: string;
}

async function canAutoApprovePrivateAsk(
  deps: ApprovalsDeps,
  orgId: string,
  before: ApprovalRecord,
  detail: CommandNetworkAskDetail,
  asked: string[],
  source: PrivateAskAutoDecision["source"],
): Promise<boolean> {
  if (!before.requestedFor) return false;
  const t = deps.db.db;
  const subject = await commandSubject(deps, orgId, before.conversationId, detail.deviceId);
  const scheduled = await unattendedTaskRunOf(t, before.runId);
  if (scheduled) {
    if (source !== "task-grant") return false;
  } else {
    if (source === "task-grant") return false;
    const profile = (
      await deps.profiles?.resolve({
        orgId,
        rootConversationId: subject.rootConversationId,
        requestedFor: before.requestedFor,
      })
    )?.profile;
    const expectedProfile = source === "full-access" ? "full-access" : "approve-for-me";
    if (profile !== expectedProfile) return false;
  }
  const delegation = await liveDelegation(t, {
    ...subject,
    accountId: before.requestedFor,
    runId: before.runId,
  });
  return coversExpansion(delegation, false, { writeDirectories: [], hosts: asked });
}

/**
 * Transactional core for automatically deciding a private address ask (review model, Full access,
 * or task delegation). Must be invoked inside a `@Transactional()` method.
 */
export async function decidePrivateAskCore(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  decision: PrivateAskAutoDecision,
): Promise<{ record: ApprovalRecord; toSeq: number } | null> {
  const t = deps.db.db;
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
  const before = toRecord(locked);
  const detail = before.detail;
  if (
    before.kind !== "network" ||
    detail === null ||
    detail.kind === "service" ||
    detail.kind === "loopback" ||
    detail.kind === "site" ||
    detail.class !== "private"
  )
    throw new Error(`approval ${id} is no private address ask`);
  if (before.status !== "pending" || locked.expired) return null;
  if (
    decision.approve &&
    (!before.scopes.includes("once") || !privateCommandReview(detail).complete)
  )
    return null;
  const asked = [...new Set(networkAskHosts(detail))];
  if (
    decision.approve &&
    (decision.source === "task-grant" ||
      (await deps.devices.needsOwnerDecision(orgId, detail.deviceId)))
  ) {
    if (!(await canAutoApprovePrivateAsk(deps, orgId, before, detail, asked, decision.source))) {
      return null;
    }
  }
  const reason = decision.approve
    ? null
    : clipText(decision.reason, APPROVAL_DENY_REASON_MAX_CHARS);
  const updated = await t
    .updateTable("approvals")
    .set({
      status: decision.approve ? "approved" : "denied",
      scope: decision.approve ? "once" : null,
      decided_by: null,
      decided_at: sql<Date>`now()`,
      deny_reason: reason,
      detail: JSON.stringify({
        ...detail,
        decisionSource: decision.source,
        ...(decision.approve && { grantedHosts: asked, outcome: "once" as const }),
      } satisfies NetworkAskDetail),
    })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .returningAll()
    .executeTakeFirstOrThrow();
  hintApproval(deps, before);
  const written = await deps.eventLog.appendIn(before.conversationId, [
    {
      type: "approval_decided",
      runId: before.runId,
      idemKey: `approval_decided:${id}`,
      payload: {
        approvalId: id,
        callId: before.callId,
        decision: decision.approve ? "approved" : "denied",
        ...(decision.approve && { scope: "once" as const }),
        byAccountId: null,
        decisionSource: decision.source,
        ...(reason !== null && { reason }),
      },
    },
  ]);
  await audit(t, {
    actorAccountId: null,
    orgId,
    action: decision.approve ? "device.network_allowed" : "device.network_denied",
    target: detail.deviceId,
    detail: {
      approvalId: id,
      deviceId: detail.deviceId,
      hosts: asked,
      class: "private",
      outcome: decision.approve ? "once" : "denied",
      source: decision.source,
      conversationId: before.conversationId,
      runId: before.runId,
      ...(reason !== null && { reason }),
    },
  });
  await deps.resumes.resumeIn(before.runId, id);
  return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
}
