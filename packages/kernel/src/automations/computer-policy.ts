import { directChatSql } from "../agents/direct.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { computerRequired, deviceRoot } from "../devices/conversation-policy.js";
import { can } from "../orgs/roles.js";
import { parseOrgSettings, readStoredOrgSettings } from "../orgs/settings-service/schemas.js";
import type { AutomationCaller } from "./service/types.js";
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
    .where(directChatSql, "=", false)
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

async function restricted(db: KernelSchemaDb, orgId: string, caller: AutomationCaller) {
  if (caller?.kind === "web") return false;
  if (caller?.kind !== "conversation") throw computerRequired();
  const root = await deviceRoot(db, orgId, caller.conversationId);
  if (!root) throw computerRequired();
  return root.device_policy === "none";
}

// Read the caller independently of tool input. A restricted task keeps its ceiling
// even when its next edit comes from an unrestricted conversation or a person.
export async function authorizeAutomationWrite(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  caller: AutomationCaller,
  task: Target | undefined,
  change?: Change,
) {
  const denied = await restricted(db, orgId, caller);
  if (!denied && !task?.noComputer) return false;
  if (!(await allowedTargets(db, orgId, accountId, task, change))) throw computerRequired();
  return true;
}

// Approval and commit check the same saved and proposed destinations.
// An edit must not convert an unsafe task into an apparently safe one.
async function allowedTargets(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  task: Target | undefined,
  change?: Change,
) {
  if (task && !(await computerFreeTarget(db, orgId, accountId, task))) return false;
  if (change) return computerFreeTarget(db, orgId, accountId, task, change);
  return task !== undefined;
}

export async function acceptanceAllowed(db: KernelSchemaDb, orgId: string, rules: unknown) {
  if (!Array.isArray(rules)) return false;
  const fallback = rules.some((r) => r?.mode === null)
    ? parseOrgSettings(await readStoredOrgSettings(db, orgId)).automations.directedDefault
    : undefined;
  return rules.every((r) => ["off", "confirm"].includes(r?.mode ?? fallback));
}

export async function authorizeAcceptance(
  db: KernelSchemaDb,
  orgId: string,
  caller: AutomationCaller,
  rules: unknown,
) {
  if ((await restricted(db, orgId, caller)) && !(await acceptanceAllowed(db, orgId, rules)))
    throw computerRequired();
}

export function setsAutomaticDefault(patch: object) {
  return (
    (patch as { automations?: { directedDefault?: unknown } }).automations?.directedDefault ===
    "auto"
  );
}

export function isAutomationDispatch(operation: string) {
  return [
    "automations.create",
    "automations.grants-add",
    "automations.acceptance-set",
    "org-settings.update",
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
  if (operation === "org-settings.update") return !setsAutomaticDefault(params);
  if (operation === "automations.acceptance-set")
    return acceptanceAllowed(db, orgId, (params as { rules?: unknown }).rules);
  if (operation === "automations.create")
    return allowedTargets(db, orgId, accountId, undefined, input);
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
  return allowedTargets(
    db,
    orgId,
    task.accountId,
    task,
    operation === "automations.update" ? input : undefined,
  );
}

// AutomationUpdate replaces a grant set. A strict subset is a revocation,
// while any new key or task field requires full write authorization.
export async function onlyRevokes(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  input: Record<string, unknown>,
) {
  if (
    typeof input.id !== "string" ||
    !Array.isArray(input.approvedTools) ||
    Object.keys(input).some((k) => k !== "id" && k !== "approvedTools")
  )
    return false;
  const held = await db
    .selectFrom("automation_grants as g")
    .innerJoin("automations as t", "g.automation_id", "t.id")
    .select("g.tool_key")
    .where("t.org_id", "=", orgId)
    .where("t.account_id", "=", accountId)
    .where("t.id", "=", input.id)
    .execute();
  const keys = new Set(held.map((r) => r.tool_key));
  return input.approvedTools.every((key) => keys.has(key));
}
