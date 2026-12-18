import { readFile } from "node:fs/promises";

/** The slices a reference host runs the kernel and the lanes in (capacity spec §1, item 2). */
export const KERNEL_SLICE = "capybara-kernel.slice";
export const LANES_SLICE = "capybara-lanes.slice";

/** Whether a `/proc/<pid>/cgroup` (cgroup v2) places the process under `slice`. */
export function inSlice(cgroup: string, slice: string): boolean {
  const line = cgroup.split("\n").find((entry) => entry.startsWith("0::"));
  return line !== undefined && line.slice(3).split("/").includes(slice);
}

/**
 * Refuses unless the process is in `slice`. A reference-host calibration runs only there: its
 * samples carry the slice's CPU weight and quota, as the kernel's and the lanes' work does.
 */
export async function requireSlice(pid: number, slice: string, what: string): Promise<void> {
  const cgroup = await readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => "");
  if (!inSlice(cgroup, slice))
    throw new Error(
      `Refusing to calibrate on a reference host: ${what} (pid ${pid}) is not in ${slice} (${cgroup.trim() || "cgroup unreadable"})`,
    );
}
