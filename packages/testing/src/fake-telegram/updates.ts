import { nowSec } from "./protocol.js";
import type { FakeTelegramBot, TgChat, TgUser } from "./types.js";

let seq = 0;
const nextMessageId = () => 1000 + ++seq;

function userOf(u: TgUser): Record<string, unknown> {
  return {
    id: u.id,
    is_bot: u.is_bot ?? false,
    first_name: u.first_name,
    ...(u.last_name !== undefined && { last_name: u.last_name }),
    ...(u.username !== undefined && { username: u.username }),
  };
}

/** A `bot_command` entity when the text starts with `/command`. */
function commandEntities(text: string): { type: string; offset: number; length: number }[] {
  const m = /^\/[A-Za-z0-9_]+(@[A-Za-z0-9_]+)?/.exec(text);
  return m ? [{ type: "bot_command", offset: 0, length: m[0].length }] : [];
}

/** An update with a private (direct) message from `from`. */
export function telegramPrivateMessage(
  from: TgUser,
  text: string,
  o: { messageId?: number; date?: number } = {},
): Record<string, unknown> {
  const entities = commandEntities(text);
  return {
    message: {
      message_id: o.messageId ?? nextMessageId(),
      date: o.date ?? nowSec(),
      chat: {
        id: from.id,
        type: "private",
        first_name: from.first_name,
        ...(from.last_name !== undefined && { last_name: from.last_name }),
        ...(from.username !== undefined && { username: from.username }),
      },
      from: userOf(from),
      text,
      ...(entities.length > 0 && { entities }),
    },
  };
}

/**
 * An update with a group message. `mention` (with or without `@`) adds a `mention` entity at its
 * UTF-16 offset, prefixing `@<mention> ` when the text lacks it; `replyTo` sets `reply_to_message`
 * (from the bot when `fromBot` is given); `messageThreadId` sets the thread, with
 * `is_topic_message` defaulting to the chat's `is_forum`; `caption` turns the message into a photo
 * whose caption carries the text and entities.
 */
export function telegramGroupMessage(
  chat: TgChat,
  from: TgUser,
  text: string,
  o: {
    messageId?: number;
    mention?: string;
    replyTo?: { messageId: number; fromBot?: FakeTelegramBot; text?: string };
    messageThreadId?: number;
    isTopicMessage?: boolean;
    caption?: boolean;
  } = {},
): Record<string, unknown> {
  let body = text;
  const entities: { type: string; offset: number; length: number }[] = commandEntities(text);
  if (o.mention !== undefined) {
    const handle = o.mention.startsWith("@") ? o.mention : `@${o.mention}`;
    if (!body.includes(handle)) body = `${handle} ${body}`;
    entities.splice(0, entities.length, ...commandEntities(body));
    entities.push({ type: "mention", offset: body.indexOf(handle), length: handle.length });
  }
  const date = nowSec();
  const isTopic = o.isTopicMessage ?? (chat.is_forum === true ? true : undefined);
  const r = o.replyTo;
  const replyFrom = r?.fromBot
    ? {
        id: r.fromBot.id,
        is_bot: true,
        first_name: r.fromBot.firstName ?? r.fromBot.username,
        username: r.fromBot.username,
      }
    : userOf(from);
  return {
    message: {
      message_id: o.messageId ?? nextMessageId(),
      date,
      chat,
      from: userOf(from),
      ...(o.messageThreadId !== undefined && { message_thread_id: o.messageThreadId }),
      ...(o.messageThreadId !== undefined &&
        isTopic !== undefined && { is_topic_message: isTopic }),
      ...(r && {
        reply_to_message: {
          message_id: r.messageId,
          date: date - 60,
          chat,
          from: replyFrom,
          text: r.text ?? "",
          ...(o.messageThreadId !== undefined && { message_thread_id: o.messageThreadId }),
        },
      }),
      ...(o.caption
        ? {
            photo: [
              {
                file_id: "fake-photo-small",
                file_unique_id: "fps",
                width: 90,
                height: 90,
                file_size: 1200,
              },
              {
                file_id: "fake-photo-large",
                file_unique_id: "fpl",
                width: 800,
                height: 800,
                file_size: 64000,
              },
            ],
            caption: body,
            ...(entities.length > 0 && { caption_entities: entities }),
          }
        : { text: body, ...(entities.length > 0 && { entities }) }),
    },
  };
}

/** An update with a callback query: `from` pressed an inline button with `data` on a bot message. */
export function telegramCallback(
  from: TgUser,
  message: { chatId: number; messageId: number; chatType?: string; messageThreadId?: number },
  data: string,
  o: { id?: string } = {},
): Record<string, unknown> {
  return {
    callback_query: {
      id: o.id ?? `cbq-${++seq}`,
      from: userOf(from),
      chat_instance: `ci${Math.abs(message.chatId)}`,
      data,
      message: {
        message_id: message.messageId,
        date: nowSec(),
        chat: {
          id: message.chatId,
          type: message.chatType ?? (message.chatId > 0 ? "private" : "supergroup"),
        },
        ...(message.messageThreadId !== undefined && {
          message_thread_id: message.messageThreadId,
        }),
      },
    },
  };
}

/** Finds an inline keyboard button in a `reply_markup` (object or JSON string). */
export function findTelegramButton(
  replyMarkup: unknown,
  pred: (b: { text: string; callback_data?: string; url?: string }) => boolean,
): { text: string; callback_data?: string; url?: string } | undefined {
  let markup = replyMarkup;
  if (typeof markup === "string") {
    try {
      markup = JSON.parse(markup);
    } catch {
      return undefined;
    }
  }
  const rows = (markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard;
  if (!Array.isArray(rows)) return undefined;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const b of row as { text: string; callback_data?: string; url?: string }[]) {
      if (pred(b)) return b;
    }
  }
  return undefined;
}

/** The headers Telegram sends to a webhook set with `secret_token`. */
export function telegramWebhookHeaders(secret: string): Record<string, string> {
  return { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret };
}
