/**
 * Which write roots of an operation the machine admits (device model simplification design, §5.2
 * and §6.1): the SDK's fixed refusals (`machineWriteRootRefusal`) plus what only the machine knows,
 * its own state and the connection directories ({@link FixedRules}).
 */

import {
  type MachineWriteRootRefusal,
  machineWriteRootRefusal,
  type OperationRules,
} from "@capybara-hq/plugin-sdk";
import { coveredBy, type FixedRules, resolveMachinePath } from "./fixed.js";

/**
 * Why the machine refuses `root` (absolute, normalized, links already resolved) as a write root,
 * or null when it may be one: the SDK's fixed refusals, then `denied` for a root inside the deny
 * list (this program's state, a connection's directories, a link target of a secret path) and
 * `protected` for a root inside a protected write path.
 */
export function writeRootRefusal(
  root: string,
  f: FixedRules,
  ownRoots: readonly string[] = [],
): null | MachineWriteRootRefusal {
  const shared = machineRefusal(root, f, ownRoots);
  if (shared !== null) return shared;
  if (coveredBy(root, f.denyRead)) return "denied";
  if (coveredBy(root, f.protectedWrite)) return "protected";
  return null;
}

/**
 * The SDK's fixed refusal of `path` (resolved) on this machine: under `~/.capybara` only this
 * connection's own workspace ({@link FixedRules.ownFreeRoot}) is writable, and `ownRoots` (this
 * program's trusted preparation roots, never the kernel's write roots).
 */
export function machineRefusal(
  path: string,
  f: FixedRules,
  ownRoots: readonly string[] = [],
): null | MachineWriteRootRefusal {
  const own = [...ownRoots, ...(f.ownFreeRoot !== undefined ? [f.ownFreeRoot] : [])].find(
    (r) => path === r || path.startsWith(`${r}/`),
  );
  return machineWriteRootRefusal(path, f.home, own !== undefined ? { ownFreeRoot: own } : {});
}

/**
 * The write roots an operation may use on this machine: each of `rules.writeRoots` resolved
 * ({@link resolveMachinePath}) and kept unless {@link writeRootRefusal} refuses it or it is
 * reached through a link (`link`: its resolved path differs from the root as sent). `"instance"`
 * (a device without an owner) is refused as a whole on a machine with an owner.
 */
export function effectiveWriteRoots(
  rules: OperationRules,
  f: FixedRules,
  ownRoots: readonly string[] = [],
): { roots: string[]; refused: { root: string; reason: string }[] } {
  if (rules.writeRoots === "instance")
    return { roots: [], refused: [{ root: "instance", reason: "instance" }] };
  const roots: string[] = [];
  const refused: { root: string; reason: string }[] = [];
  for (const root of rules.writeRoots) {
    let resolved: string;
    let reason: string | null;
    try {
      resolved = resolveMachinePath(root);
      reason = writeRootRefusal(resolved, f, ownRoots);
    } catch {
      refused.push({ root, reason: "unresolvable" });
      continue;
    }
    // a root reached through a link is refused: the signatures that admit a root name the
    // directory itself (`MachineSignatures`), so the backend writes only where they were checked
    if (reason === null && resolved !== root) reason = "link";
    if (reason !== null) refused.push({ root, reason });
    else if (!roots.includes(resolved)) roots.push(resolved);
  }
  return { roots, refused };
}
