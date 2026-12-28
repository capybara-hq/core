import { createHmac } from "node:crypto";
import type { FakeSlackMessage } from "./types.js";

/** Direct message event (`message.im`; default channel `D<user>`). */
export function slackDmEvent(
  user: string,
  text: string,
  opts: { ts?: string; channel?: string; team?: string; extra?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return {
    type: "message",
    channel_type: "im",
    channel: opts.channel ?? `D${user}`,
    user,
    text,
    ts: opts.ts ?? `${1_750_000_000 + Math.floor(Math.random() * 1e6)}.000100`,
    ...(opts.team !== undefined && { team: opts.team }),
    ...opts.extra,
  };
}

/** Channel mention event (`app_mention`; provide `threadTs` when inside a thread). */
export function slackMentionEvent(
  user: string,
  botUserId: string,
  text: string,
  opts: { ts?: string; channel?: string; threadTs?: string; team?: string } = {},
): Record<string, unknown> {
  return {
    type: "app_mention",
    channel: opts.channel ?? "C0001",
    user,
    text: `<@${botUserId}> ${text}`,
    ts: opts.ts ?? `${1_750_000_000 + Math.floor(Math.random() * 1e6)}.000200`,
    ...(opts.threadTs !== undefined && { thread_ts: opts.threadTs }),
    ...(opts.team !== undefined && { team: opts.team }),
  };
}

/**
 * Interactive payload when a user clicks a button on a message (`block_actions`). `message` is a
 * message recorded by the fake Slack server, `actionId` / `value` come from its blocks, and
 * `stateValues` is `state.values` (for multi-select submissions).
 */
export function slackBlockAction(
  user: { id: string; teamId: string; name?: string },
  message: FakeSlackMessage,
  action: { actionId: string; value?: string; blockId?: string },
  opts: { actionTs?: string; stateValues?: Record<string, unknown>; triggerId?: string } = {},
): Record<string, unknown> {
  return {
    type: "block_actions",
    user: { id: user.id, team_id: user.teamId, username: user.name ?? user.id, name: user.name },
    team: { id: user.teamId, domain: "fake" },
    api_app_id: "A0001",
    trigger_id: opts.triggerId ?? `trig-${Math.random().toString(36).slice(2)}`,
    container: {
      type: "message",
      message_ts: message.ts,
      channel_id: message.channel,
      is_ephemeral: false,
      ...(message.threadTs !== undefined && { thread_ts: message.threadTs }),
    },
    channel: { id: message.channel, name: message.channel.startsWith("D") ? "directmessage" : "c" },
    message: {
      type: "message",
      ts: message.ts,
      text: message.text,
      blocks: message.blocks,
      ...(message.threadTs !== undefined && { thread_ts: message.threadTs }),
    },
    state: { values: opts.stateValues ?? {} },
    actions: [
      {
        type: "button",
        action_id: action.actionId,
        block_id: action.blockId ?? "b",
        ...(action.value !== undefined && { value: action.value }),
        action_ts: opts.actionTs ?? `${Date.now() / 1000}`,
      },
    ],
  };
}

/** Finds a button in message blocks matching `match`, returning `{ actionId, value, blockId, url }`. */
export function findSlackButton(
  blocks: unknown[] | undefined,
  match: (el: {
    action_id: string;
    value?: string;
    url?: string;
    text?: { text?: string };
  }) => boolean,
): { actionId: string; value?: string; blockId?: string; url?: string } | undefined {
  for (const b of blocks ?? []) {
    const block = b as { type?: string; block_id?: string; elements?: unknown[] };
    if (block.type !== "actions") continue;
    for (const e of block.elements ?? []) {
      const el = e as { type?: string; action_id: string; value?: string; url?: string };
      if (el.type === "button" && match(el)) {
        return {
          actionId: el.action_id,
          ...(el.value !== undefined && { value: el.value }),
          ...(block.block_id !== undefined && { blockId: block.block_id }),
          ...(el.url !== undefined && { url: el.url }),
        };
      }
    }
  }
  return undefined;
}

/**
 * An Events API `event_callback` body: what Slack posts to a webhook Request URL, and the payload
 * of a Socket Mode `events_api` envelope (the same object, so both inbound modes see one shape).
 */
export function slackEventCallback(
  event: Record<string, unknown>,
  opts: { teamId?: string; eventId?: string } = {},
): Record<string, unknown> {
  return {
    token: "verification-token",
    team_id: opts.teamId ?? "T0001",
    api_app_id: "A0001",
    type: "event_callback",
    event_id: opts.eventId ?? `Ev${Math.random().toString(36).slice(2, 10)}`,
    event_time: Math.floor(Date.now() / 1000),
    event,
  };
}

/**
 * Signs a Slack webhook request the way Slack does
 * (https://docs.slack.dev/authentication/verifying-requests-from-slack/): returns the
 * `x-slack-request-timestamp` and `x-slack-signature` headers, where the signature is
 * `v0=` + hex HMAC-SHA256(signingSecret, `v0:<ts>:<raw body>`). `ts` is in seconds.
 */
export function signSlackWebhook(
  body: string | Uint8Array,
  signingSecret: string,
  ts: number,
): Record<string, string> {
  const raw = typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
  const mac = createHmac("sha256", signingSecret).update(`v0:${ts}:`).update(raw).digest("hex");
  return { "x-slack-request-timestamp": String(ts), "x-slack-signature": `v0=${mac}` };
}

/** The form body Slack posts for an interactive payload (`payload=<url-encoded JSON>`). */
export const slackInteractiveForm = (payload: Record<string, unknown>): string =>
  new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
