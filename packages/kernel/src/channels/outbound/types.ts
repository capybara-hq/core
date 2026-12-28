import {
  type ChannelCard,
  type ChannelTarget,
  isChannelSendError,
  type Logger,
  type OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { ConversationBusMessage, EventLog } from "../../conversations/event-log.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { recipientLocale } from "../../conversations/message-context.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { BlobsService } from "../../files/blobs.service.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { Lease } from "../../runtime/conversation-lock.js";
import type { StreamBus } from "../../runtime/stream.js";
import type { ApprovalsService } from "../../tools/approvals.service.js";
import type { QuestionsService } from "../../tools/questions.service.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { ChannelConnections, ChannelOutboundSession } from "../connections.service.js";
import type { FileSlots } from "../file-delivery.js";
import { type ChannelLocale, phrase } from "../phrases.js";
import type { ProgressState } from "../progress.js";

/**
 * Decides what to do when the delivery lock is already held:
 * - holder missing (just released) -> retry acquiring once;
 * - held by an earlier crashed/stalled attempt of this same job -> requeue with delay until expiry;
 * - held by another job -> drop (the holder will read new events and re-check on exit).
 */
export function busyLockAction(holder: string | null, owner: string): "retry" | "requeue" | "drop" {
  if (holder === null) return "retry";
  return holder.startsWith(owner) ? "requeue" : "drop";
}

/**
 * How a hanging draft is closed: failed runs append a failure note, aborted runs append "stopped",
 * and `none` leaves the draft text untouched while clearing its draft id.
 */
export type DraftClosing = "loop" | "failed" | "stopped" | "none";

/** Maps a non-empty draft closing mode to its localized phrase key. */
export function closingPhraseKey(
  how: Exclude<DraftClosing, "none">,
): "runLoop" | "runFailed" | "runStopped" {
  if (how === "loop") return "runLoop";
  if (how === "failed") return "runFailed";
  return "runStopped";
}

/**
 * Text written when closing a draft: `loop` / `failed` / `stopped` produce
 * "<prior text>\n\n<marker>" (or only "<marker>" when prior text is unknown/blank);
 * `none` returns undefined (keep the draft as-is, only clear the draft id).
 */
export function closingText(
  prior: string | undefined,
  how: DraftClosing,
  locale: ChannelLocale,
): string | undefined {
  if (how === "none") return undefined;
  const marker = phrase(closingPhraseKey(how), locale);
  return prior?.trim() ? `${prior}\n\n${marker}` : marker;
}

/**
 * Per-conversation mutual-exclusion delivery lock (Redis key prefix; value is `<job id>.<random>`,
 * TTL = `runtime.jobLockMs`).
 */
export const DELIVER_LOCK_PREFIX = "capk:channel-deliver:";

/**
 * Minimum interval between draft edits in milliseconds; a channel declaring a larger
 * `features.minEditIntervalMs` takes precedence.
 */
export const DRAFT_INTERVAL_MS = 1000;

/**
 * A channel without edits gets a milestone message (the pinned card's text) at most this often per
 * run (process blocks spec §10.4); measured between the events' log times, so every replica decides
 * the same.
 */
export const MILESTONE_INTERVAL_MS = 60_000;

/** How often an idle delivery loop re-checks whether to exit or flush pending edits. */
export const IDLE_POLL_MS = 500;

/** Delay before requeueing when the delivery lock was lost or held by this job's prior attempt. */
export const LOCK_BUSY_DELAY_MS = 1000;

/** Delay when the connection's plugin is not loaded on this replica (rolling upgrade handoff). */
export const PLUGIN_PENDING_DELAY_MS = 5000;

/** Maximum time a job waits for an unloaded plugin before being dropped (later events re-enqueue). */
export const PLUGIN_PENDING_MAX_MS = 3_600_000;

/** Number of non-retryable failures on the same event before skipping it (Ruling A14). */
export const POISON_FAILURES = 3;

/** Exponential backoff parameters when the platform provides no `retryAfterMs`. */
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

/** Event-log catch-up page size. */
export const PAGE = 200;

/**
 * How a delivery failure starts in a connection's `last_error`: the connection holding again does
 * not clear it (the supervisor clears only the connect failures it recovered from).
 */
export const DELIVERY_ERROR_PREFIX = "delivery failed: ";

/** Maximum length of `last_error` (same cap as gateway leader election). */
export const MAX_ERROR_CHARS = 1000;

/**
 * Retryable delivery failure carrying a redacted description and optional platform retry delay for
 * BullMQ backoff and final-attempt error recording.
 */
export class RetryableDeliveryError extends Error {
  override name = "RetryableDeliveryError";
  constructor(
    readonly connectionId: string,
    message: string,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
  }
}

/**
 * Delivery progress was advanced by another instance (after a lost lock): stop immediately and
 * hand the job back.
 */
export class DeliveryLostError extends Error {
  override name = "DeliveryLostError";
}

/** The replica stops while a delivery waits for a file slot: the job is handed back as it is. */
export class DeliveryShutdownError extends Error {
  override name = "DeliveryShutdownError";
}

export type ArtifactCreated = Extract<ConversationEvent, { type: "artifact_created" }>;
export type ArtifactPayload = ArtifactCreated["payload"];

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * A draft or progress edit was rejected non-retryably by the platform (excluding `auth` and
 * `target_gone`, where posting a new message would also fail).
 */
export const editRejected = (e: unknown): boolean =>
  isChannelSendError(e) && !e.retryable && e.reason !== "auth" && e.reason !== "target_gone";

export function isBusMessage(m: unknown): m is ConversationBusMessage {
  if (typeof m !== "object" || m === null) return false;
  const k = (m as { kind?: unknown }).kind;
  if (k === "events") return typeof (m as { toSeq?: unknown }).toSeq === "number";
  return k === "delta" && typeof (m as { runId?: unknown }).runId === "string";
}

export const hasToolCall = (content: readonly { type: string }[]): boolean =>
  content.some((b) => b.type === "tool_call");

/** One `bind` card per handoff link, in one message (process blocks spec §6.2). */
export function handoffsMessage(
  links: ProgressState["pending"],
  locale: ChannelLocale,
): OutboundMessage {
  const cards: ChannelCard[] = links.map((p) => {
    const text = p.titles?.[locale] ?? p.text;
    return { kind: "bind", purpose: "open", text, url: p.url };
  });
  return { text: phrase("handoffs", locale).replace("{n}", String(cards.length)), cards };
}

/**
 * The language of the kernel text a conversation's IM thread gets (cards, notices; maintainer
 * decision 2026-11-08: in IM, language is per person). The person who triggered the run speaks:
 * the `locale` recorded on the conversation's latest `user_message` at or before `uptoSeq`, which
 * already follows the order IM language, latest web message language, org language
 * (`readMessageContext`). In a group thread that is whoever wrote last, i.e. the requester of the
 * approvals and questions that follow. A message without one (a sub-agent's task): its author's
 * language by {@link recipientLocale}; no user message at all: the conversation owner's.
 * Read from PG, so any replica derives the same value.
 */
export async function conversationLocale(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
  uptoSeq: number,
): Promise<ChannelLocale> {
  // org-filter: conversationId was resolved in orgId by the channel delivery or caller
  const m = await db
    .selectFrom("conversation_events")
    .select([
      sql<string | null>`payload->>'locale'`.as("locale"),
      sql<string | null>`payload->>'authorAccountId'`.as("author"),
    ])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "user_message")
    .where("seq", "<=", String(uptoSeq))
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (m?.locale === "zh" || m?.locale === "en") return m.locale;
  let accountId = m?.author ?? null;
  if (accountId === null) {
    const c = await db
      .selectFrom("conversations")
      .select("account_id")
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    accountId = c?.account_id ?? null;
  }
  return recipientLocale(db, { orgId, accountId });
}

/** BullMQ backoff: honors the platform's retry delay when given, otherwise exponential backoff. */
export function deliverBackoff(attemptsMade: number, err?: Error): number {
  if (err instanceof RetryableDeliveryError && err.retryAfterMs !== undefined) {
    return Math.min(BACKOFF_MAX_MS, Math.max(0, err.retryAfterMs));
  }
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attemptsMade - 1));
}

/** One `last_seq` advance of a delivery. */
export interface DeliveryAdvance {
  conversationId: string;
  /** The `last_seq` this delivery wrote last: the update applies only while it is still there. */
  persisted: number;
  seq: number;
  draft?: string | null;
  /**
   * A run's progress message was posted (null: a channel without edits, which posts none): its id
   * and run are recorded, the milestone time and the re-post flag cleared (process blocks spec
   * §6.3).
   */
  progress?: { messageId: string | null; runId: string };
  /** A milestone message was sent: the log time of its event. */
  milestoneAt?: Date;
  /** The ended run's card got its final edit (or was refused it for good). */
  progressFinal?: true;
  card?: {
    kind: "approval" | "question";
    id: string;
    messageId: string;
    connectionId: string;
    target: ChannelTarget;
  };
}

/** Optional metadata passed to {@link DeliveryTransport.advance}. */
export interface DeliveryAdvanceOpts {
  draft?: string | null;
  progress?: { messageId: string | null; runId: string };
  milestoneAt?: Date;
  progressFinal?: true;
  card?: { kind: "approval" | "question"; id: string; messageId: string };
}

/** Transactional persistence callbacks implemented by `ChannelOutbound`. */
export interface DeliveryWrites {
  advanceIn(a: DeliveryAdvance): Promise<boolean>;
  bindThreadIn(conversationId: string, messageId: string): Promise<ChannelTarget>;
  recordError(connectionId: string, message: string): Promise<void>;
}

/** What one delivery job reads and writes through. */
export interface DeliveryDeps {
  /** The context-aware kernel-schema handle (read at call time). */
  readonly db: KernelSchemaDb;
  bus: StreamBus;
  eventLog: Pick<EventLog, "readAfter">;
  connections: Pick<ChannelConnections, "outbound">;
  approvals: Pick<ApprovalsService, "describe">;
  /** Tool titles and key arguments for an approval card without a summary. */
  registry: Pick<ToolRegistry, "builtinSpecs" | "extensionToolSpecs">;
  questions: Pick<QuestionsService, "forCall">;
  config: Pick<KernelConfigService, "get">;
  log: Pick<Logger, "error" | "warn" | "info">;
  /**
   * Conversation files are read from their blobs under the connection's org (spec §4.7; file
   * library spec §4), with the recorded size and etag checked.
   */
  blobs: Pick<BlobsService, "open">;
  /** At most `channels.fileConcurrency` file reads and uploads at once in this process (§4.2). */
  fileSlots: FileSlots;
  /**
   * Conditional `last_seq` advance, scheduled group run thread binding, and connection `last_error`
   * recording (e.g. a file refused by the platform).
   */
  writes: DeliveryWrites;
}

/**
 * Outcome of one delivery job:
 * - `done`: completed normally (`seen` is the last processed seq for post-lock re-check; omitted
 *   when there is no active destination to deliver to);
 * - `stopped`: non-retryable failure (re-check only when newer events arrived during this attempt,
 *   never immediately retrying the same event);
 * - `lost`: lock lost or progress advanced by another replica;
 * - `shutdown`: replica shutting down;
 * - `pending`: plugin not loaded on this replica (requeue with delay);
 * - `changed`: connection updated mid-delivery (enqueue follow-up with a fresh outbound session).
 * Disabled or deleted connections end as `done` without `seen` (no follow-up).
 * `error` carries the redacted failure message to record on `channel_connections.last_error`.
 */
export type DeliveryOutcome = (
  | { kind: "done"; seen?: number }
  | { kind: "stopped" }
  | { kind: "lost" }
  | { kind: "shutdown" }
  | { kind: "pending" }
  | { kind: "changed" }
) & {
  error?: { connectionId: string; message: string };
  /** The chat is gone (`target_gone` / `auth`): the run whose event failed (automations §8). */
  gone?: { runId: string | null };
};

/** Text currently streaming for one step (drafts are sent only when received from offset 0). */
export interface StreamingText {
  key: string;
  text: string;
  /** Received in full from the first character of this attempt of the step. */
  complete: boolean;
}

/**
 * How a delivery shows a run's process (process blocks spec §6.2): `card` = one progress message
 * per run, edited in place (an edit channel, `detailed` / `brief`); `plain` = a start message and
 * milestone messages (a channel without edits); `off` = streaming draft and messages.
 */
export type ProgressKind = "card" | "plain" | "off";

/**
 * Narrow transport interface exposed by `Delivery` to its card, file, draft, and progress helpers.
 */
export interface DeliveryTransport {
  readonly d: DeliveryDeps;
  readonly conversationId: string;
  readonly lease: Lease;
  readonly stopping: AbortSignal;
  readonly session: ChannelOutboundSession;
  readonly target: ChannelTarget;
  readonly locale: ChannelLocale;
  readonly base: string | undefined;
  readonly seen: number;
  readonly persisted: number;
  readonly threadPending: boolean;
  product(): string;
  key(seq: number, suffix?: string): string;
  redact(s: string): string;
  send(message: OutboundMessage, idempotencyKey: string): Promise<{ messageId: string }>;
  advance(seq: number, opts?: DeliveryAdvanceOpts): Promise<void>;
  recordCard(kind: "approval" | "question", id: string): Promise<void>;
}
