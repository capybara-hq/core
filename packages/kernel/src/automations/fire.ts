import { Inject, Injectable, Module } from "@nestjs/common";
import { AgentLookup, AgentLookupModule } from "../agents/agent-lookup.js";
import { ChannelsModule } from "../channels/channels.module.js";
import { ChannelConnections } from "../channels/connections.service.js";
import { ConversationAccess, ConversationAccessModule } from "../conversations/access.js";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { ConversationsService } from "../conversations/conversations.service.js";
import { ConversationQueue } from "../conversations/queue.service.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DialInRelay } from "../dial-in/relay.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock, OrgLockModule } from "../orgs/org-lock.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { claimRunIn, settleRunInOrg } from "./fire/claim.js";
import { deviceOffline, skipRunIn } from "./fire/queries.js";
import {
  bindChatIn,
  bindSubjectIn,
  markerOf,
  openGroupIn,
  resolveQueuedTarget,
  startNewConversation,
} from "./fire/start.js";
import {
  type AutomationFirerHost,
  automationClientMessageId,
  type ClaimResult,
  type StartPlan,
  skipReasonForStartError,
} from "./fire/types.js";
import type { AutomationSettleJobData } from "./job-ids.js";
import { AutomationRunTracker, AutomationTrackerModule, lockTaskRow } from "./run-tracker.js";
import { AutomationScanJob } from "./scan.job.js";
import { AutomationStore } from "./store.js";
import { AutomationStoreModule } from "./store.module.js";
import type { TaskRunSkipReason } from "./types.js";

export { automationClientMessageId, localTimeOf } from "./fire/types.js";

/**
 * Checks and starts one task run (scheduled tasks spec §6), the body of the `automation-fire-<id>` job.
 * Idempotent on the task run: only a `pending` one is fired. Two steps:
 *
 * 1. The claim, one transaction under the org row lock (which serializes the org's rate limit
 *    count), then the task run and the task rows: the checks in order (task paused since the
 *    scan, unless a person's "run now"; a tick fired more than 10 minutes past the org's catch-up
 *    window, `missed`, unless a "run now"; org disabled, creator inactive or not a member, agent
 *    gone or not visible, conversation gone, connection inactive or its extension disabled in the
 *    org, overlap, rate limit, device offline, queue paused), each a `skipped` run with its reason,
 *    the lasting ones also pausing the task; then `fired_at` is written, after the rate limit count,
 *    with the run's delayed settle check owed (`automation-settle`, {@link settle}).
 *    A run whose claim committed before (a retried job) goes straight to the start.
 * 2. The start, idempotent: `new` creates the conversation with its first message keyed by the
 *    task run id (`create_request_id`); `conversation` queues the prompt in the target
 *    conversation's queue (never absorbed into a run in progress); `chat` finds the DM's live
 *    thread or creates and binds a conversation (one transaction), then queues the prompt there;
 *    a group chat gets a new conversation per run whose thread outbound binds at the run's first
 *    post (`openGroup`); `subject` finds the subject's conversation (`automation_conversations`)
 *    or creates and maps one (one transaction, `bindSubject`), then queues the prompt there. A
 *    start that finds the target gone takes `fired_at` back and skips the run.
 *
 * A time run's message carries the schedule marker and the task's zone; an event run's carries
 * the event marker (its events, from `automation_event_deliveries`; collaboration spec §4.6). The
 * kernel run its message triggers takes the task run (`linkStartedRunIn`), and the run tracker
 * follows it to its end. An event run skips the overlap check (its events would be lost): a `new`
 * run gets its own conversation, and a `conversation` or `subject` run is queued into its
 * conversation, whose queue serializes the runs. The rate limit counts the owner's runs.
 */
@Injectable()
// org-filter: the automation-fire / automation-settle job handler (worker only): the task run id is the
// kernel-written job payload, and every other id is read from that run's own task row
export class AutomationFirer {
  private readonly host: AutomationFirerHost;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(AutomationStore) private readonly store: AutomationStore,
    @Inject(AutomationRunTracker)
    private readonly tracker: Pick<AutomationRunTracker, "inFlightIn" | "failStartIn">,
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "tryLock">,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "get">,
    @Inject(ConversationAccess) private readonly access: Pick<ConversationAccess, "isAccessible">,
    @Inject(ConversationsService)
    private readonly conversations: Pick<ConversationsService, "createWithMessage" | "create">,
    @Inject(ConversationQueue) private readonly queue: Pick<ConversationQueue, "add">,
    @Inject(ChannelConnections)
    private readonly connections: Pick<ChannelConnections, "row" | "channel">,
    /** Whether a dial-in device's machine is connected now. */
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "online">,
    /** Each device's provider (whether it serves its devices over the dial-in channel). */
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn" | "info">,
    /** The claim owes the run's settle check (ruling R26). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
  ) {
    const self = this;
    this.host = {
      get db() {
        return self.kdb.db;
      },
      config: this.config,
      store: this.store,
      tracker: this.tracker,
      orgLock: this.orgLock,
      agents: this.agents,
      access: this.access,
      conversations: this.conversations,
      queue: this.queue,
      connections: this.connections,
      relay: this.relay,
      providers: this.providers,
      log: this.log,
      outbox: this.outbox,
      bindChat: (plan) => this.bindChat(plan),
      openGroup: (plan) => this.openGroup(plan),
      bindSubject: (plan) => this.bindSubject(plan),
      unstart: (runId, taskId, reason) => this.unstart(runId, taskId, reason),
      failStart: (runId, taskId, message) => this.failStart(runId, taskId, message),
      setConversation: (runId, conversationId) => this.setConversation(runId, conversationId),
    };
  }

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Fires task run `taskRunId` (see the class); a run not `pending` is left as it is. */
  async fire(taskRunId: string): Promise<void> {
    await this.inTaskRunOrg(taskRunId, () => this.fireInOrg(taskRunId));
  }

  private async inTaskRunOrg(taskRunId: string, run: () => Promise<void>): Promise<void> {
    // org-filter: deployment-wide lookup of the org owning a queued automation run
    const owner = await asPlatform("resolve the owner of a queued automation run", () =>
      this.db
        .selectFrom("automation_runs")
        .select("org_id")
        .where("id", "=", taskRunId)
        .executeTakeFirst(),
    );
    if (owner) await withOrgScope(owner.org_id, run);
  }

  private async fireInOrg(taskRunId: string): Promise<void> {
    const pre = await this.db
      .selectFrom("automation_runs as r")
      .innerJoin("automations as t", "t.id", "r.automation_id")
      .select([
        "r.status",
        "r.org_id",
        "r.fired_at",
        "t.device_id",
        "t.mode",
        "r.no_computer",
        "t.no_computer as restricted",
      ])
      .where("r.id", "=", taskRunId)
      .executeTakeFirst();
    if (pre?.status !== "pending") return;
    // a Redis read: outside the claim's transaction; only a `new` task takes a device
    const offline =
      !pre.no_computer &&
      !pre.restricted &&
      pre.fired_at === null &&
      pre.device_id !== null &&
      pre.mode === "new"
        ? await deviceOffline(this.host, pre.org_id, pre.device_id)
        : false;
    const claimed = await this.claim(taskRunId, pre.org_id, offline);
    if (claimed === null || "skip" in claimed) return;
    await this.start(claimed.plan);
  }

  /** Step 2 (see the class). */
  private async start(plan: StartPlan): Promise<void> {
    const { task, run } = plan;
    const internal = markerOf(plan);
    try {
      if (plan.mode === "new") {
        await startNewConversation(this.host, task, run.id, internal);
        return;
      }
      const target = await resolveQueuedTarget(this.host, plan);
      if (target === null) return;
      await this.queue.add(
        task.orgId,
        target.conversationId,
        task.accountId,
        { text: task.prompt, clientMessageId: automationClientMessageId(run.id), ...target.pick },
        internal,
      );
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      const reason = skipReasonForStartError(e.code, plan.mode);
      if (reason !== undefined) {
        await this.unstart(run.id, task.id, reason);
        return;
      }
      this.log.warn("automation run could not start", {
        taskId: task.id,
        taskRunId: run.id,
        code: e.code,
      });
      await this.failStart(run.id, task.id, e.message);
    }
  }

  /**
   * The `automation-settle` job (ruling R26; `job-ids.ts`). The claimed check: a task run claimed
   * (`fired_at`) and still `pending` goes through the run tracker's check, which links it to its
   * run, settles it, or releases a run that left no trace (`skipped`, `removed`), so a `once`
   * task's last run never stays pending; one still in flight (its item queued, its message posted)
   * owes the next check an hour on. The unfired check: a run still `pending` that no claim took
   * (its fire job failed for good before the claim) is skipped, `missed` for a tick, `removed` for
   * a "run now", so the overlap check never waits on it. A run claimed, started, ended or skipped
   * since is left as it is (the claimed check follows a claimed run).
   */
  async settle(data: AutomationSettleJobData): Promise<void> {
    await this.inTaskRunOrg(data.taskRunId, () => this.settleInOrg(data));
  }

  @Transactional()
  private settleInOrg(data: AutomationSettleJobData): Promise<void> {
    return settleRunInOrg(this.host, data);
  }

  /** Step 1 (see the class): a skip, the plan, or null when there is nothing to fire. */
  @Transactional()
  private claim(taskRunId: string, orgId: string, isDeviceOffline: boolean): Promise<ClaimResult> {
    return claimRunIn(this.host, taskRunId, orgId, isDeviceOffline);
  }

  @Transactional()
  private bindChat(plan: Extract<StartPlan, { mode: "chat" }>): Promise<string | null> {
    return bindChatIn(this.host, plan);
  }

  @Transactional()
  private openGroup(plan: Extract<StartPlan, { mode: "group" }>): Promise<string | null> {
    return openGroupIn(this.host, plan);
  }

  @Transactional()
  private bindSubject(
    plan: Extract<StartPlan, { mode: "subject" }>,
  ): Promise<{ conversationId: string; fresh: boolean } | null> {
    return bindSubjectIn(this.host, plan);
  }

  /** The start found the target gone: `fired_at` back to null, skipped with `reason`. */
  @Transactional()
  private async unstart(runId: string, taskId: string, reason: TaskRunSkipReason): Promise<void> {
    // the one lock order: task row (paused for a lasting reason), then the task run
    await lockTaskRow(this.db, taskId);
    await skipRunIn(this.host, this.db, runId, taskId, reason);
  }

  /**
   * The start was refused for another reason (a full queue, a model gone since the task was
   * saved, ...): the run failed, and counts toward the task's failures as a failed run does.
   */
  @Transactional()
  private async failStart(runId: string, taskId: string, message: string): Promise<void> {
    // the one lock order: task row (its failure count, maybe paused), then the task run
    await lockTaskRow(this.db, taskId);
    await this.tracker.failStartIn(runId, message);
  }

  @Transactional()
  private async setConversation(runId: string, conversationId: string): Promise<void> {
    await this.db
      .updateTable("automation_runs")
      .set({ conversation_id: conversationId })
      .where("id", "=", runId)
      .where("conversation_id", "is", null)
      .execute();
  }
}

/**
 * The fire job and the scanner, worker only: imported by `MaintenanceModule` (which dispatches
 * `automation-fire`) and `WorkerModule` (the scan's `@LockedCron`), never by another role.
 */
@Module({
  imports: [
    ConversationsModule,
    ChannelsModule,
    RuntimeModule,
    AgentLookupModule,
    ConversationAccessModule,
    OrgLockModule,
    AutomationStoreModule,
    AutomationTrackerModule,
    DialInRelayModule,
    SandboxProviderRegistryModule,
  ],
  providers: [AutomationFirer, AutomationScanJob],
  exports: [AutomationFirer],
})
export class AutomationFireModule {}
