import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { createDb } from "./pool.js";

export type ExtensionDbConnection = {
  login: string;
  url: string;
  separate: boolean;
  /** Only dedicated identities can be handed to an isolated extension. */
  dedicated?: true;
};

/** Kernel-owned credentials, resolved from the canonical extension name. */
export interface ExtensionDbIdentity {
  resolve(name: string): ExtensionDbConnection;
  readonly sharedLogin?: string | undefined;
  /** Used only by the one-shot operator to provision staged extensions. */
  provisionedNames?(): string[];
}

@Injectable()
export class ConfiguredExtensionDbIdentity implements ExtensionDbIdentity {
  private readonly identity: ExtensionDbIdentity;

  constructor(@Inject(KernelConfigService) config: KernelConfigService) {
    this.identity = extensionDbIdentity(config.get().db);
  }

  get sharedLogin(): string | undefined {
    return this.identity.sharedLogin;
  }

  resolve(name: string): ExtensionDbConnection {
    return this.identity.resolve(name);
  }
}

function readExtensionPassword(directory: string, name: string): string {
  if (!EXTENSION_NAME_RE.test(name)) throw new Error(`Invalid extension name: ${name}`);
  let fd: number;
  try {
    fd = openSync(
      join(directory, `${name}.password`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw new Error(
      `Cannot open database credential for extension ${name} in db.extensionCredentialsDir`,
    );
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600)
      throw new Error(
        `Database credential for extension ${name} must be a regular file with mode 0600`,
      );
    const password = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
    if (
      !password ||
      [...password].some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code > 126;
      })
    ) {
      throw new Error(
        `Database credential for extension ${name} must contain a printable ASCII password`,
      );
    }
    return password;
  } finally {
    closeSync(fd);
  }
}

function credentialNames(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((file) => file.endsWith(".password"))
      .map((file) => file.slice(0, -".password".length))
      .sort();
  } catch {
    throw new Error("Cannot read db.extensionCredentialsDir");
  }
}

export function validateExtensionCredentials(
  db: Pick<KernelConfig["db"], "extensionsUrl" | "extensionCredentialsDir">,
): void {
  if (db.extensionsUrl === undefined) return;
  const directory = db.extensionCredentialsDir;
  if (!directory) throw new Error("db.extensionsUrl requires db.extensionCredentialsDir");
  const seen = new Map<string, string>();
  for (const name of credentialNames(directory)) {
    const fingerprint = createHash("sha256")
      .update(readExtensionPassword(directory, name))
      .digest("hex");
    const other = seen.get(fingerprint);
    if (other)
      throw new Error(
        `Database credentials for extensions ${other} and ${name} must use distinct passwords`,
      );
    seen.set(fingerprint, name);
  }
}

export function extensionDbIdentity(
  db: Pick<KernelConfig["db"], "url" | "extensionsUrl" | "extensionCredentialsDir">,
): ExtensionDbIdentity {
  const url = db.extensionsUrl ?? db.url;
  const separate = db.extensionsUrl !== undefined;
  let endpoint: pg.Client;
  try {
    endpoint = new pg.Client({ connectionString: url });
  } catch {
    throw new Error("Invalid PostgreSQL connection URL for extensions");
  }
  const { user: login, database } = endpoint;
  if (!login) throw new Error("PostgreSQL connection needs a login");
  const directory = db.extensionCredentialsDir;
  if (!separate) return { resolve: () => ({ login, url, separate: false }) };
  if (!directory) throw new Error("db.extensionsUrl requires db.extensionCredentialsDir");
  if (!database) throw new Error("Dedicated extension connections need a PostgreSQL database");
  if (!URL.canParse(url)) throw new Error("db.extensionsUrl must be a PostgreSQL URL");
  return {
    sharedLogin: login,
    provisionedNames: () => credentialNames(directory),
    resolve(name) {
      const password = readExtensionPassword(directory, name);
      const hash = createHash("sha256").update(database).update("\0").update(name).digest("hex");
      const username = `cap_ext_${hash.slice(0, 40)}`;
      const target = new URL(url);
      target.searchParams.delete("user");
      target.searchParams.delete("password");
      target.username = username;
      target.password = encodeURIComponent(password);
      return { login: username, url: target.toString(), separate: true, dedicated: true };
    },
  };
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
      "db.extensionsUrl must authenticate as a restricted extension login with no access to capybara",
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

/** One small, scope-aware pool per active extension instance. The host owns its lifetime. */
export function extensionDbPool(
  identity: ExtensionDbConnection,
  name: string,
  config: {
    connectTimeoutMs?: number | undefined;
    rls: KernelConfig["db"]["rls"];
    extensionPoolMax: number;
  },
  onError?: (error: Error) => void,
) {
  // Names come from validated manifests. Quote regardless so review and maintenance paths are safe too.
  const schema = pluginSchemaName(name);
  const searchPath = `"${schema.replaceAll('"', '""')}", public`;
  return createDb(identity.url, config.extensionPoolMax, onError, {
    connectTimeoutMs: config.connectTimeoutMs,
    rls: config.rls,
    closeActiveOnDestroy: true,
    onConnect: async (client) => {
      if (!identity.separate) return;
      await assertExtensionSession(client, identity.login, identity.dedicated ? schema : undefined);
      await assertExtensionSchemaOwner(client, schema, identity.login, identity.dedicated);
      await client.query("select pg_catalog.set_config('search_path', $1, false)", [searchPath]);
    },
  });
}
