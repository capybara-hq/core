import { loadPeople, type PersonRef } from "../../identity/account-avatar.js";
import { type OrgRole, roleAtLeast } from "../../orgs/roles.js";
import { orgAllows } from "../../sandbox/network-grants.js";
import {
  GIT_PUSH_GRANT,
  isGitGrantKey,
  isNetworkGrantKey,
  type NetworkGrantContext,
  networkGrantHost,
} from "../grant-rules.js";
import { runOrderMoment } from "../store.js";
import type { Automation } from "../types.js";
import { isReviewHoldKey } from "../unattended.js";
import { isNonToolGrantKey, runMoment } from "./helpers.js";
import type { AutomationsHost } from "./host.js";
import type { AgentToolFacts, AutomationAttention } from "./types.js";

interface LatestRunRow {
  automation_id: string;
  fired_at: Date | null;
  scheduled_for: Date | null;
  created_at: Date;
  missing_grants: string[];
  status: string;
  error: string | null;
}

interface AttentionLookups {
  orgLimits(): Promise<NetworkGrantContext["limits"]>;
  toolsOf(agentId: string): Promise<AgentToolFacts | null>;
  roleOf(): Promise<OrgRole | null>;
}

const isToolGrantKey = (k: string): boolean =>
  !k.startsWith("connection:") && !isNonToolGrantKey(k);

async function roleOrNull(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
): Promise<OrgRole | null> {
  const m = await host.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return m?.role ?? null;
}

/** Loads the latest non-skipped non-trial run per task in one query. */
async function loadLatestRuns(
  host: AutomationsHost,
  orgId: string,
  ids: string[],
): Promise<Map<string, LatestRunRow>> {
  const latest = await host.db
    .selectFrom("automation_runs")
    .select([
      "automation_id",
      "fired_at",
      "scheduled_for",
      "created_at",
      "missing_grants",
      "status",
      "error",
    ])
    .distinctOn("automation_id")
    .where("org_id", "=", orgId)
    .where("automation_id", "in", ids)
    .where("trial", "=", false)
    .where("status", "<>", "skipped")
    .orderBy("automation_id")
    .orderBy(runOrderMoment, "desc")
    .orderBy("id", "desc")
    .execute();
  return new Map(latest.map((r) => [r.automation_id, r]));
}

/** Loads every granted tool key and spec hash per task in one query. */
async function loadTaskGrantMap(
  host: AutomationsHost,
  ids: string[],
): Promise<Map<string, Map<string, string>>> {
  const grantRows = await host.db
    .selectFrom("automation_grants")
    .select(["automation_id", "tool_key", "spec_hash"])
    .where("automation_id", "in", ids)
    .execute();
  const granted = new Map<string, Map<string, string>>();
  for (const g of grantRows) {
    const byKey = granted.get(g.automation_id) ?? new Map<string, string>();
    byKey.set(g.tool_key, g.spec_hash);
    granted.set(g.automation_id, byKey);
  }
  return granted;
}

/** Lazy, request-scoped caches shared across tasks in a single `attentionFor` call. */
function createAttentionLookups(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
): AttentionLookups {
  let loaded = false;
  let role: OrgRole | null = null;
  const agentTools = new Map<string, Promise<AgentToolFacts | null>>();
  // the network of the org's sandbox mode, read once and only when a refused domain needs it
  let limitsOf: Promise<NetworkGrantContext["limits"]> | undefined;
  return {
    orgLimits() {
      limitsOf ??= host.sandbox.ceilingLimits(orgId);
      return limitsOf;
    },
    toolsOf(agentId: string) {
      const lookup = agentTools.get(agentId) ?? host.agentToolFacts(orgId, accountId, agentId);
      agentTools.set(agentId, lookup);
      return lookup;
    },
    async roleOf() {
      if (!loaded) {
        role = await roleOrNull(host, orgId, accountId);
        loaded = true;
      }
      return role;
    },
  };
}

/** Filters refused keys down to those still missing or stale for the task. */
function computeMissingKeys(
  refused: string[],
  have: Map<string, string> | undefined,
  facts: AgentToolFacts | null,
  admits: (key: string) => boolean,
): string[] {
  return refused.filter((k) => {
    const hash = have?.get(k);
    if (isNetworkGrantKey(k)) return hash === undefined || !admits(k);
    if (isGitGrantKey(k)) return hash === undefined && have?.get(GIT_PUSH_GRANT) === undefined;
    if (hash === undefined) return true;
    const current = facts?.get(k);
    return facts !== null && current?.specHash !== hash;
  });
}

/** Builds a `missing_grants` attention entry when the task's latest run still lacks approvals. */
async function buildMissingGrantsAttention(
  lookups: AttentionLookups,
  task: Automation,
  run: LatestRunRow,
  have: Map<string, string> | undefined,
): Promise<AutomationAttention | null> {
  // a call the command review held shows on the task run only: nothing here to approve
  const refused = run.missing_grants.filter((k) => !isReviewHoldKey(k));
  // a refused tool granted since drops out, unless its grant no longer matches the tool's
  // definition (stale: it would be refused again); a refused domain granted since drops out
  // while the org's network allowlist admits it (network ask-to-allow spec §8.3)
  // a refused git push drops out once the task holds a grant for it or for every repository
  const facts = refused.some(isToolGrantKey) ? await lookups.toolsOf(task.agentId) : null;
  const limits = refused.some(isNetworkGrantKey) ? await lookups.orgLimits() : null;
  const admits = (k: string) => limits !== null && orgAllows(networkGrantHost(k), limits);
  const missing = computeMissingKeys(refused, have, facts, admits);
  if (missing.length === 0) return null;

  const needsAdmin = missing.filter((k) => isNetworkGrantKey(k) && !admits(k));
  let needsRole: string[] = [];
  if (facts !== null && missing.some(isToolGrantKey)) {
    const role = await lookups.roleOf();
    needsRole = missing.filter((k) => {
      if (!isToolGrantKey(k)) return false;
      const req = facts.get(k)?.requiredRole;
      return req !== undefined && (role === null || !roleAtLeast(role, req));
    });
  }
  return {
    taskId: task.id,
    name: task.name,
    reason: "missing_grants",
    pausedBy: null,
    missing,
    needsRole,
    needsAdmin,
    // the wire field stays for the web; no network grant is refused by a device now
    error: null,
    at: runMoment(run.fired_at, run.scheduled_for, run.created_at),
  };
}

/** Builds a pause attention entry when a task is paused for a non-creator reason. */
function buildPausedAttention(
  task: Automation,
  people: Map<string, PersonRef>,
): AutomationAttention | null {
  if (task.status !== "paused" || task.pauseReason === null || task.pauseReason === "creator") {
    return null;
  }
  return {
    taskId: task.id,
    name: task.name,
    reason: task.pauseReason,
    pausedBy: task.pausedBy === null ? null : (people.get(task.pausedBy) ?? null),
    missing: [],
    needsRole: [],
    needsAdmin: [],
    error: null,
    at: task.updatedAt,
  };
}

/**
 * The creator's automations that need attention (spec §8), derived live: a paused task whose
 * reason is not `creator` (resuming clears it), an active task whose latest settled non-trial
 * run failed (the next good run clears it), and a task whose latest settled non-trial run was
 * refused tools, connections or domains (a tool granted since drops out, a domain too while the
 * org's network allowlist admits it; the next clean run clears the rest). Newest first.
 */
export async function computeAttentionFor(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
): Promise<AutomationAttention[]> {
  const tasks = (await host.store.listForAccount(host.db, orgId, accountId)).filter(
    (t) => t.status !== "ended",
  );
  if (tasks.length === 0) return [];
  const pausers = tasks.flatMap((t) =>
    t.status === "paused" && t.pausedBy !== null ? [t.pausedBy] : [],
  );
  const ids = tasks.map((t) => t.id);
  const people = await loadPeople(host.db, pausers);
  const runs = await loadLatestRuns(host, orgId, ids);
  const granted = await loadTaskGrantMap(host, ids);
  const lookups = createAttentionLookups(host, orgId, accountId);

  const out: AutomationAttention[] = [];
  for (const task of tasks) {
    const paused = buildPausedAttention(task, people);
    if (paused !== null) out.push(paused);
    const run = runs.get(task.id);
    if (!run) continue;
    // an active task whose latest run failed (a paused one shows its pause instead)
    if (run.status === "failed" && task.status === "active") {
      out.push({
        taskId: task.id,
        name: task.name,
        reason: "failed",
        pausedBy: null,
        missing: [],
        needsRole: [],
        needsAdmin: [],
        error: run.error,
        at: runMoment(run.fired_at, run.scheduled_for, run.created_at),
      });
    }
    const missing = await buildMissingGrantsAttention(lookups, task, run, granted.get(task.id));
    if (missing !== null) out.push(missing);
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}
