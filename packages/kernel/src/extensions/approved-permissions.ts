import {
  CLIENT_KEY,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  deviceServiceId,
  UI_COMPONENT_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import {
  type Expression,
  type ExpressionBuilder,
  type RawBuilder,
  type SqlBool,
  sql,
} from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { enabledExtensionsQuery } from "./enabled.js";
import { blockingKeys, permissionKeysOf } from "./permission-diff.js";
import type { PermissionSet } from "./permission-set.js";

/**
 * The single read seam for "what did the deployment approve for this plugin": every kernel
 * consumer outside the approval path itself asks these questions here instead of reading the
 * approval relation directly. The answers come from revision grants (`extension_revision_grants`;
 * extension permission model plan task 1.5a): a live grant (approved or partially revoked) of an
 * exact revision, serving its keys net of the revoked and retired ones. "Deployed" is the
 * revision the deployment runs: an enabled install's current revision (by its package sha512), or
 * the revision a replica status row (not `unloaded`) serves, by its digest (`serving_sha512`: an
 * upgrade waiting for review keeps serving the approved one; a config-declared extension has only
 * replica rows; a replica running an older package of the same version never borrows the newer
 * one's grant). A grant made by `extensionPermissions.autoApprove` (authority `auto`) never counts in
 * an official image or with NODE_ENV=production, as admission refuses it there. Functions answer
 * semantic questions and never hand grant rows to callers; single declarations are tested by their
 * canonical permission key (`permissionKeys`). The module stays free of runtime imports of the
 * approval path (`approvals.ts`, `permission-set.ts`): `StorageService` imports it, and those
 * modules reach storage through `ctx`, which would close an import cycle; the pure comparisons it
 * needs live in `permission-diff.ts`.
 */

type GrantsDb = KernelDatabase & { g: KernelDatabase["extension_revision_grants"] };

/** Whether live `auto` grants count here (they never do in production). */
const autoGrantsCount = (): boolean => autoGrantRefusal() === undefined;

/** The live grants (`g`), without the `auto` ones where they do not count. */
function liveGrant(eb: ExpressionBuilder<GrantsDb, "g">): Expression<SqlBool> {
  const live = eb("g.state", "in", ["approved", "partially_revoked"]);
  return autoGrantsCount() ? live : eb.and([live, eb("g.authority", "<>", "auto")]);
}

/** `g` serves the key (an SQL text expression): granted, neither revoked nor retired. */
function servesKey(key: RawBuilder<unknown> | string): RawBuilder<boolean> {
  // parenthesized: `?` binds tighter than `||`, so a concatenated key would apply to its left part
  const k = typeof key === "string" ? sql`${key}::text` : sql`(${key})`;
  return sql<boolean>`(g.keys ? ${k} and not (g.disabled_keys ? ${k}) and not (g.retired_keys ? ${k}))`;
}

/** `g` is the grant of the revision the deployment runs (see the module comment). */
function deployedGrant(eb: ExpressionBuilder<GrantsDb, "g">): Expression<SqlBool> {
  return eb.and([
    liveGrant(eb),
    eb.or([
      eb.exists(
        eb
          .selectFrom("extension_installs as i")
          .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
          .select(sql`1`.as("one"))
          .whereRef("i.name", "=", "g.plugin")
          .whereRef("i.version", "=", "g.version")
          .whereRef("p.sha512", "=", "g.sha512")
          .where("i.desired_state", "=", "enabled"),
      ),
      // a replica serving exactly this revision (by its digest: a replica still running an older
      // package of the same version never borrows the newer one's grant)
      eb.exists(
        eb
          .selectFrom("extension_replica_status as r")
          .select(sql`1`.as("one"))
          .whereRef("r.plugin", "=", "g.plugin")
          .where("r.state", "<>", "unloaded")
          .whereRef("r.serving_sha512", "=", "g.sha512"),
      ),
    ]),
  ]);
}

const grants = (db: Pick<KernelSchemaDb, "selectFrom">) =>
  db.selectFrom("extension_revision_grants as g");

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
 * Plugins with a live grant (of any revision) that serves `hook` in `permissions.hooks`, for a
 * plugin the deployment still knows: an enabled install, or a config-declared plugin with a replica
 * status row that is not `unloaded`. With `orgId`, only plugins the organization enabled (org
 * config rows and required bootstrap plugins).
 */
export async function knownPluginsApprovedForHook(
  db: KernelSchemaDb,
  hook: string,
  orgId?: string,
): Promise<Set<string>> {
  let q = grants(db)
    .select("g.plugin")
    .where(liveGrant)
    .where(servesKey(`permissions.hooks:${hook}`))
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("extension_installs as i")
            .select(sql`1`.as("one"))
            .whereRef("i.name", "=", "g.plugin")
            .where("i.desired_state", "=", "enabled"),
        ),
        // config-declared plugins still declared (and not unloaded) on some replica; installs are
        // covered by desired_state above (their replica rows linger as `unloaded` when disabled)
        eb.exists(
          eb
            .selectFrom("extension_replica_status as r")
            .select(sql`1`.as("one"))
            .whereRef("r.plugin", "=", "g.plugin")
            .where("r.source", "=", "config")
            .where("r.state", "<>", "unloaded"),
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
  let query = grants(db).select("g.plugin").where("g.plugin", "=", plugin).where(liveGrant);
  for (const key of keys) query = query.where(sql<boolean>`g.keys ? ${key}::text`);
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
  return (await query.limit(1).executeTakeFirst()) !== undefined;
}

/**
 * The names of plugins with a live grant, whatever revision or install state, as a subquery (column
 * `plugin`) to narrow other queries with (`where(col, "in", …)`).
 */
export function approvedPluginsQuery(db: Pick<KernelSchemaDb, "selectFrom">) {
  return grants(db).select("g.plugin").where(liveGrant);
}

/** The names of plugins with a live grant ({@link approvedPluginsQuery}), each once. */
export async function approvedPluginNames(
  db: Pick<KernelSchemaDb, "selectFrom">,
): Promise<string[]> {
  const rows = await approvedPluginsQuery(db).distinct().execute();
  return rows.map((r) => r.plugin);
}

/**
 * The serving keys of the live grant of each given exact revision (plugin, version, sha512), by
 * plugin; a revision without one is absent.
 */
export async function servingKeysOf(
  db: Pick<KernelSchemaDb, "selectFrom">,
  revisions: readonly { plugin: string; version: string; sha512: string }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (revisions.length === 0) return out;
  const rows = await grants(db)
    .select(["g.plugin", "g.keys", "g.disabled_keys", "g.retired_keys"])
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
      r.plugin,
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
  "permissions.kv",
  "permissions.queue",
  "permissions.secrets",
  "permissions.storage",
] as const;

/**
 * History, not current approval: whether any revision was ever granted a data capability (its own
 * tables, `kv`, `queue`, `secrets`, `storage`, or network egress), in any grant state, installed or
 * not. Grants outlive revocation and uninstall, so a live install list cannot rule out data an
 * earlier extension left behind.
 */
export async function everApprovedDataCapability(db: KernelSchemaDb): Promise<boolean> {
  const historical = await grants(db)
    .select("g.plugin")
    .where(
      sql<boolean>`(g.keys ?| ${sql.val([...DATA_CAPABILITY_KEYS])}::text[] or exists (
        select 1 from jsonb_array_elements_text(g.keys) as k(key)
        where k.key like 'table:%' or k.key like 'permissions.network:%'
      ))`,
    )
    .limit(1)
    .executeTakeFirst();
  return historical !== undefined;
}
