import { strictRecord } from "../device-control-fields.js";
import { parseTreeStop, type TreeStop } from "../device-controls.js";
import { treeResume } from "../external-display.js";
import { denseEntries, endedFields } from "../external-event-fields.js";
import type { LocalizedName } from "../plugin-package.js";
import { oneOf, parsePendingAnswer, type TargetOption } from "./contract.js";
import {
  type ExternalReview,
  externalReviewTextBytes,
  parseExternalReview,
  reviewByteLimit,
} from "./external-review.js";

/** Viewer-localized notices have no free-form text or parameters. */
export const EXTERNAL_NOTICE_CODES = Object.freeze([
  "mode_change_required",
  "version_unverified",
  "version_unknown",
  "version_newer",
  "no_usable_options",
  "approval_unavailable",
  "approval_in_full_access",
  "mode_changed",
  "settings_not_applied",
  "output_limit",
  "binary_changed",
] as const);
export type ExternalNoticeCode = (typeof EXTERNAL_NOTICE_CODES)[number];

/** Viewer-facing failures. Keep vendor output out of the localized summary. */
export const EXTERNAL_TURN_FAILURE_CODES = Object.freeze([
  "mode_rejected",
  "invalid_config",
  "not_logged_in",
  "subscription_required",
  "network",
  "quota",
  "rate_limit",
  "policy",
  "host_consent_missing",
  "resume_failed",
  "invalid_cwd",
  "other",
  "not_installed",
  "outdated",
  "identity_mismatch",
  "process_exited",
  "stopped",
  "target_unavailable",
  "start_failed",
] as const);
export type ExternalTurnFailureCode = (typeof EXTERNAL_TURN_FAILURE_CODES)[number];

/** Target events only. The kernel alone writes user messages and answers to requests.
 * Plugins must split batches between events by serialized JSON byte size as well as event count.
 * Never split a single approval across events. */
export type ExternalEvent =
  | { type: "external_notice"; payload: { noticeId: string; code: ExternalNoticeCode } }
  | { type: "external_message"; payload: { messageId: string; role: "assistant"; text: string } }
  | {
      type: "external_activity";
      payload: {
        activityId: string;
        title: string;
        detail?: string;
        status: "running" | "done" | "failed";
      };
    }
  | {
      type: "external_request";
      /** The immutable admitted tree and turn message id, verified by the kernel before use. */
      payload: {
        treeId: string;
        turnId: string;
        requestId: string;
        /** Presentation only. Omit when unknown. Never grants authority to answer. */
        purpose?: "question" | "approval";
        title: string;
        detail?: string;
        options: TargetOption[];
        /** Absent means unknown capture status. */
        review?: ExternalReview;
      };
    }
  | {
      /**
       * Closes an open `external_request` the target no longer needs an answer to (its turn was
       * stopped or interrupted, its process restarted). The kernel resolves the request's inbox
       * item and refuses later answers; closing an unknown or answered request does nothing.
       */
      type: "external_request_closed";
      payload: { requestId: string; reason: ExternalRequestCloseReason };
    }
  | {
      /**
       * One durable terminal notice per tree, never for idle or a normal turn boundary.
       * Persist the tombstone, cancel queued turns, close requests and verify descendant exit
       * before publishing. The kernel still needs an exact `stopTree` acknowledgement.
       */
      type: "tree_ended";
      payload: TreeStop & {
        reason: "exited" | "expired" | "interrupted" | "failed";
        /** Display only, absent means unknown. An attempt requires durable state for the bound
         * directory and a separately authorized send. Continuity is never guaranteed. */
        resume?: "attempt" | "new_conversation" | "unknown";
        /** Short, user-safe diagnostic only. Omit credentials, prompts and process output. */
        error?: string;
      };
    }
  | {
      type: "external_turn";
      payload: {
        /** Local agents supply both IDs. Unattributed events are display only. */
        treeId?: string;
        /** The admitted message ID. */
        turnId?: string;
        /** @deprecated Historical log entries only. New failures require code. */
        error?: never;
      } & (
        | ({ state: "ended"; code?: never; diagnostic?: never } & (
            | { contextWindow?: never; completedReply?: never }
            | {
                treeId: string;
                turnId: string;
                /** Tokens used and effective capacity at completion. Display only. */
                contextWindow?: { used: number; total: number };
                /** Assert success and list all fragments of the first visible assistant reply
                 * in order. Omit on cancellation or ambiguous attribution. Grants no authority. */
                completedReply?: { messageIds: string[] };
              }
          ))
        | {
            state: "failed";
            code: ExternalTurnFailureCode;
            contextWindow?: never;
            completedReply?: never;
            /** Optional plain text. Remove sensitive material before sending. */
            diagnostic?: string;
          }
      );
    };

/** Why a target closed an `external_request` without an answer. */
export type ExternalRequestCloseReason =
  | "cancelled"
  | "expired"
  | "superseded"
  | "restarted"
  | "stopped"
  | "turn_ended";

/** The state of an external conversation a target reports with `setExternalState`. */
export type ExternalConversationState = "running" | "waiting" | "idle" | "ended";

/** Limits on `appendExternal` and `streamExternalText`. */
export const EXTERNAL_EVENT_LIMITS = {
  /** Events per `appendExternal` call. */
  events: 50,
  /** UTF-8 bytes of a message `text`, or of an activity or request `detail`. */
  textBytes: 64 * 1024,
  /** UTF-8 bytes of a terminal tree diagnostic before sanitizing it for plain-text display. */
  treeErrorBytes: 1024,
  /** Discard a larger diagnostic without losing the terminal event. */
  diagnosticBytes: 1024,
  /** Characters of a title and of each language of an option label. */
  titleChars: 200,
  /** Characters of a `messageId`, `activityId` or `requestId` ({@link EXTERNAL_EVENT_ID_RE}). */
  idChars: 128,
  /** Options per request. */
  options: 8,
  /** Characters of an option id ({@link EXTERNAL_OPTION_ID_RE}). */
  optionIdChars: 64,
  /** UTF-8 bytes of one event serialized as JSON. */
  eventBytes: 128 * 1024,
  /** Separate budgets for escaped review text and the rest of a reviewed event. */
  reviewBytes: reviewByteLimit,
  /** UTF-8 bytes of all the events of one `appendExternal` call serialized as JSON. */
  callBytes: 1024 * 1024,
} as const;

/** A `messageId`, `activityId` or `requestId`: letters, digits, `_` and `-`, 1 to 128. */
export const EXTERNAL_EVENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** An option id of a request: letters, digits, `_` and `-`, 1 to 64. */
export const EXTERNAL_OPTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const TEXT = new TextEncoder();
const bytes = (s: string) => TEXT.encode(s).length;

function obj(x: unknown, at: string): Record<string, unknown> {
  if (typeof x !== "object" || x === null || Array.isArray(x))
    throw new TypeError(`${at} must be an object`);
  for (const field of ["initiator", "admission", "deadline", "approval", "approvals", "signing"])
    if (field in x) throw new TypeError(`${at} cannot supply ${field}`);
  return x as Record<string, unknown>;
}

function id(o: Record<string, unknown>, k: string, at: string, re: RegExp, max: number): string {
  const v = o[k];
  if (typeof v !== "string" || !re.test(v))
    throw new TypeError(
      `${at}.${k} must be 1 to ${max} letters, digits, "_" or "-" (${re.source})`,
    );
  return v;
}

function bounded(o: Record<string, unknown>, k: string, at: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new TypeError(`${at}.${k} must be a string`);
  if (bytes(v) > EXTERNAL_EVENT_LIMITS.textBytes)
    throw new TypeError(`${at}.${k} is over ${EXTERNAL_EVENT_LIMITS.textBytes} bytes`);
  return v;
}

function optionalBounded(o: Record<string, unknown>, k: string, at: string): string | undefined {
  return o[k] === undefined ? undefined : bounded(o, k, at);
}

function title(o: Record<string, unknown>, at: string): string {
  const v = o.title;
  if (typeof v !== "string" || v === "")
    throw new TypeError(`${at}.title must be a non-empty string`);
  if (v.length > EXTERNAL_EVENT_LIMITS.titleChars)
    throw new TypeError(`${at}.title is over ${EXTERNAL_EVENT_LIMITS.titleChars} characters`);
  return v;
}

/** A `LocalizedName`: a string `zh` and a string `en`, each at most `titleChars`. */
function localizedName(x: unknown, at: string): LocalizedName {
  const o = obj(x, at);
  if (typeof o.zh !== "string" || typeof o.en !== "string")
    throw new TypeError(`${at} must have a string zh and a string en`);
  for (const k of ["zh", "en"] as const)
    if ((o[k] as string).length > EXTERNAL_EVENT_LIMITS.titleChars)
      throw new TypeError(`${at}.${k} is over ${EXTERNAL_EVENT_LIMITS.titleChars} characters`);
  return { zh: o.zh, en: o.en };
}

function treeError(value: unknown, at: string): string | undefined {
  if (value === undefined) return;
  const limit = EXTERNAL_EVENT_LIMITS.treeErrorBytes;
  if (typeof value !== "string" || value.length > limit || bytes(value) > limit)
    throw new TypeError(`${at}.error must be text of at most ${limit} bytes`);
  // Remove control, directional and separator characters, including unpaired surrogates.
  return value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim() || undefined;
}

/** Host hooks for secrets known only at the storage boundary and body-free warnings. */
export interface ExternalDiagnosticPolicy {
  redact(text: string): string;
  onOversize(code: ExternalTurnFailureCode, bytes: number): void;
}

function turnDiagnostic(
  value: unknown,
  at: string,
  code: ExternalTurnFailureCode,
  policy?: ExternalDiagnosticPolicy,
): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string") throw new TypeError(`${at}.diagnostic must be a string`);
  const size = bytes(value);
  const limit = EXTERNAL_EVENT_LIMITS.diagnosticBytes;
  if (size > limit) {
    policy?.onOversize(code, size);
    return;
  }
  // Redact complete values before display normalization. Never retain a partial credential.
  const clean = (policy?.redact(value) ?? value)
    .replace(/(\b(?:authorization|cookie)\s*:\s*)[^\r\n]*/gi, "$1[REDACTED]")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [REDACTED]")
    .replace(
      /((?:api[-_]?key|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|password|passwd|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^&\s,;]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.-]+/gi, "[REDACTED]")
    .trim();
  if (bytes(clean) > limit) {
    policy?.onOversize(code, size);
    return;
  }
  return clean || undefined;
}

function reviewFields(payload: Record<string, unknown>, options: TargetOption[]) {
  const field = Object.getOwnPropertyDescriptor(payload, "review");
  if (!field) {
    if ("review" in payload) throw new TypeError("payload.review must be an own property");
    return {};
  }
  return { review: parseExternalReview(field.value, options) };
}

/** Rebuild one event from its known fields. Terminal reports require an exact shape. */
function parseOne(raw: unknown, at: string, policy?: ExternalDiagnosticPolicy): ExternalEvent {
  const e = obj(raw, at);
  const p = obj(e.payload, `${at}.payload`);
  const pa = `${at}.payload`;
  const { idChars, optionIdChars } = EXTERNAL_EVENT_LIMITS;
  switch (e.type) {
    case "external_message":
      return {
        type: "external_message",
        payload: {
          messageId: id(p, "messageId", pa, EXTERNAL_EVENT_ID_RE, idChars),
          role: oneOf(p, "role", pa, ["assistant"] as const),
          text: bounded(p, "text", pa),
        },
      };
    case "external_notice":
      strictRecord(e, ["type", "payload"], at);
      strictRecord(p, ["noticeId", "code"], pa);
      return {
        type: e.type,
        payload: {
          noticeId: id(p, "noticeId", pa, EXTERNAL_EVENT_ID_RE, idChars),
          code: oneOf(p, "code", pa, EXTERNAL_NOTICE_CODES),
        },
      };
    case "external_activity": {
      const activityId = id(p, "activityId", pa, EXTERNAL_EVENT_ID_RE, idChars);
      const t = title(p, pa);
      const detail = optionalBounded(p, "detail", pa);
      const status = oneOf(p, "status", pa, ["running", "done", "failed"] as const);
      return {
        type: "external_activity",
        payload: { activityId, title: t, ...(detail !== undefined && { detail }), status },
      };
    }
    case "external_request": {
      const treeId = id(p, "treeId", pa, EXTERNAL_EVENT_ID_RE, idChars);
      const turnId = id(p, "turnId", pa, EXTERNAL_EVENT_ID_RE, idChars);
      const requestId = id(p, "requestId", pa, EXTERNAL_EVENT_ID_RE, idChars);
      const t = title(p, pa);
      const detail = optionalBounded(p, "detail", pa);
      const entries = denseEntries(p.options, `${pa}.options`, EXTERNAL_EVENT_LIMITS.options);
      if (!entries.length) throw new TypeError(`${pa}.options must be a non-empty array`);
      const offered = new Set<string>();
      const options = entries.map((opt, j) => {
        const oa = `${pa}.options[${j}]`;
        const o = obj(opt, oa);
        const optionId = id(o, "id", oa, EXTERNAL_OPTION_ID_RE, optionIdChars);
        if (offered.has(optionId)) throw new TypeError(`${oa} repeats an option id`);
        offered.add(optionId);
        if ("launch" in o) throw new TypeError(`${oa} cannot supply launch`);
        return {
          id: optionId,
          label: localizedName(o.label, `${oa}.label`),
          ...(o.answer !== undefined && { answer: parsePendingAnswer(o.answer) }),
        };
      });
      return {
        type: "external_request",
        payload: {
          treeId,
          turnId,
          requestId,
          ...(Object.hasOwn(p, "purpose") && {
            purpose: oneOf(p, "purpose", pa, ["question", "approval"] as const),
          }),
          title: t,
          ...(detail !== undefined && { detail }),
          options,
          ...reviewFields(p, options),
        },
      };
    }
    case "external_request_closed":
      return {
        type: "external_request_closed",
        payload: {
          requestId: id(p, "requestId", pa, EXTERNAL_EVENT_ID_RE, idChars),
          reason: oneOf(p, "reason", pa, [
            "cancelled",
            "expired",
            "superseded",
            "restarted",
            "stopped",
            "turn_ended",
          ] as const),
        },
      };
    case "tree_ended": {
      strictRecord(e, ["type", "payload"], at);
      const fields = ["service", "placementId", "treeId", "reason", "error", "resume"];
      const payload = strictRecord(p, fields, pa);
      const { service, placementId, treeId } = payload;
      const tree = parseTreeStop({ service, placementId, treeId });
      const reasons = ["exited", "expired", "interrupted", "failed"] as const;
      const reason = oneOf(payload, "reason", pa, reasons);
      const error = treeError(payload.error, pa);
      const hint = treeResume(payload);
      return {
        type: "tree_ended",
        payload: { ...tree, reason, ...(error !== undefined && { error }), ...hint },
      };
    }
    case "external_turn": {
      const state = oneOf(p, "state", pa, ["ended", "failed"] as const);
      if (p.error !== undefined) throw new TypeError(`${pa}.error is read-only`);
      const eventId = (key: string) => id(p, key, pa, EXTERNAL_EVENT_ID_RE, idChars);
      const ids = {
        ...(p.treeId !== undefined && { treeId: eventId("treeId") }),
        ...(p.turnId !== undefined && { turnId: eventId("turnId") }),
      };
      if (state === "ended") {
        if (p.code !== undefined || p.diagnostic !== undefined)
          throw new TypeError(`${pa}.code and diagnostic require a failed turn`);
        return {
          type: "external_turn",
          payload: {
            state,
            ...endedFields(p, ids, EXTERNAL_EVENT_ID_RE, EXTERNAL_EVENT_LIMITS.events),
          },
        };
      }
      const code = oneOf(p, "code", pa, EXTERNAL_TURN_FAILURE_CODES);
      const diagnostic = turnDiagnostic(p.diagnostic, pa, code, policy);
      return {
        type: "external_turn",
        payload: { state, ...ids, code, ...(diagnostic !== undefined && { diagnostic }) },
      };
    }
    default:
      throw new TypeError(`${at}.type is not an external event type`);
  }
}

/**
 * Checks the events a target appends and returns them rebuilt from their known fields only
 * (unknown keys are refused on `external_notice` and `tree_ended`, otherwise dropped). Reject caller-supplied
 * authority and obsolete proof fields.
 * Throws `TypeError` naming the field and the limit it breaks.
 */
export function parseExternalEvents(
  x: unknown,
  policy?: ExternalDiagnosticPolicy,
): ExternalEvent[] {
  const events = denseEntries(x, "events", EXTERNAL_EVENT_LIMITS.events);
  let total = 1;
  const out = events.map((raw, i) => {
    const e = parseOne(raw, `events[${i}]`, policy);
    const size = bytes(JSON.stringify(e));
    if (size > EXTERNAL_EVENT_LIMITS.eventBytes)
      throw new TypeError(
        `events[${i}] is ${size} bytes as JSON, over ${EXTERNAL_EVENT_LIMITS.eventBytes}`,
      );
    if (e.type === "external_request" && e.payload.review) {
      const body = externalReviewTextBytes(e.payload.review.text ?? "");
      if (size - body > reviewByteLimit)
        throw new TypeError(`events[${i}] exceeds ${reviewByteLimit} bytes outside review.text`);
    }
    total += size + 1;
    return e;
  });
  if (total > EXTERNAL_EVENT_LIMITS.callBytes)
    throw new TypeError(
      `events are ${total} bytes as JSON, over ${EXTERNAL_EVENT_LIMITS.callBytes} per call`,
    );
  return out;
}
