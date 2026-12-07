import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { enabledExtensionsByOrg } from "../extensions/enabled.js";
import type { RevisionGrant, RevisionIdentity } from "../extensions/revision-grants.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { componentsOf } from "./client-manifest.js";

export interface BrowserKillSnapshot {
  affectedOrgIds: string[];
  builds: string[];
  windowStart: string;
  windowEnd: string;
  loadedAccountIds: string[];
  activity: { accountId: string; orgId: string | null }[];
}

export interface BrowserKillEvidence extends RevisionIdentity, BrowserKillSnapshot {
  generation: number;
  suspectedCompromise?: boolean;
}

/** Store the snapshot in the revocation transaction, behind the same erasure fences as reports. */
export function storeBrowserKillSnapshot(db: KernelSchemaDb, evidence: BrowserKillEvidence) {
  // org-filter: deployment-wide snapshot ownership follows its account and organization references.
  return asPlatform("Store browser kill evidence", async () => {
    const accountIds = [
      ...new Set([
        ...evidence.loadedAccountIds,
        ...evidence.activity.map(({ accountId }) => accountId),
      ]),
    ].sort();
    const accounts = await db
      .selectFrom("accounts")
      .select("id")
      .where(sql<boolean>`id = ANY(${accountIds}::text[])`)
      .where("erasure_requested", "=", false)
      .orderBy("id")
      .forShare()
      .execute();
    const orgs = await db
      .selectFrom("orgs")
      .select("id")
      .where(sql<boolean>`id = ANY(${evidence.affectedOrgIds}::text[])`)
      .where("deleted_at", "is", null)
      .orderBy("id")
      .forShare()
      .execute();
    const activeAccounts = new Set(accounts.map(({ id }) => id));
    const activeOrgs = new Set(orgs.map(({ id }) => id));
    const affectedOrgIds = evidence.affectedOrgIds.filter((orgId) => activeOrgs.has(orgId));
    const { id } = await db
      .insertInto("extension_kill_snapshots")
      .values({
        evidence: JSON.stringify({
          ...evidence,
          affectedOrgIds,
          loadedAccountIds: evidence.loadedAccountIds.filter((accountId) =>
            activeAccounts.has(accountId),
          ),
          activity: evidence.activity.filter(
            ({ accountId, orgId }) =>
              activeAccounts.has(accountId) && (orgId === null || activeOrgs.has(orgId)),
          ),
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id, affectedOrgIds };
  });
}

export function clientBuildsForRevision(db: KernelSchemaDb, revision: RevisionIdentity) {
  return db
    .selectFrom("extension_packages as p")
    .innerJoin("extension_client_builds as b", "b.package_sha256", "p.sha256")
    .where("p.name", "=", revision.plugin)
    .where("p.version", "=", revision.version)
    .where("p.sha512", "=", revision.sha512);
}

/** Freeze the evidence that a session refresh or grant change could otherwise overwrite. */
export function captureBrowserKill(db: KernelSchemaDb, grant: RevisionGrant) {
  // org-filter: deployment-wide evidence from organizations this exact grant admitted before withdrawal.
  return asPlatform(
    "Capture browser kill evidence before revocation",
    async (): Promise<BrowserKillSnapshot> => {
      const { revision, approvalScope } = grant;
      let enabled = db
        .selectFrom(enabledExtensionsByOrg(db, [revision.plugin]).as("en"))
        .select("en.org_id")
        .orderBy("en.org_id");
      if (approvalScope.mode === "named") {
        enabled = enabled.where("en.org_id", "in", approvalScope.orgs);
      }
      const affectedOrgIds = (await enabled.execute()).map(({ org_id }) => org_id);
      const builds = await clientBuildsForRevision(db, revision)
        .select(["b.package_sha256 as id", "b.created_at as createdAt", "b.entry", "p.section"])
        .orderBy("b.package_sha256")
        .execute();
      const entries = builds.filter(({ entry }) => entry !== null);
      const loads =
        entries.length > 0
          ? await db
              .selectFrom("client_build_loads as l")
              .innerJoin("extension_client_builds as b", "b.package_sha256", "l.build")
              .select("l.account_id")
              .select((eb) => eb.fn.min("l.first_loaded_at").as("firstLoadedAt"))
              .where("b.plugin", "=", revision.plugin)
              .where(
                "b.package_sha256",
                "in",
                entries.map(({ id }) => id),
              )
              .where("l.first_loaded_at", "<=", sql<Date>`statement_timestamp()`)
              .groupBy("l.account_id")
              .execute()
          : [];
      const earliestBuild = builds.reduce(
        (min, build) => Math.min(min, build.createdAt.getTime()),
        Infinity,
      );
      const earliest = loads.reduce(
        (min, load) => Math.min(min, load.firstLoadedAt.getTime()),
        earliestBuild,
      );

      const cutover =
        entries.length > 0
          ? await db
              .selectFrom("_migrations")
              .select("applied_at")
              .where("name", "=", "0248_client_build_loads.sql")
              .executeTakeFirstOrThrow()
          : undefined;
      const needsActivity =
        cutover !== undefined &&
        (loads.length === 0 || entries.some(({ createdAt }) => createdAt < cutover.applied_at));
      const platformPage = entries.some(({ section }) =>
        componentsOf(section).some(({ slot }) => slot.id === "platform.page"),
      );

      // Read the activity and its upper bound in the same statement snapshot.
      let activityQuery = db
        .selectFrom("sessions as s")
        .innerJoin("accounts as a", "a.id", "s.account_id")
        .select("s.account_id as accountId")
        .select(
          sql<string | null>`case when ${platformPage} and a.is_super_admin
        and a.status = 'active' then null else s.current_org_id end`.as("orgId"),
        )
        .distinct()
        .where("s.last_used_at", "<=", sql<Date>`statement_timestamp()`)
        .where(sql<boolean>`s.current_org_id = ANY(${affectedOrgIds}::text[])
        or (${platformPage} and a.is_super_admin and a.status = 'active')`);
      if (needsActivity) {
        activityQuery = activityQuery.where("s.last_used_at", ">=", new Date(earliest));
      }
      const boundary = await db
        .selectNoFrom([
          sql<Date>`statement_timestamp()`.as("at"),
          needsActivity
            ? sql<BrowserKillSnapshot["activity"]>`coalesce(
            (select jsonb_agg(to_jsonb(activity)) from (${activityQuery}) activity), '[]'::jsonb
          )`.as("activity")
            : sql<BrowserKillSnapshot["activity"]>`'[]'::jsonb`.as("activity"),
        ])
        .executeTakeFirstOrThrow();
      return {
        affectedOrgIds,
        builds: builds.map(({ id }) => id),
        windowStart: new Date(Math.min(earliest, boundary.at.getTime())).toISOString(),
        windowEnd: boundary.at.toISOString(),
        loadedAccountIds: loads.map(({ account_id }) => account_id),
        activity: boundary.activity,
      };
    },
  );
}
