import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { collectUpdates, handleTelegramRequest, removePoller } from "./methods.js";
import { botIdOf, DEFAULT_BOT, failJson, okJson } from "./protocol.js";
import type {
  BotState,
  FakeTelegramBot,
  FakeTelegramOptions,
  FakeTelegramServer,
  FakeTelegramState,
} from "./types.js";

/** Starts the fake Telegram Bot API (listens on a random 127.0.0.1 port). */
export async function startFakeTelegram(
  opts: FakeTelegramOptions = {},
): Promise<FakeTelegramServer> {
  const bots = opts.bots && opts.bots.length > 0 ? opts.bots : [DEFAULT_BOT];
  const states = new Map<string, BotState>();
  for (const [i, bot] of bots.entries()) {
    if (states.has(bot.token)) throw new Error(`fake telegram: duplicate bot token ${bot.token}`);
    states.set(bot.token, {
      bot,
      queue: [],
      nextUpdateId: 100_000_001 + i * 10_000_000,
      confirmed: 0,
      webhook: "",
      allowed: undefined,
      pollers: [],
      peakPollers: 0,
    });
  }
  const first = bots[0] as FakeTelegramBot;
  const state: FakeTelegramState = {
    states,
    first,
    messages: [],
    edits: [],
    calls: [],
    callbackAnswers: [],
    failures: [],
    delays: new Map(),
    lastMessageId: new Map(),
    current: new Map(),
    delayTimers: new Map(),
    closed: false,
  };

  const stateOf = (token: string | undefined) => {
    const s = state.states.get(token ?? first.token);
    if (!s) throw new Error(`fake telegram: unknown bot token ${token}`);
    return s;
  };

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(path);
      if (!m || (req.method !== "GET" && req.method !== "POST")) {
        return failJson(res, 404, "Not Found");
      }
      await handleTelegramRequest(
        state,
        req,
        res,
        decodeURIComponent(m[1] as string),
        m[2] as string,
      );
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    apiUrl: url,
    bot: first,
    bots,
    messages: state.messages,
    edits: state.edits,
    message(chatId, messageId, botId) {
      const target = botId ?? botIdOf(first);
      for (const s of state.states.values()) {
        if (botIdOf(s.bot) !== target) continue;
        const found = state.current.get(`${s.bot.token}|${chatId}|${messageId}`);
        if (found) return found;
      }
      return undefined;
    },
    calls: state.calls,
    callbackAnswers: state.callbackAnswers,
    push(update, token) {
      const s = stateOf(token);
      const id = s.nextUpdateId++;
      s.queue.push({ update_id: id, ...update });
      for (const p of [...s.pollers]) {
        const ready = collectUpdates(s, p.limit);
        if (ready.length === 0) continue;
        removePoller(s, p);
        okJson(p.res, ready);
      }
      return id;
    },
    confirmedOffset: (token) => stateOf(token).confirmed,
    pending: (token) => stateOf(token).queue.length,
    activePollers: (token) => stateOf(token).pollers.length,
    maxConcurrentPollers: (token) => stateOf(token).peakPollers,
    pollerPeerPorts: (token) =>
      stateOf(token).pollers.flatMap((p) => (p.port === undefined ? [] : [p.port])),
    setWebhook(webhookUrl, token) {
      stateOf(token).webhook = webhookUrl ?? "";
    },
    failNext(method, failure, count = 1) {
      state.failures.push({ method: method.toLowerCase(), failure, left: count });
    },
    delay(method, ms) {
      state.delays.set(method.toLowerCase(), ms);
    },
    async close() {
      state.closed = true;
      for (const [timer, release] of state.delayTimers) {
        clearTimeout(timer);
        release();
      }
      state.delayTimers.clear();
      for (const s of state.states.values()) {
        for (const p of [...s.pollers]) removePoller(s, p);
      }
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
