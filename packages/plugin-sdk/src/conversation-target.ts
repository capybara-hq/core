import { createHash } from "node:crypto";
import type { DevicePersonHandle } from "./ctx.js";
import { strictRecord } from "./device-control-fields.js";
import { parseTreeStop, type TreeStop } from "./device-controls.js";
import { endedFields, treeResume } from "./external-display.js";
import { findMode, selectLocalAgentMode } from "./local-agent-mode.js";
import type { LocalizedName } from "./plugin-package.js";
import { sortedJson } from "./sorted-json.js";

export type LocalAgentKind = "claude" | "codex" | "agy" | "copilot" | "qwen" | "kimi";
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
  | "yolo"
  | "allow-all"
  | "auto-edit";
export type LocalAgentTier = "read-only" | "ask" | "edits" | "auto" | "full";

export interface LocalAgentModeSpec {
  readonly id: LocalAgentMode;
  readonly tier: LocalAgentTier;
  readonly native: {
    readonly launchArgs: readonly string[];
    readonly sessionMode?: string;
    readonly settings?: Readonly<Record<string, string>>;
  };
}

export interface LocalAgentSpec {
  readonly kind: LocalAgentKind;
  readonly personDefault: string;
  readonly agentDefault?: string;
  readonly modes: readonly LocalAgentModeSpec[];
}

const specs = [
  {
    kind: "claude",
    personDefault: "manual",
    agentDefault: "bypassPermissions",
    modes: [
      { id: "manual", tier: "ask", native: { launchArgs: ["--permission-mode", "manual"] } },
      { id: "plan", tier: "read-only", native: { launchArgs: ["--permission-mode", "plan"] } },
      {
        id: "acceptEdits",
        tier: "edits",
        native: { launchArgs: ["--permission-mode", "acceptEdits"] },
      },
      { id: "auto", tier: "auto", native: { launchArgs: ["--permission-mode", "auto"] } },
      {
        id: "bypassPermissions",
        tier: "full",
        native: { launchArgs: ["--dangerously-skip-permissions"] },
      },
    ],
  },
  {
    kind: "codex",
    personDefault: "read-only",
    agentDefault: "full-access",
    modes: [
      {
        id: "read-only",
        tier: "read-only",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "on-request", sandbox: "read-only" },
        },
      },
      {
        id: "untrusted",
        tier: "ask",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
        },
      },
      // Pending real-machine verification: sandboxed commands may make this tier auto.
      {
        id: "default",
        tier: "edits",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "on-request", sandbox: "workspace-write" },
        },
      },
      {
        id: "full-access",
        tier: "full",
        native: {
          launchArgs: [],
          settings: { approvalPolicy: "never", sandbox: "danger-full-access" },
        },
      },
    ],
  },
  {
    kind: "agy",
    personDefault: "default",
    agentDefault: "yolo",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "default" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      {
        id: "accept-edits",
        tier: "edits",
        native: { launchArgs: [], sessionMode: "accept-edits" },
      },
      { id: "auto", tier: "auto", native: { launchArgs: [], sessionMode: "auto" } },
      { id: "yolo", tier: "full", native: { launchArgs: ["--dangerously-skip-permissions"] } },
    ],
  },
  {
    kind: "copilot",
    personDefault: "default",
    agentDefault: "allow-all",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "agent" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      {
        id: "allow-all",
        tier: "full",
        native: { launchArgs: ["--allow-all"], sessionMode: "agent" },
      },
    ],
  },
  {
    kind: "qwen",
    personDefault: "default",
    agentDefault: "yolo",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: ["--approval-mode", "default"] } },
      { id: "plan", tier: "read-only", native: { launchArgs: ["--approval-mode", "plan"] } },
      { id: "auto-edit", tier: "edits", native: { launchArgs: ["--approval-mode", "auto-edit"] } },
      { id: "auto", tier: "auto", native: { launchArgs: ["--approval-mode", "auto"] } },
      { id: "yolo", tier: "full", native: { launchArgs: ["--approval-mode", "yolo"] } },
    ],
  },
  {
    kind: "kimi",
    personDefault: "default",
    agentDefault: "auto",
    modes: [
      { id: "default", tier: "ask", native: { launchArgs: [], sessionMode: "default" } },
      { id: "plan", tier: "read-only", native: { launchArgs: [], sessionMode: "plan" } },
      { id: "yolo", tier: "auto", native: { launchArgs: [], sessionMode: "yolo" } },
      { id: "auto", tier: "full", native: { launchArgs: [], sessionMode: "auto" } },
    ],
  },
] as const satisfies readonly LocalAgentSpec[];

/** A proposed launch or mode change. Only the kernel can authorize it. */
export interface TargetLaunch {
  agent: LocalAgentKind;
  mode: LocalAgentMode;
}

export interface LocalAgentModePolicy extends TargetLaunch {
  tier: LocalAgentTier;
  mayAsk: boolean;
  elevated: boolean;
  requiresGrant: boolean;
  requiresOwnerReview: boolean;
}

function explicitMode(kind: LocalAgentKind, native: LocalAgentModeSpec["native"]): boolean {
  const { settings, sessionMode, launchArgs } = native;
  switch (kind) {
    case "codex":
      return !!settings?.approvalPolicy?.trim() && !!settings.sandbox?.trim();
    case "agy":
      return !!sessionMode?.trim() || launchArgs.includes("--dangerously-skip-permissions");
    case "kimi":
    case "copilot":
      return !!sessionMode?.trim();
    case "claude":
    case "qwen": {
      if (kind === "claude" && launchArgs.includes("--dangerously-skip-permissions")) return true;
      const flag = kind === "claude" ? "--permission-mode" : "--approval-mode";
      const index = launchArgs.indexOf(flag);
      const value = launchArgs[index + 1]?.trim();
      return index >= 0 && !!value && !value.startsWith("-");
    }
  }
}

/** Validate a proposed mode table without changing the built-in policy. */
export function assertLocalAgentSpecs(table: readonly LocalAgentSpec[]): void {
  const kinds = new Set<string>();
  for (const { kind, modes, personDefault, agentDefault } of table) {
    if (kinds.has(kind) || !modes.length)
      throw new TypeError("Duplicate or empty local agent kind");
    kinds.add(kind);
    const ids = new Set<string>();
    const mappings = new Set<string>();
    for (const { id, native } of modes) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || ids.has(id))
        throw new TypeError("Invalid or duplicate local agent mode");
      ids.add(id);
      const mapping = sortedJson(native);
      if (mappings.has(mapping)) throw new TypeError("Duplicate native mode mapping");
      mappings.add(mapping);
      if (!explicitMode(kind, native)) throw new TypeError("Missing explicit native mode");
    }
    const person = modes.find((m) => m.id === personDefault);
    if (person?.tier !== "ask" && person?.tier !== "read-only")
      throw new TypeError("Invalid person default");
    const full = modes.filter((m) => m.tier === "full");
    if (agentDefault === undefined ? full.length > 0 : !full.some((m) => m.id === agentDefault))
      throw new TypeError("Invalid agent default");
  }
}

function findAgent(table: readonly LocalAgentSpec[], agent: string): LocalAgentSpec {
  const spec = table.find((s) => s.kind === agent);
  if (!spec) throw new TypeError("Unknown local agent");
  return spec;
}

function freezeTable(value: unknown): void {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeTable(child);
    Object.freeze(value);
  }
}
freezeTable(specs);
assertLocalAgentSpecs(specs);

export function localAgentSpecs(): readonly LocalAgentSpec[] {
  return specs;
}

/** Shared policy for kernel and daemon. Every agent launch and turn needs a covering grant. */
export function localAgentModePolicy(
  agent: string,
  initiator: "person" | "agent",
  mode?: string,
): LocalAgentModePolicy {
  const spec = findAgent(specs, agent);
  const { id, tier } = selectLocalAgentMode(spec, initiator, mode);
  const elevated = tier === "full";
  return Object.freeze({
    agent: spec.kind,
    mode: id,
    tier,
    mayAsk: !elevated,
    elevated,
    requiresGrant: initiator === "agent",
    requiresOwnerReview: initiator === "person" && elevated,
  });
}

/** Canonical digest input for the mode and native mapping the daemon will apply. */
export function canonicalLocalAgentMode(
  kind: LocalAgentKind,
  mode: string,
  tier: LocalAgentTier,
  native: LocalAgentModeSpec["native"],
): string {
  return sortedJson({ v: 1, kind, mode, tier, native });
}

export function localAgentModeDigest(kind: string, mode: string): string {
  const spec = findAgent(specs, kind);
  const { tier, native } = findMode(spec, mode);
  return createHash("sha256")
    .update(canonicalLocalAgentMode(spec.kind, mode, tier, native))
    .digest("hex");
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

/** Viewer-localized notices have no free-form text or parameters. */
export const EXTERNAL_NOTICE_CODES = Object.freeze([
  "mode_change_required",
  "version_unverified",
  "version_unknown",
  "version_newer",
  "no_usable_options",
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

/** Target events only. The kernel alone writes user messages and answers to requests. */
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
            | { contextWindow?: never }
            | {
                treeId: string;
                turnId: string;
                /** Tokens used and effective capacity at completion. Display only. */
                contextWindow?: { used: number; total: number };
              }
          ))
        | {
            state: "failed";
            code: ExternalTurnFailureCode;
            contextWindow?: never;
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

function treeError(value: unknown, at: string): string | undefined {
  if (value === undefined) return;
  const limit = EXTERNAL_EVENT_LIMITS.treeErrorBytes;
  if (typeof value !== "string" || value.length > limit || bytes(value) > limit)
    throw new TypeError(`${at}.error must be text of at most ${limit} bytes`);
  // Remove control, directional and separator characters, including unpaired surrogates.
  return value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").trim() || undefined;
}

// Snapshot bounded own data entries before mapping. Array methods supplied by a caller
// can bypass validation, and even an ordinary map skips holes preserved by structuredClone.
function denseEntries(value: unknown, at: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${at} must be an array`);
  const length: number = value.length;
  if (length > max) throw new TypeError(`${at} has more than ${max} items`);
  const entries: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry || !("value" in entry)) throw new TypeError(`${at}[${i}] must be an array entry`);
    entries.push(entry.value);
  }
  return entries;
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
        return { type: "external_turn", payload: { state, ...endedFields(p, ids) } };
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
    total += size + 1;
    return e;
  });
  if (total > EXTERNAL_EVENT_LIMITS.callBytes)
    throw new TypeError(
      `events are ${total} bytes as JSON, over ${EXTERNAL_EVENT_LIMITS.callBytes} per call`,
    );
  return out;
}
