import { statfsSync } from "node:fs";

/**
 * Linux: whether a directory can hold the overlay upper and work directories of sandboxed
 * commands (`linux-overlay.ts`). Pure and light, so `login` uses it without loading the sandbox.
 */

/**
 * File systems an overlay upper directory cannot live on: overlayfs itself, network and user
 * space file systems without the extended attributes and features overlayfs needs of its upper
 * layer (by `statfs` type).
 */
const NO_OVERLAY_UPPER: Readonly<Record<number, string>> = Object.freeze({
  2035054128: "overlayfs",
  26985: "NFS",
  1702057286: "FUSE",
  4283649346: "CIFS",
  4266872130: "SMB2",
  16914839: "9p",
  61791: "eCryptfs",
});

/** The file systems named when an overlay mount fails for a reason `statfs` does not show. */
export const NO_OVERLAY_UPPER_NAMES = "overlayfs, NFS, FUSE, CIFS/SMB, 9p or eCryptfs";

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
