import type { DevicePersonHandle } from "./ctx.js";
import { strictRecord } from "./device-control-fields.js";
import type { LocalizedName } from "./plugin-package.js";

export type LocalAgentKind = "claude" | "codex" | "agy";
export type LocalAgentMode =
  | "manual"
  | "acceptEdits"
  | "auto"
  | "plan"
  | "bypassPermissions"
  | "default"
  | "untrusted"
  | "read-only"
  | "full-access"
  | "accept-edits"
  | "yolo";

const MODES = {
  claude: {
    person: "manual",
    elevated: "bypassPermissions",
    others: ["acceptEdits", "auto", "plan"],
  },
  codex: { person: "read-only", elevated: "full-access", others: ["default", "untrusted"] },
  agy: { person: "default", elevated: "yolo", others: ["accept-edits", "auto", "plan"] },
} as const satisfies Record<
  LocalAgentKind,
  {
    person: LocalAgentMode;
    elevated: LocalAgentMode;
    others: readonly LocalAgentMode[];
  }
>;

/** A proposed launch or mode change. Only the kernel can authorize it. */
export interface TargetLaunch {
  agent: LocalAgentKind;
  mode: LocalAgentMode;
}

export interface LocalAgentModePolicy extends TargetLaunch {
  elevated: boolean;
  requiresGrant: boolean;
  requiresOwnerReview: boolean;
}

/**
 * Shared mode policy for kernel and daemon. Only a direct human action is person-initiated.
 * Both auto modes are non-elevated for people. Every agent launch and turn needs a covering
 * delegation on this tree. A person decision cannot authorize an agent.
 */
export function localAgentModePolicy(
  agent: string,
  initiator: "person" | "agent",
  mode?: string,
): LocalAgentModePolicy {
  if (typeof agent !== "string" || !Object.hasOwn(MODES, agent))
    throw new TypeError("Unknown local agent");
  if (initiator !== "person" && initiator !== "agent") throw new TypeError("Unknown initiator");
  const kind = agent as LocalAgentKind;
  const row = MODES[kind];
  const selected = mode === undefined ? (initiator === "agent" ? row.elevated : row.person) : mode;
  const supported: readonly string[] = [row.person, row.elevated, ...row.others];
  if (!supported.includes(selected)) throw new TypeError("Unsupported mode for this agent");
  const elevated = selected === row.elevated;
  return Object.freeze({
    agent: kind,
    mode: selected as LocalAgentMode,
    elevated,
    requiresGrant: initiator === "agent",
    requiresOwnerReview: initiator === "person" && elevated,
  });
}

/** Validate a concrete proposal. The caller resolves defaults before requesting admission. */
export function parseTargetLaunch(value: unknown): TargetLaunch {
  const o = strictRecord(value, ["agent", "mode"], "launch");
  if (typeof o.agent !== "string" || typeof o.mode !== "string")
    throw new TypeError("launch needs agent and mode");
  const { agent, mode } = localAgentModePolicy(o.agent, "person", o.mode);
  return Object.freeze({ agent, mode });
}

export type AnswerDecision = "allow" | "allow-session" | "deny" | "cancel" | "choice";
const ANSWER_DECISIONS: readonly AnswerDecision[] = [
  "allow",
  "allow-session",
  "deny",
  "cancel",
  "choice",
];

/** A mirrored choice describes a pending request. Only a fresh owner decision can authorize it. */
export interface PendingAnswer {
  decision: AnswerDecision;
}

export function parsePendingAnswer(value: unknown): PendingAnswer {
  const o = strictRecord(value, ["decision"], "answer");
  return Object.freeze({ decision: oneOf(o, "decision", "answer", ANSWER_DECISIONS) });
}

/** One choice a target offers or a request asks the person to pick: a model, a mode, an answer. */
export interface TargetOption {
  id: string;
  label: LocalizedName;
  /** For a mode option. Check the actual target and selected mode again at admission. */
  launch?: TargetLaunch;
  /** For a pending request option. Match the server's offered option id exactly. */
  answer?: PendingAnswer;
}

/** What a target offers on one of the person's devices. */
export interface TargetDeviceOptions {
  deviceId: string;
  /** Whether the target is ready on this device; null when the provider cannot tell. */
  ready: boolean | null;
  models: TargetOption[];
  efforts: string[];
  modes: TargetOption[];
  defaults: { model?: string; effort?: string; mode?: string };
}

/** A target a person can start an external conversation with. */
export interface ConversationTargetInfo {
  /** Matches `^[a-z0-9][a-z0-9-]{0,62}$`. */
  key: string;
  label: LocalizedName;
  description?: LocalizedName;
  icon?: string;
  devices: TargetDeviceOptions[];
}

/**
 * What every {@link ConversationTarget} method receives. `person` is the kernel's handle of the
 * person the call is made for (live only during the call); the plugin combines it with the call's
 * `deviceId` into a `DevicePersonScope` to reach the person's host services. For `targets` it is
 * bound to the account (any of their personal devices); for the other methods, to the
 * conversation's device.
 */
export interface ConversationTargetCall {
  orgId: string;
  accountId: string;
  person: DevicePersonHandle;
  /** The effective config for the org. */
  config: unknown;
  signal: AbortSignal;
}

/** What a `conversation-target@1` provider implements. */
export interface ConversationTarget {
  /** The targets the person can start a conversation with, with options per personal device. */
  targets(a: ConversationTargetCall): Promise<ConversationTargetInfo[]>;
  /** Starts the conversation with its first message; idempotent by `messageId`. */
  start(
    a: ConversationTargetCall & {
      conversationId: string;
      targetKey: string;
      deviceId: string | null;
      project: { name: string; path: string } | null;
      model?: string;
      effort?: string;
      mode?: string;
      text: string;
      messageId: string;
    },
  ): Promise<void>;
  /** Sends a later message; idempotent by `messageId`. `interrupt` asks to stop the current turn. */
  send(
    a: ConversationTargetCall & {
      conversationId: string;
      deviceId: string | null;
      text: string;
      messageId: string;
      interrupt: boolean;
    },
  ): Promise<void>;
  /** The person's answer to an `external_request`; idempotent by `requestId`. */
  answer(
    a: ConversationTargetCall & {
      conversationId: string;
      deviceId: string | null;
      requestId: string;
      optionId: string;
    },
  ): Promise<void>;
  /** Stops the current turn. */
  stop(
    a: ConversationTargetCall & { conversationId: string; deviceId: string | null },
  ): Promise<void>;
  /** The conversation was deleted: release what the target holds for it. */
  deleted(
    a: ConversationTargetCall & { conversationId: string; deviceId: string | null },
  ): Promise<void>;
}

/**
 * What a target appends to an external conversation. User messages and the answers to requests are
 * written by the kernel, never by the extension.
 */
export type ExternalEvent =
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
        title: string;
        detail?: string;
        options: TargetOption[];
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
  | { type: "external_turn"; payload: { state: "ended" | "failed"; error?: string } };

/** Why a target closed an `external_request` without an answer. */
export type ExternalRequestCloseReason = "cancelled" | "expired" | "superseded";

/** The state of an external conversation a target reports with `setExternalState`. */
export type ExternalConversationState = "running" | "waiting" | "idle" | "ended";

/** Limits on `appendExternal` and `streamExternalText`. */
export const EXTERNAL_EVENT_LIMITS = {
  /** Events per `appendExternal` call. */
  events: 50,
  /** UTF-8 bytes of a message `text`, of an activity or request `detail` and of a turn `error`. */
  textBytes: 64 * 1024,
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

function oneOf<T extends string>(
  o: Record<string, unknown>,
  k: string,
  at: string,
  allowed: readonly T[],
): T {
  if (typeof o[k] !== "string" || !allowed.includes(o[k] as T))
    throw new TypeError(`${at}.${k} must be one of ${allowed.join(", ")}`);
  return o[k] as T;
}

/** One event checked and rebuilt from its known fields only (unknown keys are dropped). */
function parseOne(raw: unknown, at: string): ExternalEvent {
  const e = obj(raw, at);
  const p = obj(e.payload, `${at}.payload`);
  const pa = `${at}.payload`;
  const { idChars } = EXTERNAL_EVENT_LIMITS;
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
      if (!Array.isArray(p.options) || p.options.length === 0)
        throw new TypeError(`${pa}.options must be a non-empty array`);
      if (p.options.length > EXTERNAL_EVENT_LIMITS.options)
        throw new TypeError(`${pa}.options has more than ${EXTERNAL_EVENT_LIMITS.options} items`);
      const offered = new Set<string>();
      const options = p.options.map((opt, j) => {
        const oa = `${pa}.options[${j}]`;
        const o = obj(opt, oa);
        const optionId = id(
          o,
          "id",
          oa,
          EXTERNAL_OPTION_ID_RE,
          EXTERNAL_EVENT_LIMITS.optionIdChars,
        );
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
          title: t,
          ...(detail !== undefined && { detail }),
          options,
        },
      };
    }
    case "external_request_closed":
      return {
        type: "external_request_closed",
        payload: {
          requestId: id(p, "requestId", pa, EXTERNAL_EVENT_ID_RE, idChars),
          reason: oneOf(p, "reason", pa, ["cancelled", "expired", "superseded"] as const),
        },
      };
    case "external_turn": {
      const state = oneOf(p, "state", pa, ["ended", "failed"] as const);
      const error = optionalBounded(p, "error", pa);
      return { type: "external_turn", payload: { state, ...(error !== undefined && { error }) } };
    }
    default:
      throw new TypeError(`${at}.type is not an external event type`);
  }
}

/**
 * Checks the events a target appends and returns them rebuilt from their known fields only
 * (unknown keys are dropped). Reject caller-supplied authority and obsolete proof fields.
 * Throws `TypeError` naming the field and the limit it breaks.
 */
export function parseExternalEvents(x: unknown): ExternalEvent[] {
  if (!Array.isArray(x)) throw new TypeError("events must be an array");
  if (x.length > EXTERNAL_EVENT_LIMITS.events)
    throw new TypeError(`events has more than ${EXTERNAL_EVENT_LIMITS.events} items`);
  let total = 1;
  const out = x.map((raw, i) => {
    const e = parseOne(raw, `events[${i}]`);
    const size = bytes(JSON.stringify(e));
    if (size > EXTERNAL_EVENT_LIMITS.eventBytes)
      throw new TypeError(
        `events[${i}] is ${size} bytes as JSON, over ${EXTERNAL_EVENT_LIMITS.eventBytes}`,
      );
    total += size + 1;
    return e;
  });
  if (total > EXTERNAL_EVENT_LIMITS.callBytes)
    throw new TypeError(
      `events are ${total} bytes as JSON, over ${EXTERNAL_EVENT_LIMITS.callBytes} per call`,
    );
  return out;
}
