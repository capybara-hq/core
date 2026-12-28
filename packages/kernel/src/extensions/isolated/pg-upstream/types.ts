/**
 * Shared constants, types, and error classes for the isolated PostgreSQL upstream transport and
 * SCRAM-SHA-256 login.
 */

/** A cancel request over a Unix socket that PostgreSQL has not confirmed by then is not trusted. */
export const CANCEL_MS = 1_000;
/** The same over TCP: a new connection and a TLS handshake, across a network. */
export const TCP_CANCEL_MS = 3_000;
/** An upstream login (connect, TLS handshake, SCRAM, startup) that takes longer fails. */
export const LOGIN_MS = 10_000;
export const SSL_REQUEST = 80877103;
export const POSTGRES_VERSION = 196608;
/** A backend message during the upstream login (ParameterStatus, notices, errors). */
export const MAX_UPSTREAM_MESSAGE = 64 * 1024;
/**
 * Upper bound of the SCRAM iteration count the kernel derives keys for. Provisioning sets 4096; an
 * extension can set its own verifier (`ALTER ROLE CURRENT_USER PASSWORD`), and the derivation runs
 * on the shared libuv pool and cannot be cancelled, so anything above this is refused unhashed.
 */
export const MAX_SCRAM_ITERATIONS = 16_384;
export const SOCKET_NAME = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;

export const AUTH_OK = 0;
export const AUTH_CLEARTEXT = 3;
export const AUTH_SASL = 10;
export const AUTH_SASL_CONTINUE = 11;
export const AUTH_SASL_FINAL = 12;
export const INVALID_PASSWORD = "28P01";
export const SCRAM = "SCRAM-SHA-256";
export const PEM_CERTIFICATE = "-----BEGIN CERTIFICATE-----";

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

/** How long a cancel request to `target` may take before the backend it targets is destroyed. */
export function cancelTimeoutMs(target: UpstreamTarget): number {
  return target.kind === "tcp" ? TCP_CANCEL_MS : CANCEL_MS;
}

/** The target's identity in login budget keys and logs: never a secret. */
export function upstreamIdentity(target: UpstreamTarget): string {
  if (target.kind === "socket") return `socket:${target.path}`;
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `tcp:${host}:${target.port}`;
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
