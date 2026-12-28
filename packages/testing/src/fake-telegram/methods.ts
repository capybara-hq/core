import type { IncomingMessage, ServerResponse } from "node:http";
import {
  botIdOf,
  botUser,
  failJson,
  MAX_CAPTION,
  MAX_TEXT,
  nowSec,
  num,
  okJson,
  parseParams,
  readBody,
  replyJson,
  str,
  TelegramError,
  telegramTextLength,
  updateType,
} from "./protocol.js";
import type {
  BotState,
  FakeTelegramMessage,
  FakeTelegramState,
  Poller,
  UploadedPart,
} from "./types.js";

/** Drops updates of types not allowed, then returns up to `limit` of the queue. */
export function collectUpdates(s: BotState, limit: number): Record<string, unknown>[] {
  if (s.allowed) {
    const allowed = s.allowed;
    s.queue = s.queue.filter((u) => allowed.has(updateType(u) ?? ""));
  }
  return s.queue.slice(0, limit);
}

export function removePoller(s: BotState, p: Poller): void {
  clearTimeout(p.timer);
  const i = s.pollers.indexOf(p);
  if (i >= 0) s.pollers.splice(i, 1);
}

function prepareGetUpdates(s: BotState, params: Record<string, unknown>, req: IncomingMessage) {
  if (s.webhook !== "") {
    throw new TelegramError(
      409,
      "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
    );
  }
  const offset = num(params.offset);
  if (offset !== undefined && offset > 0) {
    s.queue = s.queue.filter((u) => (u.update_id as number) >= offset);
    s.confirmed = Math.max(s.confirmed, offset);
  } else if (offset !== undefined && offset < 0) {
    s.queue = s.queue.slice(offset);
  }
  const allowed = params.allowed_updates;
  if (Array.isArray(allowed)) {
    s.allowed = allowed.length > 0 ? new Set(allowed.map(String)) : undefined;
  }
  // An overlapping request counts as concurrent even though Telegram ends the earlier one.
  s.peakPollers = Math.max(s.peakPollers, s.pollers.length + 1);
  for (const earlier of [...s.pollers]) {
    removePoller(s, earlier);
    failJson(earlier.res, 409, "Conflict: terminated by other getUpdates request");
  }
  const limit = Math.min(Math.max(num(params.limit) ?? 100, 1), 100);
  const timeout = Math.max(num(params.timeout) ?? 0, 0);
  return { limit, timeout, ready: collectUpdates(s, limit), port: req.socket.remotePort };
}

function messageMediaFields(m: FakeTelegramMessage): Record<string, unknown> {
  if (!m.file) return { text: m.text };
  const media =
    m.file.kind === "photo"
      ? { photo: [{ file_id: "fake-photo", file_unique_id: "fp", width: 800, height: 800 }] }
      : {
          document: {
            file_id: "fake-document",
            file_unique_id: "fd",
            file_name: m.file.name,
            mime_type: m.file.contentType,
          },
        };
  return { ...(m.text !== "" && { caption: m.text }), ...media };
}

function messageResult(s: BotState, m: FakeTelegramMessage): Record<string, unknown> {
  return {
    message_id: m.messageId,
    from: botUser(s.bot),
    chat: { id: m.chatId, type: m.chatId > 0 ? "private" : "supergroup" },
    date: Math.floor(m.at / 1000),
    ...messageMediaFields(m),
    ...(m.messageThreadId !== undefined && { message_thread_id: m.messageThreadId }),
    ...(m.replyMarkup !== undefined && { reply_markup: m.replyMarkup }),
  };
}

/** `upload` set: a sendPhoto / sendDocument, whose text is the caption (up to 1024). */
function sendMessage(
  state: FakeTelegramState,
  s: BotState,
  params: Record<string, unknown>,
  upload?: { kind: "photo" | "document"; part: UploadedPart },
): Record<string, unknown> {
  const chatId = num(params.chat_id);
  if (chatId === undefined) throw new TelegramError(400, "Bad Request: chat not found");
  const text = (upload ? str(params.caption) : str(params.text)) ?? "";
  if (!upload && text === "") throw new TelegramError(400, "Bad Request: message text is empty");
  if (upload && upload.part.data.length === 0) {
    throw new TelegramError(400, "Bad Request: file must be non-empty");
  }
  if (telegramTextLength(text, str(params.parse_mode)) > (upload ? MAX_CAPTION : MAX_TEXT)) {
    throw new TelegramError(
      400,
      upload ? "Bad Request: message caption is too long" : "Bad Request: message is too long",
    );
  }
  const chatKey = `${s.bot.token}|${chatId}`;
  const messageId = (state.lastMessageId.get(chatKey) ?? 0) + 1;
  state.lastMessageId.set(chatKey, messageId);
  const threadId = num(params.message_thread_id);
  const replyParams = params.reply_parameters as { message_id?: unknown } | undefined;
  const replyTo = num(replyParams?.message_id) ?? num(params.reply_to_message_id);
  const parseMode = str(params.parse_mode);
  const m: FakeTelegramMessage = {
    botId: botIdOf(s.bot),
    chatId,
    messageId,
    text,
    ...(parseMode !== undefined && { parseMode }),
    ...(params.reply_markup !== undefined && { replyMarkup: params.reply_markup }),
    ...(threadId !== undefined && { messageThreadId: threadId }),
    ...(replyTo !== undefined && { replyToMessageId: replyTo }),
    ...(upload && {
      file: {
        kind: upload.kind,
        name: upload.part.name,
        contentType: upload.part.contentType,
        data: upload.part.data,
      },
    }),
    at: Date.now(),
  };
  state.messages.push(m);
  state.current.set(`${chatKey}|${messageId}`, m);
  return messageResult(s, m);
}

function editMessageText(
  state: FakeTelegramState,
  s: BotState,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const chatId = num(params.chat_id);
  const messageId = num(params.message_id);
  const key = `${s.bot.token}|${chatId}|${messageId}`;
  const before = state.current.get(key);
  if (chatId === undefined || messageId === undefined || !before) {
    throw new TelegramError(400, "Bad Request: message to edit not found");
  }
  const text = str(params.text) ?? "";
  if (text === "") throw new TelegramError(400, "Bad Request: message text is empty");
  if (telegramTextLength(text, str(params.parse_mode)) > MAX_TEXT) {
    throw new TelegramError(400, "Bad Request: message is too long");
  }
  const markup = params.reply_markup;
  if (text === before.text && JSON.stringify(markup) === JSON.stringify(before.replyMarkup)) {
    throw new TelegramError(400, "Bad Request: message is not modified");
  }
  const parseMode = str(params.parse_mode);
  const m: FakeTelegramMessage = {
    botId: botIdOf(s.bot),
    chatId,
    messageId,
    text,
    ...(parseMode !== undefined && { parseMode }),
    ...(markup !== undefined && { replyMarkup: markup }),
    ...(before.messageThreadId !== undefined && { messageThreadId: before.messageThreadId }),
    ...(before.replyToMessageId !== undefined && { replyToMessageId: before.replyToMessageId }),
    at: Date.now(),
  };
  state.edits.push(m);
  state.current.set(key, m);
  return { ...messageResult(s, m), edit_date: nowSec() };
}

async function applyDelayAndFailure(
  state: FakeTelegramState,
  method: string,
  res: ServerResponse,
): Promise<boolean> {
  const wait = state.delays.get(method) ?? 0;
  if (wait > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        state.delayTimers.delete(timer);
        resolve();
      }, wait);
      state.delayTimers.set(timer, resolve);
    });
    if (state.closed) return true;
  }
  const f = state.failures.find((x) => x.method === method && x.left > 0);
  if (!f) return false;
  f.left--;
  const { status, errorCode, description, retryAfter, migrateToChatId } = f.failure;
  const parameters = {
    ...(retryAfter !== undefined && { retry_after: retryAfter }),
    ...(migrateToChatId !== undefined && { migrate_to_chat_id: migrateToChatId }),
  };
  replyJson(res, status, {
    ok: false,
    error_code: errorCode ?? status,
    description,
    ...(Object.keys(parameters).length > 0 && { parameters }),
  });
  return true;
}

function dispatchMethod(
  state: FakeTelegramState,
  s: BotState,
  method: string,
  params: Record<string, unknown>,
  uploads: UploadedPart[],
  req: IncomingMessage,
  res: ServerResponse,
): void {
  switch (method) {
    case "getme":
      okJson(res, {
        ...botUser(s.bot),
        can_join_groups: true,
        can_read_all_group_messages: s.bot.canReadAllGroupMessages ?? false,
        supports_inline_queries: false,
        has_topics_enabled: s.bot.hasTopicsEnabled ?? false,
      });
      return;
    case "getwebhookinfo":
      okJson(res, {
        url: s.webhook,
        has_custom_certificate: false,
        pending_update_count: s.queue.length,
      });
      return;
    case "getupdates": {
      const { limit, timeout, ready, port } = prepareGetUpdates(s, params, req);
      if (ready.length > 0 || timeout === 0 || state.closed) {
        okJson(res, ready);
        return;
      }
      const p: Poller = {
        res,
        port,
        limit,
        timer: setTimeout(() => {
          removePoller(s, p);
          okJson(res, collectUpdates(s, limit));
        }, timeout * 1000),
      };
      s.pollers.push(p);
      res.on("close", () => removePoller(s, p));
      return;
    }
    case "sendmessage":
      okJson(res, sendMessage(state, s, params));
      return;
    case "sendphoto":
    case "senddocument": {
      const kind = method === "sendphoto" ? "photo" : "document";
      const part = uploads.find((u) => u.field === kind);
      if (!part) {
        throw new TelegramError(400, `Bad Request: there is no ${kind} in the request`);
      }
      okJson(res, sendMessage(state, s, params, { kind, part }));
      return;
    }
    case "editmessagetext":
      okJson(res, editMessageText(state, s, params));
      return;
    case "answercallbackquery":
      state.callbackAnswers.push(str(params.callback_query_id) ?? "");
      okJson(res, true);
      return;
    default:
      failJson(res, 404, "Not Found");
      return;
  }
}

export async function handleTelegramRequest(
  state: FakeTelegramState,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  name: string,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://x");
  let params: Record<string, unknown>;
  const uploads: UploadedPart[] = [];
  try {
    params = await parseParams(url, await readBody(req), req.headers["content-type"], uploads);
  } catch (e) {
    if (e instanceof TelegramError) {
      failJson(res, e.code, e.message);
      return;
    }
    throw e;
  }
  const s = state.states.get(token);
  if (!s) {
    failJson(res, 401, "Unauthorized");
    return;
  }
  state.calls.push({ method: name, token, params, at: Date.now() });
  const method = name.toLowerCase();
  if (await applyDelayAndFailure(state, method, res)) return;
  try {
    dispatchMethod(state, s, method, params, uploads, req, res);
  } catch (e) {
    if (e instanceof TelegramError) {
      failJson(res, e.code, e.message);
      return;
    }
    throw e;
  }
}
