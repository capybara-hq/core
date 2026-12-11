/**
 * The write denies of `runtimeConfig` as bubblewrap can hold them on Linux. bubblewrap binds paths
 * and takes no patterns (sandbox-runtime drops the `**` globs there, and `writeRegexRules` are
 * Seatbelt only), and it makes a placeholder on the machine for an absent path it is to deny. A
 * command's write roots are overlays the device vets before merging (`linux-overlay.ts`), so no
 * deny inside them is needed; outside them only the command's temporary directory, sandbox home and
 * a service's own directories are writable, and there only what exists is denied.
 */

import { lstatSync } from "node:fs";

/** Whether `path` names anything, a dangling link included (never followed). */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `denyWrite` for bubblewrap: the literal paths that exist (no placeholder is ever made), minus
 * those inside an overlay root (the merge applies the same rules there). Patterns go (the runtime
 * cannot hold them on Linux), except `<dir>/**`, which counts as the literal `<dir>`.
 */
export function linuxDenyWrite<T extends string | { path: string }>(
  list: readonly T[],
  overlayRoots: readonly string[],
): T[] {
  const inside = (path: string) => overlayRoots.some((r) => path === r || path.startsWith(`${r}/`));
  return list.filter((entry) => {
    const path = (typeof entry === "string" ? entry : entry.path).replace(/\/\*\*$/, "");
    if (/[*?[]/.test(path)) return false;
    return exists(path) && !inside(path);
  });
}

/**
 * `denyWrite` for a device service on bubblewrap: a deny of a directory that holds one of the
 * service's own write roots (this program's state directory) is dropped when that directory lies
 * in no other writable place. bubblewrap's read-only bind of it would cover the service's writable
 * bind beneath; and outside the service's roots nothing under it is writable anyway.
 */
export function linuxServiceDenyWrite<T extends string | { path: string }>(
  list: readonly T[],
  serviceRoots: readonly string[],
  writable: readonly string[],
): T[] {
  const under = (p: string, d: string) => p.startsWith(`${d}/`);
  return list.filter((entry) => {
    const d = (typeof entry === "string" ? entry : entry.path).replace(/\/\*\*$/, "");
    if (!serviceRoots.some((r) => under(r, d))) return true;
    return writable.some((w) => !serviceRoots.includes(w) && (w === d || under(d, w)));
  });
}
