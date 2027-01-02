import type { Channel } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { AgentLookup, type AgentView } from "../agents/agent-lookup.js";
import { ConversationAccess } from "../conversations/access.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DevicesService } from "../devices/devices.service.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { ExtensionDisplayNames } from "../extensions/display-name.js";
import { PlatformCapabilityPolicy } from "../extensions/platform-capability-policy.js";
import { ExtensionPointDefaults } from "../extensions/point-defaults.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { Page } from "../infra/paging/paged-read.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgRole } from "../orgs/roles.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { ToolRegistry } from "../tools/registry.js";
import { CALENDAR_LIMITS, type CalendarAnswer, type CalendarLimits } from "./calendar.js";
import type { EffectiveAutomationSettings } from "./effective-settings.js";
import {
  type GrantContext,
  type GrantRefusalCode,
  grantRefusal,
  grantRefusalOf,
  networkGrantRefusal,
} from "./grant-rules.js";
import { pauseTaskIn } from "./pause.js";
import * as accessOps from "./service/access.js";
import * as attentionOps from "./service/attention.js";
import * as eventSourceOps from "./service/event-sources.js";
import * as grantOps from "./service/grants.js";
import type { AutomationsHost } from "./service/host.js";
import * as mutationOps from "./service/mutations.js";
import * as queryOps from "./service/queries.js";
import type {
  AgentToolFacts,
  AutomationActor,
  AutomationAttention,
  AutomationGrantView,
  AutomationListItem,
  AutomationNextRun,
  AutomationView,
  ChatTarget,
  CreateTaskInput,
  EventSourceSetting,
  EventSourceView,
  EventTriggerInput,
  GrantApprovalSource,
  GrantableTool,
  GrantInput,
  GrantWriteSource,
  TaskLastRun,
  TaskPick,
  TaskTarget,
  TriggerInput,
  UpdateTaskInput,
} from "./service/types.js";
import * as validationOps from "./service/validation.js";
import { AutomationStore } from "./store.js";
import type {
  Automation,
  AutomationGrant,
  AutomationMode,
  AutomationPauseReason,
  AutomationTrigger,
  TaskRun,
} from "./types.js";

export type {
  AutomationActor,
  AutomationAttention,
  AutomationGrantView,
  AutomationListItem,
  AutomationNextRun,
  AutomationView,
  ChatTarget,
  CreateTaskInput,
  EventSourceSetting,
  EventSourceView,
  GrantableTool,
  GrantInput,
  GrantWriteSource,
  TaskLastRun,
  TriggerInput,
  UpdateTaskInput,
};
export {
  type GrantContext,
  type GrantRefusalCode,
  grantRefusal,
  grantRefusalOf,
  networkGrantRefusal,
};

/**
 * Automations for people (spec §5, §7–§10): create, edit, pause, resume, delete, their runs
 * and grants. Every write runs in one transaction under the org row lock (`OrgLock`), which also
 * serializes the per-member and per-org caps, re-reads the actor's role there, and holds the task
 * row (`FOR UPDATE`) so the scanner skips it until the write commits.
 *
 * Roles: `automations.use` (member) creates and edits one's own tasks; `automations.manage` (admin)
 * lists, pauses, resumes and deletes any task of the org, never edits another person's (the task
 * runs as its creator). A task the caller may not see is `automation.not_found`.
 */
@Injectable()
export class AutomationsService {
  constructor(
    @Inject(DevicesService) private readonly devices: DevicesService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(AutomationStore) private readonly store: AutomationStore,
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize">,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "get">,
    @Inject(ConversationAccess) private readonly access: Pick<ConversationAccess, "isAccessible">,
    @Inject(ToolRegistry) private readonly tools: Pick<ToolRegistry, "forAgent">,
    @Inject(ExtensionRegistry) private readonly extensions: Pick<ExtensionRegistry, "list">,
    /** A task's model must resolve for the org and declare its effort (as a message's switch). */
    @Inject(ProviderRegistry) private readonly providers: Pick<ProviderRegistry, "resolve">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    /** "Run now" owes the fire job (consumed by the worker role). */
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** Network grants: the org's sandbox-mode network (network ask-to-allow spec §8.1). */
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "ceilingLimits" | "devicePolicy">,
    /** Event automations: the trigger sources that serve an org (`trigger-source@1`). */
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor">,
    @Inject(CapabilityAvailability)
    private readonly availability: Pick<CapabilityAvailability, "platformAllows">,
    @Inject(PlatformCapabilityPolicy)
    private readonly platformCapabilities: Pick<PlatformCapabilityPolicy, "deniedExtensions">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
  ) {}

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): AutomationsHost {
    const self = this;
    return {
      get db() {
        return self.db.db;
      },
      get devices() {
        return self.devices;
      },
      get config() {
        return self.config;
      },
      get store() {
        return self.store;
      },
      get orgLock() {
        return self.orgLock;
      },
      get agents() {
        return self.agents;
      },
      get access() {
        return self.access;
      },
      get tools() {
        return self.tools;
      },
      get extensions() {
        return self.extensions;
      },
      get providers() {
        return self.providers;
      },
      get log() {
        return self.log;
      },
      get networks() {
        return self.networks;
      },
      get outbox() {
        return self.outbox;
      },
      get sandbox() {
        return self.sandbox;
      },
      get points() {
        return self.points;
      },
      get availability() {
        return self.availability;
      },
      get platformCapabilities() {
        return self.platformCapabilities;
      },
      get displayNames() {
        return self.displayNames;
      },
      get: (...a) => self.get(...a),
      liveRole: (...a) => self.liveRole(...a),
      lockOwn: (...a) => self.lockOwn(...a),
      lockManaged: (...a) => self.lockManaged(...a),
      checkEventTrigger: (...a) => self.checkEventTrigger(...a),
      checkTarget: (...a) => self.checkTarget(...a),
      channelFeatures: (plugin) => self.channelFeatures(plugin),
      checkPick: (...a) => self.checkPick(...a),
      resolveGrants: (...a) => self.resolveGrants(...a),
      agentToolFacts: (...a) => self.agentToolFacts(...a),
      invalidateDeviceGrant: (...a) => self.invalidateDeviceGrant(...a),
      requireDelegation: (...a) => self.requireDelegation(...a),
      taskDeviceOf: (...a) => self.taskDeviceOf(...a),
    };
  }

  @Transactional()
  async create(
    orgId: string,
    accountId: string,
    source: GrantWriteSource,
    input: CreateTaskInput,
    browserTimeZone?: string,
    noComputer = false,
  ): Promise<Automation> {
    return mutationOps.createTask(
      this.host(),
      orgId,
      accountId,
      source,
      input,
      browserTimeZone,
      noComputer,
    );
  }

  /** Creator only: an org admin gets `automation.forbidden`, anyone else `automation.not_found`. */
  @Transactional()
  async update(
    orgId: string,
    accountId: string,
    id: string,
    patch: UpdateTaskInput,
    noComputer = false,
  ): Promise<Automation> {
    return mutationOps.updateTask(this.host(), orgId, accountId, id, patch, noComputer);
  }

  /** The creator, or an org admin (`automations.manage`); a task not active is returned as is. */
  @Transactional()
  async pause(orgId: string, actor: AutomationActor, id: string): Promise<Automation> {
    return mutationOps.pauseTask(this.host(), orgId, actor, id);
  }

  /**
   * The creator (`automations.use`), or an org admin. The next run is computed from now (missed ticks
   * are not caught up) and the failure count starts over. An ended task cannot be resumed.
   */
  @Transactional()
  async resume(
    orgId: string,
    actor: AutomationActor,
    id: string,
    noComputer = false,
  ): Promise<Automation> {
    return mutationOps.resumeTask(this.host(), orgId, actor, id, noComputer);
  }

  /** The creator, or an org admin. */
  @Transactional()
  async remove(orgId: string, actor: AutomationActor, id: string): Promise<void> {
    return mutationOps.removeTask(this.host(), orgId, actor, id);
  }

  /** The creator, or an org admin. */
  async get(orgId: string, actor: AutomationActor, id: string): Promise<AutomationView> {
    return queryOps.getTask(this.host(), orgId, actor, id);
  }

  /** Every one of the actor's own tasks, newest first (the AutomationList tool). */
  async listOwn(orgId: string, actor: AutomationActor): Promise<AutomationListItem[]> {
    return queryOps.listOwnTasks(this.host(), orgId, actor);
  }

  /**
   * One page of the actor's own tasks, newest first; `all` (org admins only, else `forbidden`):
   * every task of the org; `conversationId`: only those posting into it. By page number without a
   * snapshot (table pagination spec §2.3: tasks are edited in place).
   */
  async list(
    orgId: string,
    actor: AutomationActor,
    opts: { all?: boolean; conversationId?: string; page: number; size: number },
  ): Promise<Page<AutomationListItem>> {
    return queryOps.listTasks(this.host(), orgId, actor, opts);
  }

  /**
   * Every one of the actor's own live tasks, or with `all` (org admins only, else `forbidden`)
   * every live task of the org, newest first, in the compact {@link AutomationNextRun} shape (the
   * calendar's empty state; the task tables read {@link list}).
   */
  async nextRuns(
    orgId: string,
    actor: AutomationActor,
    opts: { all?: boolean },
  ): Promise<AutomationNextRun[]> {
    return queryOps.listNextRuns(this.host(), orgId, actor, opts);
  }

  /**
   * The calendar between two instants (calendar spec §5): the runs and planned occurrences of the
   * actor's own tasks, or with `all` (org admins only, else `forbidden`) every task of the org; with
   * `taskId` only that task (one the actor may see, else `automation.not_found`), never collapsed.
   * Another creator's runs come without `conversationId`, `error` and `missingGrants` (§15 Q3).
   * A range longer than 43 days (2 with `taskId`), or not forward, is `validation_failed`. `now`
   * is for tests.
   */
  async calendar(
    orgId: string,
    actor: AutomationActor,
    q: { from: Date; to: Date; timeZone: string; all?: boolean; taskId?: string },
    now: Date = new Date(),
    limits: CalendarLimits = CALENDAR_LIMITS,
  ): Promise<CalendarAnswer> {
    return queryOps.readCalendar(this.host(), orgId, actor, q, now, limits);
  }

  /** The trigger sources that serve the org now, with display names and event declarations. */
  async eventSources(orgId: string): Promise<EventSourceView[]> {
    return eventSourceOps.listEventSources(this.host(), orgId);
  }

  /** Management also shows paused sources that are ineligible for the authoring picker. */
  async eventSourceSettings(
    orgId: string,
  ): Promise<{ items: EventSourceSetting[]; off: string[] }> {
    return eventSourceOps.readEventSourceSettings(this.host(), orgId);
  }

  /** The chats the caller can point a `chat` task at (spec §8). */
  async chatTargets(orgId: string, accountId: string): Promise<ChatTarget[]> {
    return queryOps.listChatTargets(this.host(), orgId, accountId);
  }

  /** The agent's tools as a task's grant picker offers them. */
  async grantableTools(
    orgId: string,
    accountId: string,
    agentId: string,
  ): Promise<GrantableTool[]> {
    return grantOps.listGrantableTools(this.host(), orgId, accountId, agentId);
  }

  /** The task's runs, latest first (default 50, at most 200); visible as {@link get}. */
  async runs(
    orgId: string,
    actor: AutomationActor,
    id: string,
    limit?: number,
  ): Promise<TaskRun[]> {
    return queryOps.listTaskRuns(this.host(), orgId, actor, id, limit);
  }

  /** The task's grants; visible as {@link get}. */
  async grants(orgId: string, actor: AutomationActor, id: string): Promise<AutomationGrantView[]> {
    return grantOps.listTaskGrants(this.host(), orgId, actor, id);
  }

  /**
   * Creator only; each grant is checked as at create (spec §7); network domains only from a web
   * session (`source.approvedBy === "session"`).
   */
  @Transactional()
  async addGrants(
    orgId: string,
    accountId: string,
    id: string,
    grants: GrantInput[],
    source: GrantWriteSource,
  ): Promise<AutomationGrant[]> {
    return grantOps.addTaskGrants(this.host(), orgId, accountId, id, grants, source);
  }

  /** Creator only; removing a grant the task does not have is a no-op. */
  @Transactional()
  async removeGrant(orgId: string, accountId: string, id: string, toolKey: string): Promise<void> {
    return grantOps.removeTaskGrant(this.host(), orgId, accountId, id, toolKey);
  }

  /** The creator's automations that need attention (spec §8), derived live. Newest first. */
  async attentionFor(orgId: string, accountId: string): Promise<AutomationAttention[]> {
    return attentionOps.computeAttentionFor(this.host(), orgId, accountId);
  }

  /**
   * Pauses an active live task for `reason` in the caller's transaction `t` (the fire job, the
   * delivery path); `by` is the account that caused it, null for the kernel. A task already
   * paused or ended keeps its state and reason.
   */
  async pauseFor(
    t: KernelSchemaDb,
    taskId: string,
    reason: AutomationPauseReason,
    by: string | null,
  ): Promise<void> {
    await pauseTaskIn(t, this.outbox, taskId, reason, by);
  }

  /** "Run now" (spec §6), creator only: schedules an immediate manual (or trial) run. */
  @Transactional()
  async runNow(
    orgId: string,
    accountId: string,
    id: string,
    opts: { trial: boolean; noComputer?: boolean },
  ): Promise<TaskRun> {
    return mutationOps.runTaskNow(this.host(), orgId, accountId, id, opts);
  }

  private async liveRole(orgId: string, accountId: string): Promise<OrgRole> {
    return accessOps.liveRole(this.host(), orgId, accountId);
  }

  private async lockOwn(
    orgId: string,
    accountId: string,
    role: OrgRole,
    id: string,
  ): Promise<Automation> {
    return accessOps.lockOwn(this.host(), orgId, accountId, role, id);
  }

  private async lockManaged(
    orgId: string,
    accountId: string,
    id: string,
    creatorAction: "org.read" | "automations.use",
  ): Promise<{ task: Automation; byAdmin: boolean }> {
    return accessOps.lockManaged(this.host(), orgId, accountId, id, creatorAction);
  }

  private async checkEventTrigger(
    orgId: string,
    input: EventTriggerInput,
    settings: EffectiveAutomationSettings,
  ): Promise<AutomationTrigger> {
    return eventSourceOps.checkEventTrigger(this.host(), orgId, input, settings);
  }

  private async checkTarget(
    orgId: string,
    accountId: string,
    agentId: string,
    target: TaskTarget,
  ): Promise<void> {
    return validationOps.checkTarget(this.host(), orgId, accountId, agentId, target);
  }

  private channelFeatures(plugin: string): Channel["features"] | undefined {
    return accessOps.channelFeatures(this.host(), plugin);
  }

  private async checkPick(
    orgId: string,
    accountId: string,
    agent: AgentView,
    mode: AutomationMode,
    pick: TaskPick,
    deviceChanged = true,
  ): Promise<void> {
    return validationOps.checkPick(this.host(), orgId, accountId, agent, mode, pick, deviceChanged);
  }

  private async resolveGrants(
    orgId: string,
    role: OrgRole,
    agent: AgentView,
    grants: readonly GrantInput[],
    deviceId: string | null,
    source: GrantApprovalSource,
  ): Promise<AutomationGrant[]> {
    return grantOps.resolveGrants(this.host(), orgId, role, agent, grants, deviceId, source);
  }

  private async agentToolFacts(
    orgId: string,
    accountId: string,
    agentId: string,
  ): Promise<AgentToolFacts | null> {
    return grantOps.agentToolFacts(this.host(), orgId, accountId, agentId);
  }

  private async invalidateDeviceGrant(
    orgId: string,
    taskId: string,
    actorAccountId: string,
  ): Promise<boolean> {
    return accessOps.invalidateTaskDeviceGrant(this.host(), orgId, taskId, actorAccountId);
  }

  private async requireDelegation(orgId: string, task: Automation): Promise<void> {
    return accessOps.requireDelegation(this.host(), orgId, task);
  }

  private async taskDeviceOf(
    orgId: string,
    task: {
      mode: AutomationMode;
      deviceId: string | null;
      conversationId: string | null;
    },
  ): Promise<string | null> {
    return accessOps.taskDeviceOf(this.host(), orgId, task);
  }
}
