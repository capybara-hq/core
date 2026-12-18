import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The CPU weight layout of a deployment host (#1519, docker/isolation-host/README.md "CPU
 * weights"): `capybara.slice` at the cgroup root outweighs `system.slice` and the host's other
 * top-level groups; inside it the kernel and its data services outweigh all lanes together. A
 * formal run uses the same layout as production, so the harness (and the replicas it starts) must
 * run in `capybara-kernel.slice`, and the report records the weights it ran under.
 */
export const CPU_WEIGHT_SLICES = {
  "capybara.slice": 1000,
  "capybara.slice/capybara-kernel.slice": 400,
  "capybara.slice/capybara-data.slice": 400,
  "capybara.slice/capybara-lanes.slice": 100,
} as const;

const KERNEL_SLICE = "/capybara.slice/capybara-kernel.slice/";

export interface CgroupPlacement {
  /** This process's cgroup v2 path, e.g. `/capybara.slice/capybara-kernel.slice/run-u1.service`. */
  path: string;
  /**
   * `cpu.weight` of every top-level group (`system.slice`, `user.slice`, cloud agents such as
   * `aegis`) and of the Capybara slices; null where the group has no readable weight.
   */
  weights: Record<string, number | null>;
}

async function readWeight(root: string, group: string): Promise<number | null> {
  const text = await readFile(join(root, group, "cpu.weight"), "utf8").catch(() => undefined);
  const weight = Number(text?.trim());
  return text !== undefined && Number.isInteger(weight) ? weight : null;
}

/**
 * Where this process runs and the CPU weights around it, or undefined off Linux or without a
 * cgroup v2 path. The paths are parameters for tests.
 */
export async function readCgroupPlacement(
  opts: { root?: string; self?: string; platform?: NodeJS.Platform } = {},
): Promise<CgroupPlacement | undefined> {
  if ((opts.platform ?? process.platform) !== "linux") return undefined;
  const root = opts.root ?? "/sys/fs/cgroup";
  const membership = await readFile(opts.self ?? "/proc/self/cgroup", "utf8").catch(() => "");
  const path = membership
    .split("\n")
    .find((line) => line.startsWith("0::/"))
    ?.slice(3);
  if (!path) return undefined;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const groups = [
    ...entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    ...Object.keys(CPU_WEIGHT_SLICES).filter((group) => group.includes("/")),
  ].sort();
  const weights: Record<string, number | null> = {};
  for (const group of groups) weights[group] = await readWeight(root, group);
  return { path, weights };
}

/**
 * Why a formal (`--reference-host`) run must not start under this placement, or undefined: the
 * harness runs below `capybara-kernel.slice` and every Capybara slice has its weight.
 */
export function cgroupPlacementProblem(placement: CgroupPlacement | undefined): string | undefined {
  if (!placement) {
    return "no cgroup v2 path in /proc/self/cgroup: a formal run needs Linux with cgroup v2 and the slices of docker/isolation-host/setup.sh engine";
  }
  if (!placement.path.startsWith(KERNEL_SLICE)) {
    return `the harness runs in the cgroup ${placement.path}, not below ${KERNEL_SLICE}: start it as root with systemd-run --slice=capybara-kernel.slice --uid=<harness user> --pty (packages/testing/src/isolation-load/README.md, "On a deployment host")`;
  }
  for (const [group, want] of Object.entries(CPU_WEIGHT_SLICES)) {
    const weight = placement.weights[group];
    // A slice nothing has joined yet has no cgroup: systemd creates it with the unit's weight.
    if (weight === null || weight === undefined) {
      if (group.endsWith("capybara-kernel.slice") || group === "capybara.slice") {
        return `${group} has no readable cpu.weight: install the slices with docker/isolation-host/setup.sh engine`;
      }
      continue;
    }
    if (weight !== want) {
      return `${group} has cpu.weight ${weight}, expected ${want}: install the slices with docker/isolation-host/setup.sh engine`;
    }
  }
  return undefined;
}
