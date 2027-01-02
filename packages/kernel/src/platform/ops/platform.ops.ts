import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { AgentLookup, type AgentView } from "../../agents/agent-lookup.js";
import { directChatSql } from "../../agents/direct.js";
import { productName } from "../../config/product-name.js";
import { accessibleTo } from "../../conversations/access.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  type Selection,
} from "../../conversations/selection.js";
import { conversationSourceOf } from "../../conversations/source.js";
import { AccountsService } from "../../identity/accounts.js";
import { PreferencesSchema } from "../../identity/me.schemas.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { can, type OrgAction } from "../../orgs/roles.js";
import { OrgSettingsService } from "../../orgs/settings.service.js";
import { PushPreferencesService } from "../../push/preferences.service.js";
import {
  PUSH_CATEGORIES,
  type PushCategory,
  PushPreferencesPatchSchema,
} from "../../push/push.schemas.js";
import { resolveEffectiveSkills } from "../../skills/catalog.js";
import { ThemesService } from "../../themes/themes.service.js";
import { SANDBOX_TOOL_NAMES } from "../../tools/builtin-names.js";
import { ToolRegistry } from "../../tools/registry.js";
import { PlatformActor } from "../actor.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";

/** What a role may build, as the model says it to the person: the action and its plain words. */
const BUILDS: readonly { action: OrgAction; what: string }[] = [
  { action: "agents.create", what: "create private agents and edit the agents you own" },
  { action: "skills.manage", what: "create org skills" },
  { action: "agents.manage", what: "manage other people's agents and save org agent templates" },
  { action: "connectors.manage", what: "set up connectors" },
  { action: "org.extensions.manage", what: "manage extensions" },
];

const FAMILIES = [
  "Platform: this tool, for the org's skills, agents, agent templates, plugins, connectors and requests.",
  "Skill: use the skills of this agent.",
  "Agent, SendMessage, SubagentHandback: dispatch and talk to sub-agents.",
  "Bash, Read, Write, Edit, Glob, Grep, Deliver: work in the conversation's sandbox.",
  "WebSearch, WebFetch: reach the web through the org's providers.",
  "Plugin and connector tools, named plugin__<plugin>__<tool> and mcp__<connector>__<tool>.",
];

const EMPTY = z.object({}).strict();

/** The push categories as the notification settings name them (UI copy, zh and en). */
const PUSH_CATEGORY_NAMES: Record<PushCategory, { zh: string; en: string }> = {
  waiting: { zh: "等你处理", en: "Waiting for you" },
  replies: { zh: "智能体回复", en: "Agent replies" },
  tasks: { zh: "任务状态", en: "Task status" },
  automations: { zh: "自动化", en: "Automations" },
  inbox: { zh: "收件箱", en: "Inbox" },
};

/**
 * The `platform` domain: orientation and what this agent is (spec §7, synthetic), and the
 * person's own preferences (`/me/preferences`, `/me/push-preferences`).
 */
@Injectable()
export class PlatformOperationsProvider implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(PlatformActor) private readonly actor: PlatformActor,
    @Inject(AgentLookup) private readonly agents: AgentLookup,
    @Inject(OrgSettingsService) private readonly settings: OrgSettingsService,
    @Inject(ToolRegistry) private readonly tools: ToolRegistry,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(ThemesService) private readonly themes: ThemesService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PushPreferencesService) private readonly push: PushPreferencesService,
  ) {}

  /**
   * The skills in the agent's catalog now, by the names a run's catalog lists them, each with its
   * plugin (skills default-on spec §11): the resolver's result for this conversation, as the next
   * run start would snapshot it (manual-only skills are not in the catalog).
   */
  private async skillNames(
    ctx: { orgId: string; agentId: string; conversationId: string },
    d: AgentView["definition"],
  ) {
    const skills = await resolveEffectiveSkills(this.db.db, {
      orgId: ctx.orgId,
      agentId: ctx.agentId,
      agent: { disabledSkills: d.disabledSkills ?? [] },
      conversationId: ctx.conversationId,
    });
    return skills.map((s) => ({ name: s.name, plugin: s.plugin ?? null }));
  }

  /**
   * The agent's tools by the keys the model sees, as the registry resolves them for a run (tools
   * default-on spec §8): every tool the org offers that the definition does not turn off, builtins
   * by name, extension tools as `plugin__<plugin>__<tool>`, connector tools as
   * `mcp__<slug>__<tool>`; the ones that cannot load now are listed with the registry's reason.
   * Listed for the source of the conversation the operation runs in (memory plugin spec §6.2).
   */
  private async toolKeys(
    ctx: { orgId: string; conversationId: string },
    d: AgentView["definition"],
  ) {
    const resolved = await this.tools.forAgent(ctx.orgId, {
      disabledTools: d.disabledTools ?? [],
      subagentTools: d.subagentTools,
      subagents: d.subagents,
      sandboxConversationId: ctx.conversationId,
      source: await conversationSourceOf(this.db.db, ctx.conversationId),
    });
    return {
      keys: [...new Set(resolved.tools.map((t) => t.key))],
      unavailable: [...resolved.unavailable, ...(resolved.hidden ?? [])].map((u) => ({
        tool: u.ref,
        reason: u.reason,
      })),
    };
  }

  // Only the authenticated conversation can identify a direct executor. Never
  // resolve a caller-supplied Bot ID using the internal lookup.
  private async currentAgent(ctx: {
    orgId: string;
    agentId: string;
    actorAccountId: string;
    conversationId: string;
  }) {
    const { orgId, agentId, actorAccountId, conversationId } = ctx;
    const direct = await this.db
      .selectFrom("conversations")
      .select("selection")
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where("agent_id", "=", agentId)
      .where(directChatSql)
      .where(accessibleTo(actorAccountId))
      .executeTakeFirst();
    if (direct) {
      const agent = await this.agents.forConversation(orgId, agentId, actorAccountId);
      return {
        identity: {
          entry: "direct",
          description:
            "Direct chat uses the current person's permissions, has no public Bot profile and does not retain cross-chat memory.",
        },
        definition: effectiveDefinition(
          agent.definition,
          (direct.selection as Selection | null) ?? NO_SELECTION,
        ),
      };
    }
    const agent = await this.agents.get(orgId, agentId, actorAccountId);
    const { id, visibility, currentVersion, profile, definition } = agent;
    return {
      identity: {
        id,
        name: definition.name,
        visibility,
        version: currentVersion,
        profile: {
          avatar: profile.avatar,
          description: profile.description,
          quickActions: profile.quickActions,
        },
      },
      definition,
    };
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "platform.overview",
        description:
          "Explain what the platform is, the tool families you have, your role in this org and what that role may build, and the operation domains to browse. Start here when asked what you can do on the platform.",
        input: EMPTY,
        example: {},
        authz: { orgAction: "org.read" },
        mirrors: [],
        confirm: "read",
        run: async (_input, ctx) => {
          const facts = await this.actor.facts({
            orgId: ctx.orgId,
            accountId: ctx.actorAccountId,
            agentId: ctx.agentId,
            conversationId: ctx.conversationId,
            runId: ctx.runId,
          });
          const role = facts.role;
          return {
            platform: `${productName(this.config.get())} is an enterprise agent platform: orgs of people build and use agents that work with skills, tools and connectors. Everything it can do is offered by extensions and plugins.`,
            toolFamilies: FAMILIES,
            you: {
              role,
              isSuperAdmin: facts.isSuperAdmin,
              canBuild:
                role === null ? [] : BUILDS.filter((b) => can(role, b.action)).map((b) => b.what),
              platformToolSetting: facts.setting,
              personPresent: facts.personPresent,
            },
            domains: this.registry.domains(),
            next: 'Use action "browse" with a domain to see its operations, then "describe" before "call".',
          };
        },
      }),
      defineOperation({
        id: "platform.me",
        description:
          "Show direct chat capabilities without a Bot identity, or this agent as configured: its model, the tools it has now by the keys you call them by (every tool the org offers unless the agent turns it off; connector tools as mcp__<connector>__<tool>, with those that cannot load now and why), the tools it turns off (disabledTools), the skills in its catalog now by name with their plugin (every skill on in the org unless the agent turns it off, its own and builtin plugins' skills always; manual-only skills are not in the catalog), the skills it turns off (disabledSkills), sub-agents, whether it has sandbox tools and the sandbox mode and public network policy for a new device without an owner, and its profile (avatar, description, quick actions). Secrets are never shown.",
        input: EMPTY,
        example: {},
        authz: { orgAction: "agents.use" },
        mirrors: [],
        confirm: "read",
        run: async (_input, ctx) => {
          const { identity, definition: d } = await this.currentAgent(ctx);
          const [{ keys: toolKeys, unavailable }, skills] = await Promise.all([
            this.toolKeys(ctx, d),
            this.skillNames(ctx, d),
          ]);
          const sandbox = toolKeys.some((k) =>
            (SANDBOX_TOOL_NAMES as readonly string[]).includes(k),
          );
          const network = sandbox
            ? (await this.settings.view(ctx.orgId, null)).effectiveNetwork
            : undefined;
          return {
            ...identity,
            model: d.model,
            fallback: d.fallback,
            tools: toolKeys,
            ...(unavailable.length > 0 && { unavailableTools: unavailable }),
            disabledTools: d.disabledTools ?? [],
            toolPolicies: d.toolPolicies,
            skills,
            disabledSkills: d.disabledSkills ?? [],
            subagents: d.subagents ?? null,
            sandbox: network
              ? {
                  enabled: true,
                  mode: "sandbox",
                  network: network.mode === "open" ? "open-public" : "allowlist",
                }
              : { enabled: false },
          };
        },
      }),
      defineOperation({
        id: "platform.preferences",
        description:
          'Read your own preferences: your time zone (an IANA name such as Asia/Shanghai, or null when it follows the time zone of the browser you send messages from; the run context already tells you the zone in effect for this message), your theme (a theme id, or null when you follow the org\'s theme; themes.list names them) and idleCompaction ("off" when you turned off compacting your conversations while they sit idle, or null when you follow the org).',
        input: EMPTY,
        example: {},
        // any signed-in person may call the route; every run's actor is a member of this org
        authz: { orgAction: "agents.use" },
        mirrors: ["GET /api/v1/me/preferences"],
        confirm: "read",
        run: async (_input, ctx) => this.accounts.preferences(ctx.actorAccountId),
      }),
      defineOperation({
        id: "platform.set-preferences",
        description:
          'Change your own preferences; give only the ones to change, the others keep their values. timeZone: an IANA name such as Europe/Berlin, or null to follow the time zone of the browser you send messages from; it applies to the messages you send afterwards, on the web and in IM (the current run keeps its zone). theme: a theme id from themes.list (it applies in every org where that theme is on and personal picks are allowed), or null to follow the org\'s theme. idleCompaction: "off" to never compact your conversations while they sit idle, or null to follow the org (it can only turn the feature off, never on).',
        input: PreferencesSchema.refine((i) => Object.values(i).some((v) => v !== undefined), {
          message: "give at least one of timeZone, theme, idleCompaction",
        }),
        example: { timeZone: "Asia/Shanghai" },
        authz: { orgAction: "agents.use" },
        mirrors: ["PUT /api/v1/me/preferences"],
        confirm: "personal",
        errors: [
          {
            code: "validation_failed",
            next: "Use an IANA time zone name such as Asia/Shanghai or America/New_York, or null.",
          },
          {
            code: "theme.not_available",
            next: "Pick a theme id that themes.list shows for this org, or null to follow the org's theme.",
          },
        ],
        summary: async (input, ctx) => {
          const now = await this.accounts.preferences(ctx.actorAccountId);
          const zh: string[] = [];
          const en: string[] = [];
          if (input.timeZone !== undefined) {
            const from = now.timeZone;
            zh.push(
              `把你的时区从「${from ?? "跟随浏览器"}」改为「${input.timeZone ?? "跟随浏览器"}」`,
            );
            en.push(
              `Change your time zone from "${from ?? "follow the browser"}" to "${input.timeZone ?? "follow the browser"}"`,
            );
          }
          if (input.theme !== undefined) {
            // only themes on in one of your orgs are named; any other id is shown as given
            const name = async (id: string | null) =>
              id === null
                ? null
                : ((await this.themes.nameForAccount(ctx.actorAccountId, id)) ?? {
                    en: id,
                    zh: id,
                  });
            const from = await name(now.theme);
            const to = await name(input.theme);
            const inZh = (n: typeof from) => (n === null ? "跟随组织" : n.zh);
            const inEn = (n: typeof from) => (n === null ? "follow the org" : n.en);
            zh.push(`把你的主题从「${inZh(from)}」改为「${inZh(to)}」`);
            en.push(`Change your theme from "${inEn(from)}" to "${inEn(to)}"`);
          }
          if (input.idleCompaction !== undefined) {
            const label = (v: "off" | null, off: string, org: string) => (v === "off" ? off : org);
            zh.push(
              `把你的空闲压缩从「${label(now.idleCompaction, "关闭", "跟随组织")}」改为「${label(input.idleCompaction, "关闭", "跟随组织")}」`,
            );
            en.push(
              `Change your idle compaction from "${label(now.idleCompaction, "off", "follow the org")}" to "${label(input.idleCompaction, "off", "follow the org")}"`,
            );
          }
          return { zh: zh.join("；"), en: en.join("; ") };
        },
        run: async (input, ctx) =>
          this.accounts.setPreferences(ctx.actorAccountId, {
            timeZone: input.timeZone,
            theme: input.theme,
            idleCompaction: input.idleCompaction,
          }),
      }),
      defineOperation({
        id: "platform.push-preferences",
        description:
          "Read your own push notification switches for your mobile app: waiting (approvals, questions and connect requests waiting for you), replies (an agent's run in your conversation finished or failed), tasks (background tasks and sub-agents finished), automations (your automation ran or failed) and inbox (a new personal item in your inbox, from the platform or a plugin). Each is true unless you switched it off; they apply in every org.",
        input: EMPTY,
        example: {},
        // any signed-in person may call the route; every run's actor is a member of this org
        authz: { orgAction: "agents.use" },
        mirrors: ["GET /api/v1/me/push-preferences"],
        confirm: "read",
        run: async (_input, ctx) => this.push.get(ctx.actorAccountId),
      }),
      defineOperation({
        id: "platform.set-push-preferences",
        description:
          "Switch your own push notification categories on or off; give only the ones to change (waiting, replies, tasks, automations, inbox: true or false), the others keep their values. They apply to every device of yours that receives push, in every org.",
        input: PushPreferencesPatchSchema,
        example: { replies: false },
        authz: { orgAction: "agents.use" },
        mirrors: ["PUT /api/v1/me/push-preferences"],
        confirm: "personal",
        errors: [
          {
            code: "validation_failed",
            next: "Give at least one of waiting, replies, tasks, automations, inbox, each true or false.",
          },
        ],
        summary: async (input) => {
          const zh: string[] = [];
          const en: string[] = [];
          for (const category of PUSH_CATEGORIES) {
            const on = input[category];
            if (on === undefined) continue;
            const name = PUSH_CATEGORY_NAMES[category];
            zh.push(`${on ? "开启" : "关闭"}「${name.zh}」通知`);
            en.push(`Turn ${on ? "on" : "off"} "${name.en}" notifications`);
          }
          return { zh: zh.join("；"), en: en.join("; ") };
        },
        run: async (input, ctx) => this.push.set(ctx.actorAccountId, input),
      }),
    ]);
  }
}
