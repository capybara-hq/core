import {
  EXTERNAL_EVENT_ID_RE,
  EXTERNAL_EVENT_LIMITS,
  EXTERNAL_NOTICE_CODES,
  EXTERNAL_OPTION_ID_RE,
  EXTERNAL_TURN_FAILURE_CODES,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ev } from "./common.js";

/** A text of an external event: at most `EXTERNAL_EVENT_LIMITS.textBytes` UTF-8 bytes. */
const externalText = z
  .string()
  .refine((t) => Buffer.byteLength(t, "utf8") <= EXTERNAL_EVENT_LIMITS.textBytes, {
    message: `at most ${EXTERNAL_EVENT_LIMITS.textBytes} UTF-8 bytes`,
  });
const externalTitle = z.string().min(1).max(EXTERNAL_EVENT_LIMITS.titleChars);
/** An id a target chooses, as `parseExternalEvents` takes it (`EXTERNAL_EVENT_ID_RE`). */
const externalId = z.string().regex(EXTERNAL_EVENT_ID_RE);

// External conversations (local agents spec Part 2): the log mirrors a conversation held with a
// `conversation-target@1` target. None of these events is model-visible: external conversations
// have no runs, so request building and compaction skip them and they need no DriftReason.

/**
 * The person's message to the target, written by the kernel. `deliverySeq` orders the messages
 * the target receives (1 = the first message, delivered with `start`); `interrupt` asks the
 * target to stop its current turn. Not model-visible; external conversations have no runs, no
 * DriftReason.
 */
export const externalUserMessageEvent = ev(
  "external_user_message",
  z.object({
    // Optional for older events and clients. The target still receives its own turn id.
    clientMessageId: z.string().min(1).max(200).optional(),
    messageId: externalId,
    text: externalText,
    interrupt: z.boolean(),
    deliverySeq: z.number().int().positive(),
    localAuthority: z
      .union([
        z.object({ modeId: z.string() }),
        z.object({ bindingId: z.string(), revision: z.number().int() }),
      ])
      .optional(),
  }),
);

/**
 * A completed message of the target (`ExternalEvent`). Not model-visible; external conversations
 * have no runs, no DriftReason.
 */
export const externalMessageEvent = ev(
  "external_message",
  z.object({ messageId: externalId, role: z.literal("assistant"), text: externalText }),
);

/** Viewer-only external notice. No model input or DriftReason. */
export const externalNoticeEvent = ev(
  "external_notice",
  z.object({ noticeId: externalId, code: z.enum(EXTERNAL_NOTICE_CODES) }).strict(),
);

/**
 * What the target is doing or did (a command, an edit). Not model-visible; external
 * conversations have no runs, no DriftReason.
 */
export const externalActivityEvent = ev(
  "external_activity",
  z.object({
    activityId: externalId,
    title: externalTitle,
    detail: externalText.optional(),
    status: z.enum(["running", "done", "failed"]),
  }),
);

/** A request to the person. Its purpose is for display only. No model input or DriftReason. */
export const externalRequestEvent = ev(
  "external_request",
  z.object({
    treeId: externalId,
    turnId: externalId,
    requestId: externalId,
    purpose: z.enum(["question", "approval"]).optional(),
    title: externalTitle,
    detail: externalText.optional(),
    options: z
      .array(
        z.object({
          id: z.string().regex(EXTERNAL_OPTION_ID_RE),
          answer: z
            .strictObject({
              decision: z.enum(["allow", "allow-session", "deny", "cancel", "choice"]),
            })
            .optional(),
          label: z.object({
            zh: z.string().max(EXTERNAL_EVENT_LIMITS.titleChars),
            en: z.string().max(EXTERNAL_EVENT_LIMITS.titleChars),
          }),
        }),
      )
      .min(1)
      .max(EXTERNAL_EVENT_LIMITS.options),
  }),
);

/**
 * The person's answer to an `external_request`, written by the kernel once per request. Not
 * model-visible; external conversations have no runs, no DriftReason.
 */
export const externalRequestAnsweredEvent = ev(
  "external_request_answered",
  z.object({
    requestId: externalId,
    optionId: z.string().regex(EXTERNAL_OPTION_ID_RE),
    byAccountId: z.string(),
  }),
);

/**
 * The target closed an open `external_request` without an answer (its turn was stopped or
 * interrupted, its process restarted); later answers are refused. Not model-visible; external
 * conversations have no runs, no DriftReason.
 */
export const externalRequestClosedEvent = ev(
  "external_request_closed",
  z.object({
    requestId: externalId,
    reason: z.enum(["cancelled", "expired", "superseded", "restarted", "stopped", "turn_ended"]),
  }),
);

/**
 * The end of the target's turn: `ended`, or `failed` with the error shown to the person. Not
 * model-visible; external conversations have no runs, no DriftReason.
 */
export const externalTurnEvent = ev(
  "external_turn",
  z
    .object({
      state: z.enum(["ended", "failed"]),
      treeId: externalId.optional(),
      turnId: externalId.optional(),
      code: z.enum(EXTERNAL_TURN_FAILURE_CODES).optional(),
      diagnostic: z.string().optional(),
      error: externalText.optional(),
    })
    .refine((p) =>
      p.code === undefined
        ? p.diagnostic === undefined
        : p.state === "failed" && p.error === undefined,
    )
    .transform(({ diagnostic, ...turn }) =>
      diagnostic !== undefined &&
      Buffer.byteLength(diagnostic) <= EXTERNAL_EVENT_LIMITS.diagnosticBytes
        ? { ...turn, diagnostic }
        : turn,
    ),
);
