import { DIRECTORY_EXTENSION_POINT, type Directory } from "@capybara-hq/plugin-sdk";
import type { CapabilityAvailability } from "../../extensions/capability-availability.js";
import type { EffectiveConfigs } from "../../extensions/effective-config.js";
import type { ProviderConfigured } from "../../extensions/isolated/codecs/provider-config.js";
import type { OrgExtensionConfigs } from "../../extensions/org-config.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../log.js";
import type { Eligible } from "./types.js";

export interface DirectoryEligibilityDeps {
  db: KernelDb;
  registry: Pick<ExtensionRegistry, "list">;
  orgConfigs: Pick<OrgExtensionConfigs, "get">;
  effective: Pick<EffectiveConfigs, "get">;
  availability: CapabilityAvailability;
  log: KernelLogger;
}

/** Returns the plugin's `directory@1` provider, or undefined if not loaded/provided. */
export function findDirectoryProvider(
  registry: Pick<ExtensionRegistry, "list">,
  plugin: string,
): Directory | undefined {
  return registry
    .list("directory")
    .find((e) => e.plugin === plugin && e.capability === DIRECTORY_EXTENSION_POINT)?.impl as
    | Directory
    | undefined;
}

async function checkDirectoryConfigured(
  directory: Directory,
  config: unknown,
  orgId: string,
): Promise<boolean> {
  try {
    return (
      (await (directory.configured as ProviderConfigured).call(
        directory,
        config,
        undefined,
        orgId,
      )) === true
    );
  } catch {
    return false;
  }
}

/**
 * Verifies that the org exists, the extension provides a directory and is enabled in the org,
 * platform availability allows it, and its effective deployment config for the org is valid
 * (layering spec A §6) and configured (Ruling A28).
 */
export async function checkDirectoryEligibility(
  deps: DirectoryEligibilityDeps,
  orgId: string,
  plugin: string,
): Promise<Eligible> {
  const directory = findDirectoryProvider(deps.registry, plugin);
  if (!directory) return { ok: false, reason: "plugin_unavailable" };
  const org = await deps.db
    .selectFrom("orgs")
    .select("id")
    .where("id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!org) return { ok: false, reason: "org_not_found" };
  let cfg: { enabled: boolean } | undefined;
  try {
    cfg = await deps.orgConfigs.get(orgId, plugin);
  } catch (err) {
    deps.log.warn("directory sync: cannot read whether the extension is enabled", {
      orgId,
      plugin,
      err,
    });
    return { ok: false, reason: "state_unreadable" };
  }
  if (!cfg?.enabled) return { ok: false, reason: "not_enabled" };
  let effective: Awaited<ReturnType<EffectiveConfigs["get"]>>;
  try {
    if (!(await deps.availability.platformAllows("directory", plugin))) {
      return { ok: false, reason: "paused" };
    }
    effective = await deps.effective.get(orgId, plugin);
  } catch (err) {
    deps.log.warn("directory sync: cannot read provider availability or config", {
      orgId,
      plugin,
      err,
    });
    return { ok: false, reason: "state_unreadable" };
  }
  if (!effective.ok) return { ok: false, reason: "needs_config" };
  // Ruling A28: if the plugin reports the directory unconfigured, skip sync; errors count as unconfigured.
  if (directory.configured !== undefined) {
    const configured = await checkDirectoryConfigured(directory, effective.config, orgId);
    if (!configured) return { ok: false, reason: "not_configured" };
  }
  return { ok: true, directory, config: effective.config };
}
