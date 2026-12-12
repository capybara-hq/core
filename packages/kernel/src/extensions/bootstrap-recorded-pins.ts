import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type { RecordedBootstrapPins } from "./isolated/tier.js";

/**
 * The bootstrap pins this deployment recorded ({@link RecordedBootstrapPins}): a bootstrap step
 * imports every pin it installs as a version of the plugin's platform catalog item, with source
 * `bootstrap`, ref `bootstrap:<name>@<version>` and the pin's integrity, after checking the bytes
 * against it. Only the bootstrap step writes that source, and only on platform items. Read on
 * every call (nothing cached in process): a version recorded by a newer kernel's run counts at
 * once on every replica.
 */
export function recordedBootstrapPins(db: () => KernelSchemaDb): RecordedBootstrapPins {
  return {
    async integrity(name, version) {
      // org-filter: deployment-wide: bootstrap pins are platform catalog versions.
      const row = await asPlatform("read a recorded bootstrap pin", () =>
        db()
          .selectFrom("catalog_item_versions as v")
          .innerJoin("catalog_items as i", "i.id", "v.item_id")
          .select("v.integrity")
          .where("i.name", "=", name)
          .where("i.owner_org_id", "is", null)
          .where("v.version", "=", version)
          .where("v.source", "=", "bootstrap")
          .where("v.source_ref", "=", `bootstrap:${name}@${version}`)
          .where("v.integrity", "is not", null)
          .executeTakeFirst(),
      );
      return row?.integrity ?? undefined;
    },
  };
}
