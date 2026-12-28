import { randomUUID } from "node:crypto";
import { type ChannelTarget, isChannelSendError, type Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { DelayedError, type Job, UnrecoverableError, type Worker } from "bullmq";
import { AutomationsService } from "../automations/automations.service.js";
import { EventLog } from "../conversations/event-log.js";
import { ApiError } from "../errors.js";
import { BlobsService } from "../files/blobs.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { isRequeueSignal, requeueNow } from "../infra/queue/requeue.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { type ConversationLeases, ConversationLock } from "../runtime/conversation-lock.js";
import type { StreamBus } from "../runtime/stream.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { QuestionsService } from "../tools/questions.service.js";
import { ToolRegistry } from "../tools/registry.js";
import { ChannelConnections } from "./connections.service.js";
import { FileSlots } from "./file-delivery.js";
import { ChannelInbound } from "./inbound.js";
import {
  type ChannelJobData,
  ChannelJobs,
  type DeliverJobData,
  INBOUND_JOB,
  type InboundJobData,
  RESUME_JOB,
  type ResumeJobData,
} from "./jobs.js";
import { Delivery } from "./outbound/delivery.js";
import {
  busyLockAction,
  DELIVER_LOCK_PREFIX,
  DELIVERY_ERROR_PREFIX,
  type DeliveryAdvance,
  type DeliveryDeps,
  DeliveryLostError,
  type DeliveryOutcome,
  LOCK_BUSY_DELAY_MS,
  MAX_ERROR_CHARS,
  PLUGIN_PENDING_DELAY_MS,
  PLUGIN_PENDING_MAX_MS,
  RetryableDeliveryError,
} from "./outbound/types.js";
import { insertThread } from "./threads.js";

// The queue, job names, ids and priorities live with the producer (jobs.ts)
export {
  CHANNEL_QUEUE_NAME,
  DELIVER_ATTEMPTS,
  DELIVER_JOB,
  DELIVER_PRIORITY,
  deliverJobId,
  followUpJobId,
  INBOUND_ATTEMPTS,
  INBOUND_JOB,
  INBOUND_PRIORITY,
  idempotencyKey,
  inboundJobId,
} from "./jobs.js";

export {
  busyLockAction,
  closingText,
  conversationLocale,
  DELIVER_LOCK_PREFIX,
  DELIVERY_ERROR_PREFIX,
  type DeliveryAdvance,
  DRAFT_INTERVAL_MS,
  type DraftClosing,
  deliverBackoff,
  MILESTONE_INTERVAL_MS,
  POISON_FAILURES,
} from "./outbound/types.js";

/**
 * Channel outbound delivery: delivers conversation events after `channel_deliveries.last_seq` to
 * IM in order.
 * - Producer (any role): {@link ChannelJobs} (`deliver-<conversation>-<seq>` jobs; no-op when a
 *   conversation has no delivery target).
 * - Worker (worker role only, via `@Processor`): each job acquires a per-conversation mutual-
 *   exclusion delivery lock, subscribes to `conv.<id>`, and catches up from the event log. When
 *   the run enters waiting/terminal state and the log is drained, or after `channels.deliveryIdleMs`
 *   with no bus messages, the job exits so it does not hold a concurrency slot indefinitely.
 *   If another job holds the lock, this job exits immediately: the holder reads the new events and
 *   re-checks the log after releasing the lock, enqueueing a follow-up if needed. If an earlier
 *   crashed attempt of this same job holds the lock, this job requeues with a delay until it expires.
 *   After a crash, BullMQ stalled detection hands the job to another replica, which resumes from
 *   `last_seq`; each delivered event advances `last_seq` transactionally together with its IM
 *   message id (draft id, card message id, progress id) so delivered items are never sent twice.
 *   Approval and question cards are recorded as `pending` before sending (T5a) so immediate clicks
 *   pass Ruling A13 checks; the `last_seq` advance fills in `message_id` and sets `sent`.
 * The same queue also carries inbound jobs (`inbound`, Ruling A21): enqueued by
 * {@link ChannelJobs.enqueueInbound}, handled by {@link ChannelInbound.handle}, and retried by
 * BullMQ on failure.
 * All durable state lives in PG / Redis; in-process state holds only this job's bus subscription,
 * edit throttle timestamps, and wait timer.
 */
@Injectable()
export class ChannelOutbound {
  private worker: Worker<ChannelJobData> | undefined;
  private closed = false;
  /** Shutdown signal: in-flight jobs yield back to the queue at the next checkpoint. */
  private readonly stopping = new AbortController();
  private readonly lock: ConversationLeases;
  private readonly d: DeliveryDeps;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(KERNEL_BUS) bus: StreamBus,
    @Inject(EventLog) eventLog: Pick<EventLog, "readAfter">,
    /** The conversation lock provider; delivery takes it under its own key prefix. */
    @Inject(ConversationLock) lock: Pick<ConversationLock, "scoped">,
    @Inject(ChannelConnections) connections: Pick<ChannelConnections, "outbound">,
    @Inject(ApprovalsService) approvals: Pick<ApprovalsService, "describe">,
    @Inject(QuestionsService) questions: Pick<QuestionsService, "forCall">,
    @Inject(ToolRegistry) registry: Pick<ToolRegistry, "builtinSpecs" | "extensionToolSpecs">,
    /** Inbound event handler executed on worker replicas; thrown errors are retried by BullMQ. */
    @Inject(ChannelInbound) private readonly inbound: Pick<ChannelInbound, "handle">,
    @Inject(ChannelJobs) private readonly jobs: Pick<ChannelJobs, "enqueue" | "resumeConnection">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "error" | "warn" | "info">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Pauses the task of a scheduled run whose chat is gone (scheduled tasks spec §8). */
    @Inject(AutomationsService)
    private readonly automations: Pick<AutomationsService, "pauseFor">,
    /** The blobs of conversation files sent into the chat (channel file delivery spec §4.2). */
    @Inject(BlobsService) blobs: Pick<BlobsService, "open">,
  ) {
    this.lock = lock.scoped(DELIVER_LOCK_PREFIX);
    this.d = {
      get db() {
        return kdb.db;
      },
      bus,
      eventLog,
      connections,
      approvals,
      registry,
      questions,
      config,
      log,
      blobs,
      // One per process: it bounds this replica's memory (not shared state).
      fileSlots: new FileSlots(config.get().channels.fileConcurrency),
      writes: this,
    };
  }

  /**
   * Starts consuming (worker role only): `worker` is the `@Processor` worker of the channel queue
   * (its job lock and stalled detection follow the run queue's config).
   */
  startWorker(worker: Worker<ChannelJobData>): void {
    if (this.worker || this.closed) return;
    this.worker = worker;
    void worker.run().catch((err) => this.onError(err));
  }

  /** The worker's `error` event. */
  onError(err: Error): void {
    this.log.error("channel outbound worker error", { err });
  }

  /** The worker's `failed` event (a requeue for later is not a failure). */
  onFailed(job: Job<ChannelJobData> | undefined, err: Error): void {
    if (isRequeueSignal(err)) return;
    this.log.warn("channel delivery attempt failed", { jobId: job?.id, error: err.message });
  }

  /** Stops: the jobs in flight are handed back at their next checkpoint, the worker closes. */
  async close(): Promise<void> {
    this.closed = true;
    this.stopping.abort();
    const w = this.worker;
    this.worker = undefined;
    await w?.close().catch(() => {});
  }

  /** Back to the queue: at once for no delay (never the delayed set "due now"), else delayed. */
  private async requeue(job: Job, token: string | undefined, delayMs: number): Promise<never> {
    if (delayMs <= 0) return requeueNow(job, token);
    await job.moveToDelayed(Date.now() + delayMs, token);
    throw new DelayedError();
  }

  /**
   * One job of the channel queue (the `@Processor` calls it): a delivery, an inbound event or a
   * connection's catch-up.
   */
  async process(job: Job<ChannelJobData>, token: string | undefined): Promise<void> {
    if (this.stopping.signal.aborted) return this.requeue(job, token, 0);
    if (job.name === INBOUND_JOB) return this.processInbound(job as Job<InboundJobData>, token);
    const data = job.data as DeliverJobData | ResumeJobData;
    const orgId = await this.resolveOutboundOrg(data);
    if (orgId === undefined) return;
    return withOrgScope(orgId, () =>
      job.name === RESUME_JOB
        ? this.jobs.resumeConnection((data as ResumeJobData).connectionId, orgId)
        : this.deliver(job as Job<DeliverJobData>, token, orgId),
    );
  }

  private async resolveOutboundOrg(
    data: DeliverJobData | ResumeJobData,
  ): Promise<string | undefined> {
    // org-filter: deployment-wide lookup of the owning org for a queued outbound channel job
    const row = await asPlatform("resolve the org of a queued outbound channel job", () => {
      const query = this.kdb
        .selectFrom("channel_connections as connection")
        .select("connection.org_id");
      return (
        "connectionId" in data
          ? query.where("connection.id", "=", data.connectionId)
          : query
              .innerJoin(
                "channel_deliveries as delivery",
                "delivery.connection_id",
                "connection.id",
              )
              .innerJoin("conversations as conversation", (join) =>
                join
                  .onRef("conversation.id", "=", "delivery.conversation_id")
                  .onRef("conversation.org_id", "=", "connection.org_id"),
              )
              .where("delivery.conversation_id", "=", data.conversationId)
      ).executeTakeFirst();
    });
    return row?.org_id;
  }

  /**
   * Plugin for this connection is not loaded on this replica: requeue with delay (without consuming
   * retries) until the job exceeds the maximum wait window.
   */
  private async pluginPending(job: Job, token: string | undefined, what: string): Promise<void> {
    if (Date.now() - job.timestamp > PLUGIN_PENDING_MAX_MS) {
      this.log.warn(`channel ${what} dropped: extension not loaded on any replica in time`, {
        jobId: job.id,
      });
      return;
    }
    return this.requeue(job, token, PLUGIN_PENDING_DELAY_MS);
  }

  /**
   * Inbound job: errors propagate to BullMQ for retry; unloaded plugins delay-requeue (same as
   * outbound); non-retryable `auth` / `target_gone` replies throw `UnrecoverableError`. Logs an
   * error if the final attempt fails (the platform already acked the event).
   */
  private async processInbound(job: Job<InboundJobData>, token: string | undefined): Promise<void> {
    const { connectionId, event } = job.data;
    try {
      await this.inbound.handle(connectionId, event);
    } catch (err) {
      if (err instanceof ApiError && err.code === "channel.provider_paused") return;
      if (err instanceof ApiError && err.code === "extension.not_found") {
        return this.pluginPending(job, token, "inbound event");
      }
      if (
        isChannelSendError(err) &&
        !err.retryable &&
        (err.reason === "auth" || err.reason === "target_gone")
      ) {
        this.log.warn("channel inbound reply failed permanently", {
          connectionId,
          type: event.type,
          reason: err.reason,
        });
        throw new UnrecoverableError(`inbound reply failed: ${err.reason}`);
      }
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        this.log.error("channel inbound event dropped after retries", {
          connectionId,
          type: event.type,
          err,
        });
      }
      throw err;
    }
  }

  private async deliver(
    job: Job<DeliverJobData>,
    token: string | undefined,
    orgId: string,
  ): Promise<void> {
    const { conversationId } = job.data;
    const owner = `${job.id ?? "job"}.`;
    const acquire = () =>
      this.lock.acquire(
        conversationId,
        `${owner}${randomUUID()}`,
        this.config.get().runtime.jobLockMs,
      );
    let lease = await acquire();
    if (!lease) {
      const action = busyLockAction(await this.lock.holder(conversationId), owner);
      if (action === "requeue") return this.requeue(job, token, LOCK_BUSY_DELAY_MS);
      if (action === "drop") return;
      lease = await acquire();
      // Contended again: the job that won the lock will deliver.
      if (!lease) return;
    }
    // Log position at attempt start: events committed while locked have their own jobs dropped at
    // the lock and are picked up by the post-release follow-up check.
    const startSeq = await this.lastSeq(conversationId);
    let outcome: DeliveryOutcome;
    try {
      outcome = await new Delivery(
        this.d,
        conversationId,
        orgId,
        lease,
        this.stopping.signal,
      ).run();
    } catch (err) {
      if (err instanceof RetryableDeliveryError) {
        const last = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        if (last) await this.recordError(err.connectionId, err.message);
      }
      throw err;
    } finally {
      await lease
        .release()
        .catch((err) =>
          this.log.warn("cannot release channel delivery lock", { conversationId, err }),
        );
    }
    if (outcome.error) await this.recordError(outcome.error.connectionId, outcome.error.message);
    if (outcome.gone) {
      await this.pauseAutomationIn(conversationId, outcome.gone.runId).catch((err) =>
        this.log.warn("cannot pause the automation of a gone chat", { conversationId, err }),
      );
    }
    switch (outcome.kind) {
      case "shutdown":
        return this.requeue(job, token, 0);
      case "lost":
        // Lock lost or progress advanced elsewhere: requeue with delay so tail output is delivered.
        return this.requeue(job, token, LOCK_BUSY_DELAY_MS);
      case "done":
        // Re-check after lock release to cover events whose jobs dropped while we held the lock.
        if (outcome.seen !== undefined) await this.followUp(conversationId, outcome.seen);
        return;
      case "stopped":
        // Non-retryable failure: re-check only if newer events arrived since attempt start (their
        // jobs dropped at the lock); otherwise stop without immediately retrying the same event.
        if (startSeq !== undefined) await this.followUp(conversationId, startSeq);
        return;
      case "changed":
        // Connection changed (e.g. credentials rotated): enqueue a fresh outbound session from last_seq.
        await this.jobs.enqueue(conversationId, { followUp: true });
        return;
      case "pending":
        return this.pluginPending(job, token, "delivery");
    }
  }

  /** Latest `last_seq` of a conversation (undefined if the conversation does not exist). */
  // org-filter: conversationId comes from the kernel-written delivery job payload, not caller input
  private async lastSeq(conversationId: string): Promise<number | undefined> {
    const conv = await this.kdb
      .selectFrom("conversations")
      .select("last_seq")
      .where("id", "=", conversationId)
      .executeTakeFirst();
    return conv ? Number(conv.last_seq) : undefined;
  }

  /** Enqueues a follow-up delivery job when the conversation log moved past `seen`. */
  private async followUp(conversationId: string, seen: number): Promise<void> {
    const last = await this.lastSeq(conversationId);
    if (last !== undefined && last > seen)
      await this.jobs.enqueue(conversationId, { followUp: true });
  }

  /** A non-retryable (or finally failed) send: the connection's `last_error` (already redacted). */
  async recordError(connectionId: string, message: string): Promise<void> {
    const text = `${DELIVERY_ERROR_PREFIX}${message}`.slice(0, MAX_ERROR_CHARS);
    this.log.warn("channel delivery failed", { connectionId, error: text });
    // org-filter: connectionId is the delivery's own connection (kernel-written job / row)
    await this.kdb
      .updateTable("channel_connections")
      .set({ last_error: text })
      .where("id", "=", connectionId)
      .execute()
      .catch((err) => this.log.warn("cannot record channel delivery error", { err }));
  }

  /**
   * Advances `last_seq` transactionally (recording draft, card, or progress ids and clearing the
   * failure count), conditional on `last_seq` still equaling `persisted`. Returns false and writes
   * nothing if another replica already advanced it after a lost lock.
   */
  @Transactional()
  async advanceIn(a: DeliveryAdvance): Promise<boolean> {
    const r = await this.kdb
      .updateTable("channel_deliveries")
      .set({
        last_seq: String(a.seq),
        fail_seq: null,
        fail_count: 0,
        ...(a.draft !== undefined && { draft_message_id: a.draft }),
        ...(a.progress !== undefined && {
          progress_message_id: a.progress.messageId,
          progress_run_id: a.progress.runId,
          milestone_at: null,
          progress_reposted: false,
          progress_final: false,
        }),
        ...(a.milestoneAt !== undefined && { milestone_at: a.milestoneAt }),
        ...(a.progressFinal && { progress_final: true }),
        updated_at: new Date(),
      })
      .where("conversation_id", "=", a.conversationId)
      .where("last_seq", "=", String(a.persisted))
      .executeTakeFirst();
    if (r.numUpdatedRows === 0n) return false;
    if (a.card) {
      // The row was recorded as `pending` before the send (recordCard); fill in the message id.
      const { messageId, target } = a.card;
      await this.kdb
        .insertInto("channel_card_messages")
        .values({
          conversation_id: a.conversationId,
          connection_id: a.card.connectionId,
          card_kind: a.card.kind,
          card_id: a.card.id,
          message_id: messageId,
          status: "sent",
          target: JSON.stringify(target),
        })
        .onConflict((oc) =>
          oc.columns(["conversation_id", "connection_id", "card_kind", "card_id"]).doUpdateSet({
            message_id: messageId,
            status: "sent",
            target: JSON.stringify(target),
          }),
        )
        .execute();
    }
    return true;
  }

  /**
   * Binds a scheduled group run's thread at its first post (scheduled tasks spec §8): the delivery
   * target gets `threadId` = the posted message's id, and a thread row (key = that id, account =
   * `pending_thread_account_id`) points at the conversation, so replies in that thread continue it,
   * as an inbound top-level message's thread would. Conditional on the binding still pending; when
   * it is not (another attempt bound it), returns the stored target.
   */
  @Transactional()
  async bindThreadIn(conversationId: string, messageId: string): Promise<ChannelTarget> {
    const row = await this.kdb
      .selectFrom("channel_deliveries")
      .select(["connection_id", "target", "pending_thread_account_id"])
      .where("conversation_id", "=", conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DeliveryLostError();
    const stored = row.target as ChannelTarget;
    if (row.pending_thread_account_id === null) return stored;
    const target: ChannelTarget = { ...stored, threadId: messageId };
    await this.kdb
      .updateTable("channel_deliveries")
      .set({
        target: JSON.stringify(target),
        pending_thread_account_id: null,
        updated_at: new Date(),
      })
      .where("conversation_id", "=", conversationId)
      .execute();
    await insertThread(
      this.kdb.db,
      {
        connectionId: row.connection_id,
        chatId: stored.chatId,
        threadKey: messageId,
        accountId: row.pending_thread_account_id,
      },
      conversationId,
    );
    return target;
  }

  /**
   * A delivery failed for good because the chat is gone or the connection's credentials are
   * (`ChannelSendError` `target_gone` / `auth`): when the run being delivered serves a scheduled
   * task run (`runs.automation_run_id`), its task pauses with `target_gone` (spec §8), so later
   * ticks do not keep running into the same chat. `runId` is the run of the event being delivered;
   * without one (a streaming draft), the conversation's latest run. A person's run pauses nothing.
   */
  @Transactional()
  async pauseAutomationIn(conversationId: string, runId: string | null): Promise<void> {
    let q = this.kdb
      .selectFrom("runs as r")
      .innerJoin("automation_runs as tr", "tr.id", "r.automation_run_id")
      .select(["tr.automation_id", "r.automation_run_id"])
      .where("r.conversation_id", "=", conversationId);
    q = runId !== null ? q.where("r.id", "=", runId) : q.orderBy("r.created_at", "desc").limit(1);
    const row = await q.executeTakeFirst();
    if (!row) return;
    await this.automations.pauseFor(this.kdb.db, row.automation_id, "target_gone", null);
    this.log.info("automation paused: its chat is gone", {
      conversationId,
      taskId: row.automation_id,
      taskRunId: row.automation_run_id,
    });
  }
}
