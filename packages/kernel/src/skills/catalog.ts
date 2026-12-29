import type { Logger, SkillInvocation } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { AgentDefinition } from "../agents/definition.js";
import { EventLog } from "../conversations/event-log.js";
import { type ConversationEvent, SKILLS_CATALOG_MAX } from "../conversations/events.js";
import type { KernelSchemaDb, SkillManifest, SourceFormat } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { CLAUDE_CODE_TOOL_MAP } from "../runtime/context/claude-tools.js";
import { PROJECT_SKILL_PREFIX, SKILL_NAME_MAX_CHARS } from "../runtime/context/project-root.js";
import {
  type CatalogSkill,
  catalogLine,
  type SkillsSnapshot,
  sameSnapshot,
} from "../runtime/context/skills.js";
import { runEndedIn } from "../runtime/run-status.js";
import {
  agentOwnSkillIds,
  agentSkills,
  builtinSkillIds,
  builtinSkillPlugins,
  type SkillVersionRow,
  type UsableSkill,
} from "./usable.js";

/**
 * 技能目录快照（M5 T14，Ruling M17）：运行开始时解析「此刻对这个对话生效的技能」，与日志里最新一份快照不同才写
 * `skills_catalog`。模型看到的目录与 `Skill` 的名字解析只来自日志，不读实时的库。
 */

/** {@link resolveEffectiveSkills} 的输入。 */
export interface EffectiveSkillsInput {
  orgId: string;
  agentId: string;
  /** The definition of the run's agent version (`disabledSkills`: what it turns off). */
  agent: Pick<AgentDefinition, "disabledSkills">;
  /**
   * The conversation id: a pending skill change of the agent (`skill_change_requests`, a version
   * draft) applies only in the conversation that proposed it (a trial) and is overlaid here.
   */
  conversationId: string;
}

/**
 * The skills in effect for this conversation now, sorted by name (code point order), as
 * {@link agentSkills} resolves them (skills default-on spec §3):
 * - the agent's own skills (`scope='agent'`) and the org skills it shared;
 * - plus every skill on in the org, minus what the run's agent version's `disabledSkills` turns
 *   off (never a builtin plugin's skill);
 * - deleted skills are skipped;
 * - the version is `current_version`, the description the one in that version's manifest.
 * When an org skill and the agent's own skill share a name only the agent's own is kept (more
 * specific; neither `/skills/<name>/` nor loading by name can have two).
 *
 * Trials: a pending version proposal of this agent made in this conversation replaces, by name,
 * the version of its skill (the id of the existing skill, the version it would become on
 * approval); other conversations keep `current_version`. Once approved it is the current version
 * and every conversation gets a notice from the snapshot difference at its next run start; after
 * a reject or cancel the proposing conversation goes back to the current version.
 */
export async function resolveEffectiveSkills(
  db: KernelSchemaDb,
  input: EffectiveSkillsInput,
  log?: Pick<Logger, "warn">,
): Promise<CatalogSkill[]> {
  return forModel(await resolveSkills(db, input), input, log).map((r) => r.skill);
}

/** The invocation metadata of a skill version: the manifest's, or the defaults when absent. */
export function invocationOf(manifest: Pick<SkillManifest, "invocation">): SkillInvocation {
  return manifest.invocation ?? { model: true, user: true };
}

/**
 * The skills the model sees (phase D): the effective skills without manual-only versions
 * (`invocation.model === false`), cut deterministically to the snapshot's size limit.
 */
function forModel(
  all: readonly ResolvedSkill[],
  input: Pick<EffectiveSkillsInput, "orgId" | "agentId">,
  log?: Pick<Logger, "warn">,
): ResolvedSkill[] {
  const model = all.filter((r) => invocationOf(r.manifest).model);
  // 快照大小不能让运行失败：按名字排序后确定地截到上限（事件 schema 的上限）
  if (model.length > SKILLS_CATALOG_MAX) {
    log?.warn("skills catalog truncated", {
      orgId: input.orgId,
      agentId: input.agentId,
      skills: model.length,
      kept: SKILLS_CATALOG_MAX,
    });
    return model.slice(0, SKILLS_CATALOG_MAX);
  }
  return model;
}

/** An effective skill with what the snapshot needs beyond its catalog entry. */
export interface ResolvedSkill {
  skill: CatalogSkill;
  /** The source format of its version (a trial draft is `capybara`). */
  format: SourceFormat;
  /** Its version's file manifest (a trial draft's proposed one). */
  manifest: SkillManifest;
  /**
   * Where it comes from, for the catalog budget's ranking: `scope` `agent` is the agent's own
   * skill, `origin` `platform` a platform skill (or an org copy linked to one). A trial draft takes
   * the entry it replaces (an agent's own skill when it replaces none).
   */
  scope: SkillVersionRow["scope"];
  origin: UsableSkill["origin"];
}

/**
 * Every effective skill with its format and manifest, sorted by name, manual-only versions
 * included and not truncated ({@link forModel} gives the model's part). Without
 * `conversationId` (a conversation not created yet) no trial draft applies.
 */
export async function resolveSkills(
  db: KernelSchemaDb,
  input: Omit<EffectiveSkillsInput, "conversationId"> & { conversationId?: string },
  log?: Pick<Logger, "warn">,
): Promise<ResolvedSkill[]> {
  const rows = await agentSkills(
    db,
    {
      orgId: input.orgId,
      agentId: input.agentId,
      disabledSkills: input.agent.disabledSkills ?? [],
    },
    log,
  );
  // One skill per name: the agent's own, then an org skill or copy, then a platform skill; ties by
  // id
  const rank = (r: SkillVersionRow): number => {
    if (r.scope === "agent") return 0;
    return r.platformSkillId === r.id ? 2 : 1;
  };
  const byName = new Map<string, SkillVersionRow>();
  for (const r of rows) {
    const prev = byName.get(r.name);
    if (!prev || rank(r) < rank(prev)) byName.set(r.name, r);
  }
  const effective = new Map<string, ResolvedSkill>(
    [...byName.values()].map((r) => [
      r.name,
      {
        skill: {
          id: r.id,
          name: r.name,
          description: r.description,
          version: r.version,
          source: r.source,
          ...(r.plugin !== null && { plugin: r.plugin }),
        },
        format: r.format,
        manifest: r.manifest,
        scope: r.scope,
        origin: r.origin,
      },
    ]),
  );
  const trials =
    input.conversationId === undefined
      ? []
      : await db
          .selectFrom("skill_change_requests")
          .select(["proposed_version", "object_prefix"])
          .where("requested_in_conversation", "=", input.conversationId)
          .where("agent_id", "=", input.agentId)
          .where("org_id", "=", input.orgId)
          .where("status", "=", "pending")
          // a share request carries no new files: never a trial
          .where("kind", "=", "version")
          .execute();
  for (const { proposed_version: p, object_prefix } of trials) {
    const replaced = effective.get(p.manifest.name);
    effective.set(p.manifest.name, {
      skill: {
        id: p.skillId,
        name: p.manifest.name,
        description: p.manifest.description,
        version: p.version,
        source: object_prefix,
      },
      format: "capybara",
      manifest: p.manifest,
      scope: replaced?.scope ?? "agent",
      origin: replaced?.origin ?? "org",
    });
  }
  return [...effective.values()].sort((a, b) => compareStrings(a.skill.name, b.skill.name));
}

/**
 * The rank of a skill in the catalog budget (skills default-on spec §7): 0 the agent's own skills
 * (and the org skills it shared), 1 builtin skills, 2 the org's own skills (no plugin), 3 plugin
 * skills.
 */
export type BudgetTier = 0 | 1 | 2 | 3;

/**
 * The {@link BudgetTier} of a resolved skill: the agent's own (`scope` `agent`, or an org skill it
 * shared, `known.shared`: always on, never turned off, spec §3), else builtin (a platform skill of
 * a builtin plugin, `known.plugins`, or one of `known.ids`, as `builtinSkillIds` gives them), else
 * the org's own (no plugin), else a plugin skill.
 */
export function budgetTier(
  r: Pick<ResolvedSkill, "skill" | "scope" | "origin">,
  known: {
    plugins: ReadonlySet<string>;
    ids: ReadonlySet<string>;
    shared: ReadonlySet<string>;
  },
): BudgetTier {
  if (r.scope === "agent" || known.shared.has(r.skill.id)) return 0;
  const plugin = r.skill.plugin;
  if (
    (r.origin === "platform" && plugin !== undefined && known.plugins.has(plugin)) ||
    known.ids.has(r.skill.id)
  ) {
    return 1;
  }
  return plugin === undefined ? 2 : 3;
}

/** The characters a described entry takes in the listing: its line and the line break. */
export const catalogLineChars = (s: Pick<CatalogSkill, "name" | "description">): number =>
  [...catalogLine(s)].length + 1;

/** What {@link applyCatalogBudget} decided. */
export interface CatalogBudgetResult {
  /** The entries in their input order, those past the budget with `nameOnly: true`. */
  skills: CatalogSkill[];
  /** The characters every entry's described line would take ({@link catalogLineChars}). */
  characters: number;
  /** How many entries are name-only (0: everything fits). */
  nameOnly: number;
}

/**
 * The catalog budget (skills default-on spec §7): the entries ranked by `tierOf` (then by name, in
 * code point order) keep their descriptions while the running total of their rendered lines
 * ({@link catalogLineChars}) stays within `budget`; the first one past it and every one after it
 * are name-only. Pure and deterministic; `tierOf` is only called when the whole listing does not
 * fit. Entries keep their input order; any `nameOnly` they carry is replaced.
 */
export async function applyCatalogBudget(
  skills: readonly CatalogSkill[],
  budget: number,
  tierOf: () => Promise<(s: CatalogSkill) => BudgetTier>,
): Promise<CatalogBudgetResult> {
  const described = skills.map(({ nameOnly: _n, ...s }) => s);
  const cost = described.map(catalogLineChars);
  const characters = cost.reduce((a, b) => a + b, 0);
  if (characters <= budget) return { skills: described, characters, nameOnly: 0 };
  const tier = await tierOf();
  const order = described
    .map((s, i) => ({ s, i, t: tier(s) }))
    .sort((a, b) => a.t - b.t || compareStrings(a.s.name, b.s.name) || a.i - b.i);
  const cut = new Set<number>();
  let total = 0;
  for (const { i } of order) {
    const c = cost[i] as number;
    if (cut.size === 0 && total + c <= budget) total += c;
    else cut.add(i);
  }
  return {
    skills: described.map((s, i) => (cut.has(i) ? { ...s, nameOnly: true as const } : s)),
    characters,
    nameOnly: cut.size,
  };
}

/** `skills_catalog` 的幂等键：每次运行最多写一份。 */
/**
 * 是否给模型 `Skill`：日志里有过技能目录快照（Ruling M17），**即使最新一份是空的**。构建请求与执行工具调用
 * 用同一判定。不因空快照收回这个工具：工具集合一变缓存前缀就失效；而且 agent 没有别的工具时会发出「没有工具
 * 但历史里有 tool_use」的请求，Anthropic 会拒绝。空目录下调用 Skill 由 `NO_SKILLS_TEXT` 给出可执行的说明。
 */
export function skillLoadOffered(
  latest: Extract<ConversationEvent, { type: "skills_catalog" }> | undefined,
  /**
   * Phase D (batch 2 review I2): the log holds a person's skill invocation (any `user_message`
   * with `skill`), so an agent whose skills are all manual-only can still copy an invoked skill's
   * files. Derived from the log, so a replay recomputes it.
   */
  invoked = false,
  /**
   * Project root spec §4.5: the log recorded a bound project with skills (`hasProjectSkills`),
   * which `Skill` loads as `project:<name>`. Derived from the log, never taken back.
   */
  projectSkills = false,
): boolean {
  return latest !== undefined || invoked || projectSkills;
}

/** Whether `events` hold a person's skill invocation (a `user_message` with `skill`). */
export const hasInvocation = (events: readonly ConversationEvent[]): boolean =>
  events.some((e) => e.type === "user_message" && e.payload.skill !== undefined);

/** {@link skillLoadOffered} for a conversation, read from the database. */
// org-filter: conversationId is the running conversation in its org scope
export async function skillLoadOfferedIn(
  db: KernelSchemaDb,
  eventLog: Pick<EventLog, "latestOfType">,
  conversationId: string,
): Promise<boolean> {
  if (await eventLog.latestOfType(conversationId, "skills_catalog")) return true;
  const row = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where((eb) =>
      eb.or([
        eb.and([eb("type", "=", "user_message"), sql<boolean>`payload -> 'skill' IS NOT NULL`]),
        // a project with a skill Skill can be called with (hasProjectSkills: `project:<name>`
        // within the schema's cap; skill names are ASCII, so characters are UTF-16 code units)
        eb.and([
          eb("type", "=", "project_root"),
          sql<boolean>`EXISTS (SELECT 1 FROM jsonb_array_elements(payload -> 'skills') s
            WHERE length(${PROJECT_SKILL_PREFIX}::text || (s ->> 'name')) <= ${SKILL_NAME_MAX_CHARS})`,
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export const skillsCatalogIdemKey = (runId: string): string => `skills_catalog:${runId}`;

/**
 * 在调用方事务里锁会话行（与 `EventLog.append` 同一把锁）并读最新一份技能目录快照（没有为 undefined）。
 * `db` is the caller's transaction handle (`KernelDb.db` inside `@Transactional`).
 * 「读最新 → 推出下一份 → 追加」都在这把锁内，别的写快照的事务（运行开始、技能注册、拒绝时的回退）插不进来。
 */
// org-filter: conversationId is the run's own conversation (run start) or one the callers checked
// in their org first (AgentSkillsService.lockConversation, a request row of the org); this takes
// the same row lock EventLog.append takes
export async function lockLatestCatalog(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<SkillsSnapshot | undefined> {
  await db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  const last = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "skills_catalog")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  return last ? (last.payload as SkillsSnapshot) : undefined;
}

/**
 * 运行开始时记录技能目录快照：解析生效的技能，与日志里最新一份不同才写（带幂等键，崩溃重试不重复）。
 * 从没有快照、现在也没有技能 → 不写（没有技能的 agent 不出现目录）；之前有、现在全没了 → 写空快照（模型据此得知被移除）。
 * 解析、比较、追加在一个事务里、先锁会话行：否则在解析与追加之间提交的拒绝 + 回退快照会被过时的草稿条目盖回去。
 * 解析只读 skills / agents / 申请（不加锁），不会与别的路径形成死锁。
 *
 * The snapshot also carries each skill's `plugin` and the Claude Code tool-name map (`toolMap`,
 * iff an effective skill has source format `claude-code`). Run start reads no object storage.
 *
 * The catalog budget (`skills.catalogBudgetChars`, spec §7) is applied here and recorded in the
 * snapshot: entries past it carry `nameOnly: true` ({@link applyCatalogBudget}); the cut is logged
 * as `skills.catalog_over_budget`. A changed budget writes a new snapshot at the next run start
 * only when an entry crosses it. Snapshots appended elsewhere (a skill registration, a trial's
 * revert) carry the entries forward as they are; the next run start applies the budget again.
 */
@Injectable()
export class SkillsCatalogService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  /**
   * Records the run start's snapshot (see the class comment). `opts.log`: the run's logger
   * (default the kernel logger). False: the run had ended (a stop got there first), so nothing was
   * appended and the run must not go on.
   */
  async record(
    input: EffectiveSkillsInput & { runId: string },
    opts: { log?: Pick<Logger, "warn" | "error"> } = {},
  ): Promise<boolean> {
    const toSeq = await this.append(input, opts.log ?? this.log);
    if (toSeq === "ended") return false;
    if (toSeq !== null) await this.eventLog.notify(input.conversationId, toSeq);
    return true;
  }

  /**
   * Under the conversation row lock, resolves the skills and appends a changed snapshot; `ended`
   * (nothing appended) when the run is terminal under the locks.
   */
  @Transactional()
  private async append(
    input: EffectiveSkillsInput & { runId: string },
    log: Pick<Logger, "warn" | "error">,
  ): Promise<number | null | "ended"> {
    const last = await lockLatestCatalog(this.db.db, input.conversationId);
    if (await runEndedIn(this.db.db, input.runId)) return "ended";
    const all = await resolveSkills(this.db.db, input, log);
    const resolved = forModel(all, input, log);
    const budget = this.config.get().skills.catalogBudgetChars;
    const cut = await applyCatalogBudget(
      resolved.map((r) => r.skill),
      budget,
      async () => {
        const plugins = await builtinSkillPlugins(this.db.db);
        const ids = new Set(await builtinSkillIds(this.db.db, input.orgId));
        const shared = new Set((await agentOwnSkillIds(this.db.db, input)).shared);
        // names are unique in the catalog
        const tiers = new Map(
          resolved.map((r) => [r.skill.name, budgetTier(r, { plugins, ids, shared })] as const),
        );
        return (s) => tiers.get(s.name) ?? 3;
      },
    );
    const skills = cut.skills;
    if (cut.nameOnly > 0) {
      this.log.info("skills.catalog_over_budget", {
        orgId: input.orgId,
        agentId: input.agentId,
        conversationId: input.conversationId,
        runId: input.runId,
        entries: skills.length,
        nameOnly: cut.nameOnly,
        characters: cut.characters,
        budget,
      });
    }
    const next: SkillsSnapshot = {
      skills,
      // The model's (truncated) skills as before phase D, plus manual-only ones: a person can
      // invoke one whose body names Claude tools (batch 1 review M8)
      ...([...resolved, ...all.filter((r) => !invocationOf(r.manifest).model)].some(
        (r) => r.format === "claude-code",
      ) && {
        toolMap: CLAUDE_CODE_TOOL_MAP,
      }),
    };
    if (last ? sameSnapshot(last, next) : skills.length === 0) return null;
    const written = await this.eventLog.appendIn(input.conversationId, [
      {
        type: "skills_catalog",
        runId: input.runId,
        idemKey: skillsCatalogIdemKey(input.runId),
        payload: next,
      },
    ]);
    return Math.max(...written.map((e) => e.seq));
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
