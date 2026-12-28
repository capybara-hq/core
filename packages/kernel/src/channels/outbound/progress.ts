import { isChannelSendError, type OutboundMessage } from "@capybara-hq/plugin-sdk";
import type { ConversationEvent } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import { type ToolInfo, toolInfo } from "../../tools/info.js";
import { callSummary } from "../cards.js";
import { processDisplayOf, progressCardMessage } from "../features.js";
import { idempotencyKey } from "../jobs.js";
import { phrase } from "../phrases.js";
import {
  initProgress,
  type ProgressState,
  progressCard,
  promotedAnswer,
  reduceProgress,
} from "../progress.js";
import type { DraftController } from "./draft.js";
import {
  DeliveryLostError,
  type DeliveryTransport,
  DRAFT_INTERVAL_MS,
  editRejected,
  errMsg,
  handoffsMessage,
  hasToolCall,
  MILESTONE_INTERVAL_MS,
  PAGE,
  type ProgressKind,
} from "./types.js";

interface RebuildAcc {
  state: ProgressState | undefined;
  handoffs: number;
  milestoneAt: number | null;
  milestoneText: string | undefined;
}

/** Resolves the process display mode for a delivery without nested ternaries. */
function resolveProgressKind(
  display: "detailed" | "brief" | "off",
  base: string | undefined,
  canEdit: boolean,
): ProgressKind {
  if (display === "off" || base === undefined) return "off";
  return canEdit ? "card" : "plain";
}

/**
 * Manages the per-run progress card (on channels with edits) and plain-text start/milestone
 * updates (on channels without edits) for one outbound delivery job (process blocks spec §6.2,
 * §6.3, §10.4).
 */
export class ProgressController {
  /** How runs show their process here (resolved at the start of the job). */
  kind: ProgressKind = "off";
  private display: "detailed" | "brief" = "detailed";
  /**
   * The current run's progress state: a fold of its events (rebuilt from the log at the start of a
   * job, never kept between jobs in memory); its message id and run are in PG.
   */
  private state: ProgressState | undefined;
  private messageId: string | null = null;
  /** The log time of the run's last milestone message (`milestone_at`), ms. */
  private milestoneAt: number | null = null;
  /** The pinned text the run's last milestone message carried (rebuilt from the log). */
  private milestoneText: string | undefined;
  /** How many of `state.pending` went out in a merged handoff message already. */
  private handoffsSent = 0;
  /** The card changed since its last edit, and when that edit was. */
  private dirty = false;
  private lastEditAt = 0;
  /** The last edit failed retryably (cleared by a successful one). */
  private retryError: Error | undefined;
  /** The seq of the run's end event (its final edit's idempotency key); undefined while running. */
  private endSeq: number | undefined;
  /** The ended card's final edit landed; the next advance records it (`progress_final`). */
  private finalPending = false;
  /**
   * The run's card was re-posted after a rejected edit (once per run: in this job, or in an earlier
   * one, `progress_reposted`); a rejection after that stops the edits.
   */
  private reposted = false;
  private broken = false;
  /** Tool display metadata for the card's step labels, per tool key (this job only). */
  private readonly toolInfos = new Map<string, ToolInfo | undefined>();

  constructor(
    private readonly ctx: DeliveryTransport,
    private readonly draft: DraftController,
  ) {}

  /** Configures progress mode from connection settings and restores persisted run state if active. */
  async configureAndRestore(
    processDisplay: string | null,
    row: {
      progress_run_id: string | null;
      progress_message_id: string | null;
      milestone_at: Date | null;
      progress_reposted: boolean;
      progress_final: boolean;
    },
  ): Promise<void> {
    const display = processDisplayOf(processDisplay, this.ctx.target.chatType);
    // Without a web base the card has no link to the full process: fall back to plain messages.
    this.kind = resolveProgressKind(display, this.ctx.base, this.ctx.session.features.edit);
    if (display !== "off") this.display = display;
    if (this.kind !== "off" && row.progress_run_id !== null) {
      this.messageId = row.progress_message_id;
      this.milestoneAt = row.milestone_at?.getTime() ?? null;
      this.reposted = row.progress_reposted;
      await this.rebuildProgress(row.progress_run_id, row.progress_final);
    }
  }

  /** Whether a final progress edit landed and awaits recording on the next `advance`. */
  isFinalPending(): boolean {
    return this.finalPending;
  }

  /** Clears `finalPending` after a conditional `advance` persisted `progress_final`. */
  clearFinalPending(): void {
    this.finalPending = false;
  }

  /** Marks the running progress card dirty when a step retries and drops its streamed line. */
  onStepResetDelta(runId: string): void {
    if (this.kind === "card" && this.state?.runId === runId && this.state.endedAt === undefined) {
      this.dirty = true;
    }
  }

  /** Marks the running detailed progress card dirty when streamed text updates its status line. */
  onTextDelta(runId: string): void {
    if (
      this.kind === "card" &&
      this.display === "detailed" &&
      this.state?.runId === runId &&
      this.state.endedAt === undefined
    ) {
      this.dirty = true;
    }
  }

  /** Rethrows a retryable edit error still pending when the delivery loop is about to exit idle. */
  throwIfPendingRetry(): void {
    if (this.dirty && this.retryError !== undefined) throw this.retryError;
  }

  /**
   * The progress side of an event on a `card` / `plain` delivery. True when the event is fully
   * handled here (narration, the answer, a handoff, a pinned card); false hands it on to the usual
   * handling (blocking cards, files, run ends) after the progress card took its part.
   */
  async handleEvent(e: ConversationEvent): Promise<boolean> {
    if (e.type === "run_started") {
      // A manual compaction run has no steps and no answer: no progress for it.
      if (e.runId === null || e.payload.trigger === "compact") return false;
      await this.startProgress(e.runId, e.seq, e.createdAt);
      return true;
    }
    const prev = this.state;
    if (prev === undefined || prev.endedAt !== undefined) return false;
    if (e.runId !== null && e.runId !== prev.runId) return false;
    const next = await this.reduce(prev, e);
    this.state = next;
    if (next !== prev) this.dirty = true;
    switch (e.type) {
      case "assistant_message": {
        // The step's streamed text is over (its status line falls back to the narration).
        this.draft.markFinalized(e.runId, e.payload.step);
        // Narration (spec §1.1) shows only as the card's status line; thinking is never sent.
        if (hasToolCall(e.payload.content)) return true;
        await this.answer(e.seq, e.runId, e.payload.step, e.payload.content);
        return true;
      }
      case "tool_result":
        // A handoff is a pending action (sent merged after the answer): the card shows it now.
        if (e.payload.view?.kind === "handoff") await this.editProgress(e.seq);
        else if (next.pinnedVersion !== prev.pinnedVersion)
          await this.milestone(e.seq, e.createdAt);
        return true;
      case "approval_requested":
      case "question_asked":
      case "approval_decided":
      case "question_answered":
      case "subagent_waiting":
      case "subagent_finished":
        // A wait for a person starts or ends: at once; the blocking card itself follows as usual.
        if (next.state !== prev.state) await this.editProgress(e.seq);
        return false;
      case "run_finished":
      case "run_failed":
      case "run_aborted":
        // The event's usual handling follows (the failure message, closing a draft) and advances
        // past it: `last_seq` must not pass the event before what it owes has been sent.
        await this.endProgress(e.seq, true);
        return false;
      default:
        return false;
    }
  }

  /**
   * A run starts: an edit channel posts its progress card (a new message, so it notifies), a
   * channel without edits a start message. The card's id and run are written in the same advance
   * as the event, so a replica that takes over edits the same message.
   */
  private async startProgress(runId: string, seq: number, at: Date): Promise<void> {
    // The previous run's final edit may still be pending (throttled or failed retryably): it lands
    // now, with its end event's key, and is marked final, before this run's card takes over.
    if (this.state?.endedAt !== undefined) await this.flush(true);
    const s = initProgress(runId, at.toISOString());
    this.state = s;
    this.handoffsSent = 0;
    this.dirty = false;
    this.reposted = false;
    this.broken = false;
    this.retryError = undefined;
    this.endSeq = undefined;
    this.finalPending = false;
    this.milestoneAt = null;
    this.milestoneText = undefined;
    if (this.kind === "card") {
      const { messageId } = await this.ctx.send(
        this.progressMessage(s),
        idempotencyKey(`${this.ctx.conversationId}-progress-${runId}`),
      );
      this.lastEditAt = Date.now();
      await this.ctx.advance(seq, { progress: { messageId, runId } });
      this.messageId = messageId;
      return;
    }
    // `brief` on a channel without edits: no start message, only the answer and what blocks.
    if (this.display === "detailed") {
      await this.ctx.send({ text: phrase("runStarted", this.ctx.locale) }, this.ctx.key(seq));
    }
    await this.ctx.advance(seq, { progress: { messageId: null, runId } });
    this.messageId = null;
  }

  /**
   * The answer (a step without a tool call): one new message with the whole text, then the run's
   * handoff links not sent yet, merged into one message, and one advance past both. A draft left by
   * a job without the card (the setting changed mid-run) is finished as before.
   */
  private async answer(
    seq: number,
    runId: string | null,
    step: number,
    content: { type: string; text?: string }[],
  ): Promise<void> {
    let sent = false;
    if (this.draft.hasDraft()) {
      await this.draft.finalize(this.ctx, runId, step, content, seq);
    } else {
      const text = content
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      if (text.trim() !== "") {
        await this.ctx.send({ text }, this.ctx.key(seq));
        sent = true;
      }
    }
    if (await this.sendHandoffs(seq)) sent = true;
    if (sent) await this.ctx.advance(seq);
  }

  /** The run's handoff links not sent yet, as one message; false when there are none. */
  private async sendHandoffs(seq: number): Promise<boolean> {
    const links = this.state?.pending.slice(this.handoffsSent) ?? [];
    if (links.length === 0) return false;
    await this.ctx.send(handoffsMessage(links, this.ctx.locale), this.ctx.key(seq, "-handoffs"));
    this.handoffsSent += links.length;
    return true;
  }

  /**
   * The pinned card changed: the progress card shows it at once; a channel without edits gets its
   * text as a milestone message, unless the last one is at most a minute older (by the events' log
   * times, so a replica that takes over decides the same; `milestone_at` is in PG).
   */
  private async milestone(seq: number, at: Date): Promise<void> {
    if (this.kind === "card") {
      await this.editProgress(seq);
      return;
    }
    // `brief`: no milestones on a channel without edits.
    if (this.display !== "detailed") return;
    const pinned = this.state?.pinned;
    if (pinned === undefined) return;
    const t = at.getTime();
    if (this.milestoneAt !== null && t - this.milestoneAt <= MILESTONE_INTERVAL_MS) return;
    await this.ctx.send({ text: pinned }, this.ctx.key(seq, "-milestone"));
    await this.ctx.advance(seq, { milestoneAt: at });
    this.milestoneAt = t;
    this.milestoneText = pinned;
  }

  /**
   * The run ended. A run that finished with no answer after its last narration gets that
   * narration as its answer message (process blocks spec §10 Execution rulings), with the handoff
   * links an answer takes along. Then the card is edited down to its finished form, and once that
   * edit is done (or refused for good) `progress_final` is set in the advance past the end event,
   * so a later job leaves the card alone. A channel without edits gets, in `detailed`, the pinned
   * text as a trailing milestone when the last one sent differs (a change the minute throttle
   * held back), and the handoff links no answer took along (a run that failed or stopped first).
   */
  private async endProgress(seq: number, handledNext = false): Promise<void> {
    const s = this.state;
    const promoted = s === undefined ? undefined : promotedAnswer(s);
    let sent = false;
    if (
      this.kind === "plain" &&
      this.display === "detailed" &&
      s?.pinned !== undefined &&
      s.pinned !== this.milestoneText
    ) {
      await this.ctx.send({ text: s.pinned }, this.ctx.key(seq, "-milestone"));
      this.milestoneText = s.pinned;
      sent = true;
    }
    if (promoted !== undefined) {
      await this.ctx.send({ text: promoted }, this.ctx.key(seq, "-answer"));
      sent = true;
    }
    if (this.kind === "card") {
      if (promoted !== undefined && (await this.sendHandoffs(seq))) sent = true;
      this.endSeq = seq;
      if (await this.editProgress(seq)) {
        // The final mark is written by the advance that passes the event.
        if (handledNext) this.finalPending = true;
        else await this.ctx.advance(seq, { progressFinal: true });
      } else if (sent && !handledNext) await this.ctx.advance(seq);
      return;
    }
    if (await this.sendHandoffs(seq)) sent = true;
    if (sent && !handledNext) await this.ctx.advance(seq);
  }

  /** Folds one event into the state; a step's tool labels are looked up first. */
  private async reduce(s: ProgressState, e: ConversationEvent): Promise<ProgressState> {
    if (e.type === "assistant_message") {
      const keys = e.payload.content.flatMap((b) =>
        b.type === "tool_call" && !this.toolInfos.has(b.name) ? [b.name] : [],
      );
      if (keys.length > 0) {
        const infos = await toolInfo(
          { db: this.ctx.d.db, registry: this.ctx.d.registry },
          this.ctx.session.row.orgId,
          keys,
        );
        for (const k of keys) {
          this.toolInfos.set(
            k,
            infos.find((i) => i.key === k),
          );
        }
      }
    }
    return reduceProgress(s, e, (key, input) => this.stepLabel(key, input), this.ctx.base);
  }

  /** A step as the approval card names a call: the tool's title and key argument, redacted. */
  private stepLabel(key: string, input: unknown): string {
    const info = this.toolInfos.get(key);
    const line = callSummary(
      { summary: null, input },
      info,
      this.ctx.locale,
      this.ctx.session.redact,
    );
    return line !== "" ? line : (info?.tool ?? key);
  }

  /** Finds the `run_started` sequence number for `runId` in this conversation. */
  private async findRunStartSeq(runId: string): Promise<number | undefined> {
    // org-filter: this.ctx.conversationId is the channel delivery job's org-scoped conversation
    const start = await this.ctx.d.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", this.ctx.conversationId)
      .where("run_id", "=", runId)
      .where("type", "=", "run_started")
      .executeTakeFirst();
    return start ? Number(start.seq) : undefined;
  }

  /** Replays one historical event into the rebuild accumulator for `runId`. */
  private async replayEvent(acc: RebuildAcc, runId: string, e: ConversationEvent): Promise<void> {
    if (e.type === "run_started") {
      if (e.runId === runId) acc.state = initProgress(runId, e.createdAt.toISOString());
      return;
    }
    if (acc.state === undefined || acc.state.endedAt !== undefined) return;
    const before = acc.state;
    const next = await this.reduce(before, e);
    acc.state = next;
    if (next.endedAt !== undefined) this.endSeq = e.seq;
    const answered =
      e.type === "assistant_message" && e.runId === runId && !hasToolCall(e.payload.content);
    const ended =
      next.endedAt !== undefined && (this.kind === "plain" || promotedAnswer(next) !== undefined);
    if (answered || ended) acc.handoffs = next.pending.length;
    if (next.pinnedVersion !== before.pinnedVersion && e.type === "tool_result") {
      const t = e.createdAt.getTime();
      if (acc.milestoneAt === null || t - acc.milestoneAt > MILESTONE_INTERVAL_MS) {
        acc.milestoneAt = t;
        acc.milestoneText = next.pinned;
      }
    }
    if (next.endedAt !== undefined && next.pinned !== undefined) acc.milestoneText = next.pinned;
  }

  /**
   * Rebuilds the state of the run whose card this delivery edits (`progress_run_id`) by folding
   * its events from its `run_started` up to `last_seq`, so a job on any replica continues the same
   * card. The handoff links an answer took along count as sent.
   */
  private async rebuildProgress(runId: string, final: boolean): Promise<void> {
    const startSeq = await this.findRunStartSeq(runId);
    if (startSeq === undefined) return;
    const acc: RebuildAcc = {
      state: undefined,
      handoffs: 0,
      // The milestones a channel without edits sent follow from the log times alone: replayed here.
      milestoneAt: null,
      milestoneText: undefined,
    };
    let after = startSeq - 1;
    let done = false;
    while (!done) {
      const evs = await this.ctx.d.eventLog.readAfter(this.ctx.conversationId, after, PAGE);
      done = evs.length < PAGE;
      for (const e of evs) {
        // Later events are delivered by this job as usual.
        if (e.seq > this.ctx.seen) {
          done = true;
          break;
        }
        after = e.seq;
        await this.replayEvent(acc, runId, e);
      }
    }
    this.state = acc.state;
    this.handoffsSent = acc.handoffs;
    this.milestoneText = acc.milestoneText;
    // One refresh: a previous job may have died (or failed retryably) before its edit; an ended
    // run's card only while its final edit may not have landed.
    this.dirty = acc.state !== undefined && !(acc.state.endedAt !== undefined && final);
  }

  /** The progress card message for the state, with the step being streamed as its status line. */
  private progressMessage(s: ProgressState): OutboundMessage {
    const streamed = this.draft.streamedStatusLine(s.runId);
    const card = progressCard(streamed !== undefined ? { ...s, status: streamed } : s, {
      base: this.ctx.base as string,
      conversationId: this.ctx.conversationId,
      locale: this.ctx.locale,
      mode: this.display,
      now: Date.now(),
    });
    return progressCardMessage(this.ctx.session.features, card, this.ctx.locale);
  }

  /**
   * Edits the progress card to the current state (`seq`: the event that changed it, for the
   * idempotency key; none for a throttled refresh). True when the card needs nothing more for
   * this state: the edit landed, or the platform refused it for good. A retryable failure (rate
   * limit, network) leaves the card dirty for the next interval instead of failing the job, so
   * blocking cards and the answer still go out. A rejected edit (message too old, content
   * refused) of a running card posts the card again once per run, recording the new message's id
   * and the re-post (`progress_reposted`) in one write; after that, and always for an ended
   * card, a rejection leaves the card as it is. The re-post's idempotency key derives from the
   * rejected message, so a job that re-posts the same rejected card again (the first one died
   * before its write) reuses it.
   */
  private async editProgress(seq: number | undefined): Promise<boolean> {
    const s = this.state;
    if (this.kind !== "card" || s === undefined || this.messageId === null) return true;
    if (this.broken) return true;
    this.dirty = false;
    this.lastEditAt = Date.now();
    const message = this.progressMessage(s);
    const key = seq === undefined ? undefined : this.ctx.key(seq, "-progress");
    const rejected = this.messageId;
    try {
      try {
        await this.ctx.session.update(this.ctx.target, rejected, message, key, this.ctx.locale);
      } finally {
        // The next edit's interval counts from this one's completion (see DraftController.flush).
        this.lastEditAt = Date.now();
      }
      this.retryError = undefined;
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === "channel.provider_paused") throw err;
      if (!isChannelSendError(err) || err.retryable) {
        // The card catches up at the next interval; the delivery goes on.
        this.dirty = true;
        this.retryError = err instanceof Error ? err : new Error(String(err));
        this.ctx.d.log.warn("channel progress edit failed; retrying at the next interval", {
          conversationId: this.ctx.conversationId,
          error: this.ctx.redact(errMsg(err)),
        });
        return false;
      }
      if (!editRejected(err)) throw err;
      this.ctx.d.log.warn("channel progress edit rejected", {
        conversationId: this.ctx.conversationId,
        reposted: this.reposted,
        ended: s.endedAt !== undefined,
        error: this.ctx.redact(errMsg(err)),
      });
    }
    this.retryError = undefined;
    // An ended card is not worth a new message: the answer and any failure notice are out already.
    if (this.reposted || s.endedAt !== undefined) {
      this.broken = true;
      return true;
    }
    this.reposted = true;
    const { messageId } = await this.ctx.send(
      message,
      idempotencyKey(`${this.ctx.conversationId}-progress-${s.runId}-again-${rejected}`),
    );
    // Fenced like the draft id: only while this delivery still owns `last_seq` and the run.
    const r = await this.ctx.d.db
      .updateTable("channel_deliveries")
      .set({ progress_message_id: messageId, progress_reposted: true, updated_at: new Date() })
      .where("conversation_id", "=", this.ctx.conversationId)
      .where("last_seq", "=", String(this.ctx.persisted))
      .where("progress_run_id", "=", s.runId)
      .executeTakeFirst();
    if (r.numUpdatedRows === 0n) throw new DeliveryLostError();
    this.messageId = messageId;
    return true;
  }

  /**
   * A throttled refresh of the card: at most every `max(1s, features.minEditIntervalMs)`, like the
   * streaming draft; `force` ignores the interval (the job is about to end). An ended run's card
   * is dirty only when its final edit has not landed: it is edited with the end event's key, then
   * marked final (a write fenced like the re-post's).
   */
  async flush(force: boolean): Promise<void> {
    if (this.kind !== "card" || !this.dirty) return;
    const interval = Math.max(DRAFT_INTERVAL_MS, this.ctx.session.features.minEditIntervalMs ?? 0);
    if (!force && Date.now() - this.lastEditAt < interval) return;
    const s = this.state;
    if (s?.endedAt === undefined) {
      await this.editProgress(undefined);
      return;
    }
    if (!(await this.editProgress(this.endSeq))) return;
    const r = await this.ctx.d.db
      .updateTable("channel_deliveries")
      .set({ progress_final: true, updated_at: new Date() })
      .where("conversation_id", "=", this.ctx.conversationId)
      .where("last_seq", "=", String(this.ctx.persisted))
      .where("progress_run_id", "=", s.runId)
      .executeTakeFirst();
    if (r.numUpdatedRows === 0n) throw new DeliveryLostError();
  }
}
