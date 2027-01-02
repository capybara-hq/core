import { createHash } from "node:crypto";
import { CtxReadError, EXTERNAL_EVENT_LIMITS } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import type { OutboxJob } from "../../infra/outbox/outbox.service.js";

/**
 * The calls the kernel owes a conversation target (local agents spec Part 2): their queue, job
 * names, data and deterministic ids, and the lookup of an external conversation for its owner.
 * Kept apart from the service so `ConversationsService` (the deletion owes `deleted`) and the
 * service share them without importing each other.
 */

/** The `conversation-target@1` point as `ExtensionPointDefaults` names it (without the major). */
export const TARGET_POINT = "conversation-target";

/** The queue of the owed target calls (one consumer, `ExternalCallsProcessor`). */
export const LOCAL_SEND_QUEUE = "cap-local-send-wakes";
export const EXTERNAL_CALLS_QUEUE = "cap-external-calls";

/** The target methods the kernel calls through the outbox. */
export type ExternalCall = "start" | "send" | "answer" | "stop" | "deleted";

/** The job name of each call (registered in `infra/outbox/registry.ts`). */
export const EXTERNAL_CALL_JOBS = {
  start: "external-start",
  send: "external-send",
  answer: "external-answer",
  stop: "external-stop",
  deleted: "external-deleted",
} as const satisfies Record<ExternalCall, string>;

/** The data of an owed call; `orgId` gives the job its org scope (`runJob`). */
export interface ExternalCallJobData {
  orgId: string;
  conversationId: string;
  call: ExternalCall;
  /**
   * `start` / `send`: the `deliverySeq` of the `external_user_message` it delivers; `stop` /
   * `deleted`: the conversation's last event seq when owed. Local stop retries also check this boundary.
   */
  seq?: number;
  /** `answer`: the request and the chosen option. */
  requestId?: string;
  optionId?: string;
  decisionId?: string;
  answerAttempt?: number;
  answerWake?: true;
  resume?: true;
  /** Fixed at stop settlement, including across worker restarts. */
  afterStopAt?: number;
  stopDeviceId?: string;
  /** A wake gets one call. Only the last periodic wake exhausts recovery. */
  stopRecovery?: "wake" | "last";
}

/** A part of a job id taken from a target's own id: kept when plain, else a digest (no `:`). */
const idPart = (s: string): string =>
  /^[A-Za-z0-9_-]{1,80}$/.test(s)
    ? s
    : `h${createHash("sha256").update(s).digest("hex").slice(0, 32)}`;

/**
 * The outbox job of an owed call, under `ext-<call>-<conversationId>-<seq or requestId>`; a
 * message owed again adds a suffix: `next` (chained by the delivery before it), `tail` (after a
 * delivery released the conversation's lock), `stall<window>` (the stall sweep), or
 * `rotation-<wake>` (a local first message waiting for approved files). See
 * `ExternalConversationsService.deliver`.
 */
export function externalCallJob(
  d: ExternalCallJobData,
  suffix?:
    | `wake-${string}`
    | "next"
    | `after-stop-${string}`
    | "resume"
    | "tail"
    | `stall${number}`
    | `consent-${string}`
    | "expired"
    | `expired-held-${number}`
    | `held-${number}`
    | `rotation-${number}`,
): OutboxJob<ExternalCallJobData> {
  let data = d;
  if (suffix?.startsWith("after-stop-")) data = { ...d, resume: true, afterStopAt: Date.now() };
  else if (suffix === "resume") data = { ...d, resume: true };
  const key = d.call === "answer" ? idPart(d.requestId ?? "") : String(d.seq ?? 0);
  return {
    queue: EXTERNAL_CALLS_QUEUE,
    name: EXTERNAL_CALL_JOBS[d.call],
    jobId: `ext-${d.call}-${d.conversationId}-${key}${suffix === undefined ? "" : `-${suffix}`}`,
    data,
    orgId: d.orgId,
  };
}

/**
 * The dedupe key of the owner's inbox item for a target's request (at most 182 characters: ids
 * are bounded); with an empty `requestId`, the prefix of every request item of the conversation.
 */
export const requestItemKey = (conversationId: string, requestId: string): string =>
  `external-request-${conversationId}-${requestId}`;

/** An external conversation as its owner reaches it ({@link ownedExternal}). */
export interface OwnedExternal {
  id: string;
  extension: string;
  targetKey: string;
  deviceId: string | null;
  /** Whether the extension serves `conversation-target@1` in the org now. */
  serves: boolean;
}

/**
 * The live external conversation `conversationId` of `accountId` in `orgId`, with whether its
 * extension serves the point there now; null when it is not one (another kind, another person's,
 * deleted, missing): the caller then treats it as any other conversation.
 */
export async function ownedExternal(
  db: KernelSchemaDb,
  points: Pick<ExtensionPointDefaults, "serves">,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<OwnedExternal | null> {
  const row = await db
    .selectFrom("conversations")
    .select(["id", "external", "device_id"])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("kind", "=", "external")
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!row || row.external === null) return null;
  return {
    id: row.id,
    extension: row.external.extension,
    targetKey: row.external.targetKey,
    deviceId: row.device_id,
    serves: await points.serves(orgId, TARGET_POINT, row.external.extension),
  };
}

/** The `conversationId` of a ctx call's arguments (`invalid_args` when missing). */
export function conversationIdOf(args: { conversationId?: unknown } | null): string {
  const id = args?.conversationId;
  if (typeof id !== "string" || id === "")
    throw new CtxReadError("invalid_args", "conversationId is required");
  return id;
}

/** The checks `ctx.conversations.streamExternalText` makes before its first await. */
export function checkExternalText(args: unknown): {
  orgId: string;
  conversationId: string;
  messageId: string;
  text: string;
} {
  const a = args as Record<string, unknown> | null;
  if (typeof a !== "object" || a === null || typeof a.orgId !== "string" || a.orgId === "")
    throw new CtxReadError("invalid_args", "orgId is required");
  const conversationId = conversationIdOf(a);
  if (typeof a.messageId !== "string" || a.messageId === "")
    throw new CtxReadError("invalid_args", "messageId is required");
  if (typeof a.text !== "string") throw new CtxReadError("invalid_args", "text must be a string");
  if (Buffer.byteLength(a.text, "utf8") > EXTERNAL_EVENT_LIMITS.textBytes)
    throw new CtxReadError("invalid_args", `text is over ${EXTERNAL_EVENT_LIMITS.textBytes} bytes`);
  return { orgId: a.orgId, conversationId, messageId: a.messageId, text: a.text };
}
