import type { WebSocket } from "ws";

/**
 * A programmable fake Lark server (for Lark channel plugin tests), emulating OpenAPI,
 * WebSocket long-connection events, OAuth 2.0 + PKCE login, and contact directory APIs.
 */

export interface FakeLarkUser {
  openId: string;
  name: string;
  avatar72?: string;
  enName?: string;
  /** User's tenant (defaults to the server's `tenantKey`; returned as `tenant_key` in `user_info`). */
  tenantKey?: string;
  email?: string;
  enterpriseEmail?: string;
  /** Direct departments (`open_department_id`, root is `"0"`); omitted users do not appear in directory listings. */
  departments?: string[];
  /** Directory `status` (defaults to activated, all other flags false). */
  status?: {
    isFrozen?: boolean;
    isResigned?: boolean;
    isActivated?: boolean;
    isExited?: boolean;
    isUnjoin?: boolean;
  };
}

/** A directory department. */
export interface FakeLarkDepartment {
  openDepartmentId: string;
  name: string;
  /** Parent department id (root is `"0"`). */
  parent: string;
}

/** An image or file the bot uploaded (`im/v1/images`, `im/v1/files`); `key` is what a message names. */
export interface FakeLarkUpload {
  kind: "image" | "file";
  key: string;
  fileType?: string;
  fileName?: string;
  data: Buffer;
  at: number;
}

/** A message sent (or updated) by the bot. */
export interface FakeLarkMessage {
  messageId: string;
  chatId: string;
  /** Thread root message id when replying. */
  rootId?: string;
  /** Replied-to message id when replying. */
  parentId?: string;
  replyInThread: boolean;
  msgType: string;
  /** Parsed `content` (card JSON). */
  card: unknown;
  uuid?: string;
  at: number;
}

export interface FakeLarkCall {
  api: string;
  token: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
}

/** Client acknowledgement for an event frame. */
export interface FakeLarkAck {
  id: string;
  code: number;
  /** Decoded response `data` (base64 JSON); undefined when the handler returned nothing. */
  data?: unknown;
  at: number;
}

export interface FakeLarkFailure {
  /** HTTP status (default 400). */
  status?: number;
  /** Response body `code` (when omitted, returns HTTP status with an empty JSON body). */
  code?: number;
  msg?: string;
  /** `x-ogw-ratelimit-reset` header value in seconds for 429 responses. */
  retryAfter?: number;
}

export interface FakeLarkOptions {
  appId?: string;
  appSecret?: string;
  tenantKey?: string;
  botOpenId?: string;
  botName?: string;
  /** Additional custom apps in the same tenant (for testing separate login/bot apps). */
  extraApps?: { appId: string; appSecret: string }[];
}

/**
 * Supported API names for fault injection and latency control.
 */
export type FakeLarkApi =
  | "token"
  | "bot"
  | "tenant"
  | "create"
  | "reply"
  | "patch"
  | "user"
  | "endpoint"
  | "oauth_token"
  | "user_info"
  | "departments"
  | "find_by_department"
  | "image_upload"
  | "file_upload";

/** A card button returned by {@link findLarkButton}. */
export interface FakeLarkButton {
  text: string;
  type?: string;
  name?: string;
  /** Callback payload (`value` from a `callback` behavior). */
  value?: unknown;
  /** Link target (`default_url` from an `open_url` behavior). */
  url?: string;
}

export interface FakeLarkServer {
  /** Open platform base URL (plugin `apiUrl` / SDK `domain`). */
  url: string;
  appId: string;
  appSecret: string;
  tenantKey: string;
  botOpenId: string;
  botName: string;
  messages: FakeLarkMessage[];
  updates: FakeLarkMessage[];
  /** Successful image and file uploads, in order. */
  uploads: FakeLarkUpload[];
  calls: FakeLarkCall[];
  acks: FakeLarkAck[];
  users: Map<string, FakeLarkUser>;
  /** Directory departments in insertion order. */
  departments: FakeLarkDepartment[];
  /** Number of user_access_tokens issued. */
  userTokensIssued(): number;
  /** Omits `status` from directory listings (simulates missing status field scope). */
  hideUserStatus(hide: boolean): void;
  /** Number of tenant_access_tokens issued. */
  tokensIssued(): number;
  /** Revokes all issued tenant tokens (subsequent calls answer 99991663). */
  revokeTokens(): void;
  /** Number of `/callback/ws/endpoint` calls. */
  endpointCalls(): number;
  /** Number of WebSocket connections established. */
  connectionsOpened(): number;
  openSockets(): number;
  maxConcurrentSockets(): number;
  /**
   * Client TCP ports of currently open long connections in open order. Dual-replica tests map
   * these ports to processes to identify which replica holds the connection.
   */
  socketPeerPorts(): number[];
  /** Answers the next `count` calls (after skipping `skip` calls) of `api` with `failure`. */
  failNext(api: FakeLarkApi, failure: FakeLarkFailure, count?: number, skip?: number): void;
  /**
   * Simulates an app without full-directory scope: root department (`0`) child and user listings
   * return HTTP 400 `40004` (no department authority).
   */
  rejectRootDepartment(reject: boolean): void;
  /** Delays every subsequent call to `api` by `ms` milliseconds (0 cancels). */
  delay(api: FakeLarkApi, ms: number): void;
  /** Immediately closes the next `count` WebSocket connections after they open. */
  dropNextConnections(count: number): void;
  /** Registers a user message so it can be replied to; `pushEvent` registers message events automatically. */
  registerMessage(messageId: string, chatId: string): void;
  /**
   * Pushes a schema 2.0 event payload to the most recently opened connection and returns its frame
   * `message_id`. Missing `header.tenant_key` / `app_id` and `event.sender.tenant_key` are filled
   * from server defaults. Frames pushed before the client's first ping are buffered and flushed
   * once the client sends its first ping.
   */
  pushEvent(payload: Record<string, unknown>): string;
  waitForAck(id: string, timeoutMs?: number): Promise<FakeLarkAck>;
  acked(id: string): boolean;
  /** Closes all open long connections (simulates server disconnect). */
  disconnectAll(): void;
  /** Final card for a message (taking the latest update if patched). */
  finalCard(m: FakeLarkMessage): unknown;
  /** All markdown component contents in a card, joined by newlines. */
  cardText(card: unknown): string;
  stop(): Promise<void>;
}

export interface OAuthCodeRecord {
  openId: string;
  redirectUri: string;
  challenge?: string;
  method: string;
  used: boolean;
}

export interface FailureRule {
  api: FakeLarkApi;
  failure: FakeLarkFailure;
  left: number;
  skip: number;
}

export interface FakeLarkState {
  opts: FakeLarkOptions;
  appId: string;
  appSecret: string;
  tenantKey: string;
  botOpenId: string;
  botName: string;
  base: string;
  messages: FakeLarkMessage[];
  updates: FakeLarkMessage[];
  uploads: FakeLarkUpload[];
  calls: FakeLarkCall[];
  acks: FakeLarkAck[];
  users: Map<string, FakeLarkUser>;
  departments: FakeLarkDepartment[];
  codes: Map<string, OAuthCodeRecord>;
  userTokens: Map<string, string>;
  userIssued: number;
  statusHidden: boolean;
  known: Map<string, { chatId: string; rootId?: string }>;
  byUuid: Map<string, string>;
  tokens: Set<string>;
  failures: FailureRule[];
  rootRejected: boolean;
  delays: Map<FakeLarkApi, number>;
  sockets: WebSocket[];
  peerPorts: WeakMap<WebSocket, number>;
  ackWaiters: Map<string, ((a: FakeLarkAck) => void)[]>;
  listening: WeakSet<WebSocket>;
  held: Map<WebSocket, Buffer[]>;
  issued: number;
  endpoint: number;
  opened: number;
  peak: number;
  dropLeft: number;
  seq: number;
}
