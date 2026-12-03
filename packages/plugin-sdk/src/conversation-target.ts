import type { DevicePersonHandle } from "./ctx.js";
import type { LocalizedName } from "./plugin-package.js";

/** One choice a target offers or a request asks the person to pick: a model, a mode, an answer. */
export interface TargetOption {
  id: string;
  label: LocalizedName;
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
      payload: { requestId: string; title: string; detail?: string; options: TargetOption[] };
    }
  | { type: "external_turn"; payload: { state: "ended" | "failed"; error?: string } };

/** The state of an external conversation a target reports with `setExternalState`. */
export type ExternalConversationState = "running" | "waiting" | "idle" | "ended";

/** Limits on `appendExternal` and `streamExternalText`. */
export const EXTERNAL_EVENT_LIMITS = {
  /** Events per `appendExternal` call. */
  events: 50,
  /** UTF-8 bytes of a message `text` and of an activity or request `detail`. */
  textBytes: 64 * 1024,
  /** Characters of a title. */
  titleChars: 200,
} as const;

const TEXT = new TextEncoder();

function obj(x: unknown, at: string): Record<string, unknown> {
  if (typeof x !== "object" || x === null || Array.isArray(x))
    throw new TypeError(`${at} must be an object`);
  return x as Record<string, unknown>;
}

function str(o: Record<string, unknown>, k: string, at: string): string {
  const v = o[k];
  if (typeof v !== "string" || v === "")
    throw new TypeError(`${at}.${k} must be a non-empty string`);
  return v;
}

function bounded(o: Record<string, unknown>, k: string, at: string, optional: boolean): void {
  const v = o[k];
  if (v === undefined && optional) return;
  if (typeof v !== "string") throw new TypeError(`${at}.${k} must be a string`);
  if (TEXT.encode(v).length > EXTERNAL_EVENT_LIMITS.textBytes)
    throw new TypeError(`${at}.${k} is over ${EXTERNAL_EVENT_LIMITS.textBytes} bytes`);
}

function title(o: Record<string, unknown>, at: string): void {
  if (str(o, "title", at).length > EXTERNAL_EVENT_LIMITS.titleChars)
    throw new TypeError(`${at}.title is over ${EXTERNAL_EVENT_LIMITS.titleChars} characters`);
}

/** A `LocalizedName`: an object with a string `zh` and a string `en`. */
function localizedName(x: unknown, at: string): void {
  const o = obj(x, at);
  if (typeof o.zh !== "string" || typeof o.en !== "string")
    throw new TypeError(`${at} must have a string zh and a string en`);
}

function oneOf(o: Record<string, unknown>, k: string, at: string, allowed: string[]): void {
  if (typeof o[k] !== "string" || !allowed.includes(o[k] as string))
    throw new TypeError(`${at}.${k} must be one of ${allowed.join(", ")}`);
}

/** Checks the events a target appends and returns them; throws `TypeError` naming the field. */
export function parseExternalEvents(x: unknown): ExternalEvent[] {
  if (!Array.isArray(x)) throw new TypeError("events must be an array");
  if (x.length > EXTERNAL_EVENT_LIMITS.events)
    throw new TypeError(`events has more than ${EXTERNAL_EVENT_LIMITS.events} items`);
  x.forEach((raw, i) => {
    const at = `events[${i}]`;
    const e = obj(raw, at);
    const p = obj(e.payload, `${at}.payload`);
    const pa = `${at}.payload`;
    switch (e.type) {
      case "external_message":
        str(p, "messageId", pa);
        oneOf(p, "role", pa, ["assistant"]);
        bounded(p, "text", pa, false);
        break;
      case "external_activity":
        str(p, "activityId", pa);
        title(p, pa);
        bounded(p, "detail", pa, true);
        oneOf(p, "status", pa, ["running", "done", "failed"]);
        break;
      case "external_request": {
        str(p, "requestId", pa);
        title(p, pa);
        bounded(p, "detail", pa, true);
        if (!Array.isArray(p.options) || p.options.length === 0)
          throw new TypeError(`${pa}.options must be a non-empty array`);
        p.options.forEach((opt, j) => {
          const o = obj(opt, `${pa}.options[${j}]`);
          str(o, "id", `${pa}.options[${j}]`);
          localizedName(o.label, `${pa}.options[${j}].label`);
        });
        break;
      }
      case "external_turn":
        oneOf(p, "state", pa, ["ended", "failed"]);
        if (p.error !== undefined && typeof p.error !== "string")
          throw new TypeError(`${pa}.error must be a string`);
        break;
      default:
        throw new TypeError(`${at}.type is not an external event type`);
    }
  });
  return x as ExternalEvent[];
}
