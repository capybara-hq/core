import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { computerRequired } from "../devices/conversation-policy.js";
import { can } from "../orgs/roles.js";
import type { Automation } from "./types.js";

type Target = Pick<Automation, "agentId" | "mode" | "deviceId" | "conversationId" | "noComputer">;
type Change = Partial<Omit<Target, "noComputer">>;

// A null device on an older task means automatic placement, not a restriction.
// IM can reuse a thread chosen only at delivery, so its placement is unknown.
export async function computerFreeTarget(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  task: Target | undefined,
  change: Change = {},
): Promise<boolean> {
  const mode = change.mode ?? task?.mode;
  if (change.deviceId || task?.deviceId) return false;
  if (mode === "new" || mode === "subject") return !task || task.noComputer === true;
  const id = change.conversationId === undefined ? task?.conversationId : change.conversationId;
  const agentId = change.agentId ?? task?.agentId;
  if (mode !== "conversation" || typeof id !== "string" || typeof agentId !== "string")
    return false;
  const target = await db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("agent_id", "=", agentId)
    .where("id", "=", id)
    .where("kind", "=", "chat")
    .where("parent_conversation_id", "is", null)
    .where("device_policy", "=", "none")
    .where("device_id", "is", null)
    .where("project_name", "is", null)
    .where("project_path", "is", null)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return !!target;
}

// Recheck both the saved and proposed targets while holding the task lock.
// The inherited ceiling also applies to later edits through the web API.
export async function checkTaskComputer(
  db: KernelSchemaDb,
  task: Automation,
  denied: boolean,
  patch?: Change,
) {
  if (!denied && !task.noComputer) return;
  if (
    !(await computerFreeTarget(db, task.orgId, task.accountId, task)) ||
    (patch && !(await computerFreeTarget(db, task.orgId, task.accountId, task, patch)))
  )
    throw computerRequired();
}

export function isAutomationDispatch(operation: string) {
  return [
    "automations.create",
    "automations.update",
    "automations.resume",
    "automations.run",
  ].includes(operation);
}

// Before an approval card, refuse unsafe destinations with the same structured
// result as a direct device call. Never take a policy from the operation input.
export async function allowsDispatch(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  operation: string,
  params: unknown,
) {
  if (!params || typeof params !== "object") return false;
  const input = params as Change & { automationId?: unknown };
  if (operation === "automations.create")
    return computerFreeTarget(db, orgId, accountId, undefined, input);
  if (typeof input.automationId !== "string") return false;
  const task = await db
    .selectFrom("automations")
    .select([
      "account_id as accountId",
      "agent_id as agentId",
      "mode",
      "device_id as deviceId",
      "conversation_id as conversationId",
      "no_computer as noComputer",
    ])
    .where("org_id", "=", orgId)
    .where("id", "=", input.automationId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!task) return false;
  if (task.accountId !== accountId) {
    if (operation !== "automations.resume") return false;
    const member = await db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    if (!member || !can(member.role, "automations.manage")) return false;
  }
  if (!(await computerFreeTarget(db, orgId, task.accountId, task))) return false;
  return (
    operation !== "automations.update" || computerFreeTarget(db, orgId, accountId, task, input)
  );
}
