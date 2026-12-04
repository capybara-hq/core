import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import {
  assertExtensionSession,
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
  pluginSchemaName,
} from "./extension-db.js";
import { provisionExtensionHandoff } from "./extension-handoff-schema.js";
import {
  createProvisionedExtensionSchema,
  provisionExtensionRole,
} from "./extension-role-provision.js";
import { assertSameMigrationDatabase, lockMigrationSchema } from "./migrator.js";
import { pgConnectOptions } from "./pool.js";

type ExtensionObject = {
  identity: string;
  kind: string | null;
  owner: string | null;
  attached_sequence: boolean;
  extension_member: boolean;
  handoff: boolean;
};

async function transferExtensionSchema(
  client: pg.ClientBase,
  schema: string,
  target: string,
  sources: ReadonlySet<string>,
  dedicated = false,
): Promise<void> {
  await lockMigrationSchema(client, schema, "transaction");
  const {
    rows: [namespace],
  } = await client.query<{ oid: number; owner: string }>(
    `select oid, pg_catalog.pg_get_userbyid(nspowner) as owner
       from pg_catalog.pg_namespace where nspname = $1`,
    [schema],
  );
  if (!namespace) {
    if (dedicated) await createProvisionedExtensionSchema(client, schema, target);
    return;
  }
  if (namespace.owner !== target && !sources.has(namespace.owner)) {
    throw new Error(`Unexpected owner ${namespace.owner} for extension schema ${schema}`);
  }

  const { rows: objects } = await client.query<ExtensionObject>(
    `
    with objects(classid, objid) as (
      select 'pg_class'::regclass::oid, oid from pg_class
        where relnamespace = $1::oid and relkind in ('r', 'p', 'v', 'm', 'S', 'f')
      union
      select 'pg_proc'::regclass::oid, oid from pg_proc where pronamespace = $1::oid
      union
      select d.classid, d.objid from pg_depend d
        where d.refclassid = 'pg_namespace'::regclass and d.refobjid = $1::oid
          and d.objsubid = 0 and d.deptype = 'n' and d.classid <> 'pg_extension'::regclass
    )
    select object.identity,
      case
        when c.relkind in ('r', 'p') then 'TABLE'
        when c.relkind = 'v' then 'VIEW'
        when c.relkind = 'm' then 'MATERIALIZED VIEW'
        when c.relkind = 'f' then 'FOREIGN TABLE'
        when c.relkind = 'S' then 'SEQUENCE'
        when p.oid is not null then 'ROUTINE'
        when t.typtype = 'd' then 'DOMAIN'
        when t.oid is not null then 'TYPE'
      end as kind,
      pg_get_userbyid(coalesce(c.relowner, p.proowner, t.typowner)) as owner,
      c.relkind = 'S' and exists (
        select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid
          and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      ) as attached_sequence,
      exists (
        select from pg_depend d where d.classid = o.classid and d.objid = o.objid
          and d.objsubid = 0 and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e'
      ) as extension_member,
      (c.relname = $2 or (t.typname = $2 and t.typrelid <> 0)) as handoff
    from objects o
    cross join lateral pg_identify_object(o.classid, o.objid, 0) object
    left join pg_class c on o.classid = 'pg_class'::regclass and c.oid = o.objid
    left join pg_proc p on o.classid = 'pg_proc'::regclass and p.oid = o.objid
    left join pg_type t on o.classid = 'pg_type'::regclass and t.oid = o.objid
    order by object.identity
  `,
    [namespace.oid, EXTENSION_EFFECT_HANDOFF],
  );
  const owned = objects.filter((object) => !object.handoff);
  const unexpected = owned.filter(
    (object) =>
      !object.kind ||
      object.extension_member ||
      (object.owner !== target && object.owner !== namespace.owner),
  );
  if (unexpected.length) {
    const names = unexpected.map(
      (object) => `${object.identity} (owner ${object.owner ?? "unknown"})`,
    );
    throw new Error(`Unexpected objects in extension schema ${schema}: ${names.join(", ")}`);
  }

  const quotedTarget = pg.escapeIdentifier(target);
  if (namespace.owner !== target) {
    await client.query(`alter schema ${pg.escapeIdentifier(schema)} owner to ${quotedTarget}`);
  }
  // PostgreSQL moves table-owned sequences, row types and indexes with their parent table.
  for (const object of owned) {
    if (object.kind && object.owner !== target && !object.attached_sequence) {
      // Kind is from the fixed catalog mapping. PostgreSQL returns the quoted object identity.
      await client.query(`alter ${object.kind} ${object.identity} owner to ${quotedTarget}`);
    }
  }
}

async function revokeForeignSchemaGrants(
  client: pg.ClientBase,
  schema: string,
  relayLogin: string,
): Promise<string[]> {
  const { rows } = await client.query<{ grantee: string | null; privilege: "USAGE" | "CREATE" }>(
    `select distinct case when acl.grantee = 0 then null else pg_get_userbyid(acl.grantee) end as grantee,
       acl.privilege_type as privilege
     from pg_namespace n cross join lateral aclexplode(n.nspacl) acl
     where n.nspname = $1 and acl.grantee <> n.nspowner
       and not (acl.grantee = to_regrole($2) and acl.privilege_type = 'USAGE')
     order by grantee, privilege`,
    [schema, relayLogin],
  );
  const revoked: string[] = [];
  for (const { grantee, privilege } of rows) {
    const recipient = grantee === null ? "PUBLIC" : pg.escapeIdentifier(grantee);
    await client.query(
      `revoke ${privilege} on schema ${pg.escapeIdentifier(schema)} from ${recipient} cascade`,
    );
    revoked.push(
      `Revoked foreign ${privilege} on schema ${pg.escapeIdentifier(schema)} from ${recipient}`,
    );
  }
  return revoked;
}

async function confirmTargetDatabase(
  owner: pg.ClientBase,
  target: ExtensionDbConnection,
  schema: string,
  connectTimeoutMs?: number,
) {
  const client = new pg.Client({
    connectionString: target.url,
    ...pgConnectOptions({ connectTimeoutMs }),
  });
  client.on("error", () => {});
  try {
    await client.connect();
    await assertExtensionSession(client, target.login, target.dedicated ? schema : undefined);
    await assertSameMigrationDatabase(owner, client);
  } catch (cause) {
    throw new Error(
      `Cannot verify extension database login ${target.login}. Check db.extensionsUrl and use the same database as db.url.`,
      { cause },
    );
  } finally {
    await client.end();
  }
}

/**
 * One-shot cutover. The URL authenticates the bootstrap/legacy login, which must be able
 * to transfer ownership. Run before starting replicas with the new extension identity.
 */
export async function transferKnownExtensionSchemas(
  bootstrapUrl: string,
  identity: ExtensionDbIdentity,
  declaredNames: Iterable<string>,
  connectTimeoutMs?: number,
  provisioning?: KernelConfig["db"],
): Promise<void> {
  const owner = new pg.Client({
    connectionString: bootstrapUrl,
    ...pgConnectOptions({ connectTimeoutMs }),
  });
  owner.on("error", () => {});
  try {
    await owner.connect();
    if (provisioning) {
      const {
        rows: [role],
      } = await owner.query<{ rolsuper: boolean }>(
        "select rolsuper from pg_catalog.pg_roles where rolname = current_user",
      );
      if (!role?.rolsuper)
        throw new Error("db.extensionProvisioningUrl must authenticate as a PostgreSQL superuser");
      await lockMigrationSchema(owner, "extension-provisioning", "session");
    }
    await owner.query("begin");
    try {
      await owner.query("set local search_path = pg_catalog");
      await owner.query("set local lock_timeout = '30s'");
      const {
        rows: [legacy],
      } = await owner.query<{ login: string; kernel_owner: string; single_login: string }>(`
        select current_user as login, pg_get_userbyid(nspowner) as kernel_owner,
          coalesce(nullif(current_setting('capybara.bootstrap_legacy_role', true), ''), 'capybara') as single_login
        from pg_catalog.pg_namespace where nspname = 'capybara'
      `);
      if (!legacy) throw new Error("Could not verify the schema transfer login");
      const { rows: registered } = await owner.query<{ name: string }>(
        `select name from capybara.extension_name_owners
         union select name from capybara.extension_installs`,
      );
      const names = new Set([
        ...declaredNames,
        ...registered.map((row) => row.name),
        ...(provisioning ? (identity.provisionedNames?.() ?? []) : []),
      ]);
      const resolved = [...names].sort().map((name) => {
        if (!EXTENSION_NAME_RE.test(name)) throw new Error(`Invalid extension name: ${name}`);
        return { name, schema: pluginSchemaName(name), target: identity.resolve(name) };
      });
      const legacySources = new Set([legacy.login, legacy.kernel_owner]);
      if (provisioning) legacySources.add(legacy.single_login);
      if (identity.sharedLogin !== undefined) legacySources.add(identity.sharedLogin);
      const sources = new Set([...legacySources, ...resolved.map(({ target }) => target.login)]);
      const targets = resolved.filter(({ target }) => target.separate);
      const unchanged = new Set<string>();
      const revoked: string[] = [];
      if (provisioning) {
        const { rows: owned } = await owner.query<{ schema: string; login: string }>(
          `select nspname as schema, pg_get_userbyid(nspowner) as login
           from pg_namespace where nspname = any($1::text[])`,
          [targets.map(({ schema }) => schema)],
        );
        const owners = new Map(owned.map(({ schema, login }) => [schema, login]));
        if (identity.sharedLogin && owned.some(({ login }) => login === identity.sharedLogin)) {
          const stale = await owner.query(
            `select 1 from pg_catalog.pg_stat_activity where usename = $1 and datname = current_database()`,
            [identity.sharedLogin],
          );
          if (stale.rows.length) {
            throw new Error(
              "Drain shared extension database sessions before transferring ownership",
            );
          }
        }
        const runtime = new pg.Client({ connectionString: provisioning.url });
        runtime.on("error", () => {});
        try {
          await runtime.connect();
          await assertSameMigrationDatabase(owner, runtime);
        } finally {
          await runtime.end();
        }
        const {
          rows: [database],
        } = await owner.query<{ name: string }>("select current_database() as name");
        if (!database) throw new Error("Could not verify the extension provisioning database");
        await owner.query(
          `revoke create, temporary on database ${pg.escapeIdentifier(database.name)} from public`,
        );
        for (const { name, schema, target } of targets) {
          const changed = await provisionExtensionRole(owner, name, target, provisioning);
          if (!changed && owners.get(schema) === target.login) unchanged.add(schema);
        }
        await owner.query("commit");
        await owner.query("begin");
        await owner.query("set local search_path = pg_catalog");
        await owner.query("set local lock_timeout = '30s'");
      }
      const validated = new Set<string>();
      for (const { target, schema } of targets) {
        if (unchanged.has(schema) || validated.has(target.url)) continue;
        await confirmTargetDatabase(owner, target, schema, connectTimeoutMs);
        validated.add(target.url);
      }
      for (const { schema, target } of targets) {
        await transferExtensionSchema(
          owner,
          schema,
          target.login,
          target.dedicated ? legacySources : sources,
          target.dedicated,
        );
        if (provisioning && target.dedicated) {
          const relayLogin = provisioning.extensionEffectRelayLogin ?? "capybara_runtime";
          await provisionExtensionHandoff(
            owner,
            schema,
            target.login,
            relayLogin,
            legacy.single_login,
          );
          revoked.push(...(await revokeForeignSchemaGrants(owner, schema, relayLogin)));
        }
        if (target.dedicated && identity.sharedLogin) {
          const namespace = pg.escapeIdentifier(schema);
          const old = pg.escapeIdentifier(identity.sharedLogin);
          const { rows } = await owner.query(
            "select 1 from pg_catalog.pg_roles where rolname = $1",
            [identity.sharedLogin],
          );
          if (rows.length) {
            await owner.query(`revoke all on schema ${namespace} from ${old}`);
            await owner.query(`revoke all on all tables in schema ${namespace} from ${old}`);
            await owner.query(`revoke all on all sequences in schema ${namespace} from ${old}`);
            await owner.query(`revoke all on all routines in schema ${namespace} from ${old}`);
          }
        }
      }
      if (provisioning && identity.sharedLogin) {
        const {
          rows: [old],
        } = await owner.query<{ db: string }>(
          `select current_database() as db from pg_catalog.pg_roles where rolname = $1`,
          [identity.sharedLogin],
        );
        if (old) {
          await owner.query(
            `revoke create on database ${pg.escapeIdentifier(old.db)} from ${pg.escapeIdentifier(identity.sharedLogin)}`,
          );
        }
      }
      if (provisioning) {
        // The one-shot transfer with the provisioning URL is the conversion to split roles, so it
        // persists the mode every process compares db.mode with.
        await owner.query(
          `insert into capybara.database_mode (singleton, mode) values (true, 'split')
           on conflict (singleton) do update set mode = excluded.mode, changed_at = pg_catalog.now()
           where capybara.database_mode.mode <> excluded.mode`,
        );
      }
      await owner.query("commit");
      for (const message of revoked) process.stderr.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      await owner.query("rollback").catch(() => {});
      throw error;
    }
  } finally {
    await owner.end();
  }
}
