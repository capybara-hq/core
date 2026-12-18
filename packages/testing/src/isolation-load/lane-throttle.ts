import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { engineGet } from "./environment.js";

/**
 * A traced call's lane throttling (#1519 hardware-derived expectations, tail attribution): the
 * lane cgroup's `cpu.stat` `throttled_usec`, read when the call is sent to its lane and again
 * after the call ended, outside the call's measured time. The lane's cgroup is found once per
 * lane from its container (`capybara-extension-<lane id>`) through the Engine socket. Null off
 * Linux, before a lane's cgroup is known, or when a read fails: that call's throttling is not
 * measured.
 */

export function parseThrottledMs(stat: string): number | null {
  const line = stat.split("\n").find((entry) => entry.startsWith("throttled_usec "));
  const usec = Number(line?.split(/\s+/)[1]);
  return line && Number.isFinite(usec) ? usec / 1_000 : null;
}

export function laneThrottle(engineSocket: string) {
  const groups = new Map<string, Promise<string | null>>();
  const known = new Map<string, string | null>();
  const group = (laneId: string) => {
    let found = groups.get(laneId);
    if (!found) {
      found = (async () => {
        const inspect = await engineGet(
          engineSocket,
          `/containers/capybara-extension-${laneId}/json`,
        );
        if (inspect.status !== 200) return null;
        const pid = (JSON.parse(inspect.body) as { State?: { Pid?: number } }).State?.Pid;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
        const path = (await readFile(`/proc/${pid}/cgroup`, "utf8"))
          .split("\n")
          .find((line) => line.startsWith("0::/"))
          ?.slice(3);
        return path ? join("/sys/fs/cgroup", path) : null;
      })().catch(() => null);
      groups.set(laneId, found);
      void found.then((dir) => known.set(laneId, dir));
    }
    return found;
  };
  return {
    /**
     * The lane's throttled time so far, ms; null when it cannot be read. With `knownOnly` (the
     * read when the call is sent) a lane whose cgroup is not found yet answers null at once (the
     * lookup starts for its next calls), so a late lookup never shortens the call's delta.
     */
    async read(laneId: string, knownOnly = false): Promise<number | null> {
      if (process.platform !== "linux") return null;
      if (knownOnly && !known.has(laneId)) {
        void group(laneId);
        return null;
      }
      const dir = await group(laneId);
      if (!dir) return null;
      return readFile(join(dir, "cpu.stat"), "utf8").then(parseThrottledMs, () => null);
    },
  };
}
