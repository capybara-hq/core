import { ToolError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import type { AgentView } from "../../agents/agent-lookup.js";
import { AgentProfileService } from "../../agents/agent-profile.service.js";
import { AgentCreateBody, AgentProfileBody, AgentUpdateBody } from "../../agents/agents.schemas.js";
import { AgentsService } from "../../agents/agents.service.js";
import { AgentDefinitionSchema, type ModelRef } from "../../agents/definition.js";
import { AgentsFromTemplate } from "../../agents/from-template.service.js";
import { OrgAgentTemplates } from "../../agents/org-templates.js";
import { PendingConnectorsService } from "../../agents/pending-connectors.service.js";
import { isBuiltinPresetId, PresetAvatarSchema, type ProfilePatch } from "../../agents/profile.js";
import { ReadinessService } from "../../agents/readiness.service.js";
import { CatalogRequestsService } from "../../catalog/requests.service.js";
import {
  AGENT_AVATAR_CONTENT_TYPES,
  AGENT_AVATAR_MAX_BYTES,
  AttachmentsService,
} from "../../conversations/attachments.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { roleAtLeast } from "../../orgs/roles.js";
import { ThemesService } from "../../themes/themes.service.js";
import { ConnectorsService } from "../../tools/connectors.service.js";
import { FileRefSchema } from "../file-ref.js";
import {
  type ConfirmClass,
  defineOperation,
  type OperationContext,
  type PrecheckResult,
} from "../operation.js";
import { PlatformOperations } from "../registry.js";
import {
  AgentId,
  brief,
  buildAgentManageOperations,
  Def,
  Model,
  Short,
  WEB_ONLY,
} from "./agents-manage.ops.js";
import { precheckBy, viaAgent } from "./errors.js";
import { roleOf } from "./role.js";
import { localized, named, orElse } from "./summary.js";

/**
 * Whether `next` sets an `allow` that `current` does not have (decision 2026-11-09: `allow` on a
 * connector tool lets an agent call it without asking). Such a change is confirmed every time and
 * never remembered, so an agent can never loosen its own policies on a grant the person remembered
 * for ordinary edits.
 */
function addsAllow(
  next: Record<string, string> | undefined,
  current: Record<string, string> | undefined,
): boolean {
  return Object.entries(next ?? {}).some(([k, v]) => v === "allow" && current?.[k] !== "allow");
}

/** The definition fields an agent can set through the tool; the rest keep the web's defaults. */
const Fields = {
  name: Def.name,
  description: Def.description.unwrap(),
  instructions: Def.instructions.unwrap(),
  model: Model,
  /**
   * Tools turned off (tools default-on spec §8): an agent has every builtin, every tool of the
   * extensions enabled in the org and every tool of the org's connectors except these.
   */
  disabledTools: Def.disabledTools.unwrap(),
  toolPolicies: z.record(Short, Def.toolPolicies.unwrap().valueType),
  /** Skills turned off (skills default-on spec §4); `skills.writePolicy` stays the web's. */
  disabledSkills: Def.disabledSkills.unwrap(),
  subagents: Def.subagents.unwrap(),
};

/**
 * The profile fields the tool sets: an avatar (a preset, an image of the conversation, or none)
 * and the quick actions. The description moves into the agent definition (run-context spec §3.5),
 * so it is not mirrored here.
 */
const Profile = AgentProfileBody.shape;
const PresetAvatar = PresetAvatarSchema;
/**
 * An image of the conversation as the avatar (platform web parity spec §5): in place of the
 * route's `upload` kind, the kernel stores the file as an avatar upload and saves that.
 */
const FileAvatar = z.object({ kind: z.literal("file"), file: FileRefSchema }).strict();

/**
 * One change of `agents.update-profile` as the card says it. `presetName`: a theme preset's name
 * (the card names it rather than its key); a built-in or unknown preset shows its id.
 */
function profileChanges(
  i: {
    avatar?: { kind: "preset"; id: string } | { kind: "file" } | null | undefined;
    quickActions?: { title: string }[] | undefined;
  },
  fileName?: string,
  presetName?: { zh: string; en: string },
): { zh: string[]; en: string[] } {
  const zh: string[] = [];
  const en: string[] = [];
  if (i.avatar === null) {
    zh.push("移除头像");
    en.push("remove the avatar");
  } else if (i.avatar?.kind === "file") {
    // the card's file row shows the image itself; the name is the file's, clipped
    const n = named(fileName ?? "?");
    zh.push(`头像设为图片「${n}」`);
    en.push(`set the avatar to the image "${n}"`);
  } else if (i.avatar !== undefined) {
    zh.push(`头像设为预设「${presetName?.zh ?? i.avatar.id}」`);
    en.push(`set the avatar to preset "${presetName?.en ?? i.avatar.id}"`);
  }
  if (i.quickActions !== undefined && i.quickActions.length === 0) {
    zh.push("清空快捷操作");
    en.push("clear the quick actions");
  } else if (i.quickActions !== undefined) {
    // a count only: the titles are model text (spec §6.3); the card's parameters list them
    const n = i.quickActions.length;
    zh.push(`快捷操作设为 ${n} 条（替换现有的）`);
    en.push(`set ${n} quick action${n === 1 ? "" : "s"} (replacing the current ones)`);
  }
  return { zh, en };
}

/** Agent operations of the `Platform` tool (spec §7); visibility is the person's own agents. */
@Injectable()
export class AgentsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(AgentProfileService) private readonly profiles: AgentProfileService,
    @Inject(AgentsFromTemplate) private readonly fromTemplate: AgentsFromTemplate,
    @Inject(OrgAgentTemplates) private readonly orgTemplates: OrgAgentTemplates,
    @Inject(PendingConnectorsService) private readonly pending: PendingConnectorsService,
    @Inject(CatalogRequestsService) private readonly requests: CatalogRequestsService,
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(ReadinessService) private readonly readiness: ReadinessService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(AttachmentsService) private readonly attachments: AttachmentsService,
    /** The org's theme avatar presets: the card names a theme preset by its name. */
    @Inject(ThemesService) private readonly themes: Pick<ThemesService, "avatarPresets">,
  ) {}

  /**
   * The edit rule the service enforces, read before the card: the agent is visible, and the actor
   * owns it or is an org admin. Returns the agent too for the checks that follow.
   */
  private async editCheck(
    agentId: string,
    ctx: OperationContext,
  ): Promise<PrecheckResult & { agent?: AgentView }> {
    let agent: AgentView;
    try {
      agent = await this.agents.get(ctx.orgId, agentId, ctx.actorAccountId);
    } catch (e) {
      const r = await precheckBy(() => Promise.reject(e));
      if (!r.ok) return r;
      throw e;
    }
    if (agent.ownerAccountId !== ctx.actorAccountId) {
      const role = await roleOf(this.kdb.db, ctx.orgId, ctx.actorAccountId);
      if (role === null || !roleAtLeast(role, "admin")) {
        return {
          ok: false,
          code: "forbidden",
          message: "Only the agent owner or an organization admin can modify it",
        };
      }
    }
    return { ok: true, agent };
  }

  private agentName(ctx: OperationContext, agentId: string): Promise<string> {
    return orElse(
      async () =>
        named((await this.agents.get(ctx.orgId, agentId, ctx.actorAccountId)).definition.name),
      agentId,
    );
  }

  /**
   * `agents.update`'s class (spec §13): `personal` (may be remembered) only on a private agent the
   * actor owns; any other agent the actor may edit is shared, so each change is confirmed.
   */
  private async updateClass(
    agentId: string,
    toolPolicies: Record<string, string> | undefined,
    ctx: OperationContext,
  ): Promise<ConfirmClass> {
    const a = await this.agents.get(ctx.orgId, agentId, ctx.actorAccountId);
    if (addsAllow(toolPolicies, a.definition.toolPolicies)) return "org";
    return a.visibility === "private" && a.ownerAccountId === ctx.actorAccountId
      ? "personal"
      : "org";
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "agents.list",
        description:
          "List the agents you can see in the org: your own and those shared with the org or with you. Each entry has an id, name, visibility, owner, version and model.",
        input: z.object({}).strict(),
        example: {},
        authz: { orgAction: "agents.use" },
        mirrors: ["GET /api/v1/orgs/:orgId/agents"],
        confirm: "read",
        run: async (_input, ctx) => ({
          agents: (await this.agents.listVisible(ctx.orgId, ctx.actorAccountId)).map(brief),
        }),
      }),
      defineOperation({
        id: "agents.get",
        description:
          "Read one agent you can see with its full definition (description, instructions, model, the tools it turns off (disabledTools: an agent has every tool the org offers except these), tool policies, the skills it turns off (disabledSkills: an agent has every skill on in the org except these), skills.writePolicy and sub-agents) and its profile (avatar, description, quick actions). Takes the agent id from agents.list.",
        input: z.object({ agentId: AgentId }).strict(),
        example: { agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77" },
        authz: { orgAction: "agents.use" },
        mirrors: ["GET /api/v1/orgs/:orgId/agents/:agentId"],
        confirm: "read",
        run: async (input, ctx) => ({
          agent: await this.agents.get(ctx.orgId, input.agentId, ctx.actorAccountId),
        }),
      }),
      defineOperation({
        id: "agents.create",
        description:
          'Create a new private agent owned by you, with a name, a model and optionally instructions, disabledTools, tool policies, disabledSkills and sub-agents. An agent has every tool the org offers (all built-in tools, the tools of the extensions on in the org and of the org\'s connectors) unless disabledTools turns it off: { kind: "builtin", name }, { kind: "plugin", plugin, tools: "all" | [names] } or { kind: "connector", connectorId, tools: "all" | [names] }. Likewise, an agent has every skill on in the org unless disabledSkills turns it off: { kind: "plugin", plugin, skills: "all" | [names] } for skills of a plugin (skills.list gives the plugin of each), or { kind: "skill", skillId } for a skill without a plugin; the skills of builtin plugins (builtin in skills.list) and the own skills of the agent cannot be turned off. Agents created with the Platform tool are private; sharing an agent with the org or with members is done on the agents page of the web app.',
        input: z
          .object({
            definition: z
              .object({
                name: Fields.name,
                instructions: Fields.instructions.optional(),
                model: Fields.model,
                disabledTools: Fields.disabledTools.optional(),
                toolPolicies: Fields.toolPolicies.optional(),
                disabledSkills: Fields.disabledSkills.optional(),
                subagents: Fields.subagents.optional(),
              })
              .strict(),
            // only "private" passes; any other is refused with where to share it (WEB_ONLY)
            visibility: AgentCreateBody.shape.visibility.optional(),
          })
          .strict(),
        example: {
          definition: {
            name: "Report writer",
            instructions: "Write clear weekly reports from the notes you are given.",
            model: { provider: "anthropic", model: "claude-sonnet-4-5" },
          },
        },
        authz: { orgAction: "agents.create" },
        mirrors: ["POST /api/v1/orgs/:orgId/agents"],
        // sharing and the avatar are set on the web
        omits: ["memberIds", "profile"],
        loosens: { visibility: "optional: the operation creates private agents only" },
        confirm: "personal",
        // an `allow` loosens: never on a remembered grant
        confirmFor: async (i) =>
          addsAllow(i.definition.toolPolicies, undefined) ? "org" : "personal",
        summary: (i) => ({
          zh: `新建私有智能体「${i.definition.name}」`,
          en: `Create private agent "${i.definition.name}"`,
        }),
        run: async (input, ctx) => {
          if (input.visibility !== undefined && input.visibility !== "private") {
            throw new ToolError(WEB_ONLY);
          }
          const d = input.definition;
          const parsed = AgentDefinitionSchema.omit({ pendingConnectors: true }).parse({
            name: d.name,
            model: d.model,
            ...(d.disabledTools !== undefined && { disabledTools: d.disabledTools }),
            ...(d.toolPolicies !== undefined && { toolPolicies: d.toolPolicies }),
            ...(d.disabledSkills !== undefined && { disabledSkills: d.disabledSkills }),
            ...(d.subagents !== undefined && { subagents: d.subagents }),
          });
          return this.agents.create(
            ctx.orgId,
            ctx.actorAccountId,
            {
              definition: { ...parsed, instructions: d.instructions },
              visibility: "private",
            },
            undefined,
            viaAgent("agents.create", ctx),
          );
        },
      }),
      defineOperation({
        id: "agents.update",
        description:
          'Change an agent you may edit: your own, private or shared, and as an org admin any agent of the org. Send the version you read from agents.get and only the fields to change; the others keep their value. The description (one short paragraph, "" removes it) is saved with the definition; the avatar and quick actions are changed with agents.update-profile. disabledTools replaces the whole list of turned-off tools (send [] to turn every tool on). disabledSkills replaces the whole list of turned-off skills (send [] to turn every skill on), with entries as agents.create describes. A version that is no longer current is refused, so read the agent again first. The visibility cannot be changed here. A change to your own private agent may be remembered by the person; a change to a shared agent, or one that sets a tool policy to allow, is confirmed every time.',
        input: z
          .object({
            agentId: AgentId,
            version: AgentUpdateBody.shape.expectedVersion.unwrap(),
            name: Fields.name.optional(),
            description: Fields.description.optional(),
            instructions: Fields.instructions.optional(),
            model: Fields.model.optional(),
            disabledTools: Fields.disabledTools.optional(),
            toolPolicies: Fields.toolPolicies.optional(),
            disabledSkills: Fields.disabledSkills.optional(),
            subagents: Fields.subagents.optional(),
          })
          .strict(),
        example: {
          agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77",
          version: 3,
          instructions: "Write short weekly reports, three bullets at most.",
        },
        authz: { orgAction: "agents.create" },
        mirrors: ["PATCH /api/v1/orgs/:orgId/agents/:agentId"],
        // flat: the definition's editable fields at the top, merged into the current definition;
        // `version` is the route's `expectedVersion`, required here; visibility is the web's
        omits: ["visibility", "memberIds"],
        renames: {
          version: "expectedVersion",
          name: "definition.name",
          description: "definition.description",
          instructions: "definition.instructions",
          model: "definition.model",
          disabledTools: "definition.disabledTools",
          toolPolicies: "definition.toolPolicies",
          disabledSkills: "definition.disabledSkills",
          subagents: "definition.subagents",
        },
        confirm: "personal",
        errors: [
          {
            code: "agent.version_conflict",
            next: "The agent changed since you read it: read it again with agents.get, then send its current version.",
          },
        ],
        confirmFor: (i, ctx) => this.updateClass(i.agentId, i.toolPolicies, ctx),
        summary: async (i, ctx) => {
          const a = await this.agents.get(ctx.orgId, i.agentId, ctx.actorAccountId);
          const name = named(a.definition.name);
          return a.visibility === "private"
            ? {
                zh: `修改私有智能体「${name}」（版本 ${i.version}）`,
                en: `Update private agent "${name}" (version ${i.version})`,
              }
            : {
                zh: `修改共享智能体「${name}」（版本 ${i.version}）`,
                en: `Update shared agent "${name}" (version ${i.version})`,
              };
        },
        run: async (input, ctx) => {
          const { agentId, version, ...patch } = input;
          const current = (await this.agents.get(ctx.orgId, agentId, ctx.actorAccountId))
            .definition;
          // the files are the authoring form of the prompt: a new prompt replaces them
          const { instructionFiles, ...base } = current;
          const definition = {
            ...(patch.instructions === undefined && instructionFiles !== undefined
              ? { ...base, instructionFiles }
              : base),
            ...(patch.name !== undefined && { name: patch.name }),
            ...(patch.description !== undefined && { description: patch.description }),
            ...(patch.instructions !== undefined && { instructions: patch.instructions }),
            ...(patch.model !== undefined && { model: patch.model as ModelRef }),
            ...(patch.disabledTools !== undefined && { disabledTools: patch.disabledTools }),
            ...(patch.toolPolicies !== undefined && { toolPolicies: patch.toolPolicies }),
            ...(patch.disabledSkills !== undefined && { disabledSkills: patch.disabledSkills }),
            ...(patch.subagents !== undefined && { subagents: patch.subagents }),
          };
          return this.agents.update(
            ctx.orgId,
            agentId,
            ctx.actorAccountId,
            { definition, expectedVersion: version },
            undefined,
            viaAgent("agents.update", ctx),
          );
        },
      }),
      defineOperation({
        id: "agents.update-profile",
        description:
          'Change how an agent you may edit looks to people: its avatar (a preset: one of the built-in animals by id, or a theme preset by the key that themes.list returns under avatars.presets[].key, offered only while that theme is the default theme of the org; an image of this conversation as { kind: "file", file: { fileId } }, e.g. a generated image, an attachment or a delivered file, PNG, JPEG or WebP up to 2 MiB, which the person sees on the card; or null for none) and its quick actions (the prompts offered when a conversation starts; the list you send replaces the current one, [] clears it). Send at least one of the two. The current profile is in agents.get. The description is part of the definition: change it with agents.update. A change to your own private agent may be remembered by the person (never one that takes an image); a change to a shared agent is confirmed every time.',
        input: z
          .object({
            agentId: AgentId,
            avatar: z.union([PresetAvatar, FileAvatar]).nullable().optional(),
            quickActions: Profile.quickActions,
          })
          .strict()
          .refine((i) => i.avatar !== undefined || i.quickActions !== undefined, {
            message: "Send avatar, quickActions or both",
          }),
        example: {
          agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77",
          avatar: { kind: "preset", id: "owl" },
          quickActions: [
            { title: "Weekly report", body: "Write this week's report from my notes." },
          ],
        },
        authz: { orgAction: "agents.create" },
        mirrors: [
          "PATCH /api/v1/orgs/:orgId/agents/:agentId/profile",
          "POST /api/v1/orgs/:orgId/agents/:agentId/avatar/uploads",
        ],
        // `expectedUpdatedAt` is read by the operation itself (the route takes no description: it
        // is saved with the definition, agents.update); the upload registration's fields come
        // from the referenced file
        omits: ["expectedUpdatedAt", "name", "contentType", "size"],
        loosens: {
          avatar:
            "the `file` kind takes an image of the conversation in place of the route's `upload` kind (spec §5): the kernel stores it as an avatar upload and saves that",
        },
        confirm: "personal",
        confirmFor: (i, ctx) => this.updateClass(i.agentId, undefined, ctx),
        errors: [
          {
            code: "agent.not_found",
            next: "Check the agent id with agents.list; only agents you can see can be changed.",
          },
          {
            code: "forbidden",
            next: {
              orgAdmin: "Only the agent's owner or an org admin can change its profile.",
              member:
                "Only the agent's owner or an org admin can change its profile; ask the owner, or an org admin.",
            },
          },
          {
            code: "agent.profile_conflict",
            next: "Someone changed the profile while you were waiting: read it again with agents.get, then call again.",
          },
          {
            code: "agent.avatar_unavailable",
            next: "Choose one of the presets the picker shows: a built-in animal id, or a key from themes.list avatars.presets[].key of the org's current default theme.",
          },
          {
            code: "attachment.too_many_pending",
            next: "Too many avatar images are stored and not used yet; wait a day for them to expire, or save one of them.",
          },
          {
            code: "storage.unavailable",
            next: "File storage is unavailable, so an image cannot be stored; use a preset avatar, or tell the person to contact the super admin.",
          },
        ],
        precheck: async (i, ctx) => {
          const { agent: _a, ...check } = await this.editCheck(i.agentId, ctx);
          if (!check.ok || i.avatar?.kind !== "preset") return check;
          // a theme preset key the org's default theme does not offer: refused before the card
          const avatar = i.avatar;
          return precheckBy(() => this.agents.resolveAvatarInput(ctx.orgId, avatar));
        },
        fileRef: (i) =>
          i.avatar?.kind === "file"
            ? {
                ref: i.avatar.file,
                limits: {
                  maxBytes: AGENT_AVATAR_MAX_BYTES,
                  contentTypes: AGENT_AVATAR_CONTENT_TYPES,
                },
              }
            : null,
        summary: async (i, ctx) => {
          const a = await orElse(
            () => this.agents.get(ctx.orgId, i.agentId, ctx.actorAccountId),
            null,
          );
          const n = named(a?.definition.name ?? i.agentId);
          let presetName: { zh: string; en: string } | undefined;
          if (i.avatar?.kind === "preset" && !isBuiltinPresetId(i.avatar.id)) {
            const key = i.avatar.id;
            // a summary never fails on a name: a read failure shows the key
            const offered = await orElse(() => this.themes.avatarPresets(ctx.orgId), null);
            const p = offered?.presets.find((x) => x.key === key);
            // the name in both languages (a missing zh already reads as en), else the key
            if (p !== undefined) presetName = localized(p.name, key);
          }
          const c = profileChanges(i, ctx.file?.name, presetName);
          return a?.visibility === "private"
            ? {
                zh: `修改私有智能体「${n}」的资料：${c.zh.join("；")}`,
                en: `Update the profile of private agent "${n}": ${c.en.join("; ")}`,
              }
            : {
                zh: `修改共享智能体「${n}」的资料：${c.zh.join("；")}`,
                en: `Update the profile of shared agent "${n}": ${c.en.join("; ")}`,
              };
        },
        run: async (input, ctx) => {
          // the profile as of now: the person approved this change, not a guard on an earlier read
          const current = await this.agents.get(ctx.orgId, input.agentId, ctx.actorAccountId);
          let avatar: ProfilePatch["avatar"] =
            input.avatar?.kind === "file" ? undefined : input.avatar;
          if (input.avatar?.kind === "file") {
            // the bytes the person confirmed (the tool verified their sha256), stored as the
            // avatar route stores an upload, then saved as that upload
            const f = ctx.file;
            if (f === undefined) throw new Error("agents.update-profile: the file is missing");
            const { id } = await this.attachments.createFromBytes(
              ctx.orgId,
              ctx.actorAccountId,
              "agent-avatar",
              { name: f.name, contentType: f.contentType, bytes: f.bytes },
            );
            avatar = { kind: "upload", uploadId: id };
          }
          const stored = avatar?.kind === "upload" ? avatar.uploadId : null;
          const profile = await this.profiles
            .update(
              ctx.orgId,
              input.agentId,
              ctx.actorAccountId,
              {
                ...(avatar !== undefined && { avatar }),
                ...(input.quickActions !== undefined && { quickActions: input.quickActions }),
              },
              current.profile.updatedAt,
              undefined,
              viaAgent("agents.update-profile", ctx),
            )
            .catch(async (e: unknown) => {
              // the stored image no profile took: out of the cap, cleaned up
              if (stored !== null) {
                await this.attachments.discardUpload(ctx.orgId, ctx.actorAccountId, stored);
              }
              throw e;
            });
          return { id: input.agentId, profile };
        },
      }),
      ...buildAgentManageOperations({
        agents: this.agents,
        fromTemplate: this.fromTemplate,
        orgTemplates: this.orgTemplates,
        pending: this.pending,
        requests: this.requests,
        connectors: this.connectors,
        readiness: this.readiness,
        kdb: this.kdb,
        editCheck: (agentId, ctx) => this.editCheck(agentId, ctx),
        agentName: (ctx, agentId) => this.agentName(ctx, agentId),
        updateClass: (agentId, toolPolicies, ctx) => this.updateClass(agentId, toolPolicies, ctx),
      }),
    ]);
  }
}
