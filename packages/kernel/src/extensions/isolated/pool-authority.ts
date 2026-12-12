import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { asPlatform, currentScope } from "../../infra/database/org-scope.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { admittedPoolGrant } from "../approved-permissions.js";
import { DeploymentCapacityOverride, OrgCapacityOverride } from "./capacity-overrides.schemas.js";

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
    db.isTransaction ||
    !epoch
  )
    throw new Error("Pool authority requires a fresh epoch and an independent org scope");
  // org-filter: deployment-wide capacity default for this extension only
  const platform = await asPlatform("pool placement default", () =>
    db
      .selectFrom("extension_grant_epoch as fence")
      .leftJoin("extension_capacity_overrides as defaults", (j) =>
        j.on("defaults.plugin", "=", input.plugin).on("defaults.org_id", "is", null),
      )
      .select(["fence.epoch", "defaults.placement_generation as generation", "defaults.overrides"])
      .where("fence.id", "=", 1)
      .executeTakeFirst(),
  );
  const grant = await admittedPoolGrant(db, input);
  if (platform?.epoch !== epoch || fresh() !== epoch || (grant && grant.epoch !== epoch))
    throw new Error("Pool authority epoch changed");
  if (!grant) return undefined;
  const extension = DeploymentCapacityOverride.safeParse(platform.overrides ?? {});
  const org = OrgCapacityOverride.safeParse(grant.orgOverride ?? {});
  const { orgOverride: _, ...witness } = grant;
  return {
    ...witness,
    eligible: grant.eligible && extension.success && org.success,
    extensionGeneration: platform.generation,
    extension: extension.data?.mode,
    org: org.data?.mode,
  };
}
