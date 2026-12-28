import { sql } from "kysely";
import { type AgentDefinition, normalizeStoredDefinition } from "../../../agents/definition.js";
import { agentIdOf } from "../../../conversations/conversation-agent.js";
import type { ConversationEvent } from "../../../conversations/events.js";
import type { KernelSchemaDb, SkillManifest } from "../../../db/kernel-schema.js";
import { type CatalogSkill, latestInvocation } from "../../../runtime/context/skills.js";
import { dispatchOfChildRun } from "../../../runtime/subagents/child.js";
import { resolveSkillForkType } from "../../../runtime/subagents/roster.js";
import { resolveSkills } from "../../../skills/catalog.js";
import { PLATFORM_SOURCE } from "../../../skills/usable.js";
import { AGENT_TOOL } from "../../builtin-names.js";
import type { BuiltinCallContext } from "../../registry.js";

/** Phase D spec §4.4: the line before a forked skill's instructions (model-visible, English). */
const forkAvailableText = (type: string): string =>
  `This skill is written to run in a sub-agent: call Agent with subagent_type "${type}" and a prompt containing these instructions and the details of the task, then use its report; do not follow the instructions yourself.`;
const FORK_UNAVAILABLE_TEXT =
  "This skill is written to run in a sub-agent, which is not available here; follow the instructions yourself.";

/**
 * Resolves a catalog entry's content strictly by its `source` (object prefix, T15): first looks
 * for a published version of that skill with the same prefix (while the skill is not deleted; an
 * approved draft keeps its prefix as the version prefix even if the version number changed), then
 * looks for a pending skill change request started in this conversation with the same prefix
 * (trial draft: no `skill_versions` row, and a new skill has no `skills` row yet). Never resolves
 * by version number, because a rejected draft and a later approved version with the same number
 * have different content. Returns undefined if neither exists (removed).
 *
 * Phase 2 (ruling D2): a `platform:<prefix>` source is a platform skill version: found by its
 * prefix for the platform skill with the entry's id, or the platform skill an org copy with that id
 * links to (ruling B2), while neither is deleted. The returned `object_prefix` keeps the
 * `platform:` form; `skillFileStore` picks the store for it.
 */
export async function findSkillVersion(
  db: KernelSchemaDb,
  ctx: Pick<BuiltinCallContext, "orgId" | "conversationId">,
  entry: Pick<CatalogSkill, "id" | "source">,
): Promise<{ manifest: SkillManifest; object_prefix: string } | undefined> {
  if (entry.source.startsWith(PLATFORM_SOURCE)) return findPlatformVersion(db, ctx.orgId, entry);
  const row = await db
    .selectFrom("skills")
    .innerJoin("skill_versions", "skill_versions.skill_id", "skills.id")
    .select(["skills.deleted_at", "skill_versions.manifest", "skill_versions.object_prefix"])
    .where("skills.id", "=", entry.id)
    .where("skills.org_id", "=", ctx.orgId)
    .where("skill_versions.object_prefix", "=", entry.source)
    .executeTakeFirst();
  if (row) return row.deleted_at === null ? row : undefined;
  const draft = await db
    .selectFrom("skill_change_requests")
    .select(["proposed_version", "object_prefix"])
    .where("org_id", "=", ctx.orgId)
    .where("requested_in_conversation", "=", ctx.conversationId)
    .where("status", "=", "pending")
    .where("kind", "=", "version")
    .where("object_prefix", "=", entry.source)
    .where(sql<string>`proposed_version ->> 'skillId'`, "=", entry.id)
    .executeTakeFirst();
  if (!draft) return undefined;
  return { manifest: draft.proposed_version.manifest, object_prefix: draft.object_prefix };
}

/** {@link findSkillVersion} for a `platform:<prefix>` source. */
async function findPlatformVersion(
  db: KernelSchemaDb,
  orgId: string,
  entry: Pick<CatalogSkill, "id" | "source">,
): Promise<{ manifest: SkillManifest; object_prefix: string } | undefined> {
  const row = await db
    .selectFrom("platform_skill_versions as v")
    .innerJoin("platform_skills as p", "p.id", "v.skill_id")
    .select(["v.manifest"])
    .where("v.object_prefix", "=", entry.source.slice(PLATFORM_SOURCE.length))
    .where("p.deleted_at", "is", null)
    // a platform skill disabled on the deployment is not loaded, even from an older snapshot
    .where("p.disabled", "=", false)
    .where((eb) =>
      eb.or([
        eb("p.id", "=", entry.id),
        eb(
          "p.id",
          "in",
          eb
            .selectFrom("skills")
            .select("platform_skill_id")
            .where("id", "=", entry.id)
            .where("org_id", "=", orgId)
            .where("deleted_at", "is", null)
            .where("platform_skill_id", "is not", null),
        ),
      ]),
    )
    .executeTakeFirst();
  return row && { manifest: row.manifest, object_prefix: entry.source };
}

/** A Claude Code style qualified name `<plugin>:<skill>` (phase B, spec §9.3). */
const QUALIFIED_NAME_RE = /^([a-z0-9][a-z0-9-]{0,63}):(.+)$/;

/**
 * The catalog entry for `name`: the skill with exactly that name; else, for `<plugin>:<skill>`,
 * the skill named `<skill>` whose `plugin` (recorded in the snapshot) is `<plugin>`.
 */
export function findEntry(skills: readonly CatalogSkill[], name: string): CatalogSkill | undefined {
  const exact = skills.find((s) => s.name === name);
  if (exact) return exact;
  const m = QUALIFIED_NAME_RE.exec(name);
  if (!m) return undefined;
  return skills.find((s) => s.name === m[2] && s.plugin !== undefined && s.plugin === m[1]);
}

/** The definition of the agent version this run uses; undefined without a run. */
async function runAgent(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
): Promise<{ agentId: string; definition: AgentDefinition } | undefined> {
  if (ctx.runId === undefined) return undefined;
  const row = await db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "conversations.agent_id")
        .onRef("agent_versions.version", "=", "runs.agent_version"),
    )
    .select(["conversations.agent_id", "agent_versions.definition"])
    .where("runs.id", "=", ctx.runId)
    .where("conversations.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  return row
    ? { agentId: agentIdOf(row), definition: normalizeStoredDefinition(row.definition) }
    : undefined;
}

/**
 * Where an invoked skill's effectiveness is checked: the conversation, agent and agent version of
 * the person's invocation. In a sub-agent's run (a fork's child: its task message carries the
 * record the kernel wrote at dispatch) that is the PARENT: its conversation, its agent and the
 * parent run's agent version, so an org-agent child or a trial draft of the parent conversation
 * resolves as the parent did (final review I1). Undefined without a run.
 */
async function invocationScope(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
): Promise<{ agentId: string; definition: AgentDefinition; conversationId: string } | undefined> {
  if (ctx.runId === undefined) return undefined;
  const dispatch = await dispatchOfChildRun(db, ctx.runId);
  if (!dispatch) {
    const agent = await runAgent(db, ctx);
    return agent && { ...agent, conversationId: ctx.conversationId };
  }
  const row = await db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "conversations.agent_id")
        .onRef("agent_versions.version", "=", "runs.agent_version"),
    )
    .select(["conversations.agent_id", "agent_versions.definition"])
    .where("runs.id", "=", dispatch.parentRunId)
    .where("conversations.id", "=", dispatch.parentConversationId)
    .where("conversations.org_id", "=", ctx.orgId)
    .executeTakeFirst();
  return row
    ? {
        agentId: agentIdOf(row),
        definition: normalizeStoredDefinition(row.definition),
        conversationId: dispatch.parentConversationId,
      }
    : undefined;
}

/**
 * Phase D spec §4.4: a name that is not in the snapshot may be a skill a person invoked in this
 * conversation (a manual-only one never is in the catalog). Resolved from the latest
 * `user_message.skill` with that name, then checked against the effective skills of the
 * invocation's scope now ({@link invocationScope}: the parent's for a fork's sub-agent): the same
 * id and name must still be one (deleted, deselected or replaced by another skill of the same
 * name → `removed`). `conversationId` is the scope's (a trial draft is found there). Undefined
 * when nobody invoked it here (A4: the caller says "not in the catalog").
 */
export async function invokedEntry(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
  name: string,
): Promise<{ entry: CatalogSkill; conversationId: string } | "removed" | undefined> {
  // only the `skill` field: a message's content holds the rendered skill (up to 200k characters)
  // org-filter: ctx.conversationId is the running tool call's conversation in ctx.orgId
  const rows = await db
    .selectFrom("conversation_events")
    .select(["seq", sql<unknown>`payload -> 'skill'`.as("skill")])
    .where("conversation_id", "=", ctx.conversationId)
    .where("type", "=", "user_message")
    .where(sql<boolean>`payload -> 'skill' IS NOT NULL`)
    .orderBy("seq")
    .execute();
  const invoked = latestInvocation(
    rows.map(
      (r) => ({ type: "user_message", seq: Number(r.seq), payload: { skill: r.skill } }) as never,
    ) as ConversationEvent[],
    name,
  );
  if (!invoked) return undefined;
  const scope = await invocationScope(db, ctx);
  if (!scope) return "removed";
  const effective = await resolveSkills(db, {
    orgId: ctx.orgId,
    agentId: scope.agentId,
    agent: scope.definition,
    conversationId: scope.conversationId,
  });
  if (!effective.some((r) => r.skill.id === invoked.id && r.skill.name === invoked.name)) {
    return "removed";
  }
  return {
    entry: {
      id: invoked.id,
      name: invoked.name,
      description: "",
      version: invoked.version,
      source: invoked.source,
      ...(invoked.plugin !== undefined && { plugin: invoked.plugin }),
    },
    conversationId: scope.conversationId,
  };
}

/**
 * Whether the caller's context already holds this version's instructions from an inline
 * invocation (#904): a `user_message` of the caller's log whose `skill` record is this id, source
 * and version in `inline` mode (a person's `/name`, or a template skill at a sub-agent's start),
 * with the same arguments (absent `args` count as the same), that the latest compaction summary
 * does not cover or re-renders as an opening message. `Skill` then copies the files and names
 * their directory without repeating the instructions. Read from the log, so a replay agrees.
 */
// org-filter: conversationId is the running Skill tool call's conversation in its org scope
export async function invokedInContext(
  db: KernelSchemaDb,
  conversationId: string,
  entry: CatalogSkill,
  args: string | undefined,
): Promise<boolean> {
  // only the `skill` field: a message's content holds the rendered skill (up to 200k characters)
  const rows = await db
    .selectFrom("conversation_events")
    .select(["seq", sql<unknown>`payload -> 'skill'`.as("skill")])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where(sql<boolean>`payload -> 'skill' IS NOT NULL`)
    .execute();
  const seqs = rows.flatMap((r) => {
    const k = r.skill as {
      id: string;
      source: string;
      version: number;
      mode: string;
      arguments: string;
    };
    const same =
      k.mode === "inline" &&
      k.id === entry.id &&
      k.source === entry.source &&
      k.version === entry.version &&
      (args === undefined || args.trim() === k.arguments);
    return same ? [Number(r.seq)] : [];
  });
  if (seqs.length === 0) return false;
  const summary = await db
    .selectFrom("conversation_events")
    .select(sql<unknown>`payload`.as("payload"))
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "compaction_summary")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!summary) return true;
  const { coversUpToSeq, openingSeqs = [] } = summary.payload as {
    coversUpToSeq: number;
    openingSeqs?: number[];
  };
  return seqs.some((seq) => seq > coversUpToSeq || openingSeqs.includes(seq));
}

/** The `Skill` line in place of instructions an inline invocation already gave (#904). */
export const invokedInstructionsText = (name: string, dir: string): string =>
  `Its instructions are in the invocation of "${name}" above and are not repeated here; in them, \${CLAUDE_SKILL_DIR} is ${dir}.`;

/**
 * The line before a forked skill's instructions (spec §4.4): run it through `Agent` when this step
 * offers the tool and the skill's type is in the agent's roster, else follow it yourself.
 */
export async function forkLine(
  db: KernelSchemaDb,
  ctx: BuiltinCallContext,
  fork: { agent?: string },
  plugin: string | undefined,
): Promise<string> {
  const hasAgent = (ctx.tools ?? []).some(
    (t) => t.source.kind === "builtin" && t.source.name === AGENT_TOOL,
  );
  if (!hasAgent) return FORK_UNAVAILABLE_TEXT;
  const agent = await runAgent(db, ctx);
  if (!agent) return FORK_UNAVAILABLE_TEXT;
  const type = await resolveSkillForkType(db, ctx.orgId, agent.definition, fork.agent, plugin);
  return type.inRoster ? forkAvailableText(type.agentType) : FORK_UNAVAILABLE_TEXT;
}
