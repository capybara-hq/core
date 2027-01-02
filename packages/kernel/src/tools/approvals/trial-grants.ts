import { sql } from "kysely";
import { normalizeStoredDefinition } from "../../agents/definition.js";
import { authorizeAutomationWrite } from "../../automations/computer-policy.js";
import { invalidateDeviceGrant } from "../../automations/device-grant.js";
import {
  GIT_GRANT_SPEC_HASH,
  gitGrantRefusal,
  gitPushGrantKey,
  grantRefusalOf,
} from "../../automations/grant-rules.js";
import type { AutomationGrant } from "../../automations/types.js";
import { unattendedTaskRunOf } from "../../automations/unattended.js";
import { conversationSourceOf } from "../../conversations/source.js";
import { gitPushPolicyName } from "../connector-account-policies.js";
import { readOrgGitPushDenials, readOrgToolPolicy } from "../org-tool-policies.js";
import type { ApprovalsDeps } from "./records.js";
import type { ApprovalRecord } from "./types.js";

async function saveTrialPolicy(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  taskId: string,
  conversationId: string,
  grant: AutomationGrant,
) {
  const t = deps.db.db;
  const creator = await t
    .selectFrom("automations")
    .select([
      "agent_id as agentId",
      "mode",
      "device_id as deviceId",
      "conversation_id as conversationId",
      "no_computer as noComputer",
    ])
    .where("id", "=", taskId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!creator) return;
  await authorizeAutomationWrite(
    t,
    orgId,
    accountId,
    { kind: "conversation", conversationId },
    creator,
  );
  if (await deps.automations.addGrant(t, taskId, grant)) {
    await invalidateDeviceGrant(t, deps.outbox, deps.networks, orgId, taskId, accountId);
  }
}

/**
 * A trial run of an automation (scheduled tasks spec §7): an approval its creator granted, in
 * any scope, is also added to the task's grants with the approved definition's hash, so its
 * unattended runs do not ask again. Kept only by the rule `addGrants` applies
 * (`grantRefusalOf`, against the task agent's tools now): never a role-escalated approval
 * (`requestedFor` null, it stays `once`), one another account decided, one whose scopes never
 * allowed remembering (an org / platform operation: "once" only), a per-call key
 * (`Platform:<operation>`, a skill change among them), a fixed ask, a tool the org forbids (its
 * key or the call's), or a tool the task's agent does not have. Must run in the decision's transaction.
 */
export async function keepTrialGrant(
  deps: ApprovalsDeps,
  a: ApprovalRecord,
  decidedBy: string,
): Promise<void> {
  if (a.requestedFor === null || a.requestedFor !== decidedBy) return;
  if (!a.scopes.includes("always")) return;
  const t = deps.db.db;
  const served = await unattendedTaskRunOf(t, a.runId);
  if (served === null || !served.trial) return;
  const task = await t
    .selectFrom("automations as s")
    .innerJoin("agents as ag", "ag.id", "s.agent_id")
    .leftJoin("agent_versions as v", (j) =>
      j.onRef("v.agent_id", "=", "ag.id").onRef("v.version", "=", "ag.current_version"),
    )
    .select(["s.account_id", "v.definition"])
    .where("s.id", "=", served.taskId)
    .where("s.org_id", "=", a.orgId)
    .where("s.deleted_at", "is", null)
    .executeTakeFirst();
  if (task?.account_id !== decidedBy) return;
  const member = await t
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", a.orgId)
    .where("account_id", "=", decidedBy)
    .executeTakeFirst();
  if (!member) return;
  const def = task.definition === null ? undefined : normalizeStoredDefinition(task.definition);
  const { tools } = await deps.registry.forAgent(a.orgId, {
    disabledTools: def?.disabledTools ?? [],
    subagentTools: def?.subagentTools,
    subagents: def?.subagents,
    // the tools of the trial run's conversation, where the approval was asked
    source: await conversationSourceOf(t, a.conversationId),
  });
  const tool = tools.find((x) => x.key === a.toolKey);
  const orgPolicy = await readOrgToolPolicy(t, a.orgId, tool?.key ?? a.toolKey, a.toolKey, true);
  const why = grantRefusalOf(a.toolKey, tool, {
    role: member.role,
    orgPolicy: orgPolicy.policy,
  });
  if (why !== null) return;
  await saveTrialPolicy(deps, a.orgId, decidedBy, served.taskId, a.conversationId, {
    toolKey: a.toolKey,
    specHash: a.specHash,
    connectorId: a.connectorId,
  });
}

/**
 * The actor's standing allow for pushes to `repo` through the connector (sandbox git
 * credentials spec §7, "Always allow"): a `connector_tool_account_policies` row named
 * `git_push:<host>/<owner>/<repo>` with policy `allow`, in the decision's transaction.
 */
export async function allowRepoIn(
  deps: ApprovalsDeps,
  orgId: string,
  connectorId: string,
  accountId: string,
  host: string,
  repo: string,
): Promise<void> {
  await deps.db.db
    .insertInto("connector_tool_account_policies")
    .values({
      org_id: orgId,
      connector_id: connectorId,
      account_id: accountId,
      tool_name: gitPushPolicyName(host, repo),
      policy: "allow",
    })
    .onConflict((oc) =>
      oc
        .columns(["connector_id", "account_id", "tool_name"])
        .doUpdateSet({ policy: "allow", updated_at: sql<Date>`now()` }),
    )
    .execute();
}

/**
 * A trial run of an automation (sandbox git credentials spec §7): a push its creator allowed
 * for this run ("Allow once") becomes the task's `git:push:<owner>/<repo>` grant, when
 * `gitGrantRefusal` allows it (the org does not forbid it). Never for an ask another account
 * decided or one asked of someone else. Must run in the decision's transaction.
 */
export async function keepTrialGitGrant(
  deps: ApprovalsDeps,
  a: ApprovalRecord,
  decidedBy: string,
): Promise<void> {
  if (a.git === null) return;
  if (a.requestedFor === null || a.requestedFor !== decidedBy) return;
  const t = deps.db.db;
  const served = await unattendedTaskRunOf(t, a.runId);
  if (served === null || !served.trial) return;
  const task = await t
    .selectFrom("automations")
    .select("account_id")
    .where("id", "=", served.taskId)
    .where("org_id", "=", a.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (task?.account_id !== decidedBy) return;
  const key = gitPushGrantKey(a.git.repo);
  const gitDenials = await readOrgGitPushDenials(t, a.orgId);
  if (gitGrantRefusal(key, { gitDenials }) !== null) return;
  await saveTrialPolicy(deps, a.orgId, decidedBy, served.taskId, a.conversationId, {
    toolKey: key,
    specHash: GIT_GRANT_SPEC_HASH,
    connectorId: null,
  });
}
