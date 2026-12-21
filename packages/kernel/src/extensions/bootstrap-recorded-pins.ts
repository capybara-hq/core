import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type { BootstrapEntryResult } from "./bootstrap.js";
import type { RecordedBootstrapPins } from "./isolated/tier.js";

/**
 * The pins of the deployment's latest bootstrap run ({@link RecordedBootstrapPins}): what a
 * rolling upgrade needs besides the kernel's own pin. While a new kernel's run is not done, its
 * replicas serve the install on the pin the previous run left; from the moment that run moves the
 * install, the old kernel's replicas serve it on the new pin. An older pin is not trusted, so an
 * install pointed back at an earlier (possibly vulnerable) bootstrap version waits as a moved pin.
 *
 * A version counts when the bootstrap step recorded it as a version of the plugin's platform
 * catalog item (source `bootstrap`, ref `bootstrap:<name>@<version>`, the pin's integrity, the
 * bytes checked against it), and either the latest completed `bootstrap_runs` row names it for the
 * plugin or it was recorded after that run completed (the pins of a run still in progress, which
 * moves installs before it records itself done). That integrity is what the tier checks the
 * package against. Only the bootstrap step writes either. The step
 * records whatever manifest it ran, `capybara bootstrap --manifest <path>` included, so a run of a
 * custom manifest becomes a trust root until the next run: run only a released manifest.
 * Read on every call (nothing cached in process): a run another replica completes counts at once.
 */
export function recordedBootstrapPins(db: () => KernelSchemaDb): RecordedBootstrapPins {
  return {
    async pin(name, version) {
      // org-filter: deployment-wide: bootstrap runs and pins are the platform's.
      return asPlatform("read the latest bootstrap run's pin", async () => {
        const run = await db()
          .selectFrom("bootstrap_runs")
          .select(["results", "completed_at"])
          .orderBy("completed_at", "desc")
          .limit(1)
          .executeTakeFirst();
        const row = await db()
          .selectFrom("catalog_item_versions as v")
          .innerJoin("catalog_items as i", "i.id", "v.item_id")
          .leftJoin("extension_packages as p", "p.sha256", "v.extension_sha256")
          .select(["v.integrity", "v.imported_at", "p.package_name"])
          .where("i.name", "=", name)
          .where("i.owner_org_id", "is", null)
          .where("v.version", "=", version)
          .where("v.source", "=", "bootstrap")
          .where("v.source_ref", "=", `bootstrap:${name}@${version}`)
          .where("v.integrity", "is not", null)
          .executeTakeFirst();
        if (!row?.integrity) return undefined;
        const named = ((run?.results ?? []) as BootstrapEntryResult[]).some(
          (r) => r.name === name && r.version === version,
        );
        const newer = run === undefined || row.imported_at > run.completed_at;
        return named || newer ? { integrity: row.integrity, npmName: row.package_name } : undefined;
      });
    },
  };
}
