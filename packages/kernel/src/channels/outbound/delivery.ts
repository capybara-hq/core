import {
  type ChannelTarget,
  type InputForm,
  isChannelSendError,
  type OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { productName } from "../../config/product-name.js";
import { type ConversationBusMessage, conversationTopic } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import type { Lease } from "../../runtime/conversation-lock.js";
import { webBase } from "../cards.js";
import type { ChannelOutboundSession } from "../connections.service.js";
import { idempotencyKey } from "../jobs.js";
import { type ChannelLocale, phrase } from "../phrases.js";
import {
  approvalCardAt,
  handleApprovalDecided,
  handleConnectionRequired,
  handleHandoffToolResult,
  handleQuestionAnswered,
  handleSubagentFinished,
  handleSubagentWaiting,
  questionCardAt,
} from "./cards.js";
import { DraftController } from "./draft.js";
import { deliverArtifact } from "./files.js";
import { ProgressController } from "./progress.js";
import {
  conversationLocale,
  type DeliveryAdvanceOpts,
  type DeliveryDeps,
  DeliveryLostError,
  type DeliveryOutcome,
  DeliveryShutdownError,
  type DeliveryTransport,
  errMsg,
  IDLE_POLL_MS,
  isBusMessage,
  PAGE,
  POISON_FAILURES,
  RetryableDeliveryError,
} from "./types.js";

type DeliveryRow = {
  connection_id: string;
  target: unknown;
  last_seq: string;
  draft_message_id: string | null;
  pending_thread_account_id: string | null;
  progress_message_id: string | null;
  progress_run_id: string | null;
  milestone_at: Date | null;
  progress_reposted: boolean;
  progress_final: boolean;
};

type IdleCheckResult = "active" | "continue" | "caught_up" | "done";

/** One in-flight delivery job (process-local): bus subscription, log catch-up, and throttling. */
export class Delivery implements DeliveryTransport {
  private readonly inbox: ConversationBusMessage[] = [];
  private wake: (() => void) | undefined;
  private activeSession: ChannelOutboundSession | undefined;
  target!: ChannelTarget;
  locale: ChannelLocale = "en";
  base: string | undefined;
  /** Latest processed event seq in memory and latest persisted seq in PG. */
  seen = 0;
  persisted = 0;
  /** Event currently being delivered (non-retryable poison failures count against this seq). */
  private handling: number | undefined;
  /** The run of the event being delivered (a gone chat pauses its automation). */
  private handlingRun: string | null = null;
  /**
   * A scheduled group run's thread is still to bind (`pending_thread_account_id` set): the first
   * successful send binds it (`ChannelOutbound.bindThreadIn`).
   */
  threadPending = false;
  /** Connection `updated_at` (ms) at job start and last liveness check timestamp. */
  private version = 0;
  private checkedAt = 0;

  private readonly draft = new DraftController();
  private readonly progress: ProgressController;

  constructor(
    readonly d: DeliveryDeps,
    readonly conversationId: string,
    private readonly orgId: string,
    readonly lease: Lease,
    readonly stopping: AbortSignal,
  ) {
    this.progress = new ProgressController(this, this.draft);
  }

  get session(): ChannelOutboundSession {
    return this.activeSession as ChannelOutboundSession;
  }

  /** The platform name referenced in web hints (`platform.name`, read at each use: hot config). */
  product(): string {
    return productName(this.d.config.get());
  }

  /** Deterministic idempotency key for a message (Ruling A15): hash of `<conversation>-<seq>[suffix]`. */
  key(seq: number, suffix = ""): string {
    return idempotencyKey(`${this.conversationId}-${seq}${suffix}`);
  }

  redact(s: string): string {
    return this.activeSession ? this.activeSession.redact(s) : s;
  }

  async run(): Promise<DeliveryOutcome> {
    const row = await this.loadDeliveryRow();
    if (!row) return { kind: "done" };
    // Subscribe before catching up so events committed in between are never missed.
    const unsubscribe = await this.d.bus.subscribe(conversationTopic(this.conversationId), (m) => {
      if (!isBusMessage(m)) return;
      this.inbox.push(m);
      this.wake?.();
    });
    try {
      const early = await this.initDelivery(row);
      if (early) return early;
      return await this.loop();
    } catch (err) {
      return await this.classifyRunError(err, row.connection_id);
    } finally {
      await unsubscribe().catch((err) =>
        this.d.log.warn("channel delivery unsubscribe failed", { err }),
      );
    }
  }

  private loadDeliveryRow(): Promise<DeliveryRow | undefined> {
    return this.d.db
      .selectFrom("channel_deliveries")
      .innerJoin(
        "channel_connections",
        "channel_connections.id",
        "channel_deliveries.connection_id",
      )
      .select([
        "connection_id",
        "target",
        "last_seq",
        "draft_message_id",
        "pending_thread_account_id",
        "progress_message_id",
        "progress_run_id",
        "milestone_at",
        "progress_reposted",
        "progress_final",
      ])
      .where("conversation_id", "=", this.conversationId)
      .where("channel_connections.org_id", "=", this.orgId)
      .executeTakeFirst();
  }

  private async openSession(connectionId: string): Promise<DeliveryOutcome | undefined> {
    try {
      this.activeSession = await this.d.connections.outbound(connectionId);
      return undefined;
    } catch (err) {
      // Plugin not loaded on this replica (during a rolling upgrade): requeue with delay so a
      // replica that has the plugin picks it up.
      if (err instanceof ApiError && err.code === "extension.not_found") {
        return { kind: "pending" };
      }
      // Connection deleted, plugin disabled for this org, or invalid config: nowhere to deliver.
      if (err instanceof ApiError) {
        this.d.log.warn("channel delivery skipped", {
          conversationId: this.conversationId,
          code: err.code,
        });
        return { kind: "done" };
      }
      throw err;
    }
  }

  private async initDelivery(row: DeliveryRow): Promise<DeliveryOutcome | undefined> {
    const failedOpen = await this.openSession(row.connection_id);
    if (failedOpen) return failedOpen;
    if (this.session.row.status !== "active") return { kind: "done" };
    const conn = await this.connectionState();
    if (conn === undefined) return { kind: "done" };
    this.version = conn.version;
    this.target = row.target as ChannelTarget;
    this.threadPending = row.pending_thread_account_id !== null;
    this.seen = Number(row.last_seq);
    this.persisted = this.seen;
    this.draft.init(row.draft_message_id);
    this.locale = await conversationLocale(
      this.d.db,
      this.session.row.orgId,
      this.conversationId,
      this.seen,
    );
    this.base = webBase(this.d.config.get().http.publicUrl);
    await this.progress.configureAndRestore(conn.processDisplay, row);
    return undefined;
  }

  private async classifyRunError(err: unknown, connectionId: string): Promise<DeliveryOutcome> {
    if (err instanceof ApiError && err.code === "channel.provider_paused") {
      // Leave last_seq in place. The next conversation event after resuming owes delivery again,
      // including replies held during the pause.
      return { kind: "done" };
    }
    if (err instanceof DeliveryLostError) return { kind: "lost" };
    if (err instanceof DeliveryShutdownError) return { kind: "shutdown" };
    if (isChannelSendError(err) && !err.retryable) {
      return this.handleNonRetryableSendError(err, connectionId);
    }
    if (this.activeSession === undefined) throw err;
    throw new RetryableDeliveryError(
      connectionId,
      this.redact(errMsg(err)),
      isChannelSendError(err) ? err.retryAfterMs : undefined,
    );
  }

  private async handleNonRetryableSendError(
    err: Error & { reason?: string },
    connectionId: string,
  ): Promise<DeliveryOutcome> {
    const message = this.redact(errMsg(err));
    // Ruling A22: bot removed from chat or chat gone -> stop this attempt without counting poison
    // failures (not a connection problem, so do not record `last_error`). Both `target_gone` and
    // `auth` also pause the automation of the run being delivered (automations §8).
    const gone = { runId: this.handlingRun };
    if (err.reason === "target_gone") {
      this.d.log.warn("channel delivery target is gone", {
        conversationId: this.conversationId,
        error: message,
      });
      return { kind: "stopped", gone };
    }
    const error = { connectionId, message };
    // Invalid credentials: record `last_error` and stop without poisoning (resumes once rotated).
    if (err.reason === "auth") return { kind: "stopped", error, gone };
    if (this.handling !== undefined && (await this.countFailure(this.handling))) {
      return { kind: "done", seen: this.seen, error };
    }
    return { kind: "stopped", error };
  }

  /**
   * Records a non-retryable failure for `seq` (Ruling A14). Once the same event fails
   * {@link POISON_FAILURES} times, skips it (advancing `last_seq` and clearing any draft), sends
   * a best-effort "handle on web" notice, and returns true.
   */
  private async countFailure(seq: number): Promise<boolean> {
    const r = await this.d.db
      .updateTable("channel_deliveries")
      .set({
        fail_count: sql<number>`CASE WHEN fail_seq = ${seq} THEN fail_count + 1 ELSE 1 END`,
        fail_seq: seq,
      })
      .where("conversation_id", "=", this.conversationId)
      .where("last_seq", "=", String(this.persisted))
      .returning("fail_count")
      .executeTakeFirst();
    if (!r || r.fail_count < POISON_FAILURES) return false;
    this.d.log.warn("channel delivery skipped an event that keeps failing", {
      conversationId: this.conversationId,
      seq,
    });
    // Best-effort close of any hanging draft and web-hint notice; neither blocks skipping.
    try {
      await this.draft.markDraft(this, seq, "failed");
    } catch (err) {
      this.d.log.warn("cannot close channel draft before skipping", { err: errMsg(err) });
    }
    try {
      await this.send(
        { text: phrase("handleOnWeb", this.locale, this.product()) },
        this.key(seq, "-skipped"),
      );
    } catch (err) {
      this.d.log.warn("cannot send channel skip notice", { err: errMsg(err) });
    }
    // A card row recorded for the skipped event deliberately stays `pending`: the send may have
    // reached the platform even though it failed for us, so a click on it must still be accepted.
    // That is safe: Ruling A13 (same connection and chat), the plugin's signature checks and the
    // approver / asker authorization in decide / answer still apply.
    await this.advance(seq, { draft: null });
    this.seen = seq;
    return true;
  }

  /**
   * The connection's `updated_at` (ms) and process display setting, read live; undefined when it
   * is disabled or deleted. A changed setting bumps `updated_at`, so the job hands over (`changed`).
   */
  private async connectionState(): Promise<
    { version: number; processDisplay: string | null } | undefined
  > {
    const r = await this.d.db
      .selectFrom("channel_connections")
      .select(["status", "updated_at", "process_display"])
      .where("id", "=", this.session.row.id)
      .where("org_id", "=", this.session.row.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return r?.status === "active"
      ? { version: r.updated_at.getTime(), processDisplay: r.process_display }
      : undefined;
  }

  /**
   * Re-checks the connection at most once per {@link IDLE_POLL_MS}: disabled/deleted -> `done`
   * (no follow-up); updated (credentials rotated, setting changed) -> `changed` (enqueue a fresh
   * outbound session after releasing the lock); unchanged -> undefined.
   */
  private async recheckConnection(): Promise<DeliveryOutcome | undefined> {
    if (Date.now() - this.checkedAt < IDLE_POLL_MS) return undefined;
    this.checkedAt = Date.now();
    const v = (await this.connectionState())?.version;
    if (v === undefined) return { kind: "done" };
    if (v !== this.version) return { kind: "changed" };
    return undefined;
  }

  private async checkStopCondition(): Promise<DeliveryOutcome | undefined> {
    if (this.lease.lost) return { kind: "lost" };
    if (this.stopping.aborted) return { kind: "shutdown" };
    return this.recheckConnection();
  }

  private async drainInbox(): Promise<boolean> {
    while (this.inbox.length > 0) {
      if (this.lease.lost) return false;
      const m = this.inbox.shift() as ConversationBusMessage;
      if (m.kind === "events") {
        if (m.toSeq > this.seen) await this.catchUp();
      } else if (m.kind === "delta") {
        const change = this.draft.onDelta(m, this.session.features.edit);
        if (change === "step_reset") this.progress.onStepResetDelta(m.runId);
        else if (change === "text") this.progress.onTextDelta(m.runId);
      }
    }
    return true;
  }

  private async checkIdleExit(quiet: boolean): Promise<IdleCheckResult> {
    if (!quiet && !(await this.idle())) return "active";
    await this.catchUp();
    if (this.inbox.length > 0) return "continue";
    // The run waits or ended and the log is read; or caught up with no output for long (later
    // events owe a new job).
    if (quiet || (await this.idle())) {
      // The card's last throttled change is not left for a job that may never come; an edit still
      // failing retryably fails this attempt, and the retry's rebuild edits the card.
      await this.progress.flush(true);
      this.progress.throwIfPendingRetry();
      return "done";
    }
    return "caught_up";
  }

  private async loop(): Promise<DeliveryOutcome> {
    const idleMs = this.d.config.get().channels.deliveryIdleMs;
    let lastMessageAt = Date.now();
    let needCatchUp = true;
    this.checkedAt = Date.now();
    for (;;) {
      const stop = await this.checkStopCondition();
      if (stop) return stop;
      if (needCatchUp) {
        await this.catchUp();
        needCatchUp = false;
      }
      if (!(await this.drainInbox())) return { kind: "lost" };
      // A progress card shows the streamed text as its status line: no draft.
      if (this.progress.kind !== "card") await this.draft.flush(this);
      await this.progress.flush(false);
      if (await this.waitWake(IDLE_POLL_MS)) {
        lastMessageAt = Date.now();
        continue;
      }
      needCatchUp = true;
      const idleCheck = await this.checkIdleExit(Date.now() - lastMessageAt >= idleMs);
      if (idleCheck === "done") return { kind: "done", seen: this.seen };
      if (idleCheck === "continue" || idleCheck === "caught_up") needCatchUp = false;
    }
  }

  /** True when no run is queued or running and the conversation event log is fully read. */
  private async idle(): Promise<boolean> {
    const active = await this.d.db
      .selectFrom("runs")
      .select("id")
      .where("conversation_id", "=", this.conversationId)
      .where("status", "in", ["queued", "running"])
      .executeTakeFirst();
    if (active) return false;
    const conv = await this.d.db
      .selectFrom("conversations")
      .select("last_seq")
      .where("id", "=", this.conversationId)
      .where("org_id", "=", this.session.row.orgId)
      .executeTakeFirst();
    return !conv || Number(conv.last_seq) <= this.seen;
  }

  private waitWake(ms: number): Promise<boolean> {
    if (this.inbox.length > 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.stopping.removeEventListener("abort", onAbort);
        this.wake = undefined;
        resolve(v);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      this.wake = () => done(true);
      this.stopping.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Reads all events after `seen` and delivers them in order; advances once past skipped ones. */
  private async catchUp(): Promise<void> {
    for (;;) {
      const evs = await this.d.eventLog.readAfter(this.conversationId, this.seen, PAGE);
      for (const e of evs) {
        if (e.seq <= this.seen) continue;
        if (this.lease.lost) throw new DeliveryLostError();
        this.handling = e.seq;
        this.handlingRun = e.runId;
        await this.handle(e);
        this.handling = undefined;
        this.handlingRun = null;
        this.seen = e.seq;
      }
      if (evs.length < PAGE) break;
    }
    if (this.seen > this.persisted) await this.advance(this.seen);
  }

  /**
   * Advances `last_seq` (recording draft / card / progress ids in the same transaction, clearing
   * the failure count), on condition that it still holds the value this delivery wrote last:
   * advanced by someone else (another instance took over after the lock was lost) stops it, so
   * nothing is sent twice.
   */
  async advance(seq: number, opts: DeliveryAdvanceOpts = {}): Promise<void> {
    const progressFinal = opts.progressFinal ?? (this.progress.isFinalPending() ? true : undefined);
    const advanced = await this.d.writes.advanceIn({
      conversationId: this.conversationId,
      persisted: this.persisted,
      seq,
      ...(opts.draft !== undefined && { draft: opts.draft }),
      ...(opts.progress !== undefined && { progress: opts.progress }),
      ...(opts.milestoneAt !== undefined && { milestoneAt: opts.milestoneAt }),
      ...(progressFinal && { progressFinal }),
      ...(opts.card && {
        card: { ...opts.card, connectionId: this.session.row.id, target: this.target },
      }),
    });
    if (!advanced) throw new DeliveryLostError();
    this.persisted = seq;
    if (progressFinal) this.progress.clearFinalPending();
    if (opts.draft !== undefined) this.draft.onDraftAdvanced(opts.draft);
  }

  /**
   * Record a card as `pending` before it is sent (T5a), in its own statement, so a click that arrives
   * as soon as the card shows up on the platform finds it (Ruling A13: the card must be one this
   * connection sent in this chat). The send's message id is filled in by {@link advance}. A row left
   * `pending` by a failed send or a dead replica is kept: the event is handled again from `last_seq`
   * and the card resent with the same idempotency key. An existing `sent` row is never touched.
   */
  async recordCard(kind: "approval" | "question", id: string): Promise<void> {
    // Best-effort guard only (the lease can be lost right after it): correctness rests on
    // ON CONFLICT DO NOTHING below and on advance() being conditional on last_seq.
    if (this.lease.lost) throw new DeliveryLostError();
    await this.d.db
      .insertInto("channel_card_messages")
      .values({
        conversation_id: this.conversationId,
        connection_id: this.session.row.id,
        card_kind: kind,
        card_id: id,
        message_id: null,
        status: "pending",
        target: JSON.stringify(this.target),
      })
      .onConflict((oc) =>
        oc.columns(["conversation_id", "connection_id", "card_kind", "card_id"]).doNothing(),
      )
      .execute();
  }

  /**
   * Sends into the delivery target. A scheduled group run's first post is its thread's root: once
   * the platform has it, the thread is bound to its id and later posts go into that thread. The
   * bind comes before the lease check: the root is posted, so it is recorded even when the lease
   * was lost meanwhile (the bind is conditional on still pending, so a holder that bound first
   * keeps its thread), and a retry never posts a second root.
   */
  async send(message: OutboundMessage, key: string): Promise<{ messageId: string }> {
    const sent = await this.session.send(this.target, message, key, this.locale);
    if (this.threadPending) {
      this.target = await this.d.writes.bindThreadIn(this.conversationId, sent.messageId);
      this.threadPending = false;
      if (this.lease.lost) throw new DeliveryLostError();
    }
    return sent;
  }

  private async handleRunFailed(
    e: Extract<ConversationEvent, { type: "run_failed" }>,
  ): Promise<void> {
    const loop = e.payload.error.code === "run.loop_detected";
    if (await this.draft.closeDraft(this, e.seq, loop ? "loop" : "failed")) return;
    await this.send({ text: phrase(loop ? "runLoop" : "runFailed", this.locale) }, this.key(e.seq));
    return this.advance(e.seq);
  }

  private async handle(e: ConversationEvent): Promise<void> {
    if (this.progress.kind !== "off" && (await this.progress.handleEvent(e))) return;
    switch (e.type) {
      case "user_message": {
        // A new message: what follows speaks its author's language (see conversationLocale).
        const l = e.payload.locale;
        if (l === "zh" || l === "en") this.locale = l;
        return;
      }
      case "assistant_message":
        return this.draft.finalize(this, e.runId, e.payload.step, e.payload.content, e.seq);
      case "approval_requested":
        return approvalCardAt(this, e.seq, e.payload.approvalId);
      case "question_asked":
        return questionCardAt(this, e.seq, e.payload.questionId, e.payload.form as InputForm);
      case "subagent_waiting":
        return handleSubagentWaiting(this, e.seq, e.payload);
      case "subagent_finished":
        return handleSubagentFinished(this, e.seq, e.payload.childRunId);
      case "connection_required":
        return handleConnectionRequired(this, e.seq, e.payload.appId, e.payload.appName);
      case "tool_result":
        return handleHandoffToolResult(this, e.seq, e.payload.view);
      case "approval_decided":
        return handleApprovalDecided(this, e.seq, e.payload.approvalId);
      case "question_answered":
        return handleQuestionAnswered(
          this,
          e.seq,
          e.runId,
          e.payload.callId,
          e.payload.questionId,
          e.payload.outcome,
          e.payload.answer,
        );
      case "run_failed":
        return this.handleRunFailed(e);
      case "artifact_created":
        return deliverArtifact(this, e);
      case "run_aborted":
        // Hanging draft on abort: append "stopped" and clear the draft id so later replies start fresh.
        await this.draft.closeDraft(this, e.seq, "stopped");
        return;
      case "run_finished":
        // Hanging draft on normal finish (no finalized text): keep text as-is, clear only the draft id.
        await this.draft.closeDraft(this, e.seq, "none");
        return;
      default:
        return;
    }
  }
}
