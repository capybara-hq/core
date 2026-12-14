import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { engineGet } from "../isolation/engine.js";
import type { IsolationProfile } from "./environment.js";

/**
 * A private guard tree per infrastructure lifetime. Keep it inside binds so the
 * strict host preflight still detects interrupted runs. Never sweep sibling owners.
 */
export async function guardState(profile: IsolationProfile) {
  const root = await mkdtemp(join(profile.stateDirectory, "binds", "r"));
  // Keep the inode pinned even if the directory is unlinked and its path reused.
  const handle = await open(root, "r");
  const remove = async () => {
    const expected = await handle.stat({ bigint: true });
    const actual = await lstat(root, { bigint: true });
    if (
      !actual.isDirectory() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      (await realpath(root)) !== root
    )
      throw new Error("Guard state identity changed");
    await rm(root, { recursive: true });
  };
  try {
    // The dedicated Engine's remapped user must be able to traverse the bind sources.
    await chmod(root, 0o755);
    for (const name of ["stage", "binds"]) await mkdir(join(root, name), { mode: 0o755 });
  } catch (error) {
    await remove().finally(() => handle.close());
    throw error;
  }

  return {
    profile: { ...profile, stateDirectory: root },
    async close() {
      try {
        const result = await engineGet(profile.engineSocket, "/containers/json?all=1");
        const containers: unknown = result.status === 200 && JSON.parse(result.body);
        if (!Array.isArray(containers) || containers.length)
          throw new Error("Retaining guard state until the dedicated Engine is empty");
        await remove();
      } finally {
        await handle.close();
      }
    },
  };
}
