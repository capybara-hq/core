import { Inject, Injectable } from "@nestjs/common";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { createDb } from "./pool.js";

export type ExtensionDbConnection = {
  login: string;
  url: string;
  separate: boolean;
};

/** Kernel-owned credentials, resolved from the canonical extension name. */
export interface ExtensionDbIdentity {
  resolve(name: string): ExtensionDbConnection;
}

@Injectable()
export class ConfiguredExtensionDbIdentity implements ExtensionDbIdentity {
  readonly resolve: ExtensionDbIdentity["resolve"];

  constructor(@Inject(KernelConfigService) config: KernelConfigService) {
    this.resolve = extensionDbIdentity(config.get().db).resolve;
  }
}

export function extensionDbIdentity(
  db: Pick<KernelConfig["db"], "url" | "extensionsUrl">,
): ExtensionDbIdentity {
  const url = db.extensionsUrl ?? db.url;
  const separate = db.extensionsUrl !== undefined;
  let login: string | undefined;
  try {
    login = new pg.Client({ connectionString: url }).user;
  } catch {
    throw new Error("Invalid PostgreSQL connection URL for extensions");
  }
  if (!login) throw new Error("PostgreSQL connection needs a login");
  return { resolve: () => ({ login, url, separate }) };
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

export async function assertExtensionSession(client: pg.ClientBase, login: string): Promise<void> {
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
}

/** One small, scope-aware pool per active extension instance. The host owns its lifetime. */
export function extensionDbPool(
  identity: ExtensionDbConnection,
  name: string,
  config: { connectTimeoutMs?: number | undefined; rls: KernelConfig["db"]["rls"] },
  onError?: (error: Error) => void,
  max = 2,
) {
  // Names come from validated manifests. Quote regardless so review and maintenance paths are safe too.
  const searchPath = `"${pluginSchemaName(name).replaceAll('"', '""')}", public`;
  return createDb(identity.url, max, onError, {
    connectTimeoutMs: config.connectTimeoutMs,
    rls: config.rls,
    closeActiveOnDestroy: true,
    onConnect: async (client) => {
      await assertExtensionSession(client, identity.login);
      await client.query("select pg_catalog.set_config('search_path', $1, false)", [searchPath]);
    },
  });
}
