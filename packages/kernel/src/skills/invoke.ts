import {
  hasShellInjection,
  parseSkillMd,
  renderSkillBody,
  renderSkillInvocation,
  SKILL_ENTRY_FILE,
  skillDigest,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { AgentLookup } from "../agents/agent-lookup.js";
import type { AgentDefinition } from "../agents/definition.js";
import { EventLog } from "../conversations/event-log.js";
import { type ProjectPick, pickedProject } from "../devices/project-lookup.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { type ProjectRootPayload, projectSkillOf } from "../runtime/context/project-root.js";
import { isGeneralAlias, resolveSkillForkType } from "../runtime/subagents/roster.js";
import { StorageService } from "../storage/storage.service.js";
import { BUILTIN } from "../tools/builtin-names.js";
import {
  findSkillVersion,
  readSkillFile,
  SkillIntegrityError,
} from "../tools/builtins/skill-load.js";
import { invocationOf, type ResolvedSkill, resolveSkills } from "./catalog.js";
import {
  latestKnownProjectRoot,
  projectInvocables,
  projectSkillBlocked,
  projectSkillStub,
  projectSnapshotOf,
} from "./invoke/project.js";
import { conversationSkillsRoot, knownSkillsRoot } from "./invoke/roots.js";
import {
  findSkill,
  forkAgentUnknownText,
  forkLeadText,
  hasBuiltin,
  type InvocableSkill,
  type InvocationRecord,
  invocableSource,
  notInvocable,
  projectUnavailable,
  type RenderedInvocation,
  rendered,
  tooLarge,
} from "./invoke/types.js";
import { skillFileStore } from "./usable.js";

/**
 * A person's skill invocation (phase D spec §3, §4): the `/` menu's list of the agent's invocable
 * skills, and the rendering of `/name args` into the model-visible text of their message. The skill
 * is resolved among the agent's effective skills **at send time** (its current version, the
 * conversation's trial drafts), its SKILL.md is read from object storage and checked against the
 * manifest, and it is rendered by the SDK; nothing is executed (A1). The caller appends the text as
 * `content[0]` of the `user_message` together with {@link RenderedInvocation.skill}.
 */

export {
  latestKnownProjectRoot,
  projectInvocables,
  projectSkillBlocked,
  projectSkillStub,
  projectSnapshotOf,
} from "./invoke/project.js";
export {
  conversationSkillsRoot,
  knownSkillsRoot,
  recordedSkillBlocked,
} from "./invoke/roots.js";
export {
  forkAgentUnknownText,
  forkLeadText,
  type InvocableSkill,
  type InvocableSource,
  type InvocationRecord,
  invocableSource,
  type NotInvocableReason,
  notInvocable,
  type ProjectBinding,
  type ProjectUnavailableReason,
  parseSlashCommand,
  type RenderedInvocation,
} from "./invoke/types.js";

/**
 * Skill invocations by a person (one provider: the HTTP routes, IM channels and fork dispatch all
 * use it). Unreadable SKILL.md files are logged at `error` (skill id, version, source), as pinned
 * skills; the agent access check of {@link SkillInvoker.listFor} is `AgentLookup.get`.
 */
@Injectable()
export class SkillInvoker {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** A bound conversation's latest `project_root` (its project skills). */
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "latestOfType">,
  ) {}

  /**
   * The `/` menu for `accountId`: the agent must be usable by them (`agent.not_found`), and with
   * `conversationId` the conversation must be theirs and the agent's (`conversation.not_found`);
   * then its trial drafts apply, and its latest usable `project_root` adds the project's skills
   * after the agent's ({@link projectInvocables}).
   */
  async listFor(
    orgId: string,
    agentId: string,
    accountId: string,
    conversationId?: string,
    /**
     * Without `conversationId`: the new conversation's picked device project (design §3.2), whose
     * last known snapshot adds the project's skills.
     */
    pick?: ProjectPick,
  ): Promise<InvocableSkill[]> {
    const agent = await this.agents.get(orgId, agentId, accountId);
    if (conversationId !== undefined) {
      const row = await this.db
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", conversationId)
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .where("agent_id", "=", agentId)
        .where("kind", "=", "chat")
        .executeTakeFirst();
      if (!row) throw new ApiError("conversation.not_found", "Conversation not found");
    }
    const skills = await this.list({
      orgId,
      agentId,
      agent: agent.definition,
      ...(conversationId !== undefined && { conversationId }),
    });
    // a project skill is loaded by the agent's Skill tool: none without it
    if (!hasBuiltin(agent.definition, BUILTIN.Skill)) return skills;
    if (conversationId !== undefined) {
      const snapshot = await this.conversationSnapshot(orgId, conversationId);
      return [...skills, ...projectInvocables(snapshot?.payload)];
    }
    if (pick === undefined) return skills;
    const binding = await pickedProject(this.db.db, orgId, accountId, pick);
    if (binding === undefined) return skills;
    const known = await latestKnownProjectRoot(this.db.db, { orgId, accountId, binding });
    return [...skills, ...projectInvocables(known)];
  }

  /**
   * The agent's effective skills a person can invoke (`user` not false), sorted by name (code
   * point order), model-invocable and manual-only alike (spec §3.1).
   */
  async list(a: {
    orgId: string;
    agentId: string;
    agent: Pick<AgentDefinition, "disabledSkills">;
    conversationId?: string;
  }): Promise<InvocableSkill[]> {
    const all = await resolveSkills(this.db.db, a);
    const out: InvocableSkill[] = [];
    for (const r of all) {
      const inv = invocationOf(r.manifest);
      if (!inv.user) continue;
      out.push({
        id: r.skill.id,
        name: r.skill.name,
        source: invocableSource(r),
        ...(r.skill.plugin !== undefined && { plugin: r.skill.plugin }),
        description: r.skill.description,
        version: r.skill.version,
        ...(inv.argumentHint !== undefined && { argumentHint: inv.argumentHint }),
        ...(inv.arguments !== undefined && { arguments: inv.arguments }),
        manual: !inv.model,
        fork: inv.fork !== undefined,
      });
    }
    return out;
  }

  /**
   * Resolves `name` among the agent's effective skills now, reads its SKILL.md and renders the
   * invocation (spec §4.2, §4.3, §6.3). Refusals: `skill.not_invocable` (400); arguments or a
   * rendered text over the limits → `validation_failed` (400); a storage failure or a SKILL.md
   * that fails its integrity check → `storage.unavailable` (503). Nothing is written here.
   * `project:<name>` is the conversation's project skill ({@link prepareProject}).
   */
  async prepare(a: {
    orgId: string;
    agentId: string;
    /** The person sending (a project skill is read on the device as them). */
    accountId: string;
    /** Absent for the first message of a conversation not created yet. */
    conversationId?: string;
    /**
     * The conversation's device (the one a new conversation is created with); its skills root
     * names the skill's directory ({@link knownSkillsRoot}). Null or absent: `/skills`.
     */
    deviceId?: string | null;
    /**
     * The first message of a conversation not created yet: the project it is created bound to, as
     * the creation resolves it (its last known snapshot renders a project skill, design §3.3).
     */
    project?: { name: string; path: string };
    agent: AgentDefinition;
    name: string;
    args: string;
  }): Promise<RenderedInvocation> {
    // project root spec §4.6: the prefix is the project's, never a plugin's qualified name
    const bare = projectSkillOf(a.name);
    if (bare !== undefined) return this.prepareProject(a, bare);
    const all = await resolveSkills(this.db.db, a);
    const found = findSkill(all, a.name);
    if (!found) throw notInvocable("not_found", a.name);
    const inv = invocationOf(found.manifest);
    if (!inv.user) throw notInvocable("not_user_invocable", a.name);
    const body = await this.readBody(a.orgId, found);
    const others = found.manifest.files.some((f) => f.path !== SKILL_ENTRY_FILE);
    const lines = {
      // the invocation itself makes the conversation's next run offer Skill (skillLoadOffered)
      ...(others && { files: "load" as const }),
      ...(hasShellInjection(body) &&
        hasBuiltin(a.agent, BUILTIN.Bash) && { shellHint: true as const }),
    };
    const input = {
      name: a.name,
      skillName: found.skill.name,
      digest: skillDigest(found.manifest.files),
      version: found.skill.version,
      body,
      invocation: inv,
      args: a.args,
      lines,
      skillsRoot: await knownSkillsRoot(this.db.db, a.orgId, a.deviceId),
    };
    // a SKILL.md whose body alone renders over the limit can never be invoked: say so, rather than
    // "shorten the arguments"
    tooLarge(found.skill.name, () =>
      renderSkillBody(body, inv, "", found.skill.name, input.digest),
    );
    const args = a.args.trim();
    const record: InvocationRecord = {
      id: found.skill.id,
      version: found.skill.version,
      source: found.skill.source,
      name: found.skill.name,
      ...(found.skill.plugin !== undefined && { plugin: found.skill.plugin }),
      arguments: args,
      mode: inv.fork ? "fork" : "inline",
    };
    if (!inv.fork) return { text: rendered(() => renderSkillInvocation(input)), skill: record };
    const task = rendered(() => renderSkillInvocation({ ...input, lead: false }));
    const type = await resolveSkillForkType(
      this.db.db,
      a.orgId,
      a.agent,
      inv.fork.agent,
      found.skill.plugin,
    );
    return {
      text: forkLeadText(a.name, type.agentType, args),
      skill: { ...record, agentType: type.agentType },
      task,
      ...(type.unknown !== undefined && {
        warning: forkAgentUnknownText(a.name, type.unknown),
      }),
    };
  }

  /**
   * A person's invocation of `project:<name>` (project root spec §4.6): resolved from the
   * conversation's latest `project_root` (what the model saw). The device is not read at send
   * time: the invocation is the recorded stub ({@link projectSkillStub}), which the agent's
   * `Skill` tool loads. Refusals: `skill.not_invocable` `not_found` (no conversation yet, no
   * project, a name it does not list), `skill.project_unavailable` with its reason (the latest
   * project is unavailable), and `skill.project_unavailable` `skill_tool_off` for an agent without
   * the `Skill` tool.
   */
  private async prepareProject(
    a: {
      orgId: string;
      accountId: string;
      conversationId?: string;
      deviceId?: string | null;
      project?: { name: string; path: string };
      agent: AgentDefinition;
      name: string;
      args: string;
    },
    bare: string,
  ): Promise<RenderedInvocation> {
    const snapshot = await this.projectSnapshot(a);
    const latest = snapshot?.payload;
    if (latest?.unavailable !== undefined) {
      throw projectUnavailable(
        latest.unavailable.reason,
        `Skill "${a.name}" cannot be invoked: the project "${latest.project}" is not available (${latest.unavailable.message})`,
      );
    }
    if (projectSkillBlocked(latest, a.name) !== null || latest === undefined) {
      throw notInvocable("not_found", a.name);
    }
    // no device read at send time: the agent loads the skill with Skill
    if (!hasBuiltin(a.agent, BUILTIN.Skill)) {
      throw projectUnavailable(
        "skill_tool_off",
        `Skill "${a.name}" cannot be invoked: this agent cannot load project skills; turn on its ${BUILTIN.Skill} tool`,
      );
    }
    return projectSkillStub(a, latest, bare, snapshot?.own === false ? "known" : "run");
  }

  /** {@link projectSnapshotOf}, the conversation's own latest read through the event log. */
  private conversationSnapshot(
    orgId: string,
    conversationId: string,
  ): Promise<{ payload: ProjectRootPayload; own: boolean } | undefined> {
    return projectSnapshotOf(
      this.db.db,
      { orgId, conversationId },
      async () => (await this.eventLog.latestOfType(conversationId, "project_root"))?.payload,
    );
  }

  /**
   * Where a send's project skill is rendered from (design §3.3): the conversation's own latest
   * `project_root`, else the last known snapshot of its binding; for a conversation not created
   * yet, the last known snapshot of the project it is created bound to.
   */
  private async projectSnapshot(a: {
    orgId: string;
    accountId: string;
    conversationId?: string;
    deviceId?: string | null;
    project?: { name: string; path: string };
  }): Promise<{ payload: ProjectRootPayload; own: boolean } | undefined> {
    if (a.conversationId !== undefined) return this.conversationSnapshot(a.orgId, a.conversationId);
    if (a.project === undefined || a.deviceId === undefined || a.deviceId === null) {
      return undefined;
    }
    const known = await latestKnownProjectRoot(this.db.db, {
      orgId: a.orgId,
      accountId: a.accountId,
      binding: { deviceId: a.deviceId, ...a.project },
    });
    return known === undefined ? undefined : { payload: known, own: false };
  }

  /**
   * The task of a fork invocation's sub-agent (spec §6.2), rendered at dispatch from the version
   * the person's message recorded (`skill.{id, source, version, arguments}`), never by name, so a
   * skill changed since the send cannot run another version than the frozen lead names (batch 2
   * review m4). The same `<skill_invocation>` text as the inline form without the lead sentence.
   * `warning`: the skill asked for a sub-agent type that did not resolve (the recorded `agentType`
   * is `general-purpose` for an `agent` other than Claude's built-in types). Throws
   * `storage.unavailable` (`skill_unreadable`) when the version is gone or its SKILL.md cannot be
   * read, plain `storage.unavailable` when storage is down. `task` renders the text for the
   * sub-agent's effective definition: the shell-injection line only when the sub-agent has
   * `Bash` (batch 3 review m1).
   */
  async renderTask(a: {
    orgId: string;
    conversationId: string;
    /**
     * The root conversation of the tree, whose device the sub-agent uses (its skills root names
     * the skill's directory, {@link conversationSkillsRoot}). Default `conversationId`.
     */
    deviceConversationId?: string;
    skill: InvocationRecord;
  }): Promise<{
    task: (child: Pick<AgentDefinition, "disabledTools" | "subagentTools">) => string;
    warning?: string;
  }> {
    const { skill } = a;
    const found = await findSkillVersion(this.db.db, a, { id: skill.id, source: skill.source });
    if (!found) {
      this.log.error("invoked skill unreadable", {
        orgId: a.orgId,
        skillId: skill.id,
        version: skill.version,
        source: skill.source,
        problem: "is gone",
      });
      throw new ApiError("storage.unavailable", `Skill ${skill.name} is gone`, [
        { reason: "skill_unreadable", skillId: skill.id, name: skill.name },
      ]);
    }
    const body = await this.readBody(a.orgId, {
      skill: { id: skill.id, name: skill.name, version: skill.version, source: skill.source },
      manifest: found.manifest,
    });
    const inv = invocationOf(found.manifest);
    const others = found.manifest.files.some((f) => f.path !== SKILL_ENTRY_FILE);
    const skillsRoot = await conversationSkillsRoot(
      this.db.db,
      a.orgId,
      a.deviceConversationId ?? a.conversationId,
    );
    const task = (child: Pick<AgentDefinition, "disabledTools" | "subagentTools">) =>
      renderSkillInvocation({
        name: skill.name,
        skillName: skill.name,
        digest: skillDigest(found.manifest.files),
        version: skill.version,
        body,
        invocation: inv,
        args: skill.arguments,
        lines: {
          ...(others && { files: "load" as const }),
          ...(hasShellInjection(body) &&
            hasBuiltin(child, BUILTIN.Bash) && { shellHint: true as const }),
        },
        lead: false,
        skillsRoot,
      });
    const asked = inv.fork?.agent;
    const unknown =
      asked !== undefined && !isGeneralAlias(asked) && skill.agentType === "general-purpose";
    return { task, ...(unknown && { warning: forkAgentUnknownText(skill.name, asked) }) };
  }

  /** Reads and parses the version's SKILL.md (checked against the manifest), returns the body. */
  private async readBody(
    orgId: string,
    r: {
      skill: Pick<ResolvedSkill["skill"], "id" | "name" | "version" | "source">;
      manifest: Pick<ResolvedSkill["manifest"], "files">;
    },
  ): Promise<string> {
    const unreadable = (problem: string) => {
      this.log.error("invoked skill unreadable", {
        orgId,
        skillId: r.skill.id,
        version: r.skill.version,
        source: r.skill.source,
        problem,
      });
      return new ApiError("storage.unavailable", `Skill ${r.skill.name} ${problem}`, [
        { reason: "skill_unreadable", skillId: r.skill.id, name: r.skill.name },
      ]);
    };
    const md = r.manifest.files.find((f) => f.path === SKILL_ENTRY_FILE);
    if (!md) throw unreadable(`has no ${SKILL_ENTRY_FILE}`);
    this.storage.assertAvailable();
    let bytes: Uint8Array;
    try {
      // a platform version (`platform:<prefix>`) is read from deployment/ (ruling D2)
      const { store, prefix } = skillFileStore(this.storage, orgId, r.skill.source);
      bytes = await readSkillFile(store, `${prefix}${SKILL_ENTRY_FILE}`, md);
    } catch (e) {
      if (e instanceof SkillIntegrityError) throw unreadable("failed its integrity check");
      if (e instanceof ApiError) throw e;
      throw new ApiError("storage.unavailable", "File storage is temporarily unavailable");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw unreadable("is not UTF-8");
    }
    const parsed = parseSkillMd(text, { invocationKeys: false });
    if ("errors" in parsed) throw unreadable("cannot be parsed");
    return parsed.body;
  }
}
