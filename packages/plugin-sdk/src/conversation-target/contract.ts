import type { DevicePersonHandle } from "../ctx.js";
import { strictRecord } from "../device-control-fields.js";
import type { LocalCommandCatalogObservation } from "../local-command-catalog.js";
import type { LocalGoalObservation } from "../local-goal-values.js";
import type { LocalizedName } from "../plugin-package.js";
import type { TargetLaunch } from "./local-agents.js";

export function oneOf<T extends string>(
  o: Record<string, unknown>,
  k: string,
  at: string,
  allowed: readonly T[],
): T {
  if (typeof o[k] !== "string" || !allowed.includes(o[k] as T))
    throw new TypeError(`${at}.${k} must be one of ${allowed.join(", ")}`);
  return o[k] as T;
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

/** A model as offered by a conversation target on a specific device. */
export interface TargetModelOption extends TargetOption {
  /** Raw effort IDs. Omit to inherit the device list. An empty list disables effort selection. */
  efforts?: string[];
}

/** What a target offers on one of the person's devices. */
export interface TargetDeviceOptions {
  deviceId: string;
  /** Whether the target is ready on this device; null when the provider cannot tell. */
  ready: boolean | null;
  models: TargetModelOption[];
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
  /** A key in this plugin's plugin.json icons map matching PLUGIN_ICON_KEY_RE. */
  icon?: string;
  devices: TargetDeviceOptions[];
}

/**
 * What every {@link ConversationTarget} method receives. `person` is the kernel's handle of the
 * person the call is made for (live only during the call). For `targets` it is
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

export type LocalTargetReadMethod = "readLocalCommands" | "readLocalGoal";

/** The kernel supplies a deeply frozen copy, including command entries. */
export type ReadonlyLocalObservation<T> = {
  readonly [K in keyof T]: ReadonlyLocalObservation<T[K]>;
};

/**
 * Read an existing local session for its owner. The person handle is scoped to this read,
 * conversation and device. It grants no general host access or mirror writes. Return the
 * supplied observation unchanged. It carries no revision and authorizes no operation.
 */
export type LocalTargetReadCall<M extends LocalTargetReadMethod = LocalTargetReadMethod> = {
  [K in M]: ConversationTargetCall & {
    readonly conversationId: string;
    readonly deviceId: string;
    readonly method: K;
    readonly observation: ReadonlyLocalObservation<
      K extends "readLocalCommands" ? LocalCommandCatalogObservation : LocalGoalObservation
    >;
  };
}[M];

/**
 * `send` and `answer` return void on acceptance. Return `tree_gone` only for a definite
 * rejection before acceptance. An exception, timeout or uncertain delivery cannot establish
 * this outcome. Never replay an accepted or uncertain turn.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: successful handlers return Promise<void>
export type ConversationTargetResult = void | { code: "tree_gone" };

/**
 * Check the value returned across the extension boundary. Throw on any other shape.
 * Never infer a definite refusal from an error message or a malformed reply.
 */
export function parseConversationTargetResult(value: unknown): ConversationTargetResult {
  if (value === undefined) return;
  const result = strictRecord(value, ["code"], "conversation target result");
  if (!Object.hasOwn(result, "code") || result.code !== "tree_gone")
    throw new TypeError("Invalid conversation target result");
  return Object.freeze({ code: "tree_gone" });
}

/** What a `conversation-target@1` provider implements. */
export interface ConversationTarget {
  /** The targets the person can start a conversation with, with options per personal device. */
  targets(a: ConversationTargetCall): Promise<ConversationTargetInfo[]>;
  /**
   * Opt in per method to receiving V1 observation input. Declare this object, each enabled
   * flag and its callback as own data properties. Class providers should use instance fields.
   */
  readonly localReadInputV1?: { readonly [M in LocalTargetReadMethod]?: true };
  /** Observe the live command catalog without starting or waking a service. */
  readLocalCommands?(
    a: LocalTargetReadCall<"readLocalCommands">,
  ): Promise<LocalCommandCatalogObservation>;
  /** Observe the live goal separately, only on explicit request from the owner. */
  readLocalGoal?(a: LocalTargetReadCall<"readLocalGoal">): Promise<LocalGoalObservation>;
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
  /**
   * Send a later message idempotently by `messageId`. `interrupt` asks to stop the current turn.
   * On `tree_gone` the kernel fences and reconciles the old tree before it may evaluate fresh
   * admission once for the same message and a new tree. A daemon never relaunches on its own.
   */
  send(
    a: ConversationTargetCall & {
      conversationId: string;
      deviceId: string | null;
      text: string;
      messageId: string;
      interrupt: boolean;
    },
  ): Promise<ConversationTargetResult>;
  /** Answer a request idempotently by `requestId`. On `tree_gone` close it as stale. Never relaunch. */
  answer(
    a: ConversationTargetCall & {
      conversationId: string;
      deviceId: string | null;
      requestId: string;
      optionId: string;
      /** Lowercase SHA-256 hex of the reviewed UTF-8 text. Grants no authority. */
      digest?: string;
      /** Absolute decision expiry in milliseconds since the Unix epoch. */
      expiresAt?: number;
    },
  ): Promise<ConversationTargetResult>;
  /** Stops the current turn. */
  stop(
    a: ConversationTargetCall & { conversationId: string; deviceId: string | null },
  ): Promise<void>;
  /** The conversation was deleted: release what the target holds for it. */
  deleted(
    a: ConversationTargetCall & { conversationId: string; deviceId: string | null },
  ): Promise<void>;
}
