import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { ISOLATED_CALL_TIMEOUT_MS, ISOLATED_PG_POOL_LIFETIME_SECONDS } from "./lane-limits.js";
import {
  AUTH_CLEARTEXT,
  AUTH_OK,
  authentication,
  cancelBackend,
  errorResponse,
  GateAuthError,
  type GateCredentialSource,
  type GateRefusal,
  type GateSecret,
  INVALID_PASSWORD,
  isStartup,
  loginUpstream,
  MessageReader,
  message,
  SOCKET_NAME,
} from "./pg-upstream.js";

export {
  GateAuthError,
  type GateCredentialSource,
  type GateRefusal,
  type GateSecret,
  MAX_SCRAM_ITERATIONS,
  scramDerivation,
} from "./pg-upstream.js";

const STARTUP_BYTES = 1024;
const MAX_CONNECTIONS = 2;
/** From accepting the child's connection to relaying: its startup, its token and the upstream login. */
const AUTH_MS = 5_000;
const IDLE_MS = 15_000;
// Allow one full invocation to finish if it started just before pool retirement.
const MAX_AGE_MS = AUTH_MS + ISOLATED_PG_POOL_LIFETIME_SECONDS * 1_000 + ISOLATED_CALL_TIMEOUT_MS;
/** Gate tokens: unused ones expire, and a lane holds only a few at a time. */
const TOKEN_TTL_MS = 10_000;
const MAX_TOKENS = MAX_CONNECTIONS * 2;
const TOKEN_BYTES = 32;
const MAX_PASSWORD_MESSAGE = 4 + 128;

export interface PostgresGateOptions {
  /** A kernel-owned local directory at the same absolute path on the daemon host. */
  directory: string;
  upstreamSocket: string;
  sandboxId?: string;
  login: string;
  database: string;
  credential: GateCredentialSource;
  /** A refused upstream login, for the host's warning log (the reason only, never the secret). */
  onRefusal?: (reason: GateRefusal) => void;
  /**
   * Tests only: the number of connection slots the lane's sessions hold, after each change. A
   * closed session holds its slot until its backend cancel request finished, so a test that
   * reconnects at the cap waits for a slot first.
   */
  onSlots?: (held: number) => void;
  signal?: AbortSignal;
}

export interface PostgresGate {
  socket: string;
  /**
   * A single-use token for one connection of this gate's lane, sent by the child as its password.
   * Not a database credential: only this gate accepts it, once, within {@link TOKEN_TTL_MS}.
   */
  issueToken(): string;
  close(): Promise<void>;
}

/** Refused at the gate: the lane holds the most unused tokens it may. */
export class GateTokenLimitError extends Error {
  constructor() {
    super("The isolated PostgreSQL gate has too many unused tokens");
  }
}

class GateTokens {
  private readonly issued = new Map<Buffer, number>();

  issue(): string {
    this.prune();
    if (this.issued.size >= MAX_TOKENS) throw new GateTokenLimitError();
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    this.issued.set(createHash("sha256").update(token).digest(), performance.now() + TOKEN_TTL_MS);
    return token;
  }

  /** Compares the presented token with every unused one in constant time and spends the match. */
  consume(presented: Buffer): boolean {
    this.prune();
    const digest = createHash("sha256").update(presented).digest();
    let found: Buffer | undefined;
    for (const candidate of this.issued.keys()) {
      if (timingSafeEqual(candidate, digest)) found = candidate;
    }
    if (!found) return false;
    this.issued.delete(found);
    return true;
  }

  clear(): void {
    this.issued.clear();
  }

  private prune(): void {
    const now = performance.now();
    for (const [digest, expires] of this.issued) if (expires <= now) this.issued.delete(digest);
  }
}

type CloseSession = () => Promise<void>;

/**
 * One child connection: its startup packet (one login and database, no options), its gate token
 * as a cleartext password, then the gate's own SCRAM login upstream, then a byte relay.
 */
function forwardSession(
  client: Socket,
  options: PostgresGateOptions,
  tokens: GateTokens,
  closed: () => void,
): CloseSession {
  let upstream: Socket | undefined;
  let backendKey: Buffer | undefined;
  let closing: Promise<void> | undefined;
  const abandon = new AbortController();
  const stop = () => {
    void close().catch(() => undefined);
  };
  const age = setTimeout(stop, MAX_AGE_MS);
  const auth = setTimeout(stop, AUTH_MS);
  age.unref();
  auth.unref();
  const close = () => {
    closing ??= Promise.resolve().then(async () => {
      clearTimeout(age);
      clearTimeout(auth);
      abandon.abort();
      client.destroy();
      upstream?.destroy();
      try {
        if (backendKey) await cancelBackend(options.upstreamSocket, backendKey);
      } finally {
        closed();
      }
    });
    return closing;
  };
  /** Sends the refusal, then reads to the child's end so the session closes when the child does. */
  const refuse = (response: Buffer) => {
    if (closing) return;
    client.removeAllListeners("data");
    client.end(response);
    client.resume();
  };
  client.once("close", stop);
  client.on("error", stop);
  const login = (secret: GateSecret, signal = abandon.signal) =>
    loginUpstream(options.upstreamSocket, options.login, options.database, secret, signal);
  /** A login whose gate refusal is reported to the host and returned instead of thrown. */
  const attempt = async (secret: GateSecret, signal?: AbortSignal) => {
    try {
      return await login(secret, signal);
    } catch (error) {
      if (!(error instanceof GateAuthError)) throw error;
      options.onRefusal?.(error.reason);
      return { kind: "gate" as const, error };
    }
  };
  const authenticated = async () => {
    const first = options.credential.current();
    let result = await attempt(first);
    if (
      (result.kind === "refused" && result.code === INVALID_PASSWORD) ||
      (result.kind === "gate" && result.error.credential)
    ) {
      // A rotation this replica has not seen yet, or a replaced verifier: re-read the row once,
      // current then pending, under the credential's own bound and deadline.
      const fresh = await options.credential.recover(first, async (candidate, signal) => {
        const probe = await attempt(candidate, signal);
        if (probe.kind === "ready") {
          probe.socket.end(message("X", Buffer.alloc(0)));
          return true;
        }
        if (probe.kind === "refused" && probe.code === INVALID_PASSWORD) return false;
        if (probe.kind === "gate" && probe.error.credential) return false;
        throw new Error("PostgreSQL refused the upstream login");
      });
      if (fresh) result = await attempt(fresh);
    }
    if (closing) {
      if (result.kind === "ready") result.socket.destroy();
      return;
    }
    if (result.kind === "gate") {
      refuse(
        errorResponse(
          "28000",
          result.error.reason === "unsupported_method"
            ? "The isolated PostgreSQL gate supports only SCRAM-SHA-256 authentication upstream"
            : "The isolated PostgreSQL gate refused the upstream login",
        ),
      );
      return;
    }
    if (result.kind === "refused") {
      refuse(result.error);
      return;
    }
    const server = result.socket;
    upstream = server;
    backendKey = result.backendKey;
    clearTimeout(auth);
    server.once("close", stop);
    server.on("error", stop);
    client.setTimeout(IDLE_MS, stop);
    server.setTimeout(IDLE_MS, stop);
    client.write(Buffer.concat([authentication(AUTH_OK), result.startup]));
    server.pipe(client);
    client.pipe(server);
    client.resume();
  };

  const packet = Buffer.alloc(STARTUP_BYTES);
  let used = 0;
  let expected: number | undefined;
  const password = new MessageReader(MAX_PASSWORD_MESSAGE);
  const receivePassword = (bytes: Buffer) => {
    let next: ReturnType<MessageReader["next"]>;
    try {
      password.push(bytes);
      next = password.next();
    } catch {
      return stop();
    }
    if (!next) return;
    client.pause();
    client.off("data", receivePassword);
    // The child sends nothing else before AuthenticationOk.
    if (next.type !== 112 || password.rest().length !== 0) return stop();
    const end = next.body.indexOf(0);
    if (end !== next.body.length - 1 || !tokens.consume(next.body.subarray(0, end))) {
      return refuse(errorResponse("28000", "The isolated PostgreSQL gate refused the token"));
    }
    void authenticated().catch(() => {
      // a failure the session did not cause by closing: the reason only, rate-limited by the host
      if (!closing) options.onRefusal?.("upstream_failed");
      stop();
    });
  };
  const receive = (bytes: Buffer) => {
    if (used + bytes.length > packet.length) return stop();
    bytes.copy(packet, used);
    used += bytes.length;
    if (expected === undefined) {
      if (used < 4) return;
      expected = packet.readUInt32BE(0);
      if (expected < 10 || expected > packet.length) return stop();
    }
    if (used < expected) return;
    if (used !== expected || !isStartup(packet.subarray(0, used), options.login, options.database))
      return stop();
    client.off("data", receive);
    client.on("data", receivePassword);
    client.write(authentication(AUTH_CLEARTEXT));
  };
  client.on("data", receive);
  return close;
}

/**
 * The child gets a socket that permits only a single startup principal and database. It proves
 * itself with a single-use token of its own lane; the gate logs in upstream with the password the
 * host holds, so the child never holds a database credential.
 */
export async function startPostgresGate(options: PostgresGateOptions): Promise<PostgresGate> {
  let socket: string | undefined;
  const sessions = new Set<CloseSession>();
  const waiting = new Map<Socket, () => void>();
  const tokens = new GateTokens();
  let stopping: Promise<void> | undefined;
  const startSession = (client: Socket): void => {
    const finish = forwardSession(client, options, tokens, () => {
      sessions.delete(finish);
      options.onSlots?.(sessions.size);
      if (stopping || options.signal?.aborted) return;
      for (const [socket, remove] of waiting) {
        remove();
        if (socket.destroyed) continue;
        startSession(socket);
        break;
      }
    });
    sessions.add(finish);
    options.onSlots?.(sessions.size);
    client.resume();
  };
  const server = createServer({ pauseOnConnect: true }, (client) => {
    if (stopping || options.signal?.aborted) {
      client.destroy();
      return;
    }
    if (sessions.size < MAX_CONNECTIONS) {
      startSession(client);
      return;
    }
    if (waiting.size >= MAX_CONNECTIONS) {
      client.destroy();
      return;
    }
    // A pooled client can reconnect after its predecessor closed locally but before the gate
    // has finished cancelling that backend. Park a bounded number of sockets without opening
    // any upstream connection until a slot is released. Paused sockets are unread until then
    // and go through the same startup and authentication checks when admitted.
    const drop = () => {
      remove();
      client.destroy();
    };
    const timer = setTimeout(drop, AUTH_MS);
    timer.unref();
    const remove = () => {
      clearTimeout(timer);
      waiting.delete(client);
      client.off("close", drop);
      client.off("error", drop);
    };
    waiting.set(client, remove);
    client.once("close", drop);
    client.once("error", drop);
  });
  server.maxConnections = 2 * MAX_CONNECTIONS;
  const abort = () => {
    void close().catch(() => undefined);
  };
  const close = () => {
    stopping ??= (async () => {
      options.signal?.removeEventListener("abort", abort);
      tokens.clear();
      for (const [socket, remove] of waiting) {
        remove();
        socket.destroy();
      }
      const stopServer = new Promise<void>((resolve) => {
        if (server.listening) server.close(() => resolve());
        else resolve();
      });
      await Promise.all([stopServer, ...Array.from(sessions, (stop) => stop())]);
      if (socket) await rm(socket, { force: true });
    })();
    return stopping;
  };
  const issueToken = () => {
    if (stopping || options.signal?.aborted)
      throw new Error("The isolated PostgreSQL gate is closed");
    return tokens.issue();
  };
  const name = basename(options.upstreamSocket);
  const port = Number(SOCKET_NAME.exec(name)?.[1]);
  try {
    if (
      options.signal?.aborted ||
      !isAbsolute(options.directory) ||
      !isAbsolute(options.upstreamSocket) ||
      !Number.isInteger(port) ||
      port > 65535 ||
      !options.login ||
      !options.database ||
      /\0/.test(options.login + options.database) ||
      Buffer.byteLength(options.login) > 63 ||
      Buffer.byteLength(options.database) > 63 ||
      !(await lstat(options.upstreamSocket)).isSocket()
    )
      throw new Error("invalid PostgreSQL gate configuration");
    socket = join(
      await realpath(options.directory),
      `.pg-${options.sandboxId ?? randomUUID()}.${port}`,
    );
    server.listen(socket);
    await once(server, "listening");
    server.on("error", abort);
    await chmod(socket, 0o666);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) throw new Error("PostgreSQL gate admission cancelled");
    return { socket, issueToken, close };
  } catch {
    await close().catch(() => undefined);
    throw new Error("The isolated PostgreSQL gate could not be prepared");
  }
}
