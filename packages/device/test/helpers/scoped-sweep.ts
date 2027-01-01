import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hostSessions,
  parseLinuxHostRow,
  sweepHostLeftovers,
} from "../../src/services/host-launcher.js";

type Rows = Awaited<ReturnType<typeof hostSessions>>;

/** The pids a directory of host launch records names (unreadable records are skipped). */
function recordedPids(dir: string): Set<number> {
  const pids = new Set<number>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return pids;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const pid = (JSON.parse(readFileSync(join(dir, name), "utf8")) as { pid?: unknown }).pid;
      if (typeof pid === "number") pids.add(pid);
    } catch {
      // a record being written or removed: the sweep itself judges it
    }
  }
  return pids;
}

/**
 * The machine's process table narrowed to what the records' services can own: a record's pid, its
 * session and process group, and every descendant. Other test workers start and stop processes all
 * the time; the product scan discards a whole snapshot when any `/proc/<pid>/stat` vanishes mid-read
 * and gives up after four tries (#2078). A vanished process that is not in a service's family
 * proves nothing about the service, so this test-side scan skips it. A member of the family that
 * vanishes is simply no longer listed, which is what the next scan would show.
 */
export function scopedSessions(dir: string): () => Promise<Rows> {
  return async () => {
    const roots = recordedPids(dir);
    const all: Rows =
      process.platform === "linux"
        ? readdirSync("/proc")
            .filter((name) => /^\d+$/.test(name))
            .flatMap((name) => {
              try {
                const row = parseLinuxHostRow(
                  Number(name),
                  readFileSync(join("/proc", name, "stat"), "utf8"),
                );
                return row ? [row] : [];
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code === "ENOENT" || code === "ESRCH") return [];
                throw error;
              }
            })
        : await hostSessions();
    const family = new Set<number>(roots);
    for (const row of all)
      if ((row.sid && roots.has(row.sid)) || (row.pgid && roots.has(row.pgid))) family.add(row.pid);
    for (;;) {
      const n = family.size;
      for (const row of all)
        if (row.ppid !== undefined && family.has(row.ppid)) family.add(row.pid);
      if (n === family.size) break;
    }
    return all.filter((row) => family.has(row.pid));
  };
}

/** {@link sweepHostLeftovers} reading the process table only for the records' own services. */
export const scopedSweepHostLeftovers: typeof sweepHostLeftovers = (dir, o = {}) => {
  // The token scan has its own process table, independent of the session snapshot.
  const allowed = recordedPids(dir);
  return sweepHostLeftovers(dir, {
    sessions: scopedSessions(dir),
    ...o,
    kill(pid, signal) {
      if (pid <= 1 || !allowed.has(pid)) throw Error("Unexpected pid outside the fixture");
      return (o.kill ?? process.kill)(pid, signal);
    },
  });
};
