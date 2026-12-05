import { deviceServiceId } from "@capybara-hq/plugin-sdk";
import { type Expression, type ExpressionBuilder, type SqlBool, sql } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { enabledExtensionsQuery } from "./enabled.js";
import { snapshotCovers } from "./permission-diff.js";
import type { PermissionSet } from "./permission-set.js";

/**
 * The single read seam for "what did the deployment approve for this plugin": every kernel
 * consumer outside the approval path itself (approvals, import, upgrade, bootstrap, admin views)
 * asks these questions here instead of reading the approval relation directly. Today the answers
 * come from the legacy approval relation `extension_permission_snapshots` (one approved permission
 * set per plugin, for one version); the enforcing cutover (permission model plan, task 1.5a)
 * re-implements this module on revision grants (`extension_revision_grants`, the install's
 * approved revision) without changing its callers. Functions answer semantic questions and never
 * hand approval rows to callers; single declarations are tested by predicates a canonical
 * permission key (`permissionKeys`) can answer later. The module stays free of runtime imports
 * of the approval path (`approvals.ts`, `permission-set.ts`): `StorageService` imports it, and
 * those modules reach storage through `ctx`, which would close an import cycle; the pure
 * comparisons it needs live in `permission-diff.ts`.
 */

/**
 * Whether the approved permission record `s` is of the version the deployment runs: an enabled
 * install of that version, or a replica status row (not `unloaded`) that loaded or still serves it
 * (an upgrade pending approval keeps serving the approved version; a config-declared plugin has
 * only replica rows). A record approved for another version does not count.
 */
function deployedApproval(
  eb: ExpressionBuilder<
    KernelDatabase & { s: KernelDatabase["extension_permission_snapshots"] },
    "s"
  >,
) {
  return eb.or([
    eb.exists(
      eb
        .selectFrom("extension_installs as i")
        .select(sql`1`.as("one"))
        .whereRef("i.name", "=", "s.plugin")
        .whereRef("i.version", "=", "s.version")
        .where("i.desired_state", "=", "enabled"),
    ),
    eb.exists(
      eb
        .selectFrom("extension_replica_status as r")
        .select(sql`1`.as("one"))
        .whereRef("r.plugin", "=", "s.plugin")
        .where("r.state", "<>", "unloaded")
        .where((r) =>
          r.or([
            r("r.version", "=", r.ref("s.version")),
            r("r.serving_version", "=", r.ref("s.version")),
          ]),
        ),
    ),
  ]);
}

/**
 * Plugins whose approved, deployed revision (see {@link deployedApproval}) declares `hook` in
 * `permissions.hooks` (key `permissions.hooks:<hook>`), whatever any org enabled. Sorted by name.
 */
export async function deployedPluginsDeclaringHook(
  db: KernelSchemaDb,
  hook: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom("extension_permission_snapshots as s")
    .select("s.plugin")
    .distinct()
    .where(sql<boolean>`s.permissions -> 'permissions' -> 'hooks' ? ${hook}`)
    .where(deployedApproval)
    .orderBy("s.plugin")
    .execute();
  return rows.map((r) => r.plugin);
}

/**
 * Whether `plugin`'s approved, deployed revision (see {@link deployedApproval}) declares `hook` in
 * `permissions.hooks` (key `permissions.hooks:<hook>`), whatever any org enabled.
 */
export async function deployedPluginDeclaresHook(
  db: KernelSchemaDb,
  plugin: string,
  hook: string,
): Promise<boolean> {
  const declared = await db
    .selectFrom("extension_permission_snapshots as s")
    .select("s.plugin")
    .where("s.plugin", "=", plugin)
    .where(sql<boolean>`s.permissions -> 'permissions' -> 'hooks' ? ${hook}`)
    .where(deployedApproval)
    .limit(1)
    .executeTakeFirst();
  return declared !== undefined;
}

/**
 * Plugins with an approved permission record that declares `hook` in `permissions.hooks`, for a
 * plugin the deployment still knows (whatever version was approved): an enabled install, or a
 * config-declared plugin with a replica status row that is not `unloaded`. With `orgId`, only
 * plugins the organization enabled (org config rows and required bootstrap plugins).
 */
export async function knownPluginsApprovedForHook(
  db: KernelSchemaDb,
  hook: string,
  orgId?: string,
): Promise<Set<string>> {
  let q = db
    .selectFrom("extension_permission_snapshots as s")
    .select("s.plugin")
    .where(sql<boolean>`s.permissions -> 'permissions' -> 'hooks' ? ${hook}`)
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("extension_installs as i")
            .select(sql`1`.as("one"))
            .whereRef("i.name", "=", "s.plugin")
            .where("i.desired_state", "=", "enabled"),
        ),
        // config-declared plugins still declared (and not unloaded) on some replica; installs are
        // covered by desired_state above (their replica rows linger as `unloaded` when disabled)
        eb.exists(
          eb
            .selectFrom("extension_replica_status as r")
            .select(sql`1`.as("one"))
            .whereRef("r.plugin", "=", "s.plugin")
            .where("r.source", "=", "config")
            .where("r.state", "<>", "unloaded"),
        ),
      ]),
    );
  if (orgId !== undefined) {
    q = q.where("s.plugin", "in", enabledExtensionsQuery(db, orgId));
  }
  return new Set((await q.execute()).map((r) => r.plugin));
}

/**
 * The device service ids (`<extension>.<name>`, `deviceServiceId`) the deployment's approved,
 * deployed revisions (see {@link deployedApproval}) declare in `permissions.deviceAccess.services`,
 * whatever any org enabled. Sorted; a pair that is not a valid service id is left out. A host
 * service (also listed in `permissions.deviceAccess.hostServices`) is not counted: it runs on the
 * person's machine outside any instance, no instance restores it, and the conversation-deleted
 * notice is never sent to it.
 */
export async function queryDeclaredDeviceServices(db: KernelSchemaDb): Promise<string[]> {
  const rows = await db
    .selectFrom("extension_permission_snapshots as s")
    .select([
      "s.plugin",
      sql<unknown>`s.permissions -> 'permissions' -> 'deviceAccess' -> 'services'`.as("services"),
      sql<unknown>`s.permissions -> 'permissions' -> 'deviceAccess' -> 'hostServices'`.as(
        "hostServices",
      ),
    ])
    .where(
      sql<boolean>`jsonb_typeof(s.permissions -> 'permissions' -> 'deviceAccess' -> 'services') = 'array'`,
    )
    .where(deployedApproval)
    .execute();
  const ids = new Set<string>();
  for (const r of rows) {
    if (!Array.isArray(r.services)) continue;
    const host = new Set(Array.isArray(r.hostServices) ? r.hostServices : []);
    for (const name of r.services) {
      if (typeof name !== "string" || host.has(name)) continue;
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
 * Whether the deployment's approval of `plugin`, as admitted for one invocation, covers `required`
 * (it adds nothing that needs approval), read in one statement under the caller's org scope. With
 * `installedSha`, the plugin's enabled install must be of that package (`null`: no install, never
 * admitted); with `orgId`, the org must be live and have the plugin enabled. False when nothing is
 * admitted.
 */
export async function admittedApprovalCovers(
  db: KernelSchemaDb,
  admission: {
    plugin: string;
    installedSha: string | null | undefined;
    orgId: string | undefined;
  },
  required: PermissionSet,
): Promise<boolean> {
  const { plugin, installedSha, orgId } = admission;
  if (installedSha === null) return false;
  let query = db
    .selectFrom("extension_permission_snapshots")
    .select("permissions")
    .where("plugin", "=", plugin);
  if (installedSha !== undefined) {
    query = query.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("extension_installs")
          .select("name")
          .where("name", "=", plugin)
          .where("sha256", "=", installedSha)
          .where("desired_state", "=", "enabled"),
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
  const approved = await query.executeTakeFirst();
  return snapshotCovers(approved as { permissions: PermissionSet } | undefined, required);
}

/**
 * The names of plugins with an approved permission record, whatever version or install state, as a
 * subquery (column `plugin`) to narrow other queries with (`where(col, "in", …)`).
 */
export function approvedPluginsQuery(db: Pick<KernelSchemaDb, "selectFrom">) {
  return db.selectFrom("extension_permission_snapshots").select("plugin");
}

/** The names of plugins with an approved permission record ({@link approvedPluginsQuery}). */
export async function approvedPluginNames(
  db: Pick<KernelSchemaDb, "selectFrom">,
): Promise<string[]> {
  const rows = await approvedPluginsQuery(db).execute();
  return rows.map((r) => r.plugin);
}

/**
 * Whether the deployment approved serving the client build of package `packageShaRef` for plugin
 * `pluginRef` (column references of the caller's query): the approval grants client code
 * (`permissions.client`, key `permissions.client`) and every UI component the package declares
 * (`ui.components`, inline `value` / `covers` forms included; key `ui.component:<id>`). A
 * malformed component declaration is never covered. A predicate for the caller's `where`.
 */
export function approvedClientBuild<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  pluginRef: string,
  packageShaRef: string,
): Expression<SqlBool> {
  const declared = sql`cp.section -> 'manifest' -> 'permissions' -> 'ui' -> 'components'`;
  const approved = sql`coalesce(s.permissions -> 'permissions' -> 'ui' -> 'components', '[]'::jsonb)`;
  // The package retains authored declarations. The approval names the component IDs.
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
          ${approved} @> case
            when jsonb_typeof(declared.entry) = 'string'
              then jsonb_build_array(declared.entry)
            when jsonb_typeof(declared.entry -> 'value') = 'string'
              and not (declared.entry ? 'covers')
              then jsonb_build_array(declared.entry -> 'value')
            when jsonb_typeof(declared.entry -> 'covers') = 'array'
              and not (declared.entry ? 'value')
              and declared.entry -> 'covers' <> '[]'::jsonb
              then declared.entry -> 'covers'
          end,
          false
        )
      )
    `;
  const k = eb as unknown as ExpressionBuilder<KernelDatabase, never>;
  return k.exists(
    k
      .selectFrom("extension_permission_snapshots as s")
      .innerJoin("extension_packages as cp", (join) =>
        join.on(sql<boolean>`cp.sha256 = ${sql.ref(packageShaRef)}`),
      )
      .select(sql`1`.as("one"))
      .where(sql<boolean>`s.plugin = ${sql.ref(pluginRef)}`)
      .where(sql<boolean>`s.permissions -> 'permissions' -> 'client' = 'true'::jsonb`)
      .where(componentsCovered),
  ) as unknown as Expression<SqlBool>;
}

/**
 * History, not current approval: whether any plugin was ever approved for a data capability
 * (`db`, `kv`, `queue`, `secrets`, `net`, `storage`), installed or not. Approval records outlive
 * uninstall, so a live install list cannot rule out data an earlier extension left behind.
 */
export async function everApprovedDataCapability(db: KernelSchemaDb): Promise<boolean> {
  const historical = await db
    .selectFrom("extension_permission_snapshots")
    .select("plugin")
    .where(
      sql<boolean>`permissions -> 'permissions' ?| ARRAY['db','kv','queue','secrets','net','storage']`,
    )
    .limit(1)
    .executeTakeFirst();
  return historical !== undefined;
}
