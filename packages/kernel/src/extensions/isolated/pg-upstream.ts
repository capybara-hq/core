import {
  createHash,
  createHmac,
  pbkdf2 as pbkdf2Callback,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createConnection, isIP, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";
import { isLoopbackAddress } from "../../net/public-address.js";

/**
 * The upstream half of the isolated tier's PostgreSQL access (plan task 3.1a): the startup and
 * frontend message framing, and the kernel's own SCRAM-SHA-256 login as an extension's dedicated
 * login, with the credential source that holds its password. The child never holds a database
 * credential: it authenticates to the kernel with a lease token, and the kernel logs in upstream.
 *
 * The upstream is a Unix socket or, for managed PostgreSQL without one (plan task 3.1d), TCP with
 * TLS and full verification ({@link UpstreamTarget}, {@link connectUpstream}).
 */

const pbkdf2 = promisify(pbkdf2Callback);

/** A cancel request over a Unix socket that PostgreSQL has not confirmed by then is not trusted. */
export const CANCEL_MS = 1_000;
/** The same over TCP: a new connection and a TLS handshake, across a network. */
export const TCP_CANCEL_MS = 3_000;
/** An upstream login (connect, TLS handshake, SCRAM, startup) that takes longer fails. */
export const LOGIN_MS = 10_000;
const SSL_REQUEST = 80877103;
export const POSTGRES_VERSION = 196608;
/** A backend message during the upstream login (ParameterStatus, notices, errors). */
const MAX_UPSTREAM_MESSAGE = 64 * 1024;
/**
 * Upper bound of the SCRAM iteration count the kernel derives keys for. Provisioning sets 4096; an
 * extension can set its own verifier (`ALTER ROLE CURRENT_USER PASSWORD`), and the derivation runs
 * on the shared libuv pool and cannot be cancelled, so anything above this is refused unhashed.
 */
export const MAX_SCRAM_ITERATIONS = 16_384;
export const SOCKET_NAME = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export const AUTH_OK = 0;
export const AUTH_CLEARTEXT = 3;
const AUTH_SASL = 10;
const AUTH_SASL_CONTINUE = 11;
const AUTH_SASL_FINAL = 12;
export const INVALID_PASSWORD = "28P01";
const SCRAM = "SCRAM-SHA-256";

/** The password of the extension's login as the host hands it to the gate: never to the child. */
export interface PgUpstreamSecret {
  revision: number | undefined;
  password: string;
}

/**
 * Why the gate refused an upstream login it could have attempted. `iterations` and
 * `verifier_changed` concern the login's verifier (an extension can replace its own), the others
 * the server.
 */
export type PgUpstreamRefusal =
  | "unsupported_method"
  | "invalid_challenge"
  | "scram_extension"
  | "server_signature"
  | "iterations"
  | "verifier_changed"
  /**
   * The TCP upstream did not establish a verified TLS session: it answered the SSLRequest with
   * anything but `S`, sent bytes with its `S`, or its certificate or host name did not verify.
   */
  | "upstream_tls_refused"
  /** Not a refusal: the upstream login or recovery failed (connection, timeout, server error). */
  | "upstream_failed";

/**
 * Where the kernel reaches PostgreSQL for an isolated extension's login: a Unix socket
 * (`.s.PGSQL.<port>`), or TCP to the dedicated login's host. `port` names the lane sockets
 * (`.pg-<sandbox>.<port>`). Over TCP, `tls` is always full verification (the CA bundle `ca`, or
 * Node's default one, and the host name); `false` (plain TCP) is only ever resolved for a loopback
 * host under `net.allowInsecureLoopback` (`pg-upstream-target.ts`).
 */
export type UpstreamTarget =
  | { kind: "socket"; path: string; port: number }
  | { kind: "tcp"; host: string; port: number; tls: UpstreamTls | false };

/**
 * Full verification of a TCP upstream. `ca` is the PEM bundle (`undefined`: Node's built-in
 * Mozilla bundle). With `file` (the `sslrootcert` it was read from), a certificate that fails
 * verification re-reads the file once if it changed since, and the connection is tried once more
 * with the new bundle; `ca` keeps the new bundle for every later connection to this target.
 */
export interface UpstreamTls {
  ca: string | undefined;
  file?: UpstreamCaFile;
}

export interface UpstreamCaFile {
  path: string;
  /** The file as last read (`stat`: modification time, size, inode). */
  stamp: string;
  /** @internal A re-read in progress: concurrent failures share it. */
  reading?: Promise<void> | undefined;
}

export const PEM_CERTIFICATE = "-----BEGIN CERTIFICATE-----";

/** The identity of a CA file's content as `stat` sees it: changes when the file is replaced. */
export async function caFileStamp(path: string): Promise<string> {
  const info = await stat(path);
  return `${info.mtimeMs}:${info.size}:${info.ino}`;
}

/** How long a cancel request to `target` may take before the backend it targets is destroyed. */
export function cancelTimeoutMs(target: UpstreamTarget): number {
  return target.kind === "tcp" ? TCP_CANCEL_MS : CANCEL_MS;
}

/** The target's identity in login budget keys and logs: never a secret. */
export function upstreamIdentity(target: UpstreamTarget): string {
  return target.kind === "socket"
    ? `socket:${target.path}`
    : `tcp:${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;
}

/** Connection failures that are the network's, not the TLS session's. */
const NETWORK_ERRORS = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * The server's certificate did not verify against the CA bundle (OpenSSL's verification codes:
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN`, `CERT_HAS_EXPIRED`, ...; not a
 * host name mismatch or a protocol failure, whose codes start with `ERR_`).
 */
class CertificateRefused extends Error {}

function tlsFailure(error: unknown): Error {
  const code = (error as { code?: unknown } | undefined)?.code;
  // never the TLS error itself: its message can quote the server's certificate names
  if (typeof code === "string" && NETWORK_ERRORS.has(code)) {
    return new Error("The PostgreSQL upstream connection failed");
  }
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) && !code.startsWith("ERR_")
    ? new CertificateRefused()
    : new PgUpstreamAuthError("upstream_tls_refused");
}

/**
 * Re-reads `tls.file` if it changed since it was last read, and keeps its bundle in `tls.ca` when
 * it holds a certificate. Never throws: an unreadable file leaves the bundle as it was.
 */
function rereadCa(tls: UpstreamTls): Promise<void> {
  const file = tls.file;
  if (!file) return Promise.resolve();
  file.reading ??= (async () => {
    try {
      const stamp = await caFileStamp(file.path);
      if (stamp === file.stamp) return;
      const pem = await readFile(file.path, "utf8");
      // this content is not read again until the file changes, whatever it holds
      file.stamp = stamp;
      if (pem.includes(PEM_CERTIFICATE)) tls.ca = pem;
    } catch {
      // unreadable: the login fails as it would have
    } finally {
      file.reading = undefined;
    }
  })();
  return file.reading;
}

/**
 * Opens a connection to `target`, ready for a StartupMessage or a CancelRequest. Over TCP with TLS:
 * the SSLRequest, then the TLS handshake with the CA bundle and the host name verified (SNI for
 * names, IP SANs for addresses); an answer other than a lone `S`, or a failed verification, rejects
 * with {@link PgUpstreamAuthError} `upstream_tls_refused`. A certificate the bundle does not verify
 * re-reads `sslrootcert` once if the file changed (a CA rotation) and, if that changed the bundle,
 * tries once more ({@link UpstreamTls}). Plain TCP (loopback only) checks the peer is a loopback
 * address. Network failures reject with a plain error; `signal` cancels.
 */
export async function connectUpstream(
  target: UpstreamTarget,
  signal: AbortSignal,
): Promise<Socket> {
  const tls = target.kind === "tcp" ? target.tls : false;
  const ca = tls ? tls.ca : undefined;
  try {
    return await connectOnce(target, signal);
  } catch (error) {
    if (!(error instanceof CertificateRefused)) throw error;
    if (tls && !signal.aborted) {
      await rereadCa(tls);
      // one more attempt, only with a bundle this attempt did not have; never a loop
      if (tls.ca !== ca && !signal.aborted) {
        try {
          return await connectOnce(target, signal);
        } catch (retried) {
          if (!(retried instanceof CertificateRefused)) throw retried;
        }
      }
    }
    throw new PgUpstreamAuthError("upstream_tls_refused");
  }
}

function connectOnce(target: UpstreamTarget, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("PostgreSQL upstream connection cancelled"));
      return;
    }
    const raw =
      target.kind === "socket"
        ? createConnection(target.path)
        : // No Nagle: a query is several small writes, and Nagle with the server's delayed ACK holds
          // each statement ~40 ms on a remote upstream (TLS inherits the setting from this socket).
          createConnection({ host: target.host, port: target.port, noDelay: true });
    let current: Socket = raw;
    let done = false;
    const settle = (socket: Socket | undefined, error?: Error) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      raw.off("data", answer);
      for (const end of new Set([raw, current])) {
        end.off("error", failed);
        end.off("close", closed);
        // the owner adds its own listeners; a late error never goes unhandled
        end.on("error", () => {});
      }
      if (socket) {
        resolve(socket);
        return;
      }
      current.destroy();
      raw.destroy();
      reject(error ?? new Error("The PostgreSQL upstream connection failed"));
    };
    const failed = (error: unknown) =>
      settle(
        undefined,
        current === raw
          ? new Error("The PostgreSQL upstream connection failed")
          : tlsFailure(error),
      );
    const closed = () => settle(undefined, new Error("PostgreSQL closed the upstream connection"));
    const abort = () => settle(undefined, new Error("PostgreSQL upstream connection cancelled"));
    const answer = (bytes: Buffer) => {
      raw.off("data", answer);
      if (target.kind !== "tcp" || !target.tls) return;
      // only `S`, alone: bytes after it would be read as if they came over TLS (CVE-2021-23222)
      if (bytes.length !== 1 || bytes[0] !== 0x53) {
        settle(undefined, new PgUpstreamAuthError("upstream_tls_refused"));
        return;
      }
      const secure = tlsConnect({
        socket: raw,
        // the identity checked: the name (also sent as SNI) or the address (its IP SANs)
        host: target.host,
        ...(isIP(target.host) === 0 && { servername: target.host }),
        ...(target.tls.ca !== undefined && { ca: target.tls.ca }),
        rejectUnauthorized: true,
        checkServerIdentity,
        minVersion: "TLSv1.2",
      });
      current = secure;
      secure.on("error", failed);
      secure.once("close", closed);
      secure.once("secureConnect", () => {
        if (!secure.authorized) settle(undefined, tlsFailure(secure.authorizationError));
        else settle(secure);
      });
    };
    signal.addEventListener("abort", abort, { once: true });
    raw.on("error", failed);
    raw.once("close", closed);
    raw.once("connect", () => {
      if (target.kind === "socket") return settle(raw);
      if (target.tls === false) {
        // plain TCP is for a loopback PostgreSQL only: a name that resolved elsewhere is refused
        if (!isLoopbackAddress(raw.remoteAddress ?? "")) {
          settle(undefined, new PgUpstreamAuthError("upstream_tls_refused"));
          return;
        }
        settle(raw);
        return;
      }
      const request = Buffer.allocUnsafe(8);
      request.writeUInt32BE(8);
      request.writeUInt32BE(SSL_REQUEST, 4);
      raw.on("data", answer);
      raw.write(request);
    });
  });
}

/**
 * A `pg` client stream that reaches `target` through {@link connectUpstream} when `pg` connects:
 * `new pg.Client({ stream: () => upstreamStream(target), ssl: false })`. TLS is already this
 * stream's, so the client negotiates none itself; `pg`'s connection timeout destroys it.
 */
export function upstreamStream(target: UpstreamTarget): Duplex {
  return new UpstreamStream(target);
}

class UpstreamStream extends Duplex {
  private socket: Socket | undefined;
  private readonly connecting = new AbortController();

  constructor(private readonly target: UpstreamTarget) {
    super();
  }

  connect(): this {
    connectUpstream(this.target, this.connecting.signal).then(
      (socket) => {
        if (this.destroyed) {
          socket.destroy();
          return;
        }
        this.socket = socket;
        socket.on("data", (bytes: Buffer) => {
          if (!this.push(bytes)) socket.pause();
        });
        socket.once("end", () => this.push(null));
        socket.on("error", (error) => this.destroy(error));
        socket.once("close", () => this.destroy());
        this.emit("connect");
      },
      (error: unknown) =>
        this.destroy(error instanceof Error ? error : new Error("PostgreSQL connection failed")),
    );
    return this;
  }

  // `pg` calls this on its stream; the upstream TCP socket already has noDelay from connectOnce.
  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  override _read(): void {
    this.socket?.resume();
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (!this.socket) {
      callback(new Error("The PostgreSQL upstream is not connected"));
      return;
    }
    this.socket.write(chunk, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.socket) callback();
    else this.socket.end(() => callback());
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.connecting.abort();
    this.socket?.destroy();
    callback(error);
  }
}

/** An upstream login the gate refused itself; its message names the reason, never the secret. */
export class PgUpstreamAuthError extends Error {
  constructor(readonly reason: PgUpstreamRefusal) {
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
  PgUpstreamSecret,
  { salt: Buffer; iterations: number; keys: Promise<ScramKeys> }
>();

/**
 * The keys of `secret` for this salt and iteration count. A different salt or count for a secret
 * already derived means the verifier was replaced without a rotation: refused without deriving.
 */
function scramKeys(secret: PgUpstreamSecret, salt: Buffer, iterations: number): Promise<ScramKeys> {
  if (iterations > MAX_SCRAM_ITERATIONS) throw new PgUpstreamAuthError("iterations");
  const known = derivedKeys.get(secret);
  if (known) {
    if (known.iterations !== iterations || !known.salt.equals(salt)) {
      throw new PgUpstreamAuthError("verifier_changed");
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
export interface PgUpstreamCredentialSource {
  current(): PgUpstreamSecret;
  /**
   * PostgreSQL refused `failed` (`28P01`), or its verifier is not the expected one: re-read the
   * candidates once, the current password and then the pending one, and return the first that
   * `authenticates` (probes bound by the recovery's own `signal`); `undefined` when none does.
   */
  recover(
    failed: PgUpstreamSecret,
    authenticates: (secret: PgUpstreamSecret, signal: AbortSignal) => Promise<boolean>,
  ): Promise<PgUpstreamSecret | undefined>;
}

export function isStartup(packet: Buffer, login: string, database: string): boolean {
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

export function startupPacket(login: string, database: string): Buffer {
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
export function message(type: string, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.write(type, 0, "latin1");
  out.writeUInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

export function authentication(code: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(code);
  return message("R", body);
}

/** The gate's own refusal to the child. It never names a password or token. */
export function errorResponse(code: string, text: string): Buffer {
  return message("E", Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${text}\0\0`));
}

export function sqlState(body: Buffer): string | undefined {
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
export class MessageReader {
  /** Received bytes not yet framed, in arrival order; each byte is copied at most once. */
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly limit: number) {}

  /** Bytes held: complete messages not yet taken and the partial message being received. */
  get buffered(): number {
    return this.size;
  }

  push(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  next(): { type: number; body: Buffer; raw: Buffer } | undefined {
    if (this.size < 5) return undefined;
    const head = this.peek(5);
    const length = head.readUInt32BE(1);
    if (length < 4 || length > this.limit) throw new Error("PostgreSQL message out of bounds");
    if (this.size < length + 1) return undefined;
    const raw = this.take(length + 1);
    return { type: raw[0] as number, body: raw.subarray(5), raw };
  }

  rest(): Buffer {
    const rest =
      this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.size);
    this.chunks = [];
    this.size = 0;
    return rest;
  }

  /** The first `n` bytes (n ≤ size), copying only when they span chunks. */
  private peek(n: number): Buffer {
    const first = this.chunks[0] as Buffer;
    if (first.length >= n) return first.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    for (const chunk of this.chunks) {
      const used = chunk.copy(out, at, 0, Math.min(chunk.length, n - at));
      at += used;
      if (at === n) break;
    }
    return out;
  }

  /** Removes and returns the first `n` bytes (n ≤ size): one copy at most. */
  private take(n: number): Buffer {
    this.size -= n;
    const first = this.chunks[0] as Buffer;
    if (first.length >= n) {
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const chunk = this.chunks[0] as Buffer;
      const want = n - at;
      if (chunk.length <= want) {
        chunk.copy(out, at);
        at += chunk.length;
        this.chunks.shift();
      } else {
        chunk.copy(out, at, 0, want);
        this.chunks[0] = chunk.subarray(want);
        at += want;
      }
    }
    return out;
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

  constructor(private readonly secret: PgUpstreamSecret) {}

  initial(): Buffer {
    const first = Buffer.from(`n,,${this.firstBare}`);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(first.length);
    return message("p", Buffer.concat([Buffer.from(`${SCRAM}\0`), length, first]));
  }

  async continue(serverFirst: string): Promise<Buffer> {
    // RFC 5802: a mandatory extension the client does not know fails the exchange.
    if (serverFirst.startsWith("m=")) throw new PgUpstreamAuthError("scram_extension");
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
      throw new PgUpstreamAuthError("invalid_challenge");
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
      throw new PgUpstreamAuthError("server_signature");
    }
  }
}

export type UpstreamLogin =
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
 * Opens an upstream connection to `target` ({@link connectUpstream}: over TCP, TLS first) and logs
 * in as `login` with `secret` by SCRAM-SHA-256, within {@link LOGIN_MS} from the connect through
 * the startup's ReadyForQuery. Over a Unix socket PostgreSQL negotiates no TLS (libpq ignores
 * `sslmode` there too). The gate's own refusals, a refused TLS session included, reject with a
 * {@link PgUpstreamAuthError}.
 */
export function loginUpstream(
  target: UpstreamTarget,
  login: string,
  database: string,
  secret: PgUpstreamSecret,
  signal: AbortSignal,
): Promise<UpstreamLogin> {
  return new Promise<UpstreamLogin>((resolve, reject) => {
    const reader = new MessageReader(MAX_UPSTREAM_MESSAGE);
    const scram = new ScramClient(secret);
    const startup: Buffer[] = [];
    // ends the connect (and the TLS handshake) once the login settled another way
    const connecting = new AbortController();
    let socket: Socket | undefined;
    let backendKey: Buffer | undefined;
    let state: "start" | "sasl" | "final" | "verified" | "ok" = "start";
    let settled = false;
    let working = Promise.resolve();
    const finish = (result?: UpstreamLogin, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      connecting.abort();
      socket?.off("data", receive);
      socket?.off("close", closed);
      if (result?.kind === "ready" && socket) {
        // Hold the relay's bytes until the session pipes them; it adds its own error listener.
        socket.pause();
        socket.off("error", fail);
        socket.on("error", () => {});
        resolve(result);
        return;
      }
      socket?.off("error", fail);
      socket?.on("error", () => {});
      socket?.destroy();
      if (result) resolve(result);
      else reject(error instanceof Error ? error : new Error("PostgreSQL upstream login failed"));
    };
    const fail = (error: unknown) => finish(undefined, error);
    const closed = () => fail(new Error("PostgreSQL closed the upstream connection"));
    const abort = () => fail(new Error("PostgreSQL upstream login cancelled"));
    const deadline = setTimeout(
      () => fail(new Error("The PostgreSQL upstream login timed out")),
      LOGIN_MS,
    );
    deadline.unref();
    const step = async (upstream: Socket) => {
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
            if (!mechanisms.includes(SCRAM)) throw new PgUpstreamAuthError("unsupported_method");
            state = "sasl";
            upstream.write(scram.initial());
          } else if (code === AUTH_SASL_CONTINUE && state === "sasl") {
            state = "final";
            upstream.write(await scram.continue(body.toString("utf8", 4)));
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
            throw new PgUpstreamAuthError("unsupported_method");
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
            socket: upstream,
            startup: Buffer.concat([...startup, rest]),
            ...(backendKey && { backendKey }),
          });
          return;
        }
      }
    };
    const receive = (bytes: Buffer) => {
      reader.push(bytes);
      const upstream = socket;
      if (upstream) working = working.then(() => step(upstream)).catch(fail);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    connectUpstream(target, connecting.signal).then((connected) => {
      if (settled) {
        connected.destroy();
        return;
      }
      socket = connected;
      connected.on("data", receive);
      connected.on("error", fail);
      connected.once("close", closed);
      connected.write(startupPacket(login, database));
    }, fail);
  });
}

/**
 * Sends a cancel request for the backend with `key` on a new connection to `target` (over TCP,
 * after the SSLRequest and the TLS handshake, so the backend key never crosses in clear). Resolves
 * true once PostgreSQL closed the cancel connection (it signals the backend before closing it),
 * false when that took longer than {@link cancelTimeoutMs} from the connect, or failed: then the
 * signal may still arrive later.
 */
export async function cancelBackend(target: UpstreamTarget, key: Buffer): Promise<boolean> {
  const request = Buffer.allocUnsafe(16);
  request.writeUInt32BE(request.length);
  request.writeUInt32BE(80877102, 4);
  key.copy(request, 8);
  const expired = new AbortController();
  const deadline = setTimeout(() => expired.abort(), cancelTimeoutMs(target));
  deadline.unref();
  let cancel: Socket;
  try {
    cancel = await connectUpstream(target, expired.signal);
  } catch {
    clearTimeout(deadline);
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let confirmed = true;
    const unconfirmed = () => {
      confirmed = false;
      cancel.destroy();
    };
    const settle = () => {
      clearTimeout(deadline);
      expired.signal.removeEventListener("abort", unconfirmed);
      resolve(confirmed);
    };
    if (expired.signal.aborted || cancel.destroyed) {
      confirmed = false;
      cancel.destroy();
      settle();
      return;
    }
    expired.signal.addEventListener("abort", unconfirmed, { once: true });
    cancel.on("error", unconfirmed);
    cancel.once("close", settle);
    cancel.end(request);
  });
}
