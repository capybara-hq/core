import {
  createHash,
  createHmac,
  pbkdf2 as pbkdf2Callback,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ISOLATED_PG_POOL_LIFETIME_SECONDS } from "./postgres-lifetime.js";

const pbkdf2 = promisify(pbkdf2Callback);

const STARTUP_BYTES = 1024;
const MAX_CONNECTIONS = 2;
/** From accepting the child's connection to relaying: its startup, its token and the upstream login. */
const AUTH_MS = 5_000;
const IDLE_MS = 15_000;
// The pool stops reusing an aged client. The gate still closes a peer that never drains.
const MAX_DRAIN_MS = 60_000;
const MAX_AGE_MS = AUTH_MS + ISOLATED_PG_POOL_LIFETIME_SECONDS * 1_000 + MAX_DRAIN_MS;
const CANCEL_MS = 1_000;
const POSTGRES_VERSION = 196608;
/** Gate tokens: unused ones expire, and a lane holds only a few at a time. */
const TOKEN_TTL_MS = 10_000;
const MAX_TOKENS = MAX_CONNECTIONS * 2;
const TOKEN_BYTES = 32;
const MAX_PASSWORD_MESSAGE = 4 + 128;
/** A backend message during the upstream login (ParameterStatus, notices, errors). */
const MAX_UPSTREAM_MESSAGE = 64 * 1024;
/**
 * Upper bound of the SCRAM iteration count the gate derives keys for. Provisioning sets 4096; an
 * extension can set its own verifier (`ALTER ROLE CURRENT_USER PASSWORD`), and the derivation runs
 * on the shared libuv pool and cannot be cancelled, so anything above this is refused unhashed.
 */
export const MAX_SCRAM_ITERATIONS = 16_384;
const SOCKET_NAME = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

const AUTH_OK = 0;
const AUTH_CLEARTEXT = 3;
const AUTH_SASL = 10;
const AUTH_SASL_CONTINUE = 11;
const AUTH_SASL_FINAL = 12;
const INVALID_PASSWORD = "28P01";
const SCRAM = "SCRAM-SHA-256";

/** The password of the extension's login as the host hands it to the gate: never to the child. */
export interface GateSecret {
  revision: number | undefined;
  password: string;
}

/**
 * Why the gate refused an upstream login it could have attempted. `iterations` and
 * `verifier_changed` concern the login's verifier (an extension can replace its own), the others
 * the server.
 */
export type GateRefusal =
  | "unsupported_method"
  | "invalid_challenge"
  | "scram_extension"
  | "server_signature"
  | "iterations"
  | "verifier_changed"
  /** Not a refusal: the upstream login or recovery failed (connection, timeout, server error). */
  | "upstream_failed";

/** An upstream login the gate refused itself; its message names the reason, never the secret. */
export class GateAuthError extends Error {
  constructor(readonly reason: GateRefusal) {
    super(`The isolated PostgreSQL gate refused the upstream login: ${reason}`);
  }

  /** The login's verifier is not the one the gate expects: worth re-reading the credentials. */
  get credential(): boolean {
    return this.reason === "iterations" || this.reason === "verifier_changed";
  }
}

/**
 * SCRAM key derivation (tests spy on it). Each secret is derived once per salt and iteration count:
 * see {@link scramKeys}.
 */
export const scramDerivation = {
  derive: (password: string, salt: Buffer, iterations: number): Promise<Buffer> =>
    pbkdf2(password, salt, iterations, 32, "sha256"),
};

interface ScramKeys {
  clientKey: Buffer;
  serverKey: Buffer;
}

/** Derived keys per secret object: a stable verifier costs one derivation per password. */
const derivedKeys = new WeakMap<
  GateSecret,
  { salt: Buffer; iterations: number; keys: Promise<ScramKeys> }
>();

/**
 * The keys of `secret` for this salt and iteration count. A different salt or count for a secret
 * already derived means the verifier was replaced without a rotation: refused without deriving.
 */
function scramKeys(secret: GateSecret, salt: Buffer, iterations: number): Promise<ScramKeys> {
  if (iterations > MAX_SCRAM_ITERATIONS) throw new GateAuthError("iterations");
  const known = derivedKeys.get(secret);
  if (known) {
    if (known.iterations !== iterations || !known.salt.equals(salt)) {
      throw new GateAuthError("verifier_changed");
    }
    return known.keys;
  }
  // The password is kernel-generated base64url: SASLprep leaves it unchanged.
  const keys = scramDerivation.derive(secret.password, salt, iterations).then((salted) => ({
    clientKey: hmac(salted, "Client Key"),
    serverKey: hmac(salted, "Server Key"),
  }));
  derivedKeys.set(secret, { salt: Buffer.from(salt), iterations, keys });
  keys.catch(() => derivedKeys.delete(secret));
  return keys;
}

/**
 * Where a gate reads the login's password. The host owns it (the isolated revision's credential)
 * and pushes rotations into it; the gate only reads it for each new upstream connection.
 */
export interface GateCredentialSource {
  current(): GateSecret;
  /**
   * PostgreSQL refused `failed` (`28P01`), or its verifier is not the expected one: re-read the
   * candidates once, the current password and then the pending one, and return the first that
   * `authenticates` (probes bound by the recovery's own `signal`); `undefined` when none does.
   */
  recover(
    failed: GateSecret,
    authenticates: (secret: GateSecret, signal: AbortSignal) => Promise<boolean>,
  ): Promise<GateSecret | undefined>;
}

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

function isStartup(packet: Buffer, login: string, database: string): boolean {
  // SSLRequest, GSSENCRequest and CancelRequest carry other codes: the gate refuses them.
  if (packet.readUInt32BE(4) !== POSTGRES_VERSION) return false;
  let fields: string[];
  try {
    fields = decoder.decode(packet.subarray(8)).split("\0");
  } catch {
    return false;
  }
  if (fields.pop() !== "" || fields.pop() !== "" || fields.length % 2 !== 0) return false;
  const settings = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    if (
      name === undefined ||
      value === undefined ||
      settings.has(name) ||
      !["user", "database", "application_name", "client_encoding"].includes(name)
    )
      return false;
    settings.set(name, value);
  }
  return (
    settings.get("user") === login &&
    settings.get("database") === database &&
    (settings.get("client_encoding") ?? "UTF8") === "UTF8"
  );
}

function startupPacket(login: string, database: string): Buffer {
  const fields = Buffer.from(
    [
      "user",
      login,
      "database",
      database,
      "application_name",
      "capybara-extension",
      "client_encoding",
      "UTF8",
      "",
      "",
    ].join("\0"),
  );
  const packet = Buffer.allocUnsafe(8 + fields.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(POSTGRES_VERSION, 4);
  fields.copy(packet, 8);
  return packet;
}

/** A typed frontend or backend message: type byte, length, body. */
function message(type: string, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.write(type, 0, "latin1");
  out.writeUInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

function authentication(code: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(code);
  return message("R", body);
}

/** The gate's own refusal to the child. It never names a password or token. */
function errorResponse(code: string, text: string): Buffer {
  return message("E", Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${text}\0\0`));
}

function sqlState(body: Buffer): string | undefined {
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const type = body[offset];
    const end = body.indexOf(0, offset + 1);
    if (end < 0) return undefined;
    if (type === 67) return body.toString("utf8", offset + 1, end);
    offset = end + 1;
  }
  return undefined;
}

/** Splits a byte stream into complete messages without trusting their lengths beyond a bound. */
class MessageReader {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly limit: number) {}

  push(bytes: Buffer): void {
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
  }

  next(): { type: number; body: Buffer; raw: Buffer } | undefined {
    if (this.buffer.length < 5) return undefined;
    const length = this.buffer.readUInt32BE(1);
    if (length < 4 || length > this.limit) throw new Error("PostgreSQL message out of bounds");
    if (this.buffer.length < length + 1) return undefined;
    const raw = this.buffer.subarray(0, length + 1);
    this.buffer = this.buffer.subarray(length + 1);
    return { type: raw[0] as number, body: raw.subarray(5), raw };
  }

  rest(): Buffer {
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}

function hmac(key: Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

/** The client side of SCRAM-SHA-256 without channel binding (RFC 5802, RFC 7677). */
class ScramClient {
  private readonly nonce = randomBytes(18).toString("base64");
  private readonly firstBare = `n=*,r=${this.nonce}`;
  private serverSignature: Buffer | undefined;

  constructor(private readonly secret: GateSecret) {}

  initial(): Buffer {
    const first = Buffer.from(`n,,${this.firstBare}`);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(first.length);
    return message("p", Buffer.concat([Buffer.from(`${SCRAM}\0`), length, first]));
  }

  async continue(serverFirst: string): Promise<Buffer> {
    // RFC 5802: a mandatory extension the client does not know fails the exchange.
    if (serverFirst.startsWith("m=")) throw new GateAuthError("scram_extension");
    const attributes = new Map<string, string>();
    for (const part of serverFirst.split(",")) {
      const at = part.indexOf("=");
      if (at === 1) attributes.set(part.slice(0, 1), part.slice(2));
    }
    const nonce = attributes.get("r") ?? "";
    const salt = Buffer.from(attributes.get("s") ?? "", "base64");
    const iterations = Number(attributes.get("i"));
    if (
      !nonce.startsWith(this.nonce) ||
      nonce.length === this.nonce.length ||
      /[^\x21-\x2b\x2d-\x7e]/.test(nonce) ||
      salt.length === 0 ||
      !Number.isInteger(iterations) ||
      iterations < 1
    ) {
      throw new GateAuthError("invalid_challenge");
    }
    const { clientKey, serverKey } = await scramKeys(this.secret, salt, iterations);
    const storedKey = createHash("sha256").update(clientKey).digest();
    const withoutProof = `c=biws,r=${nonce}`;
    const authMessage = `${this.firstBare},${serverFirst},${withoutProof}`;
    const signature = hmac(storedKey, authMessage);
    const proof = Buffer.alloc(clientKey.length);
    for (let i = 0; i < proof.length; i++) {
      proof[i] = (clientKey[i] as number) ^ (signature[i] as number);
    }
    this.serverSignature = hmac(serverKey, authMessage);
    return message("p", Buffer.from(`${withoutProof},p=${proof.toString("base64")}`));
  }

  /** The server proves it knows the verifier: otherwise the gate stops before any query. */
  verify(serverFinal: string): void {
    const expected = this.serverSignature;
    const match = /^v=([A-Za-z0-9+/]+={0,2})$/.exec(serverFinal);
    const received = match ? Buffer.from(match[1] as string, "base64") : Buffer.alloc(0);
    if (!expected || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new GateAuthError("server_signature");
    }
  }
}

type UpstreamLogin =
  | {
      kind: "ready";
      socket: Socket;
      /** Everything after AuthenticationOk through ReadyForQuery, the child's backend key replaced. */
      startup: Buffer;
      /** The real backend key (process id and secret), kept in the gate for its own cancel. */
      backendKey?: Buffer;
    }
  /** PostgreSQL refused the login with this ErrorResponse; `28P01` is a refused password. */
  | { kind: "refused"; error: Buffer; code: string | undefined };

/**
 * Opens an upstream connection and logs in as `login` with `secret` by SCRAM-SHA-256. The upstream
 * is a Unix socket, where PostgreSQL negotiates no TLS (libpq ignores `sslmode` there too). The
 * gate's own refusals reject with a {@link GateAuthError}.
 */
function loginUpstream(
  upstreamSocket: string,
  login: string,
  database: string,
  secret: GateSecret,
  signal: AbortSignal,
): Promise<UpstreamLogin> {
  return new Promise<UpstreamLogin>((resolve, reject) => {
    const socket = createConnection(upstreamSocket);
    const reader = new MessageReader(MAX_UPSTREAM_MESSAGE);
    const scram = new ScramClient(secret);
    const startup: Buffer[] = [];
    let backendKey: Buffer | undefined;
    let state: "start" | "sasl" | "final" | "verified" | "ok" = "start";
    let settled = false;
    let working = Promise.resolve();
    const finish = (result?: UpstreamLogin, error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      socket.off("data", receive);
      socket.off("close", closed);
      if (result?.kind === "ready") {
        // Hold the relay's bytes until the session pipes them; it adds its own error listener.
        socket.pause();
        socket.off("error", fail);
        socket.on("error", () => {});
        resolve(result);
        return;
      }
      socket.off("error", fail);
      socket.on("error", () => {});
      socket.destroy();
      if (result) resolve(result);
      else reject(error instanceof Error ? error : new Error("PostgreSQL upstream login failed"));
    };
    const fail = (error: unknown) => finish(undefined, error);
    const closed = () => fail(new Error("PostgreSQL closed the upstream connection"));
    const abort = () => fail(new Error("PostgreSQL upstream login cancelled"));
    const step = async () => {
      for (let next = reader.next(); next && !settled; next = reader.next()) {
        const { type, body, raw } = next;
        if (type === 69) {
          finish({ kind: "refused", error: raw, code: sqlState(body) });
          return;
        }
        if (state !== "ok") {
          if (type === 78) continue; // NoticeResponse during the login
          if (type !== 82 || body.length < 4)
            throw new Error("Unexpected PostgreSQL login message");
          const code = body.readUInt32BE(0);
          if (code === AUTH_SASL && state === "start") {
            const mechanisms = body.toString("utf8", 4).split("\0");
            if (!mechanisms.includes(SCRAM)) throw new GateAuthError("unsupported_method");
            state = "sasl";
            socket.write(scram.initial());
          } else if (code === AUTH_SASL_CONTINUE && state === "sasl") {
            state = "final";
            socket.write(await scram.continue(body.toString("utf8", 4)));
          } else if (code === AUTH_SASL_FINAL && state === "final") {
            scram.verify(body.toString("utf8", 4));
            state = "verified";
          } else if (code === AUTH_OK && state === "verified") {
            state = "ok";
          } else if (
            code === AUTH_SASL ||
            code === AUTH_SASL_CONTINUE ||
            code === AUTH_SASL_FINAL
          ) {
            throw new Error("Unexpected PostgreSQL authentication step");
          } else {
            // Trust (AuthenticationOk without a verified SCRAM exchange), cleartext, MD5, GSS or
            // SSPI: refused, never answered.
            throw new GateAuthError("unsupported_method");
          }
          continue;
        }
        if (type === 75 && body.length === 8) {
          backendKey = Buffer.from(body);
          // The child gets the process id and a random secret: cancel goes through no one but the gate.
          startup.push(message("K", Buffer.concat([body.subarray(0, 4), randomBytes(4)])));
          continue;
        }
        if (type !== 83 && type !== 78 && type !== 90) {
          throw new Error("Unexpected PostgreSQL startup message");
        }
        startup.push(raw);
        if (type === 90) {
          const rest = reader.rest();
          finish({
            kind: "ready",
            socket,
            startup: Buffer.concat([...startup, rest]),
            ...(backendKey && { backendKey }),
          });
          return;
        }
      }
    };
    const receive = (bytes: Buffer) => {
      reader.push(bytes);
      working = working.then(step).catch(fail);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    socket.on("data", receive);
    socket.on("error", fail);
    socket.once("close", closed);
    socket.once("connect", () => socket.write(startupPacket(login, database)));
  });
}

async function cancelBackend(upstreamSocket: string, key: Buffer): Promise<void> {
  const request = Buffer.allocUnsafe(16);
  request.writeUInt32BE(request.length);
  request.writeUInt32BE(80877102, 4);
  key.copy(request, 8);
  await new Promise<void>((resolve) => {
    const cancel = createConnection(upstreamSocket);
    const deadline = setTimeout(() => cancel.destroy(), CANCEL_MS);
    deadline.unref();
    cancel.on("error", () => cancel.destroy());
    cancel.once("connect", () => cancel.end(request));
    cancel.once("close", () => {
      clearTimeout(deadline);
      resolve();
    });
  });
}

/** Unused tokens of one gate, by SHA-256 digest; each is accepted once. */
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

const gateLifecycle = channel("capybara.test.isolation-load.pg-gate");
const wallNow = () => performance.timeOrigin + performance.now();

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
  const sessionId = randomUUID();
  const startedAt = wallNow();
  let upstream: Socket | undefined;
  const event = (kind: string, reason?: string) => {
    gateLifecycle.publish({
      laneId: options.sandboxId,
      sessionId,
      at: wallNow(),
      ageMs: wallNow() - startedAt,
      kind,
      reason,
      bytesFromChild: client.bytesRead,
      bytesFromUpstream: upstream?.bytesRead,
    });
  };
  event("accepted");
  let backendKey: Buffer | undefined;
  let closing: Promise<void> | undefined;
  const abandon = new AbortController();
  const stop = (reason = "protocol") => {
    event("signal", reason);
    void close(reason).catch(() => undefined);
  };
  const age = setTimeout(() => stop("max-age"), MAX_AGE_MS);
  const auth = setTimeout(() => stop("auth-timeout"), AUTH_MS);
  age.unref();
  auth.unref();
  const close = (reason = "gate-shutdown") => {
    closing ??= Promise.resolve().then(async () => {
      clearTimeout(age);
      clearTimeout(auth);
      event("destroy", reason);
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
  client.once("close", () => stop("client-close"));
  client.on("error", (error) =>
    stop(`client-error:${"code" in error ? String(error.code) : "unknown"}`),
  );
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
    event("authenticated");
    server.once("end", () => event("upstream-end"));
    server.once("close", () => stop("upstream-close"));
    server.on("error", (error) =>
      stop(`upstream-error:${"code" in error ? String(error.code) : "unknown"}`),
    );
    client.setTimeout(IDLE_MS, () => stop("client-idle"));
    server.setTimeout(IDLE_MS, () => stop("upstream-idle"));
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
      stop("upstream-auth-error");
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
    // any upstream connection until a slot is released.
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
  server.on("drop", () =>
    gateLifecycle.publish({
      laneId: options.sandboxId,
      at: wallNow(),
      kind: "server-dropped",
    }),
  );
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
