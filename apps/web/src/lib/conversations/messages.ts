import type { Effort } from "../agents";
import type { FirstMessageLocation } from "../conversation-locations";
import type { PermissionSelection } from "../permissions";
import type { MessageToken, ModelRef } from "./content";
import type { ConversationEvent } from "./events";
import type { Conversation } from "./views";

/** What a message carries besides its text (`POST …/messages`, the first message). */
export interface MessageInput {
  /** The person's text, one {@link TOKEN_MARKER} per token in `tokens`, in order. */
  text: string;
  clientMessageId: string;
  /**
   * Inline tokens (composer inline tokens spec §3.1): connectors, connector resources, library
   * files, project files and the sender's conversations, in text order.
   */
  tokens?: MessageToken[];
  /** Uploaded files (the attachment cards), by id. */
  files?: string[];
  /** Switch the conversation's model from the next run (the agent's own model = back to it). */
  model?: ModelRef;
  effort?: Effort;
  /** A send confirmed together with restoring an archived local mode. */
  expectedLocalModeRevision?: number;
  /** A retry after a failed run: the seq of the repeated message. */
  retryOf?: number;
  /** Invoke this skill (phase D): `text` is its arguments. */
  skill?: { name: string };
}

/**
 * The sender's browser time zone and UI language, sent with every message (run context spec
 * §3.4): the kernel uses them unless the person set a time zone in their preferences.
 */
export function browserContext(): { timeZone?: string; locale?: "zh" | "en" } {
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    timeZone = undefined;
  }
  const lang = typeof document === "undefined" ? "" : document.documentElement.lang;
  const locale = lang === "zh" || lang === "en" ? lang : undefined;
  return {
    ...(timeZone !== undefined && { timeZone }),
    ...(locale !== undefined && { locale }),
  };
}

export const messageBody = (m: MessageInput) => ({
  text: m.text,
  clientMessageId: m.clientMessageId,
  ...(m.tokens !== undefined && m.tokens.length > 0 && { tokens: m.tokens }),
  ...(m.files !== undefined && m.files.length > 0 && { files: m.files }),
  ...(m.model !== undefined && { model: m.model }),
  ...(m.effort !== undefined && { effort: m.effort }),
  ...(m.retryOf !== undefined && { retryOf: m.retryOf }),
  ...(m.skill !== undefined && { skill: m.skill }),
  ...browserContext(),
});

/**
 * What a new conversation's first message to an agent asks for (`POST …/conversations/first-message`):
 * the message, the permission profile chosen in the composer (with the consented scope revision for
 * Auto) and the device and project; no device for a device-less restricted choice.
 */
export interface AgentFirstMessageRequest extends FirstMessageLocation {
  agentId: string;
  message: Omit<MessageInput, "retryOf" | "clientMessageId" | "expectedLocalModeRevision">;
  permission: PermissionSelection;
}

/**
 * A first message to a local agent (a conversation target, local agents spec Part 2): its own
 * `model`, `effort` and `mode` at the top level, a plain text message (no tokens, files, skill or
 * message-level model), and no permission profile.
 */
export interface LocalLaunch {
  deviceId: string;
  agent: string;
  mode: string;
  root: string;
}

export interface TargetFirstMessageRequest extends FirstMessageLocation {
  confirmedLaunch?: LocalLaunch;
  target: { extension: string; targetKey: string };
  message: { text: string };
  model?: string;
  effort?: string;
  mode?: string;
}

/** What a new conversation's first message asks for: an agent or a target. */
export type FirstMessageRequest = AgentFirstMessageRequest | TargetFirstMessageRequest;

/** A request to a target (it has no `agentId`). */
export const isTargetRequest = (r: FirstMessageRequest): r is TargetFirstMessageRequest =>
  "target" in r;

/** The first message's answer: 201 created, or 200 for a retry of the same request. */
export interface FirstMessageAnswer {
  conversation: Conversation;
  event: ConversationEvent;
  /** Every event the create wrote, from seq 1 (the initial profile, a `model_switched` …). */
  events: ConversationEvent[];
}

/**
 * The first message's exact request body, built once (the browser context included): every retry
 * of it sends these bytes again, so a retry after a lost answer is the same request to the kernel
 * (same `clientMessageId`, same body) and never a second conversation.
 */
export function serializeFirstMessage(r: FirstMessageRequest, clientMessageId: string): string {
  if (isTargetRequest(r))
    return JSON.stringify({
      target: r.target,
      confirmedLaunch: r.confirmedLaunch,
      locationRef: r.locationRef,
      projectBinding: r.projectBinding,
      message: { text: r.message.text, clientMessageId, ...browserContext() },
      ...(r.deviceId !== undefined ? { deviceId: r.deviceId } : {}),
      ...(r.project !== undefined ? { project: r.project } : {}),
      ...(r.model !== undefined ? { model: r.model } : {}),
      ...(r.effort !== undefined ? { effort: r.effort } : {}),
      ...(r.mode !== undefined ? { mode: r.mode } : {}),
    });
  return JSON.stringify({
    agentId: r.agentId,
    locationRef: r.locationRef,
    projectBinding: r.projectBinding,
    message: messageBody({ ...r.message, clientMessageId }),
    ...(r.deviceId !== undefined ? { deviceId: r.deviceId } : {}),
    ...(r.project !== undefined ? { project: r.project } : {}),
    permission: r.permission,
  });
}

/** A row action without a current org: AppFrame shows `shell.noCurrentOrg`. */
export class NoCurrentOrgError extends Error {
  constructor() {
    super("no current organization");
    this.name = "NoCurrentOrgError";
  }
}
