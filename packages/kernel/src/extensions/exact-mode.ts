import { chmod, mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/*
 * Files and directories staged for a container that runs as another uid get their mode set
 * explicitly: the mode passed to mkdir / open is reduced by the process umask, and a hardened host
 * (umask 077) would otherwise leave them unreadable to that uid.
 */

/**
 * Creates a directory and sets `mode` on it. With `recursive`, it sets `mode` only on the
 * directories this call created; existing ancestors keep theirs.
 */
export async function mkdirExact(
  path: string,
  mode: number,
  options: { recursive?: boolean } = {},
): Promise<void> {
  const target = resolve(path);
  if (!options.recursive) {
    await mkdir(target, { mode });
    await chmod(target, mode);
    return;
  }
  const first = await mkdir(target, { recursive: true, mode });
  if (first === undefined) return;
  const top = resolve(first);
  for (let directory = target; ; directory = dirname(directory)) {
    await chmod(directory, mode);
    if (directory === top || dirname(directory) === directory) return;
  }
}

/** Creates a new file (`wx`), sets `mode` on its descriptor, then writes `data`. */
export async function writeFileExact(
  path: string,
  data: string | Uint8Array,
  mode: number,
): Promise<void> {
  const file = await open(path, "wx", mode);
  try {
    await file.chmod(mode);
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}
