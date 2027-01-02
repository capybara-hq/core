import { sql } from "kysely";
import { normalizeStoredDefinition } from "../agents/definition.js";
import { grantRefusalOf } from "../automations/grant-rules.js";
import { findTaskGrant } from "../automations/store.js";
import {
  changesAgentSkills,
  UNATTENDED_ASK_ERROR,
  UNATTENDED_FIXED_ASK_ERROR,
  UNATTENDED_QUESTION_ERROR,
  unattendedRules,
} from "../automations/unattended.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { BUILTIN } from "./builtin-names.js";
import { personalAuth } from "./connector-account-policies.js";
import { isFixedAsk } from "./fixed-ask.js";
import { readOrgToolPolicy } from "./org-tool-policies.js";
import type { AskRequest, DecidePolicy } from "./pipeline.js";
import type { ResolvedTool, ToolPolicy } from "./registry.js";

export { R3_FIXED_ASK_TOOL_KEYS } from "./builtin-names.js";
export { isFixedAsk } from "./fixed-ask.js";

const RANK: Record<ToolPolicy, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * What allowed an ask without an approval: this conversation's grant, an "always" grant, or a
 * automation's grant (its unattended runs, scheduled tasks spec §7).
 */
export type GrantKind = "session" | "always" | "task";

/** 取更严的策略（`allow < ask < deny`）。 */
export function stricter(a: ToolPolicy, b: ToolPolicy | undefined): ToolPolicy {
  return b !== undefined && RANK[b] > RANK[a] ? b : a;
}

export interface PolicyInput {
  /** 组织默认：`connector_tools.default_policy`，插件 / 内置工具为其声明（或注解推导）的默认。 */
  connectorDefault: ToolPolicy;
  /** agent 负责人的收紧（`definition.toolPolicies[key]`）。 */
  agentOverride?: "ask" | "deny";
  /** `requiresUserInteraction`. */
  fixedAsk: boolean;
  /**
   * A remembered grant whose specHash matches the current one; `task`: an automation's grant in its unattended run.
   */
  grant: GrantKind | null;
}

/**
 * 策略判定（纯函数）：取组织默认、agent 收紧、固定询问三者中最严者；
 * 记住的授权只能把 `ask` 放行为 `allow`，不能越过 `deny`，对 `requiresUserInteraction` 的工具无效。
 */
export function decide(input: PolicyInput): ToolPolicy {
  let p = stricter(input.connectorDefault, input.agentOverride);
  if (input.fixedAsk) p = stricter(p, "ask");
  if (p === "ask" && input.grant !== null && !input.fixedAsk) return "allow";
  return p;
}

const asSetting = (v: unknown): ToolPolicy | undefined =>
  v === "allow" || v === "ask" || v === "deny" ? v : undefined;

/** The stricter of the settings that are set (none set: undefined). */
function combine(...xs: (ToolPolicy | undefined)[]): ToolPolicy | undefined {
  let out: ToolPolicy | undefined;
  for (const x of xs) if (x !== undefined) out = out === undefined ? x : stricter(out, x);
  return out;
}

/**
 * An agent's setting for a call: its policy on the tool key and, for a per-call key
 * (`Platform:<operation>`), on that key, the stricter of the two; undefined when neither is set.
 * `allow` counts only for a connector tool ({@link connectorPolicy}); elsewhere an agent's policy
 * can only tighten ({@link tighteningOf}).
 */
function settingOf(
  policies: Record<string, unknown> | undefined,
  toolKey: string,
  policyKey: string,
): ToolPolicy | undefined {
  const own = asSetting(policies?.[toolKey]);
  if (policyKey === toolKey) return own;
  return combine(own, asSetting(policies?.[policyKey]));
}

/** An agent setting as a tightening (`allow` tightens nothing). */
const tighteningOf = (s: ToolPolicy | undefined): "ask" | "deny" | undefined =>
  s === "ask" || s === "deny" ? s : undefined;

/** Which level decided a connector tool's policy ({@link connectorPolicy}). */
export type ConnectorPolicySource = "org" | "member" | "agent";

/**
 * A personal-credential connector tool's policy for one call (maintainer decisions 2026-11-09;
 * an org-credential connector's tool keeps the org default with the agent's tightening only),
 * highest first:
 * 1. the org's default `deny` (a tool the org switched off never gets here: it is unavailable);
 * 2. the member's own `deny` for calls with their connection (`member`): a floor no agent lifts;
 * 3. the agent's setting (`agent`, from its tools page): `allow` / `ask` / `deny`;
 * 4. the member's own `allow` / `ask`;
 * 5. the org's default (`connector_tools.default_policy`, the annotation default unless an org
 *    admin changed it: `readOnlyHint: true` allows, anything else asks).
 * Fixed asks (`requiresUserInteraction`), role escalation and grants apply after this.
 */
export function connectorPolicy(input: {
  orgDefault: ToolPolicy;
  member?: ToolPolicy | undefined;
  agent?: ToolPolicy | undefined;
}): { policy: ToolPolicy; source: ConnectorPolicySource } {
  if (input.orgDefault === "deny") return { policy: "deny", source: "org" };
  if (input.member === "deny") return { policy: "deny", source: "member" };
  if (input.agent !== undefined) return { policy: input.agent, source: "agent" };
  if (input.member !== undefined) return { policy: input.member, source: "member" };
  return { policy: input.orgDefault, source: "org" };
}

/**
 * 执行时的策略判定（spec 3.6 R5：在动作执行那一刻判定）。每次调用都实时读取：
 * - The organization’s live tool and per-call ceilings; a fixed organization ask needs a human.
 * - 连接器工具的 `connector_tools.default_policy` / 状态 / 指纹（连接器或工具已不存在、停用、删除、待审核 →
 *   `{ unavailable: 原因 }`，管线写「工具不可用」的事实说明，而非策略拒绝）；
 * - agent 当前版本的 `toolPolicies`，与运行所用版本取更严者（负责人运行中收紧立即生效；放宽不影响已在跑的运行）；
 * - a sub-agent (template or general-purpose): `agentDef` is its frozen effective definition (the
 *   parent's policies with the template's on top) and `ctx.agentId` is the parent's agent, so the
 *   parent's current version still tightens it (sub-agents spec §5.3, §9); its "this conversation"
 *   grants are the root conversation's (agent map spec §7); an org agent sub-agent (§5.5): `ctx.agentId` is the
 *   dispatched agent (its current version, its "always" grants) and the parent agent's current
 *   policies apply on top ({@link parentAgentSetting});
 * - 授权表（`conversation_tool_grants` / `tool_grants`），`spec_hash` 与当前定义不一致视为无效（D8），
 *   `connector_id` 与工具的来源连接器不一致也无效（删除后用同一 slug 重新安装的连接器不继承旧授权）；
 * - 工具声明了 `requiredRole`（R1）时，发起人在组织中的当前角色：不是成员 → 拒绝；角色不足 → 按角色升级的审批
 *   （`approverRole` = 所需角色、`requestedFor` = null），此时记住的授权不放行。
 *
 * 结果为 `ask` 时返回审批请求，默认指向发起人本人；记住的授权把 `ask` 放行时返回 `{ grant }`（按 allow 执行）。
 *
 * An unattended run (`ctx.unattended`, not a trial run; scheduled tasks spec §7):
 * - the unattended column further narrows the organization’s general tool ceiling;
 * - a Platform call that changes the agent's skills (`agents.register-skill`, ...) is an ask no
 *   grant covers, even on a private agent where it would run without asking;
 * - an ask is also allowed by a task grant of the current definition (`{ grant: "task" }`), never
 *   for a fixed ask, a role escalation or a connector tool whose definition changed;
 * - in `fail` mode an ask still left is refused (`{ refused, missingGrant }`, no approval), and
 *   `AskUserQuestion` is refused; in `wait` mode both ask the creator as in an attended run.
 *
 * A call only the person may confirm (`CallPolicy.personOnly`) is a fixed ask: no grant or agent
 * `allow` lets it through (ruling R6). Person fields (`CallPolicy.personFields`) no longer force
 * the ask (profiles govern every approval, R5): the pipeline asks for their values in a secure
 * input request after the consent. The pipeline refuses both before this in an unattended run.
 */
type ConnectorPolicyResolution =
  | { unavailable: string }
  | {
      connectorId: string;
      connectorDefault: ToolPolicy;
      hashCurrent: boolean;
      personal: boolean;
      memberSetting: ToolPolicy | undefined;
    };

async function resolveConnectorPolicyState(
  db: KernelSchemaDb,
  tool: ResolvedTool,
  source: Extract<ResolvedTool["source"], { kind: "connector" }>,
  ctx: { orgId: string; accountId: string },
): Promise<ConnectorPolicyResolution> {
  const app = await db
    .selectFrom("connectors")
    .select(["slug", "status", "deleted_at", "auth"])
    .where("id", "=", source.connectorId)
    .where("org_id", "=", ctx.orgId)
    .executeTakeFirst();
  // Return factual unavailability reasons (matching the registry) rather than policy denial.
  if (!app) return { unavailable: "App does not exist" };
  if (app.deleted_at !== null) return { unavailable: `App ${app.slug} was deleted` };
  if (app.status !== "active") return { unavailable: `App ${app.slug} is disabled` };
  const row = await db
    .selectFrom("connector_tools")
    .select(["default_policy", "spec_hash", "status", "missing_since"])
    .where("connector_id", "=", source.connectorId)
    .where("name", "=", source.name)
    .executeTakeFirst();
  if (!row || row.missing_since !== null) {
    return { unavailable: `Tool no longer exists in app ${app.slug}` };
  }
  if (row.status === "disabled") return { unavailable: "Tool is disabled" };
  if (row.status !== "enabled") return { unavailable: "Tool is pending review" };
  // The call is made with the acting account's own connection (the credential the pipeline
  // injects for `ctx.accountId`): that account's settings apply, never another's
  const personal = personalAuth(app.auth);
  let memberSetting: ToolPolicy | undefined;
  if (personal) {
    const mine = await db
      .selectFrom("connector_tool_account_policies")
      .select("policy")
      .where("org_id", "=", ctx.orgId)
      .where("connector_id", "=", source.connectorId)
      .where("account_id", "=", ctx.accountId)
      .where("tool_name", "=", source.name)
      .executeTakeFirst();
    memberSetting = mine?.policy;
  }
  return {
    connectorId: source.connectorId,
    connectorDefault: row.default_policy,
    hashCurrent: row.spec_hash === tool.specHash,
    personal,
    memberSetting,
  };
}

async function resolveAgentSetting(
  db: KernelSchemaDb,
  toolKey: string,
  policyKey: string,
  agentDef: Parameters<DecidePolicy>[1],
  ctx: Parameters<DecidePolicy>[2],
): Promise<ToolPolicy | undefined> {
  // Runs may use a version saved before toolPolicies existed, so default to empty.
  const runSetting = settingOf(
    agentDef.toolPolicies as Record<string, unknown> | undefined,
    toolKey,
    policyKey,
  );
  const current = await db
    .selectFrom("agents")
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select(["agent_versions.definition"])
    .where("agents.id", "=", ctx.agentId)
    .where("agents.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  const currentDef =
    current === undefined ? undefined : normalizeStoredDefinition(current.definition);
  const currentPolicies = currentDef?.toolPolicies as Record<string, unknown> | undefined;
  const currentSetting = settingOf(currentPolicies, toolKey, policyKey);
  // the run's version, the agent's current version and (a sub-agent) its parent agent's
  // current version: the stricter of the ones that are set
  // (an `allow` the owner removed since the run started no longer applies: removing it tightens)
  const runKept =
    runSetting === "allow" && current !== undefined && currentSetting === undefined
      ? undefined
      : runSetting;
  let agentSetting = combine(runKept, currentSetting);
  if (ctx.parentConversationId !== undefined && ctx.parentAgentDiffers !== false) {
    agentSetting = combine(agentSetting, await parentAgentSetting(db, toolKey, policyKey, ctx));
  }
  return agentSetting;
}

function resolveAskPolicySource(opts: {
  escalateTo: OrgRole | null;
  orgAsk: boolean;
  agentOverride: ToolPolicy | undefined;
  decidedBy: ConnectorPolicySource | null;
  connectorDefault: ToolPolicy;
  isConnector: boolean;
  fixedAsk: boolean;
}): AskRequest["policy"] {
  if (opts.escalateTo !== null) return "role";
  if (opts.orgAsk) return "org";
  if (
    opts.agentOverride === "ask" ||
    (opts.decidedBy === "agent" && opts.connectorDefault === "ask")
  ) {
    return "agent";
  }
  if (opts.decidedBy === "member" && opts.connectorDefault === "ask") return "member";
  if (opts.isConnector && opts.connectorDefault === "ask") return "connector";
  if (opts.fixedAsk) return "fixed";
  return "default";
}

function unattendedFailDecision(
  policyKey: string,
  tool: ResolvedTool,
  fixedAsk: boolean,
  memberRole: OrgRole | null,
  orgPolicy: ToolPolicy | undefined,
): { refused: string; missingGrant?: string } {
  // recorded as a missing grant only when the creator could grant it to the task (the task
  // grants' own rule) or could once promoted (`needs_role`, which the inbox says); a fixed
  // ask, a per-call key (a skill change among them) or a forbidden tool never can: refused as a fixed ask,
  // not recorded, so the inbox never offers a grant that cannot be added
  const why = fixedAsk
    ? { code: "fixed_ask" as const }
    : grantRefusalOf(policyKey, tool, {
        // only `requiredRole` reads the role, and then it was read above
        role: memberRole ?? "guest",
        ...(orgPolicy !== undefined && { orgPolicy }),
      });
  if (why !== null && why.code !== "needs_role") {
    return { refused: UNATTENDED_FIXED_ASK_ERROR(policyKey) };
  }
  return { refused: UNATTENDED_ASK_ERROR(policyKey), missingGrant: policyKey };
}

async function resolveRoleEscalation(
  db: KernelSchemaDb,
  tool: ResolvedTool,
  ctx: { orgId: string; accountId: string },
): Promise<"deny" | { escalateTo: OrgRole | null; memberRole: OrgRole | null }> {
  if (tool.requiredRole === undefined) return { escalateTo: null, memberRole: null };
  const m = await db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", ctx.orgId)
    .where("account_id", "=", ctx.accountId)
    .executeTakeFirst();
  if (!m) return "deny";
  return {
    escalateTo: roleAtLeast(m.role, tool.requiredRole) ? null : tool.requiredRole,
    memberRole: m.role,
  };
}

function isCallFixedAsk(
  tool: ResolvedTool,
  policyKey: string,
  call: Parameters<DecidePolicy>[2]["callPolicy"] | null,
  orgAsk: boolean,
  agentOverride: ToolPolicy | undefined,
  unattended: Parameters<DecidePolicy>[2]["unattended"] | undefined,
): boolean {
  // `remember: false` on a call that is not a plain allow (an org / platform operation, or a read
  // an agent tightened to ask): every call asks, grants never apply. A read (`allow`) never asks.
  // an unattended run never changes the agent's skills on its own (spec §7): a Platform call
  // that registers, deletes or shares one asks, outside every grant
  const unattendedSkillChange =
    unattended !== undefined &&
    tool.source.kind === "builtin" &&
    tool.key === BUILTIN.Platform &&
    changesAgentSkills(policyKey);
  // a call only the person may confirm (its result is shown to them once, R6) asks every time,
  // outside every grant, and no agent `allow` lifts it
  return (
    orgAsk ||
    unattendedSkillChange ||
    call?.personOnly === true ||
    isFixedAsk(tool) ||
    (call != null && !call.remember && (call.policy !== "allow" || agentOverride !== undefined))
  );
}

async function resolveMatchingGrant(
  db: KernelSchemaDb,
  tool: ResolvedTool,
  policyKey: string,
  connectorId: string | null,
  ctx: Parameters<DecidePolicy>[2],
  unattended: NonNullable<Parameters<DecidePolicy>[2]["unattended"]> | undefined,
): Promise<PolicyInput["grant"]> {
  const grant = await findGrant(db, tool, policyKey, connectorId, ctx);
  if (grant !== null || unattended === undefined) return grant;
  // an unattended run: the task's grants, like a tool_grants entry (spec §7)
  return (await findTaskGrant(db, unattended.taskId, policyKey, tool.specHash, connectorId))
    ? "task"
    : null;
}

export function createDecidePolicy(db: KernelSchemaDb): DecidePolicy {
  return async (tool, agentDef, ctx) => {
    // a per-call policy (Platform tool spec §6.2): its key replaces the tool key for policies,
    // grants and approvals, and its policy replaces the tool's default
    const call = ctx.callPolicy ?? null;
    const policyKey = call?.key ?? tool.key;
    const unattended = unattendedRules(ctx.unattended) ? ctx.unattended : undefined;
    let connectorDefault: ToolPolicy = call?.policy ?? tool.defaultPolicy;
    let connectorId: string | null = null;
    let hashCurrent = true;
    /** The member's own setting for a call with their connection (a personal-credential connector). */
    let memberSetting: ToolPolicy | undefined;
    /** A personal-credential connector: calls use the acting account's own connection. */
    let personal = false;
    if (tool.source.kind === "connector") {
      const resolved = await resolveConnectorPolicyState(db, tool, tool.source, ctx);
      if ("unavailable" in resolved) return resolved;
      ({ connectorId, connectorDefault, hashCurrent, personal, memberSetting } = resolved);
    }
    const orgPolicy = await readOrgToolPolicy(
      db,
      ctx.orgId,
      tool.key,
      policyKey,
      unattended !== undefined,
    );
    if (orgPolicy.policy === "deny") return "deny";
    const orgAsk = orgPolicy.policy === "ask";
    if (unattended?.unattendedAsk === "fail" && tool.key === BUILTIN.AskUserQuestion) {
      return { refused: UNATTENDED_QUESTION_ERROR };
    }

    const agentSetting = await resolveAgentSetting(db, tool.key, policyKey, agentDef, ctx);
    let agentOverride = tighteningOf(agentSetting);
    // A personal-credential connector's tool: the levels of `connectorPolicy` decide its base
    // policy (an agent's `allow` counts here, below the org's and the member's deny). A connector
    // with one org credential has no member level and its calls act as the whole org: there the
    // agent's setting only tightens the org default, as for every other tool (review 2026-11-09)
    let decidedBy: ConnectorPolicySource | null = null;
    if (tool.source.kind === "connector" && personal) {
      const r = connectorPolicy({
        orgDefault: connectorDefault,
        member: memberSetting,
        agent: agentSetting,
      });
      connectorDefault = r.policy;
      decidedBy = r.source;
      agentOverride = undefined;
    }

    const roleCheck = await resolveRoleEscalation(db, tool, ctx);
    if (roleCheck === "deny") return "deny";
    const { escalateTo, memberRole } = roleCheck;

    const fixedAsk = isCallFixedAsk(tool, policyKey, call, orgAsk, agentOverride, unattended);
    const input: PolicyInput = {
      connectorDefault,
      ...(agentOverride !== undefined && { agentOverride }),
      fixedAsk,
      grant: null,
    };
    const pre = decide(input);
    if (pre === "deny") return "deny";
    if (pre === "ask" && !fixedAsk && escalateTo === null && hashCurrent) {
      input.grant = await resolveMatchingGrant(db, tool, policyKey, connectorId, ctx, unattended);
    }
    const result = decide(input);
    if (result === "allow" && escalateTo === null) {
      // A remembered grant allows an ask: return the grant kind for the audit chain.
      return pre === "ask" && input.grant !== null ? { grant: input.grant } : "allow";
    }
    // an ask outside the grants in an unattended run, `fail` mode: no approval (spec §7)
    if (unattended?.unattendedAsk === "fail") {
      return unattendedFailDecision(policyKey, tool, fixedAsk, memberRole, orgPolicy.policy);
    }
    const ask: AskRequest = {
      toolKey: policyKey,
      specHash: tool.specHash,
      connectorId,
      requestedFor: escalateTo === null ? ctx.accountId : null,
      approverRole: escalateTo,
      // the most specific rule that asked: role escalation, the agent's tightening, the connector,
      // an organization ceiling, a fixed ask, or the declaration default
      policy: resolveAskPolicySource({
        escalateTo,
        orgAsk,
        agentOverride,
        decidedBy,
        connectorDefault,
        isConnector: tool.source.kind === "connector",
        fixedAsk,
      }),
      ...(orgAsk && { orgAskRevisions: orgPolicy.revisions }),
    };
    return { ask };
  };
}

/**
 * An org agent sub-agent (sub-agents spec §5.5, §9): its conversation's agent is the dispatched
 * agent, so `ctx.agentId`'s current version above is that agent's; the parent agent's current
 * policy for the same key applies on top, so the parent's owner can tighten a running child too.
 * For a template or general-purpose child the parent conversation has the same agent, already read.
 */
async function parentAgentSetting(
  db: KernelSchemaDb,
  toolKey: string,
  policyKey: string,
  ctx: { orgId: string; agentId: string; parentConversationId?: string },
): Promise<ToolPolicy | undefined> {
  const row = await db
    .selectFrom("conversations as c")
    .innerJoin("agents as a", "a.id", "c.agent_id")
    .innerJoin("agent_versions as v", (j) =>
      j.onRef("v.agent_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
    )
    .select(["a.id", "v.definition"])
    .where("c.id", "=", ctx.parentConversationId ?? "")
    .where("c.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  if (!row || row.id === ctx.agentId) return undefined;
  const policies = normalizeStoredDefinition(row.definition).toolPolicies as
    | Record<string, unknown>
    | undefined;
  return settingOf(policies, toolKey, policyKey);
}

/**
 * A grant matching the current definition hash and source connector, keyed by the call's policy key
 * (the tool key, or a per-call key such as `Platform:<operation>`): this conversation's first,
 * then "always". `connectorId` is the tool's source connector (null for plugin and builtin tools,
 * which match only grants without a connector). A sub-agent's "this conversation" grants live on
 * the root conversation of its tree (agent map spec §7), so the root and every sub-agent at any
 * depth are approved once.
 */
async function findGrant(
  db: KernelSchemaDb,
  tool: ResolvedTool,
  policyKey: string,
  connectorId: string | null,
  ctx: {
    orgId: string;
    accountId: string;
    agentId: string;
    conversationId: string;
    rootConversationId?: string;
  },
): Promise<"session" | "always" | null> {
  const sameConnector = sql<boolean>`connector_id IS NOT DISTINCT FROM ${connectorId}`;
  const session = await db
    .selectFrom("conversation_tool_grants")
    .select("spec_hash")
    .where("conversation_id", "=", ctx.rootConversationId ?? ctx.conversationId)
    .where("tool_key", "=", policyKey)
    .where(sameConnector)
    .executeTakeFirst();
  if (session?.spec_hash === tool.specHash) return "session";
  const always = await db
    .selectFrom("tool_grants")
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("agents")
          .select("id")
          .where("id", "=", ctx.agentId)
          .where("org_id", "=", ctx.orgId)
          .where("is_direct", "=", false),
      ),
    )
    .select("spec_hash")
    .where("org_id", "=", ctx.orgId)
    .where("account_id", "=", ctx.accountId)
    .where("agent_id", "=", ctx.agentId)
    .where("tool_key", "=", policyKey)
    .where(sameConnector)
    .executeTakeFirst();
  return always?.spec_hash === tool.specHash ? "always" : null;
}
