import { expressionBuilder, sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { enabledExtensionsQuery } from "../enabled.js";
import { blockingKeys, permissionKeysOf } from "../permission-diff.js";
import type { PermissionSet } from "../permission-set.js";
import {
  autoGrantsCount,
  type GrantsDb,
  grantReachesOrg,
  grants,
  servesKey,
} from "./predicates.js";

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

/**
 * Warm authority is limited to an exact target grant, continuity source, or acknowledged
 * catalog intent. The latter two use the source row for the lock, never for live B dispatch.
 */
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

/**
 * Only the old invocation's recheck may use this, never fresh admission or a retry.
 * The caller must bracket this read with a fresh grant epoch and revalidate on change.
 * Pass the original invocation's org, generation and permission set.
 */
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
