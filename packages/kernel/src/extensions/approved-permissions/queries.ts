import {
  CLIENT_KEY,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  deviceServiceId,
  RAW_EGRESS_PERMISSION_KEY,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import { type Expression, type ExpressionBuilder, type SqlBool, sql } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { enabledExtensionsQuery } from "../enabled.js";
import { blockingKeys, permissionKeysOf } from "../permission-diff.js";
import type { PermissionSet } from "../permission-set.js";
import {
  deployedGrant,
  freshReplica,
  type GrantsDb,
  grantReachesOrg,
  grants,
  liveGrant,
  servesKey,
} from "./predicates.js";

/**
 * Plugins whose deployed revision's grant serves `hook` in `permissions.hooks` (key
 * `permissions.hooks:<hook>`), whatever any org enabled. Sorted by name.
 */
export async function deployedPluginsDeclaringHook(
  db: KernelSchemaDb,
  hook: string,
): Promise<string[]> {
  const rows = await grants(db)
    .select("g.plugin")
    .distinct()
    .where(servesKey(`permissions.hooks:${hook}`))
    .where(deployedGrant)
    .orderBy("g.plugin")
    .execute();
  return rows.map((r) => r.plugin);
}

/**
 * Whether `plugin`'s deployed revision's grant serves `hook` in `permissions.hooks` (key
 * `permissions.hooks:<hook>`), whatever any org enabled.
 */
export async function deployedPluginDeclaresHook(
  db: KernelSchemaDb,
  plugin: string,
  hook: string,
): Promise<boolean> {
  const declared = await grants(db)
    .select("g.plugin")
    .where("g.plugin", "=", plugin)
    .where(servesKey(`permissions.hooks:${hook}`))
    .where(deployedGrant)
    .limit(1)
    .executeTakeFirst();
  return declared !== undefined;
}

/**
 * Plugins whose deployed revision's grant serves `hook` in `permissions.hooks` (an enabled
 * install's exact revision, or the revision a live replica serves), as {@link
 * deployedPluginsDeclaringHook}. With `orgId`, only plugins the organization enabled (org config
 * rows and required bootstrap plugins). A grant of another revision of the plugin counts for
 * nothing: a key the deployed revision's grant lost is not served on account of an older one. A
 * disabled install is no longer known, even while a replica has yet to unload it.
 */
export async function knownPluginsApprovedForHook(
  db: KernelSchemaDb,
  hook: string,
  orgId?: string,
): Promise<Set<string>> {
  let q = grants(db)
    .select("g.plugin")
    .where(servesKey(`permissions.hooks:${hook}`))
    .where(deployedGrant)
    // a plugin the deployment still runs: an enabled install (a disabled one stops at once, before
    // its replicas unload it), or a config-declared plugin some live replica has not unloaded
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("extension_installs as i")
            .select(sql`1`.as("one"))
            .whereRef("i.name", "=", "g.plugin")
            .where("i.desired_state", "=", "enabled"),
        ),
        eb.exists(
          eb
            .selectFrom("extension_replica_status as rc")
            .select(sql`1`.as("one"))
            .whereRef("rc.plugin", "=", "g.plugin")
            .where("rc.source", "=", "config")
            .where("rc.state", "<>", "unloaded")
            .where((r) => freshReplica(r, "rc")),
        ),
      ]),
    );
  if (orgId !== undefined) {
    q = q.where("g.plugin", "in", enabledExtensionsQuery(db, orgId));
  }
  return new Set((await q.execute()).map((r) => r.plugin));
}

/**
 * The device service ids (`<extension>.<name>`, `deviceServiceId`) the deployed revisions' grants
 * serve in `permissions.deviceAccess.services` (keys `permissions.deviceaccess:<name>`), whatever
 * any org enabled. Sorted; a pair that is not a valid service id is left out. A host service (also
 * listed in `permissions.deviceAccess.hostServices`, key `permissions.deviceaccess.host:<name>`) is
 * not counted: it runs on the person's machine outside any instance, no instance restores it, and
 * the conversation-deleted notice is never sent to it.
 */
export async function queryDeclaredDeviceServices(db: KernelSchemaDb): Promise<string[]> {
  const rows = await grants(db)
    .select(["g.plugin", "g.keys", "g.disabled_keys", "g.retired_keys"])
    .where(sql<boolean>`exists (
      select 1 from jsonb_array_elements_text(g.keys) as k(key)
      where k.key like ${`${DEVICE_ACCESS_KEY_PREFIX}%`}
    )`)
    .where(deployedGrant)
    .execute();
  const ids = new Set<string>();
  for (const r of rows) {
    const withdrawn = new Set([...(r.disabled_keys ?? []), ...(r.retired_keys ?? [])]);
    const serving = (r.keys as string[]).filter((key) => !withdrawn.has(key));
    const host = new Set(
      serving
        .filter((key) => key.startsWith(DEVICE_HOST_KEY_PREFIX))
        .map((key) => key.slice(DEVICE_HOST_KEY_PREFIX.length)),
    );
    for (const key of serving) {
      if (!key.startsWith(DEVICE_ACCESS_KEY_PREFIX)) continue;
      const name = key.slice(DEVICE_ACCESS_KEY_PREFIX.length);
      if (host.has(name)) continue;
      try {
        ids.add(deviceServiceId(r.plugin, name));
      } catch {
        // an id the provider would refuse is never running
      }
    }
  }
  return [...ids].sort();
}

/**
 * Whether the live grant of exactly the revision admitted for one invocation reviewed `required`
 * (every key of it that needs approval), read in one statement under the caller's org scope. An
 * install's revision is its enabled package `installedSha` (`null`: no install, never admitted); a
 * config-declared extension's is `revision` (its version and sha512). A key revoked from a live
 * grant does not refuse the invocation here: the instance's permission lease refuses that key's
 * calls within the revocation bound, and the rest keep serving (a partially revoked grant). With
 * `orgId`, the org must be live and have the plugin enabled. False when nothing is admitted.
 */
export async function admittedApprovalCovers(
  db: KernelSchemaDb,
  admission: {
    personalStorage?: { treeDigest: string; generation: number } | undefined;
    /** Startup pins the exact grant across reads without exposing its contents. */
    sameGrant?: ((identity: string) => boolean) | undefined;
    plugin: string;
    installedSha: string | null | undefined;
    /** A config-declared extension's revision (no install package). */
    revision?: { version: string; sha512: string } | undefined;
    orgId: string | undefined;
  },
  required: PermissionSet,
): Promise<boolean> {
  const { plugin, installedSha, revision, orgId } = admission;
  if (installedSha === null || (installedSha === undefined && revision === undefined)) return false;
  const keys = blockingKeys(permissionKeysOf(required));
  // Every key at once (`?&`, true for none): one SQL shape for any number of keys, so the
  // kernel pool can reuse its plan instead of planning this read on every cold admission (#2308).
  let query = grants(db)
    .select("g.plugin")
    .where("g.plugin", "=", plugin)
    .where(liveGrant)
    .where(sql<boolean>`g.keys ?& ${keys}::text[]`);
  const storage = admission.personalStorage;
  if (storage) {
    if (!installedSha || orgId !== undefined) return false;
    query = query
      .where("g.personal_storage", "=", storage.treeDigest)
      .where("g.generation", "=", storage.generation)
      .where("g.approval_scope", "=", "all")
      .where("g.state", "=", "approved")
      .where(sql<boolean>`g.realms='{}'::jsonb`);
  }
  if (installedSha === undefined && revision !== undefined) {
    query = query.where("g.version", "=", revision.version).where("g.sha512", "=", revision.sha512);
  }
  if (installedSha !== undefined) {
    query = query.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("extension_installs as i")
          .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
          .select("i.name")
          .where("i.name", "=", plugin)
          .where("i.sha256", "=", installedSha)
          .$if(!!storage, (q) =>
            q
              .where("i.required", "=", true)
              .where("i.source", "=", "bootstrap")
              .where("p.blob_store", "=", "pg"),
          )
          .where("i.desired_state", "=", "enabled")
          .whereRef("p.version", "=", "g.version")
          .whereRef("p.sha512", "=", "g.sha512"),
      ),
    );
  }
  if (orgId !== undefined) {
    const enabled = enabledExtensionsQuery(db, orgId, plugin).as("enabled");
    query = query.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("orgs")
          .innerJoin(enabled, (join) => join.on("enabled.plugin", "=", plugin))
          .select("orgs.id")
          .where("orgs.id", "=", orgId)
          .where("orgs.deleted_at", "is", null),
      ),
    );
  }
  if (admission.sameGrant) {
    const row = await query
      .select(
        // Ignore the same audit fields as the grant epoch trigger (0235).
        sql<string>`encode(sha256(convert_to((to_jsonb(g) - array[
          'approved_by', 'approved_at', 'state_changed_by', 'state_changed_at'
        ])::text, 'UTF8')), 'hex')`.as("identity"),
      )
      .limit(1)
      .executeTakeFirst();
    return row !== undefined && admission.sameGrant(row.identity);
  }
  return (await query.limit(1).executeTakeFirst()) !== undefined;
}

/**
 * Whether the exact enabled install has a live grant and serves the requested key, if specified. The install must still
 * point at the package this replica tried to load. With an org, require its current intent and
 * membership of the grant generation as well.
 */
export async function approvedInstallForDiagnostic(
  db: KernelSchemaDb,
  target: { plugin: string; sha256: string; version: string; orgId?: string },
  key?: string,
): Promise<boolean> {
  const { plugin, sha256, version, orgId } = target;
  let query = grants(db)
    .innerJoin("extension_packages as p", (join) =>
      join
        .onRef("p.name", "=", "g.plugin")
        .onRef("p.version", "=", "g.version")
        .onRef("p.sha512", "=", "g.sha512"),
    )
    .innerJoin("extension_installs as i", (join) =>
      join.onRef("i.sha256", "=", "p.sha256").onRef("i.name", "=", "g.plugin"),
    )
    .select("g.plugin")
    .where("g.plugin", "=", plugin)
    .where("g.version", "=", version)
    .where("p.sha256", "=", sha256)
    .where("i.desired_state", "=", "enabled")
    .where((eb) => liveGrant(eb as unknown as ExpressionBuilder<GrantsDb, "g">));
  if (key !== undefined) query = query.where(servesKey(key));
  if (orgId !== undefined) {
    query = query
      .where((eb) => grantReachesOrg(eb as unknown as ExpressionBuilder<GrantsDb, "g">, orgId))
      .where(({ exists }) => exists(enabledExtensionsQuery(db, orgId, plugin)));
  }
  return (await query.limit(1).executeTakeFirst()) !== undefined;
}

/**
 * History, not current approval: the names of plugins any revision of which was ever granted, in
 * any grant state (revoked, retired, an automatic grant production refuses). Their data may still
 * be stored, so a deletion that clears what extensions stored covers them all.
 */
export async function everGrantedPluginNames(
  db: Pick<KernelSchemaDb, "selectFrom">,
): Promise<string[]> {
  const rows = await grants(db).select("g.plugin").distinct().execute();
  return rows.map((r) => r.plugin);
}

/** The key of an exact revision in {@link servingKeysOf}'s result. */
export const revisionKey = (r: { plugin: string; version: string; sha512: string }): string =>
  `${r.plugin}@${r.version}#${r.sha512}`;

/**
 * The response mode (`unary`, `stream`, `websocket`) of each route the approved revision of an
 * install declares, by its permission key: what a review of another revision compares against to
 * highlight a changed mode (plan task 3.2c, #1856 L3). Read from the approved revision's reviewed
 * static manifest (its package row); empty when nothing is approved yet.
 */
export async function approvedRouteResponses(
  db: KernelSchemaDb,
  plugin: string,
): Promise<Map<string, string>> {
  const install = await db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512"])
    .where("name", "=", plugin)
    .executeTakeFirst();
  if (!install?.approved_version || !install.approved_sha512) return new Map();
  const row = await db
    .selectFrom("extension_packages")
    .select("section")
    .where("name", "=", plugin)
    .where("version", "=", install.approved_version)
    .where("sha512", "=", install.approved_sha512)
    .executeTakeFirst();
  const manifest = (row?.section as { manifest?: { permissions?: { http?: unknown } } } | undefined)
    ?.manifest;
  const routes = Array.isArray(manifest?.permissions?.http) ? manifest.permissions.http : [];
  const out = new Map<string, string>();
  for (const r of routes as {
    method?: unknown;
    path?: unknown;
    access?: unknown;
    response?: unknown;
  }[]) {
    if (typeof r.method !== "string" || typeof r.path !== "string" || typeof r.access !== "string")
      continue;
    out.set(
      `permissions.http.${r.access}:${r.method} ${r.path}`,
      typeof r.response === "string" ? r.response : "unary",
    );
  }
  return out;
}

/** Serving keys for an upgrade diff. A bootstrap grant can cover the install before promotion. */
export async function approvedInstallKeys(db: KernelSchemaDb, plugin: string): Promise<string[]> {
  const row = await db
    .selectFrom("extension_installs")
    .innerJoin("extension_packages as p", "p.sha256", "extension_installs.sha256")
    .select(["approved_version", "approved_sha512", "p.version", "p.sha512"])
    .where("extension_installs.name", "=", plugin)
    .executeTakeFirst();
  if (!row) return [];
  const revisions = [
    ...(row.approved_version && row.approved_sha512
      ? [{ plugin, version: row.approved_version, sha512: row.approved_sha512 }]
      : []),
    ...(row.sha512 ? [{ plugin, version: row.version, sha512: row.sha512 }] : []),
  ];
  const keys = await servingKeysOf(db, revisions);
  for (const revision of revisions) {
    const granted = keys.get(revisionKey(revision));
    if (granted !== undefined) return granted;
  }
  return [];
}

/**
 * The serving keys of the live grant of each given exact revision (plugin, version, sha512), by
 * {@link revisionKey}; a revision without one is absent. Two revisions of one plugin (a config
 * declaration and an install, or an upgrade beside the revision still served) never overwrite
 * each other.
 */
export async function servingKeysOf(
  db: Pick<KernelSchemaDb, "selectFrom">,
  revisions: readonly { plugin: string; version: string; sha512: string }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (revisions.length === 0) return out;
  const rows = await grants(db)
    .select(["g.plugin", "g.version", "g.sha512", "g.keys", "g.disabled_keys", "g.retired_keys"])
    .where(liveGrant)
    .where((eb) =>
      eb.or(
        revisions.map((r) =>
          eb.and([
            eb("g.plugin", "=", r.plugin),
            eb("g.version", "=", r.version),
            eb("g.sha512", "=", r.sha512),
          ]),
        ),
      ),
    )
    .execute();
  for (const r of rows) {
    const withdrawn = new Set([...(r.disabled_keys ?? []), ...(r.retired_keys ?? [])]);
    out.set(
      revisionKey(r),
      (r.keys as string[]).filter((key) => !withdrawn.has(key)),
    );
  }
  return out;
}

/**
 * Whether the deployment approved serving the client build of package `packageShaRef` for plugin
 * `pluginRef` (column references of the caller's query): the live grant of that exact package's
 * revision serves client code (`permissions.client`, key `permissions.client`) and every UI
 * component the package declares (`ui.components`, inline `value` / `covers` forms included; key
 * `ui.component:<id>`). A malformed component declaration is never covered. A predicate for the
 * caller's `where`.
 */
export function approvedClientBuild<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  pluginRef: string,
  packageShaRef: string,
): Expression<SqlBool> {
  const declared = sql`cp.section -> 'manifest' -> 'permissions' -> 'ui' -> 'components'`;
  // The package retains authored declarations; the grant names the component ids.
  const componentsCovered = sql<boolean>`
      not exists (
        select 1 from jsonb_array_elements(
          case
            when ${declared} is null then '[]'::jsonb
            when jsonb_typeof(${declared}) = 'array' then ${declared}
            else '[null]'::jsonb
          end
        ) as declared(entry)
        where not coalesce(
          (
            select bool_and(${servesKey(sql`${UI_COMPONENT_KEY_PREFIX} || ids.id`)})
            from jsonb_array_elements_text(
              case
                when jsonb_typeof(declared.entry) = 'string'
                  then jsonb_build_array(declared.entry)
                when jsonb_typeof(declared.entry -> 'value') = 'string'
                  and not (declared.entry ? 'covers')
                  then jsonb_build_array(declared.entry -> 'value')
                when jsonb_typeof(declared.entry -> 'covers') = 'array'
                  and not (declared.entry ? 'value')
                  and declared.entry -> 'covers' <> '[]'::jsonb
                  then declared.entry -> 'covers'
                else '[]'::jsonb
              end
            ) as ids(id)
            having count(*) > 0
          ),
          false
        )
      )
    `;
  const k = eb as unknown as ExpressionBuilder<KernelDatabase, never>;
  return k.exists(
    k
      .selectFrom("extension_revision_grants as g")
      .innerJoin("extension_packages as cp", (join) =>
        join.on(sql<boolean>`cp.sha256 = ${sql.ref(packageShaRef)}`),
      )
      .select(sql`1`.as("one"))
      .where(sql<boolean>`g.plugin = ${sql.ref(pluginRef)}`)
      .whereRef("g.version", "=", "cp.version")
      .whereRef("g.sha512", "=", "cp.sha512")
      .where((g) => liveGrant(g as unknown as ExpressionBuilder<GrantsDb, "g">))
      .where(servesKey(CLIENT_KEY))
      .where(componentsCovered),
  ) as unknown as Expression<SqlBool>;
}

/** The data capability keys erasure's opaque history check looks for (and the `table:` prefix). */
const DATA_CAPABILITY_KEYS = [
  RAW_EGRESS_PERMISSION_KEY,
  "permissions.kv",
  "permissions.queue",
  "permissions.secrets",
  "permissions.storage",
] as const;

/**
 * History, not current approval: whether any revision was ever granted a data capability (its own
 * tables, `kv`, `queue`, `secrets`, `storage`, network egress, a private endpoint or raw egress), in
 * any grant state, installed or
 * not. Grants outlive revocation and uninstall, so a live install list cannot rule out data an
 * earlier extension left behind. Count the whole net namespace, including withdrawn families.
 */
export async function everApprovedDataCapability(db: KernelSchemaDb): Promise<boolean> {
  const historical = await grants(db)
    .select("g.plugin")
    .where(
      sql<boolean>`(g.keys ?| ${sql.val([...DATA_CAPABILITY_KEYS])}::text[] or exists (
        select 1 from jsonb_array_elements_text(g.keys) as k(key)
        where k.key like 'table:%' or k.key like 'permissions.network:%'
          or k.key like 'permissions.net.%'
          or k.key like ${`${SECRET_RAW_READ_KEY_PREFIX}%`}
          or k.key like ${`${SECRET_REFERENCE_KEY_PREFIX}%`}
      ))`,
    )
    .limit(1)
    .executeTakeFirst();
  return historical !== undefined;
}
