import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Linux: the absolute paths of the programs every sandboxed command runs through, resolved once
 * per process (at `login` or `start`, whichever runs) and used from then on: bubblewrap (the
 * runtime's `bwrapPath`, which the overlay launcher execs), nsenter (the runtime's
 * `linuxNsenterPath`), socat (the runtime's `socatPath`), unshare and pasta (the connection's
 * network namespace). They are looked up only in the system's own directories
 * ({@link SYSTEM_DIRS}), never on PATH: a PATH entry under the home (or any directory the user can
 * write) could put a program of its choosing in their place. python3 is `/usr/bin/python3`
 * (`OVERLAY_PYTHON`).
 */
export interface LinuxBinaries {
  bwrap: string | undefined;
  nsenter: string | undefined;
  socat: string | undefined;
  unshare: string | undefined;
  pasta: string | undefined;
}

/** Where the programs of {@link LinuxBinaries} are looked up, in order. */
export const SYSTEM_DIRS: readonly string[] = Object.freeze([
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
]);

/** The programs resolved only from {@link SYSTEM_DIRS}. */
export const SYSTEM_PROGRAMS: ReadonlySet<string> = new Set([
  "bwrap",
  "nsenter",
  "socat",
  "unshare",
  "pasta",
  "python3",
]);

/** The first regular executable file `name` in `dirs`, or undefined. */
export function findInSystemDirs(
  name: string,
  dirs: readonly string[] = SYSTEM_DIRS,
): string | undefined {
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

let resolved: LinuxBinaries | undefined;

/** {@link LinuxBinaries} of this process (resolved on the first call). */
export function linuxBinaries(): LinuxBinaries {
  if (resolved === undefined)
    resolved = Object.freeze({
      bwrap: findInSystemDirs("bwrap"),
      nsenter: findInSystemDirs("nsenter"),
      socat: findInSystemDirs("socat"),
      unshare: findInSystemDirs("unshare"),
      pasta: findInSystemDirs("pasta"),
    });
  return resolved as LinuxBinaries;
}
