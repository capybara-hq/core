import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/**
 * Why the Engine guard would refuse `dir` as its state directory, or undefined when it fits. The
 * deploy guide's layout, checked the way the guard checks it (`engine-binds.ts`): an existing
 * canonical absolute path holding `stage` and `binds`, all three directories owned by the guard's
 * user (`uid`, the user running the tests: the guard runs as that user) with no group or other
 * write, and `stage` and `binds` on one filesystem.
 */
export async function stateDirectoryProblem(
  dir: string,
  uid: number | undefined = process.getuid?.(),
): Promise<string | undefined> {
  if (!isAbsolute(dir)) return `the guard state directory ${dir} must be an absolute path`;
  if ((await realpath(dir).catch(() => undefined)) !== dir) {
    return `the guard state directory ${dir} must be an existing canonical path (no symlinks)`;
  }
  const devices = new Set<number>();
  for (const [label, path] of [
    ["state directory", dir],
    ["stage directory", join(dir, "stage")],
    ["binds directory", join(dir, "binds")],
  ] as const) {
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory()) return `the guard ${label} ${path} is missing (mkdir it)`;
    if (uid !== undefined && info.uid !== uid) {
      return `the guard ${label} ${path} must be owned by the user running the tests (uid ${uid}, not ${info.uid})`;
    }
    if ((info.mode & 0o022) !== 0) {
      return `the guard ${label} ${path} must not be group or other writable (chmod 755)`;
    }
    if (path !== dir) devices.add(info.dev);
  }
  if (devices.size !== 1) return "the guard stage and binds directories must be on one filesystem";
  return undefined;
}
