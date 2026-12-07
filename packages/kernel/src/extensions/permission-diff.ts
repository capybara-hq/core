import {
  permissionKeys as catalogPermissionKeys,
  SETUP_CHECK_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import type { PermissionSet } from "./permission-set.js";

/**
 * Pure comparisons of permission sets, free of kernel imports, so the approved-permissions seam
 * (`approved-permissions.ts`, which `StorageService` imports) can use them without reaching the
 * approval path's modules.
 */

/**
 * The added keys that need approval (they hold the load): all but `ui.view:*` and
 * `setup.check:*`. A view only hands data the extension already has to a kernel component to
 * draw, giving it no new capability (spec §4.1); setup checks get only data the extension already
 * gets for the same target (setup guides v2 §10.2). An upgrade adding either loads as usual and
 * the approval takes them.
 */
export function blockingKeys(added: readonly string[]): string[] {
  return added.filter(
    (k) => !k.startsWith(UI_VIEW_KEY_PREFIX) && !k.startsWith(SETUP_CHECK_KEY_PREFIX),
  );
}

/** The difference of two permission sets by canonical key; without `prev` every key is added. */
export function diffPermissions(
  prev: PermissionSet | undefined,
  next: PermissionSet,
): { added: string[]; removed: string[] } {
  return diffGrantedPermissions(prev ? catalogPermissionKeys(prev) : [], next);
}

/** Compares a manifest with granted keys. Full-access realm consent is reviewed separately. */
export function diffGrantedPermissions(
  prev: readonly string[],
  next: PermissionSet,
): { added: string[]; removed: string[] } {
  const a = new Set(prev.filter((key) => !key.startsWith("execution.full-access:")));
  const b = new Set(catalogPermissionKeys(next));
  return {
    added: [...b].filter((k) => !a.has(k)),
    removed: [...a].filter((k) => !b.has(k)),
  };
}

/** The canonical permission keys of a set (`permissionKeys`, free of kernel imports). */
export function permissionKeysOf(set: PermissionSet): string[] {
  return catalogPermissionKeys(set);
}
