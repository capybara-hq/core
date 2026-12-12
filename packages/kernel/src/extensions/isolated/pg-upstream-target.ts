import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { isOfficialImage } from "../../config/auto-approve.js";
import { insecureLoopbackRefusal } from "../../config/insecure-loopback.js";
import { isLoopbackHost, normalizeHost } from "../../net/public-address.js";
import { caFileStamp, PEM_CERTIFICATE, SOCKET_NAME, type UpstreamTarget } from "./pg-upstream.js";

/**
 * Where the isolated tier's PostgreSQL multiplexer reaches the server (plan task 3.1d):
 *
 * - `extensionHost.isolation.postgresSocket` set: that Unix socket, as before.
 * - Otherwise the host and port of the dedicated login's URL (built from `db.url`, its query string
 *   kept). A `host` parameter naming a directory (`?host=/var/run/postgresql`) is a Unix socket
 *   there. Over TCP the URL's `sslmode` must be `verify-full`: the CA bundle is `sslrootcert` (a
 *   file, read here and again when a certificate fails verification after the file changed: a CA
 *   rotation; `system` or absent: Node's built-in Mozilla bundle, not libpq's
 *   `~/.postgresql/root.crt` or the system store) and the host name is always verified. An IP
 *   host is written in its canonical form, so one address is one target. The one exception is a loopback host under `net.allowInsecureLoopback` (refused in
 *   production by the config schema and again here), which connects without TLS unless
 *   `sslmode=verify-full` asks for it.
 *
 * Errors name the settings, never the URL, a password or a file's content.
 */

export const PLAINTEXT_REFUSAL =
  "Isolated extensions reach PostgreSQL over TCP only with full TLS verification: set sslmode=verify-full and sslrootcert=<CA file> on db.url (or set extensionHost.isolation.postgresSocket).";

/** The isolated PostgreSQL upstream cannot be configured from these settings. */
export class PgUpstreamConfigError extends Error {}

export interface UpstreamSettings {
  /** The dedicated login's URL, or `db.url` (the same host, port and query string). */
  url: string;
  /** `extensionHost.isolation.postgresSocket`. */
  socket?: string | undefined;
  /** `net.allowInsecureLoopback` from the loaded (schema-checked) config. */
  allowInsecureLoopback: boolean;
}

function socketTarget(path: string): UpstreamTarget {
  const port = Number(SOCKET_NAME.exec(path.slice(path.lastIndexOf("/") + 1))?.[1]);
  if (!isAbsolute(path) || !Number.isInteger(port) || port > 65_535) {
    throw new PgUpstreamConfigError(
      "extensionHost.isolation.postgresSocket must be an absolute path to a PostgreSQL socket named .s.PGSQL.<port>",
    );
  }
  return { kind: "socket", path, port };
}

/** The upstream of an isolated extension's dedicated login; throws {@link PgUpstreamConfigError}. */
export async function resolveUpstreamTarget(settings: UpstreamSettings): Promise<UpstreamTarget> {
  if (settings.socket !== undefined) return socketTarget(settings.socket);
  if (!URL.canParse(settings.url)) {
    throw new PgUpstreamConfigError("db.url is not a PostgreSQL URL");
  }
  const url = new URL(settings.url);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new PgUpstreamConfigError("db.url is not a PostgreSQL URL");
  }
  const params = url.searchParams;
  // the parameters `pg` reads: `host` and `port` override the URL's authority
  let host: string;
  try {
    host = params.get("host") ?? decodeURIComponent(url.hostname);
  } catch {
    throw new PgUpstreamConfigError("db.url names an invalid PostgreSQL host");
  }
  const portText = params.get("port") || url.port || "5432";
  const port = Number(portText);
  if (!/^[0-9]{1,5}$/.test(portText) || port < 1 || port > 65_535) {
    throw new PgUpstreamConfigError("db.url names an invalid PostgreSQL port");
  }
  if (host.startsWith("/")) return socketTarget(join(host, `.s.PGSQL.${port}`));
  host = normalizeHost(host);
  // `?host=` is taken as written: an IPv6 address gets the URL authority's canonical form
  if (isIP(host) === 6) {
    // a zone (`fe80::1%eth0`) does not parse: refused below with the other invalid hosts
    host = URL.canParse(`http://[${host}]`)
      ? new URL(`http://[${host}]`).hostname.slice(1, -1)
      : "";
  }
  if (host === "" || host.includes(",") || /[\s/]/.test(host)) {
    throw new PgUpstreamConfigError(
      "db.url must name one PostgreSQL host for isolated extensions (or set extensionHost.isolation.postgresSocket)",
    );
  }
  const sslmode = params.get("sslmode");
  if (sslmode === "verify-full") {
    const rootcert = params.get("sslrootcert");
    if (rootcert === null || rootcert === "" || rootcert === "system") {
      return { kind: "tcp", host, port, tls: { ca: undefined } };
    }
    let ca: string;
    let stamp: string;
    try {
      // the stamp first: a file replaced meanwhile is read again on the next failed verification
      stamp = await caFileStamp(rootcert);
      ca = await readFile(rootcert, "utf8");
    } catch {
      throw new PgUpstreamConfigError(
        "The file sslrootcert names on db.url cannot be read: isolated extensions verify PostgreSQL's certificate against it",
      );
    }
    if (!ca.includes(PEM_CERTIFICATE)) {
      throw new PgUpstreamConfigError(
        "The file sslrootcert names on db.url holds no PEM certificate: isolated extensions verify PostgreSQL's certificate against it",
      );
    }
    return { kind: "tcp", host, port, tls: { ca, file: { path: rootcert, stamp } } };
  }
  if (
    settings.allowInsecureLoopback &&
    isLoopbackHost(host) &&
    // the config schema refuses the switch in production; checked again where it opens a door
    insecureLoopbackRefusal({
      nodeEnv: process.env.NODE_ENV,
      officialImage: isOfficialImage(),
    }) === undefined
  ) {
    return { kind: "tcp", host, port, tls: false };
  }
  throw new PgUpstreamConfigError(PLAINTEXT_REFUSAL);
}
