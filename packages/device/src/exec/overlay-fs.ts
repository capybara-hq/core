import { statfsSync } from "node:fs";

/**
 * Linux: whether a directory can hold the overlay upper and work directories of sandboxed
 * commands (`linux-overlay.ts`). Pure and light, so `login` uses it without loading the sandbox.
 */

/** File systems an overlay upper directory cannot live on (overlayfs itself, NFS). */
const NO_OVERLAY_UPPER: Readonly<Record<number, string>> = Object.freeze({
  2035054128: "overlayfs",
  26985: "NFS",
});

/**
 * Why `dir` cannot hold the overlays of sandboxed commands, or undefined. Inside a container the
 * root file system is usually overlayfs, and so is the home directory unless a volume or a bind
 * mount holds it. Nothing moves `~/.capybara/device` but the home directory, so the fix named is a
 * volume or bind mount at `~/.capybara`.
 */
export function overlayUpperProblem(
  dir: string,
  statfs: (path: string) => { type: number } = statfsSync,
): string | undefined {
  let type: number;
  try {
    type = statfs(dir).type;
  } catch {
    return undefined;
  }
  const name = NO_OVERLAY_UPPER[type];
  if (!name) return undefined;
  return (
    `${dir} is on ${name}, which cannot hold the overlay each sandboxed command writes into ` +
    `(an overlay's upper directory cannot be on ${name}; inside a container the root file system ` +
    "usually is overlayfs). Put ~/.capybara on a local disk file system such as ext4, xfs or " +
    "btrfs: mount a volume or bind mount at ~/.capybara (for a container, for example " +
    "`-v capybara:/home/<user>/.capybara`), then log in again"
  );
}
