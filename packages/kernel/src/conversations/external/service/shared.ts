import { randomUUID } from "node:crypto";
import {
  type ConversationTarget,
  type ConversationTargetCall,
  type ConversationTargetInfo,
  EXTERNAL_EVENT_LIMITS,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { ExternalRef } from "../../../db/kernel-schema.js";
import {
  issuePersonHandle,
  type PersonHandleScope,
  revokePersonHandle,
} from "../../../device-access/person-handles.js";
import { ApiError } from "../../../errors.js";
import type { PointProvider } from "../../../extensions/point-defaults.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import {
  currentExternalCallCorrelation,
  withExternalCallCorrelation,
} from "../../../infra/logging/refusal-diagnostics.js";
import { EXTERNAL_CALL_OPTS } from "../../../infra/outbox/job-options.js";
import { linkSignals } from "../../../linked-signal.js";
import type { KernelLogger } from "../../../log.js";
import { untilAborted } from "../../../until-aborted.js";
import { ConversationTargetInfoSchema } from "../external.schemas.js";

/** The longest title an external conversation takes from its first prompt (characters). */
export const EXTERNAL_TITLE_CHARS = 80;

/**
 * How old a conversation's next undelivered message may get before the stall sweep owes its
 * delivery again (a lost job, or one whose retries ran out before its cursor moved): well past
 * one call's budget ({@link EXTERNAL_CALL_TIMEOUT_MS}), so a call still running is not owed twice.
 */
export const EXTERNAL_STALL_MS = 5 * 60_000;

/**
 * The least budget of a delivered call (`start`, `send`, `answer`, `deleted`): the provider may
 * start a host service on the person's machine, whose owner may take up to 90 s to answer the
 * dialog there. The call's budget is the larger of this and `tools.timeoutMs`; `targets()` and
 * `stop` keep `tools.timeoutMs`.
 */
export const EXTERNAL_CALL_TIMEOUT_MS = 130_000;

/** Stalled conversations owed again per sweep (the next sweep takes the rest). */
export const STALL_BATCH = 1_000;

/**
 * The delivery cursor of a conversation whose `start` was dropped after its retries. Only the
 * kernel writes the cursor, so an extension's own `ended` during the start never reads as a
 * dropped start.
 */
export const START_DROPPED_SEQ = -1;

/** The lifetime of a delivery lock without renewal (renewed while held). */
export const DELIVERY_LOCK_TTL_MS = 30_000;

/**
 * Whether the conversation's `start` was dropped (its cursor is {@link START_DROPPED_SEQ}).
 * Nothing is delivered to it any more but its `deleted`, and the person's sends are refused.
 */
export const startDropped = (c: { external_delivered_seq: string }): boolean =>
  Number(c.external_delivered_seq) === START_DROPPED_SEQ;

/**
 * A message to a target is stored as an `external_user_message`, whose text has the external
 * event limit ({@link EXTERNAL_EVENT_LIMITS}.textBytes, UTF-8): a longer one is refused up front.
 */
export function assertTextFits(text: string): void {
  if (Buffer.byteLength(text, "utf8") > EXTERNAL_EVENT_LIMITS.textBytes)
    throw new ApiError(
      "validation_failed",
      `A message to a local agent is at most ${EXTERNAL_EVENT_LIMITS.textBytes} bytes (UTF-8); shorten it or send it in parts`,
      [{ path: ["text"], message: `over ${EXTERNAL_EVENT_LIMITS.textBytes} bytes` }],
    );
}

export const notFound = () => new ApiError("conversation.not_found", "Conversation not found");

export const targetUnavailable = (why: string) =>
  new ApiError("conversation.target_unavailable", `The conversation target is unavailable: ${why}`);

export const targetDevice = (why: string) =>
  new ApiError("conversation.target_device", `No device for the conversation target: ${why}`);

export const externalEnded = () =>
  new ApiError(
    "conversation.external_ended",
    "The local agent never started this conversation; start a new one",
  );

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The idempotency key of a request's resolution: shared by `external_request_answered` and
 * `external_request_closed`, so one of them is written per request and the first one stands (an
 * answer after a close is refused, a close after an answer is a no-op).
 */
export const requestResolvedKey = (requestId: string): string => `external-answer:${requestId}`;

/** The lock the deliveries of one conversation's messages take turns on (no `:`). */
export const deliveryLockKey = (conversationId: string): string =>
  `external-calls-${conversationId}`;

/** The first prompt as a title: trimmed, cut to {@link EXTERNAL_TITLE_CHARS} characters. */
export const titleOf = (text: string): string | null => {
  const t = Array.from(text.trim()).slice(0, EXTERNAL_TITLE_CHARS).join("").trim();
  return t === "" ? null : t;
};

export interface LiveExternalRow {
  account_id: string;
  lastSeq: number;
  external_state: string;
  external_delivered_seq: string;
  device_id: string | null;
  project_path: string | null;
  external: ExternalRef | null;
}

/** Locks the live external conversation's row; returns its last event seq and delivery state. */
export async function lockLiveConversation(
  db: KernelDb,
  orgId: string,
  conversationId: string,
): Promise<LiveExternalRow> {
  const row = await db
    .selectFrom("conversations")
    .select([
      "account_id",
      "last_seq",
      "external_state",
      "external_delivered_seq",
      "device_id",
      "project_path",
      "external",
    ])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("kind", "=", "external")
    .where("deleted_at", "is", null)
    .where("archived_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  return { ...row, lastSeq: Number(row.last_seq) };
}

export interface ExternalUserMessagePayload {
  messageId: string;
  text: string;
  interrupt: boolean;
  localEnrollment?: string;
  undispatched?: boolean;
  stopPending?: boolean;
  localAuthority?: { modeId?: string; bindingId?: string; revision?: number };
}

// An older queued input can still have a live BullMQ retry. Do not let a later
// job's tail or a stall sweep cut across it. A lost retry remains recoverable
// once even the longest interval since the last closed refusal has elapsed.
const longestRetryMs = EXTERNAL_CALL_OPTS.backoff.delay * 2 ** (EXTERNAL_CALL_OPTS.attempts - 2);
export const recentSendRefusal = sql<boolean>`EXISTS (
  SELECT 1 FROM capybara.device_host_decisions refusal
  WHERE refusal.org_id=e.org_id AND refusal.conversation_id=e.conversation_id
    AND refusal.kind='message' AND refusal.turn_id=e.payload->>'messageId'
    AND refusal.closed_at > now() - ${longestRetryMs} * interval '1 millisecond'
    AND refusal.decision->>'outcome' IN ('unsent','tree_gone','placement_sealed','reconciliation_pending')
)`;

/** The `external_user_message` of `deliverySeq`, as the target receives it. */
export async function findUserMessage(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  deliverySeq: number,
  skipBackoff = false,
): Promise<ExternalUserMessagePayload | undefined> {
  const row = await db
    .selectFrom("conversation_events as e")
    .$if(skipBackoff, (q) => q.where(sql<boolean>`NOT ${recentSendRefusal}`))
    .select([
      "payload",
      sql<boolean>`EXISTS(SELECT 1 FROM capybara.local_stop_intents s
        WHERE s.org_id=e.org_id AND s.conversation_id=e.conversation_id AND s.pending_enrollment IS NOT NULL
          AND s.click_seq<e.seq)`.as("stopPending"),
      sql<boolean>`EXISTS(SELECT 1 FROM capybara.local_stop_intents s
       WHERE s.org_id=${orgId} AND s.conversation_id=${conversationId} AND s.message_seq=e.seq
         AND s.undispatched)`.as("undispatched"),
    ])
    .where("conversation_id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("type", "=", "external_user_message")
    .where(sql<number>`(payload->>'deliverySeq')::bigint`, "=", deliverySeq)
    .executeTakeFirst();
  if (!row) return;
  const message = row.payload as ExternalUserMessagePayload;
  if (row.stopPending && !row.undispatched) return { ...message, stopPending: true };
  return row.undispatched ? { ...message, undispatched: true } : message;
}

/** The targets of one provider's answer that parse, each key once. */
export function validTargets(
  log: KernelLogger,
  extension: string,
  raw: unknown,
): ConversationTargetInfo[] {
  if (!Array.isArray(raw)) throw new TypeError("targets() did not return an array");
  const out: ConversationTargetInfo[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const parsed = ConversationTargetInfoSchema.safeParse(t);
    if (!parsed.success || seen.has(parsed.data.key)) {
      log.warn("conversation target left out: not a valid target or a repeated key", {
        plugin: extension,
        ...(parsed.success
          ? { key: parsed.data.key }
          : { problem: parsed.error.issues[0]?.message }),
      });
      continue;
    }
    seen.add(parsed.data.key);
    out.push(parsed.data as ConversationTargetInfo);
  }
  return out;
}

/**
 * One call to a provider within `timeoutMs`, with a person handle for `who` (bound to
 * `who.deviceId` when given; null binds it to no device) that is revoked once the call settles.
 */
export async function callTargetProvider<T>(
  provider: PointProvider<ConversationTarget>,
  who: PersonHandleScope,
  fn: (a: ConversationTargetCall) => Promise<T>,
  timeoutMs: number,
  outer?: AbortSignal,
): Promise<T> {
  // a linked signal with a cleared deadline: nothing stays on `outer` after the call
  const bounded = linkSignals([outer]);
  bounded.deadline(timeoutMs);
  const signal = bounded.signal;
  const person = issuePersonHandle(
    who.orgId,
    who.accountId,
    who.deviceId,
    who.invocation,
    who.authority,
  );
  const runCall = () =>
    untilAborted(
      Promise.resolve().then(() =>
        fn({
          orgId: who.orgId,
          accountId: who.accountId,
          person,
          config: provider.config,
          signal,
        }),
      ),
      signal,
    );
  try {
    return await (currentExternalCallCorrelation() !== undefined
      ? runCall()
      : withExternalCallCorrelation({ correlationId: randomUUID(), attempt: 1 }, runCall));
  } finally {
    revokePersonHandle(person);
    bounded.dispose();
  }
}
