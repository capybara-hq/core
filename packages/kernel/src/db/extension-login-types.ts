import pg from "pg";
import type { KernelConfig } from "../config/schema.js";

/**
 * Typed refusals. The reconcile records them as `failed: <code>`, except the `retryable` ones,
 * which it retries later. Messages carry no secret.
 */
export type ExtensionLoginErrorCode =
  /** The role exists but its marker comment names another database or extension. */
  | "role_marker"
  /** The role carries the right marker but the provisioner holds no ADMIN option on it. */
  | "role_unadopted"
  /**
   * Attributes the provisioner cannot re-assert differ (or differ after re-asserting), or the
   * login is a member of a role.
   */
  | "role_attributes"
  /** The provisioner could not grant CONNECT on the database (no grant option). */
  | "connect_grant"
  /** Another role than the provisioner granted the login CONNECT on the database. */
  | "connect_foreign"
  /**
   * Retryable: the schema migration lock stayed held by the login's own migration (provision)
   * or by a role the provisioner does not administer.
   */
  | "schema_lock_busy"
  /** The relay login is missing or is the extension login itself. */
  | "relay_login"
  /** `plugin_<name>` exists and belongs to another role. */
  | "schema_owner"
  /** A relation not owned by the provisioner is in the way of the handoff table. */
  | "handoff"
  /** Setting the verifier failed. */
  | "password"
  /** Purge: the login owns objects outside its schema; the message lists them. */
  | "owned_outside_schema"
  /** Retryable. Disable or purge: a session of the login survived termination. */
  | "sessions_remaining"
  /** Purge: `DROP ROLE` is blocked, e.g. by a privilege another role granted to the login. */
  | "role_dependencies";

const RETRYABLE: ReadonlySet<ExtensionLoginErrorCode> = new Set([
  "schema_lock_busy",
  "sessions_remaining",
]);

export class ExtensionLoginError extends Error {
  readonly code: ExtensionLoginErrorCode;
  /** A later run may succeed without anyone changing anything. */
  readonly retryable: boolean;

  constructor(code: ExtensionLoginErrorCode, message: string) {
    super(message);
    this.name = "ExtensionLoginError";
    this.code = code;
    this.retryable = RETRYABLE.has(code);
  }
}

/**
 * The comment of an extension schema the provisioner created empty: no retained data, so an install
 * of the name may follow.
 */
export const EMPTY_EXTENSION_SCHEMA_COMMENT = "Capybara provisioned empty extension schema";

/** How long one attempt waits for the schema migration lock (default 30 s). */
export type SchemaLockWait = { schemaLockTimeoutMs?: number };

export type ExtensionLoginLimits = Pick<
  KernelConfig["db"],
  | "extensionConnectionLimit"
  | "extensionStatementTimeoutMs"
  | "extensionIdleTransactionTimeoutMs"
  | "extensionTempFileLimitKb"
>;

/** The comment that marks a role as the login of one extension in one database. */
export function extensionLoginMarker(database: string, name: string): string {
  return `Capybara extension login for ${database}/${name}`;
}

export interface ProvisionedExtensionLogin {
  login: string;
  schema: string;
  /** The role did not exist before this run. */
  created: boolean;
  /**
   * Anything besides the verifier changed: the role, its defaults, memberships, CONNECT, the
   * schema or its grants, the handoff table or its grants. The verifier is set on every run.
   */
  changed: boolean;
  /** What the reconcile records in `capybara.extension_handoff_tables`. */
  handoff: { oid: number; owner: string };
}

export interface DisabledExtensionLogin {
  login: string;
  /** False when no role exists; nothing was done. */
  present: boolean;
  /** The role could log in before this run. */
  changed: boolean;
  /** Sessions terminated in this run. */
  terminated: number;
}

export type PurgedExtensionLogin =
  | { outcome: "purged"; login: string; schema: string }
  /** Owed handoff rows remain; nothing was dropped. The login is disabled. Retry later. */
  | { outcome: "settling"; login: string; schema: string; owedRows: number }
  /** Neither the role nor the schema exists. */
  | { outcome: "absent"; login: string; schema: string };

export type ExtensionLoginTarget = {
  name: string;
  database: string;
  login: string;
  schema: string;
  provisioner: string;
};

export type ExtensionLoginRoleRow = {
  oid: number;
  marker: string | null;
  adopted: boolean;
  unfixable: boolean;
  rolcanlogin: boolean;
  restricted: boolean;
};

export const pgId = pg.escapeIdentifier;
export const pgLiteral = pg.escapeLiteral;

export async function runProvisionerTransaction<T>(
  client: pg.ClientBase,
  run: () => Promise<T>,
): Promise<T> {
  await client.query("begin");
  try {
    await client.query("set local search_path = pg_catalog, pg_temp");
    await client.query("set local lock_timeout = '30s'");
    const result = await run();
    await client.query("commit");
    return result;
  } catch (error) {
    // Rollback also undoes a SET ROLE made in the transaction.
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

/** Inside a transaction: act as `role`, with the provisioner's search path. */
export async function asRole<T>(client: pg.ClientBase, role: string, run: () => Promise<T>) {
  await client.query(`set role ${pgId(role)}`);
  await client.query("set local search_path = pg_catalog, pg_temp");
  const result = await run();
  await client.query("reset role");
  return result;
}

/** Inside a transaction: act as the extension's login. */
export function asLogin<T>(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  run: () => Promise<T>,
) {
  return asRole(client, target.login, run);
}
