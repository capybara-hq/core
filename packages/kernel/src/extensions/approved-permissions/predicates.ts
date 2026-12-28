import {
  type Expression,
  type ExpressionBuilder,
  type RawBuilder,
  type SqlBool,
  sql,
} from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { autoGrantRefusal } from "../auto-grant.js";
import { STALE_RECONCILE_PERIODS } from "../lifecycle-topics.js";

export type OrgKey = string | Expression<string>;
export type GrantsDb = KernelDatabase & { g: KernelDatabase["extension_revision_grants"] };

/** Whether live `auto` grants count here (they never do in production). */
export const autoGrantsCount = (): boolean => autoGrantRefusal() === undefined;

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

/** `g` is the grant of the revision the deployment runs. */
export function deployedGrant(eb: ExpressionBuilder<GrantsDb, "g">): Expression<SqlBool> {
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

export const grants = (db: Pick<KernelSchemaDb, "selectFrom">) =>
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
