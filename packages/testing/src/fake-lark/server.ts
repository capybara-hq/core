import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { handleLarkApi } from "./api.js";
import { walkCard } from "./frame.js";
import { handleAuthorize } from "./oauth.js";
import type { FakeLarkOptions, FakeLarkServer, FakeLarkState } from "./types.js";
import { attachWebSocketServer, pushLarkEvent, waitForLarkAck } from "./ws.js";

/** Starts a fake Lark server listening on a random 127.0.0.1 port. */
export async function startFakeLark(opts: FakeLarkOptions = {}): Promise<FakeLarkServer> {
  const state: FakeLarkState = {
    opts,
    appId: opts.appId ?? "cli_a1b2c3d4e5f60718",
    appSecret: opts.appSecret ?? "fake-lark-app-secret",
    tenantKey: opts.tenantKey ?? "tenant_fake",
    botOpenId: opts.botOpenId ?? "ou_bot",
    botName: opts.botName ?? "Capybara",
    base: "",
    messages: [],
    updates: [],
    uploads: [],
    calls: [],
    acks: [],
    users: new Map(),
    departments: [],
    codes: new Map(),
    userTokens: new Map(),
    userIssued: 0,
    statusHidden: false,
    known: new Map(),
    byUuid: new Map(),
    tokens: new Set(),
    failures: [],
    rootRejected: false,
    delays: new Map(),
    sockets: [],
    peerPorts: new WeakMap(),
    ackWaiters: new Map(),
    listening: new WeakSet(),
    held: new Map(),
    issued: 0,
    endpoint: 0,
    opened: 0,
    peak: 0,
    dropLeft: 0,
    seq: 0,
  };

  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? "/", "http://x");
      if (u.pathname === "/open-apis/authen/v1/authorize" && req.method === "GET") {
        handleAuthorize(state, res, u);
        return;
      }
      await handleLarkApi(state, req, res, u);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const wss = attachWebSocketServer(state, server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: state.base,
    appId: state.appId,
    appSecret: state.appSecret,
    tenantKey: state.tenantKey,
    botOpenId: state.botOpenId,
    botName: state.botName,
    messages: state.messages,
    updates: state.updates,
    uploads: state.uploads,
    calls: state.calls,
    acks: state.acks,
    users: state.users,
    departments: state.departments,
    userTokensIssued: () => state.userIssued,
    hideUserStatus(hide) {
      state.statusHidden = hide;
    },
    tokensIssued: () => state.issued,
    revokeTokens: () => state.tokens.clear(),
    endpointCalls: () => state.endpoint,
    connectionsOpened: () => state.opened,
    openSockets: () => state.sockets.length,
    maxConcurrentSockets: () => state.peak,
    socketPeerPorts: () =>
      state.sockets.flatMap((ws) => {
        const port = state.peerPorts.get(ws);
        return port === undefined ? [] : [port];
      }),
    failNext(api, failure, count = 1, skip = 0) {
      state.failures.push({ api, failure, left: count, skip });
    },
    rejectRootDepartment(reject) {
      state.rootRejected = reject;
    },
    delay(api, ms) {
      state.delays.set(api, ms);
    },
    dropNextConnections(count) {
      state.dropLeft = count;
    },
    registerMessage(messageId, chatId) {
      state.known.set(messageId, { chatId });
    },
    pushEvent: (payload) => pushLarkEvent(state, payload),
    waitForAck: (id, timeoutMs = 5000) => waitForLarkAck(state, id, timeoutMs),
    acked: (id) => state.acks.some((a) => a.id === id),
    disconnectAll() {
      for (const ws of [...state.sockets]) ws.close(1000);
    },
    finalCard(m) {
      return state.updates.filter((x) => x.messageId === m.messageId).at(-1)?.card ?? m.card;
    },
    cardText(card) {
      return walkCard(card)
        .filter((e) => e.tag === "markdown")
        .map((e) => String(e.content))
        .join("\n");
    },
    async stop() {
      for (const ws of [...state.sockets]) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
