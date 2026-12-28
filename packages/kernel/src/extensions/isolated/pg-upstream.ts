/**
 * The upstream half of the isolated tier's PostgreSQL access (plan task 3.1a): the startup and
 * frontend message framing, and the kernel's own SCRAM-SHA-256 login as an extension's dedicated
 * login, with the credential source that holds its password. The child never holds a database
 * credential: it authenticates to the kernel with a lease token, and the kernel logs in upstream.
 *
 * The upstream is a Unix socket or, for managed PostgreSQL without one (plan task 3.1d), TCP with
 * TLS and full verification ({@link UpstreamTarget}, {@link connectUpstream}).
 */

export { loginUpstream, type UpstreamLogin } from "./pg-upstream/login.js";
export {
  authentication,
  errorResponse,
  isStartup,
  MessageReader,
  message,
  sqlState,
  startupPacket,
} from "./pg-upstream/protocol.js";
export { scramDerivation } from "./pg-upstream/scram.js";
export {
  caFileStamp,
  cancelBackend,
  connectUpstream,
  upstreamStream,
} from "./pg-upstream/transport.js";
export {
  AUTH_CLEARTEXT,
  AUTH_OK,
  CANCEL_MS,
  cancelTimeoutMs,
  INVALID_PASSWORD,
  LOGIN_MS,
  MAX_SCRAM_ITERATIONS,
  PEM_CERTIFICATE,
  PgUpstreamAuthError,
  type PgUpstreamCredentialSource,
  type PgUpstreamRefusal,
  type PgUpstreamSecret,
  POSTGRES_VERSION,
  SOCKET_NAME,
  TCP_CANCEL_MS,
  type UpstreamCaFile,
  type UpstreamTarget,
  type UpstreamTls,
  upstreamIdentity,
} from "./pg-upstream/types.js";
