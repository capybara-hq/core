import type { AdminExtension } from "../../lib/admin-extensions";
import { type CatalogItemDetail, compareSemver } from "../../lib/catalog";

/** A replica's state mapped to the status word (one set of state words). */
export const REPLICA_STATUS: ReadonlyMap<string, "enabled" | "disabled" | "failed"> = new Map([
  ["loaded", "enabled"],
  ["unloaded", "disabled"],
  ["failed", "failed"],
]);

/** Why a replica waits, mapped to the status word. */
export const PENDING_STATUS: ReadonlyMap<
  string,
  | "pending_config"
  | "pending_approval"
  | "pending_migration"
  | "dependency"
  | "conflict"
  | "bootstrap_pin_moved"
> = new Map([
  ["config", "pending_config"],
  ["approval", "pending_approval"],
  ["migration", "pending_migration"],
  ["dependency", "dependency"],
  ["conflict", "conflict"],
  ["bootstrap_pin_moved", "bootstrap_pin_moved"],
]);

/**
 * The platform runs the extension: its desired state, or its status before one is recorded. The
 * switch, the uninstall in the header menu and the line that says why it waits all read this.
 */
export const runsOnPlatform = (p: AdminExtension): boolean => {
  const desiredState = p.desired?.state;
  return desiredState === undefined ? p.status !== "disabled" : desiredState === "enabled";
};

/** The package page of an extension's canonical plugin, at one of its tabs. */
export const packageHref = (itemId: string, tab?: "versions" | "permissions") =>
  `/admin/plugins/${encodeURIComponent(itemId)}${tab === undefined ? "" : `?tab=${tab}`}`;

/**
 * The newest version the package can move to: the marketplace's when it is newer than every
 * imported one, else the newest imported one past the platform's (what the package page's Update
 * action offers); null when there is none.
 */
export function newerPackageVersion(item: CatalogItemDetail["item"]): string | null {
  const platform = item.platformVersion ?? item.latestVersion;
  const imported =
    item.versions
      .filter((v) => (compareSemver(v, platform) ?? 0) > 0)
      .sort((a, b) => compareSemver(b, a) ?? 0)[0] ?? null;
  const market =
    item.newerInMarketplace &&
    item.latestMarketplaceVersion !== null &&
    (imported === null || (compareSemver(item.latestMarketplaceVersion, imported) ?? 0) > 0)
      ? item.latestMarketplaceVersion
      : null;
  return market ?? imported;
}
