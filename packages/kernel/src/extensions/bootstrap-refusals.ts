import { extensionPointRefs, type PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { BootstrapEntryResult } from "./bootstrap.js";
import {
  type IncompatibleExtensionPoint,
  incompatibleExtensionPoint,
} from "./incompatible-extension-point.js";

export interface BootstrapRefusal {
  name: string;
  version: string;
  action: "refused";
  leftDisabled: IncompatibleExtensionPoint;
}

/**
 * A refused pin need not have an install. Conversely the last completed run can predate
 * the kernel upgrade, so check the stored declarations without loading package code.
 */
export async function bootstrapRefusals(
  db: KernelSchemaDb,
  names?: string[],
): Promise<BootstrapRefusal[]> {
  if (names?.length === 0) return [];
  const run = await db
    .selectFrom("bootstrap_runs")
    .select("results")
    .orderBy("completed_at", "desc")
    .orderBy("manifest_sha256")
    .limit(1)
    .executeTakeFirst();
  const refused = new Map<string, BootstrapRefusal>();
  const pins = new Set<string>();
  for (const entry of (run?.results ?? []) as BootstrapEntryResult[]) {
    if (entry.action === "required_cleared" || (names && !names.includes(entry.name))) continue;
    if (
      entry.action === "refused" &&
      entry.leftDisabled?.code === "incompatible_extension_point" &&
      "offered" in entry.leftDisabled &&
      "accepted" in entry.leftDisabled
    ) {
      refused.set(entry.name, {
        name: entry.name,
        version: entry.version,
        action: "refused",
        leftDisabled: entry.leftDisabled,
      });
    }
    pins.add(entry.name);
  }

  let query = db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
    .select(["i.name", "i.version", "i.desired_state", "p.section"])
    .where((eb) =>
      pins.size
        ? eb.or([eb("i.source", "=", "bootstrap"), eb("i.name", "in", [...pins])])
        : eb("i.source", "=", "bootstrap"),
    );
  if (names) query = query.where("i.name", "in", names);
  for (const { name, version, desired_state, section } of await query.execute()) {
    try {
      const provides = extensionPointRefs((section as PluginExtensionSection).manifest.provides);
      const reason = incompatibleExtensionPoint(provides);
      const accepted = refused.get(name)?.leftDisabled.accepted;
      if (reason) {
        refused.set(name, { name, version, action: "refused", leftDisabled: reason });
      } else if (desired_state === "enabled" && accepted && provides.includes(accepted)) {
        refused.delete(name);
      }
    } catch {
      // An unreadable package is reported separately by the admin inventory.
    }
  }
  return [...refused.values()];
}
