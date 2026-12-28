import type { ConversationBusMessage } from "../../conversations/event-log.js";
import { idempotencyKey } from "../jobs.js";
import { phrase } from "../phrases.js";
import { statusLine } from "../progress.js";
import {
  closingPhraseKey,
  closingText,
  DeliveryLostError,
  type DeliveryTransport,
  DRAFT_INTERVAL_MS,
  type DraftClosing,
  editRejected,
  errMsg,
  type StreamingText,
} from "./types.js";

/**
 * Manages streaming text accumulation, throttled draft creation/edits, and draft finalization or
 * closing for one outbound delivery job.
 */
export class DraftController {
  /** Current draft message id (from PG `draft_message_id`) and its step key (unknown on reload). */
  private draftId: string | null = null;
  private draftKey: string | undefined;
  /** Text currently displayed in the draft (unknown when restored from PG). */
  private draftText: string | undefined;
  private lastDraftAt = 0;
  private streaming: StreamingText | undefined;
  private dirty = false;
  /**
   * The platform rejected an edit of the draft for good: it is not edited again, and the final
   * text goes out as a new message (Ruling A22).
   */
  private draftBroken = false;
  /** Finished steps: deltas arriving later are dropped. */
  private readonly finalized = new Set<string>();

  /** Restores the persisted draft id at the start of a delivery job. */
  init(draftId: string | null): void {
    this.draftId = draftId;
  }

  /** Whether a live draft message is currently tracked. */
  hasDraft(): boolean {
    return this.draftId !== null;
  }

  /** Syncs in-memory draft state after a conditional `advance` updates `draft_message_id`. */
  onDraftAdvanced(draft: string | null): void {
    this.draftId = draft;
    if (draft === null) {
      this.draftKey = undefined;
      this.draftText = undefined;
    }
  }

  /** Marks a step finalized so late deltas for it are ignored, and clears its streaming buffer. */
  markFinalized(runId: string | null, step: number): string {
    const key = `${runId}:${step}`;
    this.finalized.add(key);
    if (this.streaming?.key === key) {
      this.streaming = undefined;
      this.dirty = false;
    }
    return key;
  }

  /** Returns the current streamed status line for `runId`, if a complete unfinalized stream exists. */
  streamedStatusLine(runId: string): string | undefined {
    const cur = this.streaming;
    if (!cur?.complete) return undefined;
    if (!cur.key.startsWith(`${runId}:`) || this.finalized.has(cur.key)) return undefined;
    return statusLine(cur.text);
  }

  /**
   * Accumulates a streamed delta received from the bus: only text received from offset 0
   * accumulates; deltas are not logged and do not advance the delivery. Returns what kind of
   * update happened so the progress card can refresh its status line when active.
   */
  onDelta(
    m: Extract<ConversationBusMessage, { kind: "delta" }>,
    canEdit: boolean,
  ): "step_reset" | "text" | "none" {
    if (!canEdit) return "none";
    const key = `${m.runId}:${m.step}`;
    if (this.finalized.has(key)) return "none";
    if (m.delta === "step_reset") {
      // Step retried: prior text is discarded; the next attempt starts again from offset 0.
      this.streaming = { key, text: "", complete: false };
      return "step_reset";
    }
    if (m.delta !== "text" || m.text === undefined) return "none";
    const cur = this.streaming?.key === key ? this.streaming : undefined;
    if (m.offset === 0) {
      this.streaming = { key, text: m.text, complete: true };
    } else if (cur?.complete && m.offset === cur.text.length) {
      cur.text += m.text;
    } else {
      this.streaming = { key, text: cur?.text ?? "", complete: false };
      return "none";
    }
    this.dirty = true;
    return "text";
  }

  /**
   * Sends the initial draft when text first arrives (persisting its message id before continuing),
   * then edits it at most every `max(1s, features.minEditIntervalMs)`.
   */
  async flush(ctx: DeliveryTransport): Promise<void> {
    const cur = this.streaming;
    if (!cur?.complete || !this.dirty || cur.text.trim() === "") return;
    if (this.draftId !== null && this.draftKey !== undefined && this.draftKey !== cur.key) return;
    const now = Date.now();
    if (this.draftId === null) {
      const { messageId } = await ctx.send(
        { text: cur.text },
        idempotencyKey(`${ctx.conversationId}-draft-${cur.key}`),
      );
      const r = await ctx.d.db
        .updateTable("channel_deliveries")
        .set({ draft_message_id: messageId, updated_at: new Date() })
        .where("conversation_id", "=", ctx.conversationId)
        .where("last_seq", "=", String(ctx.persisted))
        .executeTakeFirst();
      if (r.numUpdatedRows === 0n) throw new DeliveryLostError();
      this.draftId = messageId;
      this.draftKey = cur.key;
    } else {
      if (this.draftBroken) return;
      const interval = Math.max(DRAFT_INTERVAL_MS, ctx.session.features.minEditIntervalMs ?? 0);
      if (now - this.lastDraftAt < interval) return;
      try {
        await ctx.session.update(
          ctx.target,
          this.draftId,
          { text: cur.text },
          undefined,
          ctx.locale,
        );
      } catch (err) {
        if (!editRejected(err)) throw err;
        // An edit rejected midway: the draft is not edited again, and the final text goes out anew.
        this.draftBroken = true;
        this.dirty = false;
        return;
      }
      this.draftKey = cur.key;
    }
    this.draftText = cur.text;
    // Counted from completion, not from the decision: the platform then receives consecutive
    // edits at least the interval apart however long the previous one took to arrive.
    this.lastDraftAt = Date.now();
    this.dirty = false;
  }

  /**
   * Rewrites a hanging draft according to {@link closingText} (`none` leaves it unchanged) without
   * advancing `last_seq`. Returns false when no draft is active.
   */
  async markDraft(ctx: DeliveryTransport, seq: number, how: DraftClosing): Promise<boolean> {
    if (this.draftId === null) return false;
    this.streaming = undefined;
    this.dirty = false;
    if (how !== "none" && ctx.session.features.edit) {
      const text = closingText(this.draftText, how, ctx.locale);
      if (text !== undefined) {
        if (this.draftBroken) {
          // The draft can no longer be edited: send the notice as a new message instead of dropping it.
          const marker = phrase(closingPhraseKey(how), ctx.locale);
          await ctx.send({ text: marker }, ctx.key(seq, `-close-${how}`));
        } else {
          await ctx.session.update(
            ctx.target,
            this.draftId,
            { text },
            ctx.key(seq, `-close-${how}`),
            ctx.locale,
          );
        }
      }
    }
    return true;
  }

  /** Closes a hanging draft (see {@link markDraft}) and clears its draft id in PG. */
  async closeDraft(ctx: DeliveryTransport, seq: number, how: DraftClosing): Promise<boolean> {
    if (!(await this.markDraft(ctx, seq, how))) return false;
    await ctx.advance(seq, { draft: null });
    return true;
  }

  /** Finalizes an `assistant_message` with its complete text (editing the draft or sending anew). */
  async finalize(
    ctx: DeliveryTransport,
    runId: string | null,
    step: number,
    content: { type: string; text?: string }[],
    seq: number,
  ): Promise<void> {
    const key = this.markFinalized(runId, step);
    const text = content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    const useDraft =
      this.draftId !== null &&
      ctx.session.features.edit &&
      (this.draftKey === undefined || this.draftKey === key);
    if (text.trim() === "") {
      // A draft was sent, yet the finalized step has no text (e.g. a retry only called a tool):
      // keep the draft text as-is and only clear the draft id.
      if (useDraft) await this.closeDraft(ctx, seq, "none");
      return;
    }
    if (useDraft && !this.draftBroken) {
      try {
        await ctx.session.update(
          ctx.target,
          this.draftId as string,
          { text },
          ctx.key(seq),
          ctx.locale,
        );
      } catch (err) {
        if (!editRejected(err)) throw err;
        // The draft's edit was rejected (too old to edit, content refused): the whole text goes
        // out as a new message, not counted as a poison event.
        ctx.d.log.warn("channel draft edit rejected; sending the final text as a new message", {
          conversationId: ctx.conversationId,
          error: ctx.redact(errMsg(err)),
        });
        await ctx.send({ text }, ctx.key(seq));
      }
    } else {
      await ctx.send({ text }, ctx.key(seq));
    }
    await ctx.advance(seq, { draft: null });
  }
}
