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
import {
  type Expression,
  type ExpressionBuilder,
  expressionBuilder,
  type RawBuilder,
  type SqlBool,
  sql,
} from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { currentScope } from "../infra/database/org-scope.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { enabledExtensionsQuery } from "./enabled.js";
import { STALE_RECONCILE_PERIODS } from "./lifecycle-topics.js";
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

type OrgKey = string | Expression<string>;
type GrantsDb = KernelDatabase & { g: KernelDatabase["extension_revision_grants"] };
/** Whether live `auto` grants count here (they never do in production). */
const autoGrantsCount = (): boolean => autoGrantRefusal() === undefined;

/** The live grants (`g`), without the `auto` ones where they do not count. */
export function liveGrant(eb: ExpressionBuilder<GrantsDb, "g">): Expression<SqlBool> {
  const live = eb("g.state", "in", ["approved", "partially_revoked"]);
  return autoGrantsCount() ? live : eb.and([live, eb("g.authority", "<>", "auto")]);
}

/** `g` serves the key (an SQL text expression): granted, neither revoked nor retired. */
export function servesKey(key: RawBuilder<unknown> | string): RawBuilder<boolean> {
  // parenthesized: `?` binds tighter than `||`, so a concatenated key would apply to its left part
  const k = typeof key === "string" ? sql`${key}::text` : sql`(${key})`;
  return sql<boolean>`(g.keys ? ${k} and not (g.disabled_keys ? ${k}) and not (g.retired_keys ? ${k}))`;
}

/** The kernel pool's setting holding {@link replicaStaleSeconds} (a connection startup option). */
export const REPLICA_STALE_SECONDS_SETTING = "capybara.replica_stale_seconds";

/** The fallback where the setting is absent (a bare pool): three reconcile periods of 60 s. */
const DEFAULT_REPLICA_STALE_SECONDS = STALE_RECONCILE_PERIODS * 60;

/**
 * How old a replica's heartbeat may be before its status rows no longer count: the readers of
 * `extension_replica_status` share it (`STALE_RECONCILE_PERIODS` reconcile intervals).
 */
export function replicaStaleSeconds(config: {
  extensionHost: { reconcileIntervalSeconds: number };
}): number {
  return STALE_RECONCILE_PERIODS * config.extensionHost.reconcileIntervalSeconds;
}

/**
 * A replica status row (`alias`) of a live replica: its heartbeat within `staleSeconds`, or, when
 * not given, within the kernel pool's {@link REPLICA_STALE_SECONDS_SETTING} (a bare pool falls back
 * to three 60 s reconcile periods). The one freshness comparison of the seam's SQL.
 */
export function freshReplica<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  alias: string,
  staleSeconds?: number,
): Expression<SqlBool> {
  const seconds =
    staleSeconds !== undefined
      ? sql`${staleSeconds}::int`
      : sql`coalesce(nullif(current_setting(${REPLICA_STALE_SECONDS_SETTING}, true), '')::int, ${DEFAULT_REPLICA_STALE_SECONDS}::int)`;
  void eb;
  return sql<boolean>`${sql.ref(`${alias}.heartbeat_at`)} > clock_timestamp() - make_interval(secs => ${seconds})`;
}

/**
 * The revisions live replicas serve (a status row that is not `unloaded`, with a fresh heartbeat
 * and the served revision's digest): an upgrade waiting for review keeps the old one here.
 */
export async function revisionsLiveReplicasServe(
  db: Pick<KernelSchemaDb, "selectFrom">,
): Promise<{ plugin: string; version: string; sha512: string }[]> {
  const rows = await db
    .selectFrom("extension_replica_status as r")
    .innerJoin("extension_revision_grants as g", (join) =>
      join.onRef("g.plugin", "=", "r.plugin").onRef("g.sha512", "=", "r.serving_sha512"),
    )
    .select(["g.plugin", "g.version", "g.sha512"])
    .distinct()
    .where("r.state", "<>", "unloaded")
    .where((eb) => freshReplica(eb, "r"))
    .execute();
  return rows;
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
          .whereRef("r.serving_sha512", "=", "g.sha512")
          // a crashed replica's rows stop counting with its heartbeat
          .where((r) => freshReplica(r, "r")),
      ),
    ]),
  ]);
}

const grants = (db: Pick<KernelSchemaDb, "selectFrom">) =>
  db.selectFrom("extension_revision_grants as g");

/** Whether a live grant's scope reaches this org, including the exact named generation. */
export function grantReachesOrg(eb: ExpressionBuilder<GrantsDb, "g">, orgId: OrgKey) {
  return eb.or([
    eb("g.approval_scope", "<>", "named"),
    eb.exists(
      eb
        .selectFrom("extension_revision_grant_orgs as grant_org")
        .select("grant_org.org_id")
        .whereRef("grant_org.plugin", "=", "g.plugin")
        .whereRef("grant_org.version", "=", "g.version")
        .whereRef("grant_org.sha512", "=", "g.sha512")
        .whereRef("grant_org.generation", "=", "g.generation")
        .where("grant_org.org_id", "=", orgId),
    ),
  ]);
}

/**
 * An installed extension reaches an org only if every revision still serving it has a live
 * grant that covers that org. An individual request can land on any replica during a rollout,
 * including while a replica drains after the install is disabled. An enabled install with a
 * live grant can already be serving before the replica status write, so include it as well.
 * When no replica reports serving, fall back to the install and fail closed if it lacks a grant.
 * A fresh config declaration takes precedence over the install, so only actually serving
 * revisions count when a replica reports the config declaration.
 */
export function installedGrantsReachOrg(
  db: KernelSchemaDb,
  plugin: string | Expression<string>,
  orgId: string | Expression<string>,
): RawBuilder<boolean> {
  const installed = db
    .selectFrom("extension_installs as scope_install")
    .leftJoin("extension_packages as scope_package", "scope_package.sha256", "scope_install.sha256")
    .select("scope_package.sha512 as digest")
    .where("scope_install.name", "=", plugin)
    .where("scope_install.desired_state", "=", "enabled");
  const replicas = db
    .selectFrom("extension_replica_status as scope_replica")
    .where("scope_replica.plugin", "=", plugin)
    .where("scope_replica.state", "<>", "unloaded")
    .where((eb) => freshReplica(eb, "scope_replica"));
  const configured = replicas
    .select("scope_replica.plugin")
    .where("scope_replica.source", "=", "config");
  const serving = replicas
    .innerJoin(
      "extension_installs as served_install",
      "served_install.name",
      "scope_replica.plugin",
    )
    .select("scope_replica.serving_sha512 as digest")
    .where("scope_replica.serving_sha512", "is not", null);
  const revisions = serving.union(
    installed
      .where(({ not, exists }) => not(exists(configured)))
      .where(({ not, exists, or, ref }) =>
        or([
          not(exists(serving)),
          exists(
            grants(db)
              .select("g.plugin")
              .where("g.plugin", "=", plugin)
              .where("g.sha512", "=", ref("scope_package.sha512"))
              .where("g.version", "=", ref("scope_install.version"))
              .where(liveGrant),
          ),
        ]),
      ),
  );
  const uncovered = db
    .selectFrom(revisions.as("scope_revision"))
    .select("scope_revision.digest")
    .where(({ not, exists, ref }) =>
      not(
        exists(
          grants(db)
            .select("g.plugin")
            .where("g.plugin", "=", plugin)
            .where("g.sha512", "=", ref("scope_revision.digest"))
            .where(liveGrant)
            .where((eb) => grantReachesOrg(eb, orgId)),
        ),
      ),
    );
  return sql<boolean>`not exists (${uncovered})`;
}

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
 * Whether the install `installAlias` (an `extension_installs` row of the caller's query) runs a
 * revision with a live grant: its package's exact revision (version and sha512).
 */
export function installHasLiveGrant<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  installAlias: string,
): Expression<SqlBool> {
  const k = eb as unknown as ExpressionBuilder<KernelDatabase, never>;
  return k.exists(
    k
      .selectFrom("extension_revision_grants as g")
      .innerJoin("extension_packages as ip", "ip.sha512", "g.sha512")
      .select(sql`1`.as("one"))
      .where(sql<boolean>`ip.sha256 = ${sql.ref(`${installAlias}.sha256`)}`)
      .where(sql<boolean>`g.plugin = ${sql.ref(`${installAlias}.name`)}`)
      .whereRef("g.version", "=", "ip.version")
      .where((g) => liveGrant(g as unknown as ExpressionBuilder<GrantsDb, "g">)),
  ) as unknown as Expression<SqlBool>;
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

/** Serving keys for an upgrade diff. A bootstrap grant can cover the install before promotion. */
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

/** A warm permit cannot be supplied to readIsolatedGrant or used to acquire a serving lease. */
export interface InstallWarmPermit {
  attemptId: string;
  plugin: string;
  sha256: string;
  configHash: string;
  permissions: PermissionSet;
}

function assertInstallScope(orgId: string | undefined) {
  if (orgId === undefined) return;
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId)
    throw new Error("Expected the matching org scope for cutover");
}

/** Warm authority is limited to an exact target grant, continuity source, or acknowledged
 * catalog intent. The latter two use the source row for the lock, never for live B dispatch. */
export function warmInstallQuery(db: KernelSchemaDb, permit: InstallWarmPermit, orgId?: string) {
  assertInstallScope(orgId);
  let q = grants(db)
    .innerJoin("extension_install_attempts as a", "a.plugin", "g.plugin")
    .innerJoin("extension_installs as i", "i.name", "a.plugin")
    .innerJoin("extension_packages as p", "p.sha256", "a.target_sha")
    .innerJoin("extension_packages as old_package", "old_package.sha256", "a.previous_sha")
    .innerJoin("extension_revision_grants as old_grant", "old_grant.plugin", "a.plugin")
    .where("a.id", "=", permit.attemptId)
    .where("a.plugin", "=", permit.plugin)
    .where("a.config_hash", "=", permit.configHash)
    .where("a.target_sha", "=", permit.sha256)
    .where("a.phase", "in", ["warming", "freezing"])
    .where("a.expires_at", ">", sql<Date>`clock_timestamp()`)
    .where("i.desired_state", "=", "enabled")
    .whereRef("i.install_generation", "=", "a.install_generation")
    .whereRef("i.sha256", "=", "a.previous_sha")
    .whereRef("i.version", "=", "a.previous_version")
    .whereRef("i.approved_version", "=", "a.previous_version")
    .whereRef("i.approved_sha512", "=", "a.previous_sha512")
    .whereRef("i.approved_generation", "=", "a.previous_generation")
    .whereRef("old_package.name", "=", "a.plugin")
    .whereRef("old_package.version", "=", "a.previous_version")
    .whereRef("old_package.sha512", "=", "a.previous_sha512")
    .whereRef("old_grant.version", "=", "a.previous_version")
    .whereRef("old_grant.sha512", "=", "a.previous_sha512")
    .whereRef("old_grant.generation", "=", "a.previous_generation")
    .where("old_grant.state", "in", ["approved", "partially_revoked"])
    .whereRef("p.name", "=", "a.plugin")
    .whereRef("p.package_name", "=", "old_package.package_name")
    .whereRef("p.version", "=", "a.target_version")
    .whereRef("p.sha512", "=", "a.target_sha512")
    .where((eb) =>
      eb.or([
        eb.and([
          eb("g.version", "=", eb.ref("a.target_version")),
          eb("g.sha512", "=", eb.ref("a.target_sha512")),
          eb("g.generation", "=", eb.ref("a.target_generation")),
          eb("g.review_hash", "=", eb.ref("a.review_hash")),
          eb("g.state", "=", "approved"),
        ]),
        eb.and([
          eb("a.target_generation", "is", null),
          eb("g.version", "=", eb.ref("a.previous_version")),
          eb("g.sha512", "=", eb.ref("a.previous_sha512")),
          eb("g.generation", "=", eb.ref("a.previous_generation")),
          // A concurrent approval, replacement or withdrawal invalidates warm authority.
          // Continuity requires no target history. A scope replacement binds its exact prior row.
          sql<boolean>`(
            (a.review_intent is null or a.reviewer is not null) and
            (select history.xmin::text from capybara.extension_revision_grants history
              where history.plugin=a.plugin and history.version=a.target_version
                and history.sha512=a.target_sha512 order by history.generation desc limit 1)
              is not distinct from (a.review_intent->>'previousStamp')
          )`,
        ]),
      ]),
    );
  if (!autoGrantsCount())
    q = q.where("g.authority", "<>", "auto").where("old_grant.authority", "<>", "auto");
  for (const key of blockingKeys(permissionKeysOf(permit.permissions))) {
    q = q.where(sql<boolean>`case when a.review_intent is null then ${servesKey(key)}
      else (a.review_intent->'keys') ? ${key}::text end`);
  }
  if (orgId !== undefined) {
    q = q
      .where(sql<boolean>`case when a.review_intent is null then
        (${grantReachesOrg(expressionBuilder<GrantsDb, "g">(), orgId)})
        else (a.review_intent->'scope'->>'mode' in ('all','optional')
          or (a.review_intent->'scope'->'orgHashes') ? encode(sha256(convert_to(a.id::text || ${orgId}::text,'UTF8')),'hex')) end`)
      .where(({ exists }) => exists(enabledExtensionsQuery(db, orgId, permit.plugin)));
  }
  return q;
}

/** Authorization for a warm start only. A staged migration must have finished first. */
export async function mayPrewarmInstall(
  db: KernelSchemaDb,
  permit: InstallWarmPermit,
  orgId?: string,
): Promise<boolean> {
  const row = await warmInstallQuery(db, permit, orgId)
    .where("a.migrated_at", "is not", null)
    .select("a.id")
    .executeTakeFirst();
  return row !== undefined;
}

/** Only the old invocation's recheck may use this, never fresh admission or a retry.
 * The caller must bracket this read with a fresh grant epoch and revalidate on change.
 * Pass the original invocation's org, generation and permission set. */
export async function confirmInstallPredecessor(
  db: KernelSchemaDb,
  input: {
    plugin: string;
    attemptId: string;
    sha256: string;
    generation: number;
    orgId?: string;
    permissions: PermissionSet;
  },
): Promise<boolean> {
  assertInstallScope(input.orgId);
  let q = grants(db)
    .innerJoin("extension_install_attempts as a", "a.plugin", "g.plugin")
    .innerJoin("extension_installs as i", "i.name", "a.plugin")
    .innerJoin("extension_revision_grants as successor", "successor.plugin", "a.plugin")
    .whereRef("successor.version", "=", "a.target_version")
    .whereRef("successor.sha512", "=", "a.target_sha512")
    .whereRef("successor.generation", "=", "a.target_generation")
    .whereRef("successor.review_hash", "=", "a.review_hash")
    .where("successor.state", "in", ["approved", "partially_revoked"])
    .where("a.id", "=", input.attemptId)
    .where("a.plugin", "=", input.plugin)
    .where("a.phase", "=", "published")
    .where("a.drain_until", ">", sql<Date>`clock_timestamp()`)
    .where("a.previous_sha", "=", input.sha256)
    .where("g.generation", "=", input.generation)
    .whereRef("g.version", "=", "a.previous_version")
    .whereRef("g.sha512", "=", "a.previous_sha512")
    .whereRef("g.generation", "=", "a.previous_generation")
    .where("g.state", "in", ["approved", "partially_revoked"])
    .where("i.desired_state", "=", "enabled")
    .whereRef("i.install_generation", "=", "a.published_generation")
    .whereRef("i.sha256", "=", "a.target_sha")
    .whereRef("i.approved_version", "=", "a.target_version")
    .whereRef("i.approved_sha512", "=", "a.target_sha512")
    .whereRef("i.approved_generation", "=", "a.target_generation");
  if (!autoGrantsCount())
    q = q.where("g.authority", "<>", "auto").where("successor.authority", "<>", "auto");
  for (const key of blockingKeys(permissionKeysOf(input.permissions))) q = q.where(servesKey(key));
  const orgId = input.orgId;
  if (orgId !== undefined) {
    q = q
      .where(grantReachesOrg(expressionBuilder<GrantsDb, "g">(), orgId))
      .where(({ exists }) => exists(enabledExtensionsQuery(db, orgId, input.plugin)));
  }
  return (await q.select("a.id").executeTakeFirst()) !== undefined;
}
