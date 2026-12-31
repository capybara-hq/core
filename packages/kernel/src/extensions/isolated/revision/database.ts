import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { assertExtensionSchemaOwner, assertExtensionSession } from "../../../db/extension-db.js";
import { assertSameMigrationDatabase } from "../../../db/migrator.js";
import { pluginSchemaName } from "../../../db/plugin-schema-name.js";
import type { ExtensionPackageSection } from "../../package.js";
import { PgUpstreamAuthError, type UpstreamTarget, upstreamStream } from "../pg-upstream.js";
import { SANDBOX_POSTGRES_DIR } from "../sandbox.js";
import type { RevisionOptions } from "./types.js";

/** The start's database check: each connect and each query. */
const VERIFY_DATABASE_MS = 5_000;

/** The dedicated login's URL, which must carry a login and its password. */
export function dedicatedUrl(url: string): URL {
  const parsed = new URL(url);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.username ||
    !parsed.password
  ) {
    throw new Error("Isolated extensions require a password-authenticated dedicated login");
  }
  return parsed;
}

/**
 * The child's endpoint: its lane's socket in the sandbox (`.s.PGSQL.<port>`, the upstream's port),
 * with the login and database only, never the password or the upstream's TLS settings.
 */
export function childSocketUrl(url: string, port: number): string {
  const parsed = dedicatedUrl(url);
  parsed.hostname = "localhost";
  parsed.port = String(port);
  parsed.search = "";
  parsed.searchParams.set("host", SANDBOX_POSTGRES_DIR);
  parsed.password = "";
  return parsed.href;
}

export function reviewedSection(
  section: PluginExtensionSection,
): section is ExtensionPackageSection {
  return (
    "name" in section &&
    section.name === section.manifest.name &&
    "version" in section &&
    section.version === section.manifest.version
  );
}

/**
 * Connects to `upstream` as the dedicated login, through the same transport as the multiplexer
 * (over TCP: TLS with full verification), and checks it reaches the runtime's database.
 */
export async function verifyDatabase(
  options: RevisionOptions,
  upstream: UpstreamTarget,
): Promise<void> {
  const url = dedicatedUrl(options.identity.url);
  const connection = new pg.Client({
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    // the stream is already TLS where the upstream is TCP: `pg` negotiates nothing itself
    stream: () => upstreamStream(upstream),
    ssl: false,
    // over TCP the connect includes a TLS handshake, possibly across zones
    connectionTimeoutMillis: VERIFY_DATABASE_MS,
    query_timeout: VERIFY_DATABASE_MS,
  });
  const runtime = new pg.Client({
    connectionString: options.runtimeUrl,
    connectionTimeoutMillis: VERIFY_DATABASE_MS,
    query_timeout: VERIFY_DATABASE_MS,
  });
  try {
    await runtime.connect();
    await runtime.query("begin");
    await connection.connect();
    const schema = pluginSchemaName(options.manifest.name);
    await assertExtensionSession(connection, options.identity.login, schema);
    await assertExtensionSchemaOwner(connection, schema, options.identity.login);
    await assertSameMigrationDatabase(runtime, connection);
  } catch (error) {
    if (error instanceof PgUpstreamAuthError && error.reason === "upstream_tls_refused") {
      throw new Error(
        "The isolated extension database endpoint could not be verified: PostgreSQL refused TLS, or its certificate or host name did not verify against sslrootcert on db.url",
      );
    }
    throw new Error("The isolated extension database endpoint could not be verified");
  } finally {
    await Promise.allSettled([connection.end(), runtime.end()]);
  }
}
