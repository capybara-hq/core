import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely, Selectable } from "kysely";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import { type Keyring, unsealExtensionDbPassword } from "../ctx/secrets.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KERNEL_LOGGER, KERNEL_POOL, KEYRING } from "../infra/tokens.js";
import { type ExtensionDbCredentials, RotatingExtensionPool } from "./extension-db-pool.js";
import { extensionLoginName } from "./extension-login-name.js";
import { type ExtensionDbLoginsTable, kernelDb } from "./kernel-schema.js";
import { createDbOnPool } from "./pool.js";

export type ExtensionDbConnection = {
  login: string;
  url: string;
  separate: boolean;
  /** Only dedicated identities can be handed to an isolated extension. */
  dedicated?: true;
  /** Split mode: the revision of the sealed password in `url`. */
  revision?: number;
};

/**
 * Kernel-owned credentials, resolved from the canonical extension name.
 * - Single mode: every extension connects with `db.url`.
 * - Split mode: each extension connects as its derived `cap_ext_…` login, on the host, port,
 *   database and parameters of `db.url`, with the password sealed in `extension_db_logins`.
 */
export interface ExtensionDbIdentity {
  readonly mode: KernelConfig["db"]["mode"];
  /** The login without reading a row or a password (derived in split mode, never read from a row). */
  login(name: string): { login: string; separate: boolean };
  /**
   * The connection with the current password. Split mode refuses with
   * `extension.db_login_not_ready` unless the row is `ready`.
   */
  resolve(name: string): Promise<ExtensionDbConnection>;
  /**
   * Re-reads the row: the current password, then the pending one while a rotation is under way
   * (the `28P01` path tries them in this order). Single mode: the one connection.
   */
  candidates(name: string): Promise<ExtensionDbConnection[]>;
}

/** The columns of an `extension_db_logins` row the identity reads (never the login name). */
export type ExtensionDbLoginRow = Pick<
  Selectable<ExtensionDbLoginsTable>,
  | "state"
  | "password_revision"
  | "password_master_key_id"
  | "password_sealed"
  | "pending_revision"
  | "pending_master_key_id"
  | "pending_password_sealed"
>;

/** Reads one extension's login row (deployment-wide table, no `org_id`). */
export type ExtensionDbLoginReader = (name: string) => Promise<ExtensionDbLoginRow | undefined>;

/** An {@link ExtensionDbLoginReader} on a kernel connection (the runtime login reads the table). */
// biome-ignore lint/suspicious/noExplicitAny: the pool carries no schema types
export function extensionDbLoginReader(db: Kysely<any>): ExtensionDbLoginReader {
  return (name) =>
    kernelDb(db)
      .selectFrom("extension_db_logins")
      .select([
        "state",
        "password_revision",
        "password_master_key_id",
        "password_sealed",
        "pending_revision",
        "pending_master_key_id",
        "pending_password_sealed",
      ])
      .where("name", "=", name)
      .executeTakeFirst();
}

/** The current and pending plaintext passwords of a row, by revision. */
export interface ExtensionDbPasswords {
  current?: { revision: number; password: string };
  pending?: { revision: number; password: string };
}

/**
 * Unseals the current and pending passwords of a login row for `(database, name)`. The AAD binds
 * each to the derived login and its revision, so a row moved or edited fails to unseal.
 */
export function unsealExtensionDbPasswords(
  keyring: Keyring,
  database: string,
  name: string,
  row: ExtensionDbLoginRow,
): ExtensionDbPasswords {
  const unseal = (revision: number, masterKeyId: string, sealed: Uint8Array) => {
    try {
      return unsealExtensionDbPassword(
        keyring,
        { database, name, revision },
        { sealed, masterKeyId },
      );
    } catch {
      throw new Error(`Cannot unseal the database password of extension ${name}`);
    }
  };
  const out: ExtensionDbPasswords = {};
  if (row.password_sealed && row.password_master_key_id) {
    out.current = {
      revision: row.password_revision,
      password: unseal(row.password_revision, row.password_master_key_id, row.password_sealed),
    };
  }
  if (row.pending_password_sealed && row.pending_master_key_id && row.pending_revision !== null) {
    out.pending = {
      revision: row.pending_revision,
      password: unseal(
        row.pending_revision,
        row.pending_master_key_id,
        row.pending_password_sealed,
      ),
    };
  }
  return out;
}

/**
 * The connection URL of an extension login: `base` (`db.url`) with its user and password
 * replaced, keeping the host, port, database and parameters (TLS included).
 */
export function extensionConnectionUrl(base: string, login: string, password: string): string {
  const target = new URL(base);
  target.searchParams.delete("user");
  target.searchParams.delete("password");
  target.username = login;
  target.password = encodeURIComponent(password);
  return target.toString();
}

/** The PostgreSQL database `url` names (the same parsing node-postgres uses). */
export function databaseOf(url: string): string {
  let database: string | undefined;
  try {
    database = new pg.Client({ connectionString: url }).database;
  } catch {
    throw new Error("Invalid PostgreSQL connection URL");
  }
  if (!database) throw new Error("Dedicated extension connections need a PostgreSQL database");
  return database;
}

function notReady(name: string): ApiError {
  return new ApiError(
    "extension.db_login_not_ready",
    `The database login of extension ${name} is not ready`,
  );
}

/** What split mode needs to resolve a login: its rows, the keyring, and where to report passwords. */
export interface SealedExtensionLogins {
  rows: ExtensionDbLoginReader;
  keyring: Keyring;
  /** Each unsealed password and URL, for log redaction (`KernelLogger.addSecrets`). */
  onSecrets?: (values: string[]) => void;
}

export function extensionDbIdentity(
  db: Pick<KernelConfig["db"], "url"> & Partial<Pick<KernelConfig["db"], "mode">>,
  sealed?: SealedExtensionLogins,
): ExtensionDbIdentity {
  const url = db.url;
  let endpoint: pg.Client;
  try {
    endpoint = new pg.Client({ connectionString: url });
  } catch {
    throw new Error("Invalid PostgreSQL connection URL for extensions");
  }
  if ((db.mode ?? "single") === "single") {
    const login = endpoint.user;
    if (!login) throw new Error("PostgreSQL connection needs a login");
    const connection = (): ExtensionDbConnection => ({ login, url, separate: false });
    return {
      mode: "single",
      login: () => ({ login, separate: false }),
      resolve: async () => connection(),
      candidates: async () => [connection()],
    };
  }
  if (!URL.canParse(url)) throw new Error("db.url must be a PostgreSQL URL in split mode");
  const database = databaseOf(url);
  const loginOf = (name: string) => {
    if (!EXTENSION_NAME_RE.test(name)) throw new Error(`Invalid extension name: ${name}`);
    return extensionLoginName(database, name);
  };
  const connection = (name: string, revision: number, password: string) => {
    const login = loginOf(name);
    const target = extensionConnectionUrl(url, login, password);
    sealed?.onSecrets?.([password, target]);
    return { login, url: target, separate: true, dedicated: true, revision } as const;
  };
  const passwords = async (name: string) => {
    loginOf(name);
    if (!sealed) {
      throw new Error("Split database mode resolves extension logins only inside the kernel");
    }
    const row = await sealed.rows(name);
    if (row?.state !== "ready") throw notReady(name);
    const unsealed = unsealExtensionDbPasswords(sealed.keyring, database, name, row);
    if (!unsealed.current) throw notReady(name);
    return unsealed as Required<Pick<ExtensionDbPasswords, "current">> & ExtensionDbPasswords;
  };
  return {
    mode: "split",
    login: (name) => ({ login: loginOf(name), separate: true }),
    async resolve(name) {
      const { current } = await passwords(name);
      return connection(name, current.revision, current.password);
    },
    async candidates(name) {
      const { current, pending } = await passwords(name);
      return [
        connection(name, current.revision, current.password),
        ...(pending ? [connection(name, pending.revision, pending.password)] : []),
      ];
    },
  };
}

/** The kernel's identity: rows read on the kernel pool (outside any caller transaction). */
@Injectable()
export class ConfiguredExtensionDbIdentity implements ExtensionDbIdentity {
  private readonly identity: ExtensionDbIdentity;

  constructor(
    @Inject(KernelConfigService) config: KernelConfigService,
    // biome-ignore lint/suspicious/noExplicitAny: the pool carries no schema types
    @Inject(KERNEL_POOL) pool: Kysely<any>,
    @Inject(KEYRING) keyring: Keyring,
    @Inject(KERNEL_LOGGER) log: { addSecrets(values: readonly unknown[]): void },
  ) {
    this.identity = extensionDbIdentity(config.get().db, {
      rows: extensionDbLoginReader(pool),
      keyring,
      onSecrets: (values) => log.addSecrets(values),
    });
  }

  get mode(): ExtensionDbIdentity["mode"] {
    return this.identity.mode;
  }

  login(name: string): { login: string; separate: boolean } {
    return this.identity.login(name);
  }

  resolve(name: string): Promise<ExtensionDbConnection> {
    return this.identity.resolve(name);
  }

  candidates(name: string): Promise<ExtensionDbConnection[]> {
    return this.identity.candidates(name);
  }
}

/** Bus topic of the hint a promotion publishes after commit (channel `cap:kernel:<topic>`). */
export const EXTENSION_DB_LOGIN_CHANGED_TOPIC = "extension-db-login-changed";

/** The hint's payload: the extension and the revision now current. Never a password. */
export interface ExtensionDbLoginChanged {
  name: string;
  revision: number;
}

/**
 * Publishes {@link EXTENSION_DB_LOGIN_CHANGED_TOPIC} after the promotion commits (`afterCommit`):
 * every replica rebuilds that extension's pools on the new password and drains the old ones. A
 * lost hint is covered by the `28P01` path.
 */
export function publishExtensionDbLoginChanged(
  bus: { publish(topic: string, payload: unknown): Promise<void> },
  change: ExtensionDbLoginChanged,
): Promise<void> {
  return bus.publish(EXTENSION_DB_LOGIN_CHANGED_TOPIC, {
    name: change.name,
    revision: change.revision,
  });
}

/** Parses a hint payload; anything else is ignored. */
export function parseExtensionDbLoginChanged(
  payload: unknown,
): ExtensionDbLoginChanged | undefined {
  const { name, revision } = (payload ?? {}) as Partial<ExtensionDbLoginChanged>;
  if (typeof name !== "string" || !EXTENSION_NAME_RE.test(name)) return undefined;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    return undefined;
  return { name, revision };
}

export function pluginSchemaName(name: string): string {
  return `plugin_${name.replaceAll("-", "_")}`;
}

const extensionLoginCheck = `
  select r.rolcanlogin and not (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolreplication or r.rolcreatedb)
    and not exists (select from pg_catalog.pg_auth_members where member = r.oid)
    and not coalesce((
      select pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE,CREATE')
      from pg_catalog.pg_namespace n where n.nspname = 'capybara'
    ), true)
    and not coalesce((
      select pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
      from pg_catalog.pg_namespace n where n.nspname = 'public'
    ), false) as isolated
  from pg_catalog.pg_roles r where r.rolname = $1
`;

export async function assertExtensionSession(
  client: pg.ClientBase,
  login: string,
  dedicatedSchema?: string,
): Promise<void> {
  const {
    rows: [actual],
  } = await client.query<{ login: string }>("select current_user as login");
  const {
    rows: [role],
  } = await client.query<{ isolated: boolean }>(extensionLoginCheck, [login]);
  if (actual?.login !== login || !role?.isolated) {
    throw new Error(
      "The extension database connection must authenticate as a restricted extension login with no access to capybara",
    );
  }
  if (dedicatedSchema !== undefined) {
    const {
      rows: [privileges],
    } = await client.query<{ can_create: boolean; foreign_owner: boolean }>(
      `select pg_catalog.has_database_privilege(current_database(), 'CREATE') as can_create,
        exists (
          select from pg_catalog.pg_shdepend d
          cross join lateral pg_catalog.pg_identify_object(d.classid, d.objid, d.objsubid) obj
          where d.dbid = (select oid from pg_catalog.pg_database where datname = current_database())
            and d.refclassid = 'pg_catalog.pg_authid'::regclass
            and d.refobjid = current_user::regrole and d.deptype = 'o'
            and coalesce(obj.schema, case when obj.type = 'schema' then obj.name end) <> $1
        ) as foreign_owner`,
      [dedicatedSchema],
    );
    if (!privileges || privileges.can_create || privileges.foreign_owner)
      throw new Error(
        `Extension login ${login} has database CREATE or owns objects outside its schema`,
      );
  }
}

/** A missing schema is normal before a plugin's first migration. */
export async function assertExtensionSchemaOwner(
  client: pg.ClientBase,
  schema: string,
  login: string,
  required = false,
): Promise<void> {
  const {
    rows: [namespace],
  } = await client.query<{ owner: string }>(
    `select pg_catalog.pg_get_userbyid(nspowner) as owner
     from pg_catalog.pg_namespace where nspname = $1`,
    [schema],
  );
  if (required && !namespace) {
    throw new Error(
      `Missing extension schema ${schema}. Run the one-shot extension database provisioner.`,
    );
  }
  if (namespace && namespace.owner !== login) {
    throw new Error(
      `Extension schema ${schema} is owned by ${namespace.owner}, expected ${login}. Run capybara migrate with the owner URL to transfer plugin schemas.`,
    );
  }
}

/**
 * One small, scope-aware pool per active extension instance. The host owns its lifetime and may
 * pass `credentials` so the pool moves to a rotated password (the hint and the `28P01` path).
 */
export function extensionDbPool(
  identity: ExtensionDbConnection,
  name: string,
  config: {
    connectTimeoutMs?: number | undefined;
    rls: KernelConfig["db"]["rls"];
    extensionPoolMax: number;
    maxLifetimeSeconds?: number | undefined;
    /** Holds the caller scope until a queued PostgreSQL checkout settles. */
    trackCheckout?: () => () => void;
    /** Each new connection's password (the isolated child: a gate token); `identity.url` has none. */
    password?: (() => Promise<string>) | undefined;
    acquired?: (seconds: number) => void;
  },
  onError: (error: Error) => void = (err) => console.error("[db] idle client error:", err),
  credentials?: ExtensionDbCredentials,
) {
  // Names come from validated manifests. Quote regardless so review and maintenance paths are safe too.
  const schema = pluginSchemaName(name);
  const searchPath = `"${schema.replaceAll('"', '""')}", public`;
  const pool = new RotatingExtensionPool(
    identity,
    config.extensionPoolMax,
    onError,
    {
      connectTimeoutMs: config.connectTimeoutMs,
      maxLifetimeSeconds: config.maxLifetimeSeconds,
      ...(config.password && { password: config.password }),
      onConnect: async (client) => {
        if (!identity.separate) return;
        await assertExtensionSession(
          client,
          identity.login,
          identity.dedicated ? schema : undefined,
        );
        await assertExtensionSchemaOwner(client, schema, identity.login, identity.dedicated);
        await client.query("select pg_catalog.set_config('search_path', $1, false)", [searchPath]);
      },
    },
    credentials,
    config.acquired,
    config.trackCheckout,
  );
  return createDbOnPool(pool, config.rls);
}
