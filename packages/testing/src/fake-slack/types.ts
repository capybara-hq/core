import type { KeyObject } from "node:crypto";

export interface FakeSlackUser {
  id: string;
  teamId: string;
  name: string;
  realName?: string;
  displayName?: string;
  image72?: string;
  isBot?: boolean;
  /** Profile email (`profile.email` in `users.list`, `email` in OIDC). */
  email?: string;
  /** OIDC `email_verified` claim (default false). */
  emailVerified?: boolean;
  /** Deactivated user (`deleted` in `users.list`). */
  deleted?: boolean;
  /** Multi-channel guest (`is_restricted`). */
  isRestricted?: boolean;
  /** Single-channel guest (`is_ultra_restricted`). */
  isUltraRestricted?: boolean;
}

/** A message posted (or updated) by the bot. */
export interface FakeSlackMessage {
  channel: string;
  ts: string;
  text: string;
  blocks?: unknown[];
  threadTs?: string;
  at: number;
}

/** One Web API call (body parsed; JSON fields such as `blocks` decoded). */
export interface FakeSlackCall {
  method: string;
  token: string;
  body: Record<string, unknown>;
}

/** A file the bot uploaded through the external upload flow and completed into a channel. */
export interface FakeSlackFile {
  id: string;
  filename: string;
  title?: string;
  channel: string;
  threadTs?: string;
  data: Buffer;
  at: number;
}

/** Client acknowledgement of a Socket Mode envelope. */
export interface FakeSlackAck {
  envelopeId: string;
  payload: unknown;
  at: number;
}

/**
 * Makes upcoming calls fail: `error` is a platform error (HTTP 200 + `ok: false`), `status` is an
 * HTTP status code; if `body` is provided it is returned as-is with HTTP 200 (to simulate a
 * successful response with missing fields).
 */
export interface FakeSlackFailure {
  error?: string;
  body?: Record<string, unknown>;
  status?: number;
  /** `Retry-After` header value in seconds for HTTP 429. */
  retryAfter?: number;
}

/** One more Slack app on the same fake (another channel connection with its own tokens). */
export interface FakeSlackApp {
  appToken: string;
  botToken: string;
  /** Defaults to the server's `teamId`. */
  teamId?: string;
  /** Defaults to the server's `botUserId`. */
  botUserId?: string;
  /** Defaults to the server's `botId`. */
  botId?: string;
}

/** Which app an envelope is for (default: the server's own `appToken`). */
export interface FakeSlackPushTarget {
  appToken?: string;
}

export interface FakeSlackOptions {
  teamId?: string;
  botUserId?: string;
  botId?: string;
  botName?: string;
  botToken?: string;
  appToken?: string;
  /** OAuth client ID for Sign in with Slack. */
  clientId?: string;
  clientSecret?: string;
  /** Extra Slack apps served alongside the default one (whose tokens are `appToken` / `botToken`). */
  apps?: FakeSlackApp[];
  /**
   * Redeliver unacked envelopes (after Slack Socket Mode: an envelope not acked is retried). The fake
   * redelivers on socket close only: when the socket an envelope went to closes before the client
   * acked it, the envelope goes again to the app's next open socket, with `retry_attempt` (1, 2, ...)
   * and `retry_reason: "timeout"`. Real Slack also retries on an ack timeout while the socket stays
   * open; the fake does not. Default off, so tests that leave an envelope unacked on purpose don't
   * see it again in a later connection.
   */
  redeliverUnacked?: boolean;
}

export interface FakeSlackServer {
  /** HTTP base URL. */
  url: string;
  /** WebClient `slackApiUrl` (`<url>/api/`). */
  apiUrl: string;
  teamId: string;
  botUserId: string;
  botId: string;
  botToken: string;
  appToken: string;
  clientId: string;
  clientSecret: string;
  messages: FakeSlackMessage[];
  updates: FakeSlackMessage[];
  /** Completed external uploads (`files.completeUploadExternal`), in order. */
  files: FakeSlackFile[];
  calls: FakeSlackCall[];
  acks: FakeSlackAck[];
  users: Map<string, FakeSlackUser>;
  /** Number of successful `apps.connections.open` calls (given an `appToken`: for that app only). */
  connectionsOpened(appToken?: string): number;
  /** Currently open WebSocket count (given an `appToken`: of that app only). */
  openSockets(appToken?: string): number;
  /** Peak concurrent open WebSocket count (given an `appToken`: of that app only). */
  maxConcurrentSockets(appToken?: string): number;
  /**
   * Client TCP peer ports of currently open long connections, in open order (given an `appToken`:
   * of that app only). Dual-replica tests use this (by asking the OS which process owns each port)
   * to identify which replica holds the connection; real plugins carry no `x-pid` marker.
   */
  socketPeerPorts(appToken?: string): number[];
  /**
   * Envelopes pushed but not acked yet: queued (no open socket) or delivered and awaiting the ack
   * (given an `appToken`: of that app only). Without `redeliverUnacked`, an envelope whose socket
   * closed unacked is dropped from this count.
   */
  pendingEnvelopes(appToken?: string): number;
  /**
   * The next `count` calls of `method` fail. The pseudo-method `"upload"` is the `POST /upload/<id>`
   * step of the external upload flow: it answers `failure.status` (default 500) with a plain-text body.
   */
  failNext(method: string, failure: FakeSlackFailure, count?: number): void;
  /** Every later call of the method waits `ms` milliseconds before answering (0 cancels); `"upload"` holds the upload POST. */
  delay(method: string, ms: number): void;
  /** The next `count` Socket Mode connections are closed immediately after sending `hello` (without sending `disconnect`). */
  dropNextConnections(count: number): void;
  /**
   * Pushes a raw envelope to the app's most recently opened connection and returns `envelope_id`;
   * if the app has no open socket, it is queued and delivered when one opens. Throws for an unknown `appToken`.
   */
  push(
    envelope: { type: string; payload: unknown; envelope_id?: string },
    target?: FakeSlackPushTarget,
  ): string;
  /**
   * Pushes an Events API event (`events_api` envelope, outer `event_callback` carrying `team_id` /
   * `event_id`; `team_id` defaults to the target app's team).
   */
  pushEvent(
    event: Record<string, unknown>,
    opts?: { eventId?: string; teamId?: string } & FakeSlackPushTarget,
  ): string;
  /** Pushes an interactive payload (`interactive` envelope, such as `block_actions`). */
  pushInteractive(payload: Record<string, unknown>, target?: FakeSlackPushTarget): string;
  /** Waits until the envelope is acknowledged (throws on timeout). */
  waitForAck(envelopeId: string, timeoutMs?: number): Promise<FakeSlackAck>;
  /** Returns whether the envelope has been acknowledged. */
  acked(envelopeId: string): boolean;
  /** Sends `disconnect` and closes all connections (simulates Slack recycling connections). */
  disconnectAll(reason?: string): void;
  /**
   * Tampers with the next issued ID token: `claims` overrides (or adds) claims, setting a value to
   * `undefined` removes it; `foreignKey` signs with a key not in JWKS; `kid` overrides the header key id.
   */
  tamperNextIdToken(
    claims: Record<string, unknown>,
    opts?: { foreignKey?: boolean; kid?: string },
  ): void;
  /** Final displayed text of a message (taking the latest update if any). */
  finalText(m: FakeSlackMessage): string;
  /** Final blocks of a message (taking the latest update if any). */
  finalBlocks(m: FakeSlackMessage): unknown[] | undefined;
  stop(): Promise<void>;
}

/** Internal shared state across the fake Slack HTTP, OIDC, and Socket Mode handlers. */
export interface FakeSlackState {
  readonly teamId: string;
  readonly botName: string;
  readonly appToken: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apps: Map<string, Required<FakeSlackApp>>;
  readonly messages: FakeSlackMessage[];
  readonly updates: FakeSlackMessage[];
  readonly files: FakeSlackFile[];
  readonly uploads: Map<string, { filename: string; length: number; data?: Buffer }>;
  readonly calls: FakeSlackCall[];
  readonly acks: FakeSlackAck[];
  readonly users: Map<string, FakeSlackUser>;
  readonly failures: { method: string; failure: FakeSlackFailure; left: number }[];
  readonly delays: Map<string, number>;
  readonly signing: { publicKey: KeyObject; privateKey: KeyObject };
  readonly foreign: { publicKey: KeyObject; privateKey: KeyObject };
  readonly kid: string;
  /** Unredeemed authorization codes -> login info. */
  readonly codes: Map<string, { userId: string; nonce: string; redirectUri: string }>;
  /** Access token -> user id. */
  readonly accessTokens: Map<string, string>;
  tamper: { claims: Record<string, unknown>; foreignKey: boolean; kid?: string } | undefined;
  base: string;
  nextSeq(): number;
  nextTs(): string;
  appOfBot(token: string): Required<FakeSlackApp> | undefined;
}
