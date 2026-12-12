import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { isExtensionTransaction } from "../../infra/database/extension-handoff.js";
import { asPlatform, currentScope } from "../../infra/database/org-scope.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { admittedPoolGrant } from "../approved-permissions.js";
import { extensionSourcesQuery } from "../plugin-items.js";
import { DeploymentCapacityOverride, OrgCapacityOverride } from "./capacity-overrides.schemas.js";
import { poolEligible } from "./pool-eligibility.js";

/**
 * Read from the serving pool, outside transactions. An org connection cannot see the NULL
 * platform row under forced RLS. Both snapshots must match the monitor's same fresh epoch.
 * A lost hint cannot make a stale cache look authoritative. A failed read is not a denial.
 */
export async function readPoolAuthority(
  db: KernelSchemaDb,
  input: Parameters<typeof admittedPoolGrant>[1],
  fresh: () => string | undefined,
) {
  const scope = currentScope();
  const epoch = fresh();
  if (
    scope?.kind !== "org" ||
    scope.orgId !== input.orgId ||
    currentStore() ||
    isExtensionTransaction(db) ||
    !epoch
  )
    throw new Error("Pool authority requires a fresh epoch and an independent org scope");
  // org-filter: deployment-wide ownership must include other orgs' sources, even retired ones.
  const rows = await asPlatform("all extension sources and the platform placement default", () =>
    db
      .selectFrom("extension_grant_epoch as fence")
      .leftJoin("extension_installs as active", (j) =>
        j.on("active.name", "=", input.plugin).on("active.sha256", "=", input.installedSha),
      )
      .leftJoin(
        extensionSourcesQuery(db, input.plugin).as("origin"),
        "origin.plugin",
        "active.name",
      )
      .leftJoin("catalog_items as item", "item.id", "origin.item_id")
      .leftJoin("extension_capacity_overrides as defaults", (j) =>
        j.on("defaults.plugin", "=", input.plugin).on("defaults.org_id", "is", null),
      )
      .select([
        "fence.epoch",
        "active.catalog_item_id",
        "item.id",
        "item.owner_org_id",
        "item.disabled",
        "item.deleted_at",
        "defaults.placement_generation as generation",
        "defaults.overrides",
      ])
      .where("fence.id", "=", 1)
      .limit(2)
      .execute(),
  );
  const platform = rows[0];
  const grant = await admittedPoolGrant(db, input);
  if (platform?.epoch !== epoch || fresh() !== epoch || (grant && grant.epoch !== epoch))
    throw new Error("Pool authority epoch changed");
  if (!grant) return undefined;
  const extension = DeploymentCapacityOverride.safeParse(platform.overrides ?? {});
  const org = OrgCapacityOverride.safeParse(grant.orgOverride ?? {});
  const oneLiveSource =
    rows.length === 1 &&
    platform.id !== null &&
    platform.catalog_item_id === platform.id &&
    platform.deleted_at === null &&
    platform.disabled === false;
  const { orgOverride: _, evidence, ...witness } = grant;
  return {
    ...witness,
    eligible:
      extension.success &&
      org.success &&
      poolEligible({ ...evidence, owners: oneLiveSource ? [platform.owner_org_id] : [] }),
    extensionGeneration: platform.generation,
    extension: extension.data?.mode,
    org: org.data?.mode,
  };
}
