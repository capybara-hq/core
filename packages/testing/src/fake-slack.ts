import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { handleUpload } from "./fake-slack/http.js";
import { handleAuthorize, handleJwks } from "./fake-slack/oidc.js";
import { createSocketMode } from "./fake-slack/socket-mode.js";
import type {
  FakeSlackApp,
  FakeSlackOptions,
  FakeSlackServer,
  FakeSlackState,
} from "./fake-slack/types.js";
import { handleWebApi } from "./fake-slack/web-api.js";

/**
 * Programmable fake Slack server (for Slack channel plugin tests) covering:
 *
 * - **Web API**: `POST /api/<method>` (form or JSON body, `Authorization: Bearer` token),
 *   implementing `auth.test`, `chat.postMessage`, `chat.update`, `users.info`,
 *   `apps.connections.open`, `files.getUploadURLExternal`, `files.completeUploadExternal`, and
 *   `users.list`. Mismatched bot/app tokens return `invalid_auth`; `chat.postMessage` > 40000 chars
 *   or `chat.update` > 4000 chars returns `msg_too_long`; {@link FakeSlackServer.failNext} injects
 *   platform errors or HTTP status codes (429 with `Retry-After`). Point WebClient at `server.apiUrl`.
 * - **Socket Mode**: `apps.connections.open` returns `ws://.../link?ticket=<n>`; sends `hello` on
 *   connect; tests push envelopes via {@link FakeSlackServer.push} (`pushEvent` / `pushInteractive`)
 *   and inspect client acknowledgements (`acks`). Envelopes are routed per app (`appToken`), queued
 *   while no socket is open, and optionally redelivered on close with `redeliverUnacked`.
 * - **Several apps**: {@link FakeSlackOptions.apps} registers extra Slack apps on the same fake.
 * - **Sign in with Slack (OIDC)**: `GET /openid/connect/authorize` (append `&as=<user id>` to sign
 *   in as that user), `openid.connect.token` (single-use auth code returning access token and
 *   RS256-signed `id_token`), `openid.connect.userInfo`, and `GET /openid/connect/keys` (JWKS).
 *   {@link FakeSlackServer.tamperNextIdToken} alters claims or signs with an unknown key.
 * - **Directory**: `users.list` (paginated by `limit` with `response_metadata.next_cursor`; always
 *   prepends Slackbot `USLACKBOT` with `is_bot: false`).
 *
 * Recorded state: `messages`, `updates`, `files`, `calls`, and `acks`.
 */

export {
  findSlackButton,
  signSlackWebhook,
  slackBlockAction,
  slackDmEvent,
  slackEventCallback,
  slackInteractiveForm,
  slackMentionEvent,
} from "./fake-slack/events.js";
export type {
  FakeSlackAck,
  FakeSlackApp,
  FakeSlackCall,
  FakeSlackFailure,
  FakeSlackFile,
  FakeSlackMessage,
  FakeSlackOptions,
  FakeSlackPushTarget,
  FakeSlackServer,
  FakeSlackUser,
} from "./fake-slack/types.js";

/** Starts a fake Slack server listening on an ephemeral `127.0.0.1` port. */
export async function startFakeSlack(opts: FakeSlackOptions = {}): Promise<FakeSlackServer> {
  const teamId = opts.teamId ?? "T0001";
  const botUserId = opts.botUserId ?? "UBOT";
  const botId = opts.botId ?? "B0001";
  const botName = opts.botName ?? "capybara";
  const botToken = opts.botToken ?? "xoxb-fake-bot-token";
  const appToken = opts.appToken ?? "xapp-fake-app-token";
  const clientId = opts.clientId ?? "cli-fake-slack";
  const clientSecret = opts.clientSecret ?? "fake-slack-client-secret";

  const apps = new Map<string, Required<FakeSlackApp>>();
  apps.set(appToken, { appToken, botToken, teamId, botUserId, botId });
  for (const a of opts.apps ?? []) {
    if (apps.has(a.appToken)) throw new Error(`fake slack: duplicate app token ${a.appToken}`);
    apps.set(a.appToken, {
      appToken: a.appToken,
      botToken: a.botToken,
      teamId: a.teamId ?? teamId,
      botUserId: a.botUserId ?? botUserId,
      botId: a.botId ?? botId,
    });
  }

  let seq = 0;
  const state: FakeSlackState = {
    teamId,
    botName,
    appToken,
    clientId,
    clientSecret,
    apps,
    messages: [],
    updates: [],
    files: [],
    uploads: new Map(),
    calls: [],
    acks: [],
    users: new Map(),
    failures: [],
    delays: new Map(),
    signing: generateKeyPairSync("rsa", { modulusLength: 2048 }),
    foreign: generateKeyPairSync("rsa", { modulusLength: 2048 }),
    kid: "fake-slack-key-1",
    codes: new Map(),
    accessTokens: new Map(),
    tamper: undefined,
    base: "",
    nextSeq: () => ++seq,
    nextTs: () => {
      seq++;
      return `${1_760_000_000 + seq}.${String(seq).padStart(6, "0")}`;
    },
    appOfBot: (token) => [...apps.values()].find((a) => a.botToken === token),
  };

  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? "/", "http://x");
      const m = /^\/api\/([A-Za-z.]+)$/.exec(u.pathname);
      if (m && req.method === "POST")
        return handleWebApi(state, socketMode, req, res, m[1] as string);
      const up = /^\/upload\/([A-Za-z0-9]+)$/.exec(u.pathname);
      if (up && req.method === "POST") return handleUpload(state, req, res, up[1] as string);
      if (u.pathname === "/openid/connect/authorize" && req.method === "GET")
        return handleAuthorize(state, res, u);
      if (u.pathname === "/openid/connect/keys" && req.method === "GET")
        return handleJwks(state, res);
      res.writeHead(404).end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const socketMode = createSocketMode(server, state, opts.redeliverUnacked ?? false);

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: state.base,
    apiUrl: `${state.base}/api/`,
    teamId,
    botUserId,
    botId,
    botToken,
    appToken,
    clientId,
    clientSecret,
    messages: state.messages,
    updates: state.updates,
    files: state.files,
    calls: state.calls,
    acks: state.acks,
    users: state.users,
    connectionsOpened: socketMode.connectionsOpened,
    openSockets: socketMode.openSockets,
    maxConcurrentSockets: socketMode.maxConcurrentSockets,
    pendingEnvelopes: socketMode.pendingEnvelopes,
    socketPeerPorts: socketMode.socketPeerPorts,
    failNext(method, failure, count = 1) {
      state.failures.push({ method, failure, left: count });
    },
    delay(method, ms) {
      state.delays.set(method, ms);
    },
    dropNextConnections: socketMode.dropNextConnections,
    push: socketMode.push,
    pushEvent: socketMode.pushEvent,
    pushInteractive: socketMode.pushInteractive,
    waitForAck: socketMode.waitForAck,
    acked: socketMode.acked,
    disconnectAll: socketMode.disconnectAll,
    tamperNextIdToken(claims, o = {}) {
      state.tamper = {
        claims,
        foreignKey: o.foreignKey ?? false,
        ...(o.kid !== undefined && { kid: o.kid }),
      };
    },
    finalText(m) {
      return (
        state.updates.filter((u) => u.channel === m.channel && u.ts === m.ts).at(-1)?.text ?? m.text
      );
    },
    finalBlocks(m) {
      const u = state.updates.filter((x) => x.channel === m.channel && x.ts === m.ts).at(-1);
      return u ? u.blocks : m.blocks;
    },
    async stop() {
      socketMode.closeAll();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
