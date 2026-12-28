import { readFile, stat } from "node:fs/promises";
import { createConnection, isIP, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import { isLoopbackAddress } from "../../../net/public-address.js";
import {
  cancelTimeoutMs,
  PEM_CERTIFICATE,
  PgUpstreamAuthError,
  SSL_REQUEST,
  type UpstreamTarget,
  type UpstreamTls,
} from "./types.js";

/** The identity of a CA file's content as `stat` sees it: changes when the file is replaced. */
export async function caFileStamp(path: string): Promise<string> {
  const info = await stat(path);
  return `${info.mtimeMs}:${info.size}:${info.ino}`;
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

function openRawSocket(target: UpstreamTarget): Socket {
  if (target.kind === "socket") return createConnection(target.path);
  // No Nagle: a query is several small writes, and Nagle with the server's delayed ACK holds
  // each statement ~40 ms on a remote upstream (TLS inherits the setting from this socket).
  return createConnection({ host: target.host, port: target.port, noDelay: true });
}

function connectOnce(target: UpstreamTarget, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("PostgreSQL upstream connection cancelled"));
      return;
    }
    const raw = openRawSocket(target);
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
