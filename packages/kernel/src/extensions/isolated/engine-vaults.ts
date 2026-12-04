import { lstat, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { protectedBind, protectedStage } from "./engine-binds.js";
import { CONTAINER_ID, SANDBOX_NAME } from "./engine-policy.js";

const STAGED_ARCHIVE_MAX_AGE_MS = 60 * 60 * 1000;
export const MAX_ENGINE_VAULTS = 256;

function unlessMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

export class EngineVaults {
  private readonly held = new Set<string>();

  constructor(
    private readonly stateDirectory: string,
    private readonly limit: number,
  ) {}

  path(owner: string, name: string): string {
    return join(this.stateDirectory, "binds", owner, name);
  }

  reserve(path: string): boolean {
    if (this.held.size >= this.limit || this.held.has(path)) return false;
    this.held.add(path);
    return true;
  }

  async releaseUnused(path: string): Promise<void> {
    if (!(await lstat(path).catch(unlessMissing))) this.held.delete(path);
  }

  async remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
    this.held.delete(path);
  }

  async recover(engineNames: ReadonlySet<string>): Promise<void> {
    const root = join(this.stateDirectory, "binds");
    await protectedBind(this.stateDirectory, "directory");
    await protectedBind(root, "directory");
    const staging = join(this.stateDirectory, "stage");
    await protectedStage(staging);
    for (const owner of await readdir(root)) {
      if (!CONTAINER_ID.test(owner)) continue;
      const directory = join(root, owner);
      await protectedBind(directory, "directory");
      for (const name of await readdir(directory)) {
        if (!SANDBOX_NAME.test(name)) continue;
        const path = this.path(owner, name);
        await protectedBind(path, "directory");
        // A matching name with uncertain ownership must keep its bind sources.
        if (engineNames.has(name)) this.held.add(path);
        else await this.remove(path);
      }
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY") throw error;
      });
    }
    const cutoff = Date.now() - STAGED_ARCHIVE_MAX_AGE_MS;
    for (const name of await readdir(staging)) {
      if (!name.endsWith(".tgz")) continue;
      const sandbox = name.slice(0, -4);
      if (!SANDBOX_NAME.test(sandbox) || engineNames.has(sandbox)) continue;
      const path = join(staging, name);
      const stat = await lstat(path).catch(unlessMissing);
      if (stat?.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff) {
        await unlink(path).catch(unlessMissing);
      }
    }
  }
}
