import {
  delegationAdmits,
  parseDelegationBody,
  parseSignedApproval,
  type SignedApproval,
} from "@capybara-hq/plugin-sdk";
import { unattendedTaskRunOf } from "../automations/unattended.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { PermissionCandidate } from "../sandbox/permission-call-types.js";

export type DeviceSigner = { orgId: string; deviceId: string; accountId: string };
export type DelegationTarget = DeviceSigner &
  ({ taskId: string } | { rootConversationId: string; runId?: string | undefined });

/** The run's persisted lineage wins over its conversation. Never borrow an interactive grant. */
export async function liveDelegation(
  db: KernelSchemaDb,
  input: DelegationTarget,
): Promise<SignedApproval | undefined> {
  const { orgId, deviceId, accountId } = input;
  const task = "runId" in input && input.runId ? await unattendedTaskRunOf(db, input.runId) : null;
  const taskId = "taskId" in input ? input.taskId : task?.taskId;
  const conversationId =
    "rootConversationId" in input && !taskId ? input.rootConversationId : undefined;
  let q = db
    .selectFrom("device_delegations as g")
    .innerJoin("device_machines as m", "m.device_id", "g.device_id")
    .select(["g.statement", "g.signature", "m.keys_revision", "m.pinned_keys"])
    .where("g.org_id", "=", orgId)
    .where("m.org_id", "=", orgId)
    .where("g.device_id", "=", deviceId)
    .where("g.account_id", "=", accountId)
    .where("m.account_id", "=", accountId)
    .where("m.revoked_at", "is", null)
    .where("g.revoked_at", "is", null)
    .where("g.expires_at", ">", new Date());
  q = taskId
    ? q.where("g.task_id", "=", taskId)
    : q.where("g.conversation_id", "=", conversationId ?? "");
  const row = await q.executeTakeFirst();
  if (!row) return;
  try {
    const approval = parseSignedApproval({
      statement: row.statement,
      ...(row.signature as object),
    });
    const s = approval.statement;
    if (
      s.kind !== "delegation" ||
      s.deviceId !== deviceId ||
      s.orgId !== orgId ||
      s.keysEpoch !== row.keys_revision?.epoch ||
      !row.pinned_keys?.some((k) => k.keyId === approval.keyId)
    )
      return;
    const body = parseDelegationBody(s.subject);
    const now = Date.now();
    if (
      body.taskId === taskId &&
      body.conversationId === conversationId &&
      body.deviceId === deviceId &&
      body.notBefore <= now &&
      now < body.expiresAt
    )
      return approval;
  } catch {
    return;
  }
}
export function coversExpansion(
  approval: SignedApproval | undefined,
  escalation: boolean,
  scope: PermissionCandidate["permissionScope"],
) {
  if (approval?.statement.kind !== "delegation") return false;
  const body = parseDelegationBody(approval.statement.subject);
  const now = Date.now();
  return escalation
    ? delegationAdmits(body, { kind: "outside-sandbox" }, now)
    : scope.writeDirectories.length + scope.hosts.length > 0 &&
        scope.writeDirectories.every((path) =>
          delegationAdmits(body, { kind: "directory", path }, now),
        ) &&
        scope.hosts.every((host) => delegationAdmits(body, { kind: "private-host", host }, now));
}
