import type { AgentView } from "../../agents/agent-lookup.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import type { OrgRole } from "../../orgs/roles.js";
import { readStoredOrgSettings } from "../../orgs/settings.service.js";
import {
  orgDeviceSandboxOf,
  readDeviceSandboxSettings,
} from "../../sandbox/device-sandbox-settings.js";
import { coversHost, resolvePublicNetwork } from "../../sandbox/public-network.js";
import {
  readOrgGitPushDenials,
  readOrgToolPolicies,
  readOrgToolPolicy,
} from "../../tools/org-tool-policies.js";
import { authorizeAutomationWrite } from "../computer-policy.js";
import { grantNotAllowed } from "../errors.js";
import {
  GIT_GRANT_SPEC_HASH,
  gitGrantRefusal,
  grantRefusal,
  grantRefusalOf,
  isGitGrantKey,
  isNetworkGrantKey,
  NETWORK_GRANT_PREFIX,
  NETWORK_GRANT_SPEC_HASH,
  type NetworkGrantContext,
  networkGrantHost,
  networkGrantRefusal,
  normalizeGitGrantKey,
} from "../grant-rules.js";
import type { AutomationGrant } from "../types.js";
import { isNonToolGrantKey } from "./helpers.js";
import type { AutomationsHost } from "./host.js";
import {
  type AgentToolFacts,
  type AutomationActor,
  type AutomationGrantView,
  GIT_GRANT_NEEDS_PERSON,
  type GrantApprovalSource,
  type GrantableTool,
  type GrantInput,
  type GrantWriteSource,
  NETWORK_GRANT_NEEDS_PERSON,
} from "./types.js";

/** Resolves the stricter of the normal and unattended org tool policies. */
function effectiveOrgToolPolicy(
  row: { policy?: string; unattendedPolicy?: string } | undefined,
): "deny" | "ask" | "allow" {
  if (row?.policy === "deny" || row?.unattendedPolicy === "deny") return "deny";
  if (row?.policy === "ask" || row?.unattendedPolicy === "ask") return "ask";
  return "allow";
}

/** Computes whether an existing grant is stale against the agent's current tool facts. */
function grantStaleness(grant: AutomationGrant, current: AgentToolFacts | null): boolean | null {
  // a network or git grant names no tool definition: never stale
  if (isNonToolGrantKey(grant.toolKey)) return false;
  if (current === null) return null;
  return current.get(grant.toolKey)?.specHash !== grant.specHash;
}

/**
 * The agent's tools (connector tools included) as a task's grant picker offers them, each
 * grantable or why not by `grantRefusalOf`, the rule `addGrants` applies.
 * `agent.not_found` when the caller can't use the agent.
 */
export async function listGrantableTools(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
): Promise<GrantableTool[]> {
  const role = await host.liveRole(orgId, accountId);
  const agent = await host.agents.get(orgId, agentId, accountId);
  const policies = await readOrgToolPolicies(host.db, orgId);
  const byKey = new Map(policies.map((r) => [r.toolKey, r]));
  const d = agent.definition;
  const { tools } = await host.tools.forAgent(orgId, {
    disabledTools: d.disabledTools ?? [],
    subagentTools: d.subagentTools,
    subagents: d.subagents,
    // no conversation at hand: a web one's tools; a run elsewhere still refuses by spec.sources
    source: "web",
  });
  return tools.map((tool) => {
    const orgPolicy = effectiveOrgToolPolicy(byKey.get(tool.key));
    const why = grantRefusalOf(tool.key, tool, { role, orgPolicy });
    return {
      key: tool.key,
      title: tool.spec.title ?? null,
      source: tool.source.kind,
      connectorId: tool.source.kind === "connector" ? tool.source.connectorId : null,
      grantable: why === null,
      reason: why?.code ?? null,
    };
  });
}

/** The task's grants; visible as `get`. */
export async function listTaskGrants(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
): Promise<AutomationGrantView[]> {
  const task = await host.get(orgId, actor, id);
  const grants = await host.store.listGrants(host.db, task.id);
  if (grants.length === 0) return [];
  // the creator's view of the agent's tools: a grant whose tool changed or left is stale;
  // unknown (null) when the tools cannot be read now, rather than failing the task page
  const current = grants.every((g) => isNonToolGrantKey(g.toolKey))
    ? new Map()
    : await host.agentToolFacts(orgId, task.accountId, task.agentId);
  return grants.map((g) => ({
    ...g,
    stale: grantStaleness(g, current),
  }));
}

/**
 * Creator only; each grant is checked as at create (spec §7); network domains only from a web
 * session (`source.approvedBy === "session"`).
 */
export async function addTaskGrants(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  id: string,
  grants: GrantInput[],
  source: GrantWriteSource,
): Promise<AutomationGrant[]> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  const t = host.db;
  const task = await host.lockOwn(orgId, accountId, role, id);
  await authorizeAutomationWrite(t, orgId, accountId, source.caller, task);
  const agent = await host.agents.get(orgId, task.agentId, accountId);
  const resolved = await host.resolveGrants(
    orgId,
    role,
    agent,
    grants,
    await host.taskDeviceOf(orgId, task),
    source,
  );
  if (resolved.length) await host.invalidateDeviceGrant(orgId, task.id, accountId);
  for (const g of resolved) await host.store.addGrant(t, task.id, g);
  await audit(t, {
    actorAccountId: accountId,
    orgId,
    action: "automation.grants_changed",
    target: task.id,
    detail: { added: resolved.map((g) => g.toolKey) },
  });
  return host.store.listGrants(t, task.id);
}

/** Creator only; removing a grant the task does not have is a no-op. */
export async function removeTaskGrant(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  id: string,
  toolKey: string,
): Promise<void> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  const t = host.db;
  const task = await host.lockOwn(orgId, accountId, role, id);
  if (await host.store.removeGrant(t, task.id, toolKey)) {
    await host.invalidateDeviceGrant(orgId, task.id, accountId);
    await audit(t, {
      actorAccountId: accountId,
      orgId,
      action: "automation.grants_changed",
      target: task.id,
      detail: { removed: [toolKey] },
    });
  }
}

/**
 * The agent's tools by key (their `requiredRole` and definition hash) as the creator sees them;
 * empty when the agent is gone or hidden (the task is paused for that anyway); null when they
 * cannot be read now (logged: the caller then cannot tell what is stale or needs a role).
 */
export async function agentToolFacts(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
): Promise<AgentToolFacts | null> {
  try {
    const d = (await host.agents.get(orgId, agentId, accountId)).definition;
    const { tools } = await host.tools.forAgent(orgId, {
      disabledTools: d.disabledTools ?? [],
      subagentTools: d.subagentTools,
      subagents: d.subagents,
      // no conversation at hand: a web one's tools; a run elsewhere still refuses by spec.sources
      source: "web",
    });
    return new Map(
      tools.map((x) => [
        x.key,
        {
          specHash: x.specHash,
          ...(x.requiredRole !== undefined && { requiredRole: x.requiredRole }),
        },
      ]),
    );
  } catch (e) {
    if (e instanceof ApiError && e.code === "agent.not_found") return new Map();
    host.log.warn("automation: the agent's tools could not be read", {
      orgId,
      agentId,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Check admission and attribute refusals against the same validated platform policy. */
async function networkGrantContext(
  host: AutomationsHost,
  orgId: string,
): Promise<NetworkGrantContext> {
  const [{ network: platform }, raw] = await Promise.all([
    readDeviceSandboxSettings(host.db, host.config),
    readStoredOrgSettings(host.db, orgId),
  ]);
  if (raw === undefined) throw new ApiError("org.not_found", "Organization not found");
  const policy = resolvePublicNetwork(platform, orgDeviceSandboxOf(raw).deviceNetwork);
  return {
    limits: {
      network:
        policy.mode === "open"
          ? { kind: "open-public", hosts: [] }
          : { kind: "allowlist", hosts: [...policy.hosts] },
    },
    outsideCeiling: (hostName) =>
      platform.mode === "allowlist" &&
      !platform.hosts.some((pattern) => coversHost(pattern, hostName)),
  };
}

/** Validates and resolves `network:<host>` grant inputs into stored grant entries. */
async function resolveNetworkGrants(
  host: AutomationsHost,
  orgId: string,
  network: readonly GrantInput[],
  source: GrantApprovalSource,
  out: Map<string, AutomationGrant>,
): Promise<void> {
  if (source.approvedBy !== "session") throw grantNotAllowed(NETWORK_GRANT_NEEDS_PERSON);
  const ctx = await networkGrantContext(host, orgId);
  for (const g of network) {
    if (g.connectorId !== undefined) {
      throw grantNotAllowed(`${g.toolKey} is a domain and comes from no connector`);
    }
    const hostName = networkGrantHost(g.toolKey).trim().toLowerCase().replace(/\.$/, "");
    const why = networkGrantRefusal(hostName, ctx);
    if (why !== null) throw grantNotAllowed(why.message);
    const toolKey = `${NETWORK_GRANT_PREFIX}${hostName}`;
    out.set(toolKey, { toolKey, specHash: NETWORK_GRANT_SPEC_HASH, connectorId: null });
  }
}

/** Validates and resolves `git:push` grant inputs into stored grant entries. */
async function resolveGitGrants(
  host: AutomationsHost,
  orgId: string,
  git: readonly GrantInput[],
  source: GrantApprovalSource,
  out: Map<string, AutomationGrant>,
): Promise<void> {
  // a push is the creator's decision, never an agent's or a token's (as network domains)
  if (source.approvedBy !== "session") throw grantNotAllowed(GIT_GRANT_NEEDS_PERSON);
  const gitDenials = await readOrgGitPushDenials(host.db, orgId);
  for (const g of git) {
    if (g.connectorId !== undefined) {
      throw grantNotAllowed(`${g.toolKey} is a git push and comes from no connector`);
    }
    const toolKey = normalizeGitGrantKey(g.toolKey);
    const why = gitGrantRefusal(toolKey, { gitDenials });
    if (why !== null) throw grantNotAllowed(why.message);
    out.set(toolKey, { toolKey, specHash: GIT_GRANT_SPEC_HASH, connectorId: null });
  }
}

/** Validates and resolves tool grant inputs against the agent's tools and org policy. */
async function resolveToolGrants(
  host: AutomationsHost,
  orgId: string,
  role: OrgRole,
  agent: AgentView,
  toolGrants: readonly GrantInput[],
  source: GrantApprovalSource,
  out: Map<string, AutomationGrant>,
): Promise<void> {
  if (
    source.approvedBy !== "session" &&
    source.approvedBy !== "personal-confirmation" &&
    source.approvedBy !== "revalidation"
  ) {
    throw new ApiError("auth.session_required", "Use a web session to approve automation tools");
  }
  const d = agent.definition;
  const { tools } = await host.tools.forAgent(orgId, {
    disabledTools: d.disabledTools ?? [],
    subagentTools: d.subagentTools,
    subagents: d.subagents,
    // no conversation at hand: a web one's tools; a run elsewhere still refuses by spec.sources
    source: "web",
  });
  for (const g of toolGrants) {
    const tool = tools.find((x) => x.key === g.toolKey);
    const policy = await readOrgToolPolicy(host.db, orgId, tool?.key ?? g.toolKey, g.toolKey, true);
    const why = grantRefusal(g.toolKey, tool, { role, orgPolicy: policy.policy });
    if (why !== null || !tool) throw grantNotAllowed(why ?? `${g.toolKey} cannot be approved`);
    const connectorId = tool.source.kind === "connector" ? tool.source.connectorId : null;
    if (g.connectorId !== undefined && g.connectorId !== connectorId) {
      throw grantNotAllowed(`${g.toolKey} does not come from connector ${g.connectorId}`);
    }
    out.set(g.toolKey, { toolKey: g.toolKey, specHash: tool.specHash, connectorId });
  }
}

/**
 * The grants as stored: each tool resolved among the agent's tools now (its `spec_hash` and
 * source connector), refused by `grantRefusal`; each `network:<host>` key (lower-cased)
 * refused by `networkGrantRefusal` against the org's effective egress and the summary of
 * `deviceId`, the task's device (null: none can be determined, the device rule is skipped),
 * stored with `spec_hash` `network` and no connector (plan P-D7), and only when
 * `source.approvedBy === "session"` (a person on the task page; never a token, the Platform tool or
 * the automation tools). Each git push key (`git:push`, `git:push:<owner>/<repo>`, the repository
 * lower-cased) is refused by `gitGrantRefusal` and stored with `spec_hash` `git` and no
 * connector, also only when `source.approvedBy === "session"`. Duplicates keep the last.
 */
export async function resolveGrants(
  host: AutomationsHost,
  orgId: string,
  role: OrgRole,
  agent: AgentView,
  grants: readonly GrantInput[],
  _deviceId: string | null,
  source: GrantApprovalSource,
): Promise<AutomationGrant[]> {
  if (grants.length === 0) return [];
  const out = new Map<string, AutomationGrant>();
  const network = grants.filter((g) => isNetworkGrantKey(g.toolKey));
  if (network.length > 0) {
    await resolveNetworkGrants(host, orgId, network, source, out);
  }
  const git = grants.filter((g) => isGitGrantKey(g.toolKey));
  if (git.length > 0) {
    await resolveGitGrants(host, orgId, git, source, out);
  }
  const toolGrants = grants.filter((g) => !isNonToolGrantKey(g.toolKey));
  if (toolGrants.length > 0) {
    await resolveToolGrants(host, orgId, role, agent, toolGrants, source, out);
  }
  return [...out.values()];
}
