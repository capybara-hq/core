import type { ServerResponse } from "node:http";

/**
 * A programmable fake Telegram Bot API (for the Telegram channel plugin's tests).
 */

export interface FakeTelegramBot {
  /** `<id>:<secret>`, as BotFather issues it. */
  token: string;
  id: number;
  username: string;
  firstName?: string;
  /** getMe `can_read_all_group_messages` (privacy mode off); default false. */
  canReadAllGroupMessages?: boolean;
  /** getMe `has_topics_enabled` (forum topics in private chats); default false. */
  hasTopicsEnabled?: boolean;
}

/** One Bot API call with a known token (parameters merged from query string and body). */
export interface FakeTelegramCall {
  method: string;
  token: string;
  params: Record<string, unknown>;
  at: number;
}

/** A message the bot sent (`sendMessage`) or an edit of one (`editMessageText`). */
export interface FakeTelegramMessage {
  /** Sending bot id (the numeric part of the token before `:`). */
  botId: number;
  chatId: number;
  messageId: number;
  text: string;
  parseMode?: string;
  replyMarkup?: unknown;
  messageThreadId?: number;
  replyToMessageId?: number;
  /** The uploaded file of a `sendPhoto` / `sendDocument` (the text is its caption). */
  file?: { kind: "photo" | "document"; name: string; contentType: string; data: Buffer };
  at: number;
}

/** An injected error answer: `status` is the HTTP status, `errorCode` defaults to it. */
export interface FakeTelegramFailure {
  status: number;
  errorCode?: number;
  description: string;
  retryAfter?: number;
  migrateToChatId?: number;
}

export interface FakeTelegramOptions {
  /** The bots this fake serves; default one bot (`123456:fake-telegram-token`, `capybara_bot`). */
  bots?: FakeTelegramBot[];
}

export interface FakeTelegramServer {
  url: string;
  /** Same as `url`: the client appends `/bot<token>/<method>`. */
  apiUrl: string;
  /** The first bot (the default for every `token?` argument). */
  bot: FakeTelegramBot;
  bots: FakeTelegramBot[];
  /** sendMessage results, in order. */
  messages: FakeTelegramMessage[];
  /** Successful editMessageText calls, in order (markup-only edits are recorded too). */
  edits: FakeTelegramMessage[];
  /**
   * Looks up the latest recorded message (after any edits) for `chatId` and `messageId`.
   * Scoped to `botId`, defaulting to the first bot when omitted.
   */
  message(chatId: number, messageId: number, botId?: number): FakeTelegramMessage | undefined;
  calls: FakeTelegramCall[];
  /** answerCallbackQuery `callback_query_id`s, in order. */
  callbackAnswers: string[];
  /** Queues an update for the bot, assigns its `update_id` and returns it; wakes a long poll. */
  push(update: Record<string, unknown>, token?: string): number;
  /** The highest offset passed to getUpdates (0 before any). */
  confirmedOffset(token?: string): number;
  /** Updates pushed and not yet confirmed. */
  pending(token?: string): number;
  /** In-flight getUpdates requests. */
  activePollers(token?: string): number;
  /**
   * The peak number of overlapping getUpdates requests: a request that arrives while another is in
   * flight counts as concurrent with it, although it ends the earlier one with 409.
   */
  maxConcurrentPollers(token?: string): number;
  /**
   * The client TCP ports of the in-flight getUpdates requests; dual-replica tests map them to the
   * replica process holding the poll.
   */
  pollerPeerPorts(token?: string): number[];
  /** Sets (or clears with null) the webhook getWebhookInfo reports; while set, getUpdates is 409. */
  setWebhook(url: string | null, token?: string): void;
  /** The next `count` (default 1) calls of `method` answer with `failure`. */
  failNext(method: string, failure: FakeTelegramFailure, count?: number): void;
  /** Every later call of `method` waits `ms` before answering (0 cancels). */
  delay(method: string, ms: number): void;
  close(): Promise<void>;
}

export type TgUser = {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
};

export type TgChat = {
  id: number;
  type: "private" | "group" | "supergroup";
  title?: string;
  is_forum?: boolean;
};

export interface UploadedPart {
  field: string;
  name: string;
  contentType: string;
  data: Buffer;
}

export interface Poller {
  res: ServerResponse;
  port: number | undefined;
  limit: number;
  timer: NodeJS.Timeout;
}

export interface BotState {
  bot: FakeTelegramBot;
  queue: Record<string, unknown>[];
  nextUpdateId: number;
  confirmed: number;
  webhook: string;
  allowed: Set<string> | undefined;
  pollers: Poller[];
  peakPollers: number;
}

export interface FakeTelegramState {
  states: Map<string, BotState>;
  first: FakeTelegramBot;
  messages: FakeTelegramMessage[];
  edits: FakeTelegramMessage[];
  calls: FakeTelegramCall[];
  callbackAnswers: string[];
  failures: { method: string; failure: FakeTelegramFailure; left: number }[];
  delays: Map<string, number>;
  /** Per bot and chat: the last message id sent. */
  lastMessageId: Map<string, number>;
  /** Per bot, chat and message: the current text and markup (for "message is not modified"). */
  current: Map<string, FakeTelegramMessage>;
  /** Pending `delay` waits, cleared (and released) on close. */
  delayTimers: Map<NodeJS.Timeout, () => void>;
  closed: boolean;
}
