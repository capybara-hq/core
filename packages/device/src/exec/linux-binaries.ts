import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * Linux: the absolute paths of the programs every sandboxed command runs through, resolved from
 * PATH once per process (at `login` or `start`, whichever runs) and used from then on: bubblewrap
 * (the runtime's `bwrapPath`, which the overlay launcher execs), nsenter (the runtime's
 * `linuxNsenterPath`), unshare and pasta (the connection's network namespace). A later change of
 * PATH, or a program planted earlier on it, does not change what runs.
 */
export interface LinuxBinaries {
  bwrap: string | undefined;
  nsenter: string | undefined;
  unshare: string | undefined;
  pasta: string | undefined;
}

/** The first executable `name` on `path` (absolute entries only), or undefined. */
export function findOnPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

let resolved: LinuxBinaries | undefined;

/** {@link LinuxBinaries} of this process (resolved on the first call). */
export function linuxBinaries(): LinuxBinaries {
  if (resolved === undefined) {
    const path = process.env.PATH;
    resolved = Object.freeze({
      bwrap: findOnPath("bwrap", path),
      nsenter: findOnPath("nsenter", path),
      unshare: findOnPath("unshare", path),
      pasta: findOnPath("pasta", path),
    });
  }
  return resolved as LinuxBinaries;
}
