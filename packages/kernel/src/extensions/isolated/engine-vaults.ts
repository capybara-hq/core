import { lstat, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxAdmission, SandboxClass, SandboxRefusal } from "./engine-admission.js";
import { protectedBind, protectedStage } from "./engine-binds.js";
import {
  CONTAINER_ID,
  EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
  RPC_STAGE_NAME,
  SANDBOX_NAME,
} from "./engine-policy.js";

const RECENT_VAULT_MS = 2 * EXTENSION_ENGINE_REQUEST_TIMEOUT_MS;
const STAGED_ARCHIVE_MAX_AGE_MS = 60 * 60 * 1000;

function unlessMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

/**
 * The bind directories of live sandboxes (`binds/<owner>/<name>`), one per sandbox. Capacity is
 * the node's {@link SandboxAdmission}: a vault is reserved only when a sandbox of its class fits.
 */
export class EngineVaults {
  constructor(
    private readonly stateDirectory: string,
    readonly admission: SandboxAdmission,
  ) {}

  path(owner: string, name: string): string {
    return join(this.stateDirectory, "binds", owner, name);
  }

  reserve(path: string, owner: string, cls: SandboxClass): "held" | SandboxRefusal | "reserved" {
    return this.admission.reserve(path, owner, cls);
  }

  release(path: string): void {
    this.admission.release(path);
  }

  async remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
    this.release(path);
  }

  /**
   * Rebuilds the vaults at startup from the Engine inventory (`engine`: each sandbox name with its
   * class) and removes abandoned ones. A vault without a container is kept, as `standard`, while a
   * create may still be under way.
   */
  async recover(engine: ReadonlyMap<string, SandboxClass>): Promise<void> {
    const root = join(this.stateDirectory, "binds");
    await protectedBind(this.stateDirectory, "directory");
    await protectedBind(root, "directory");
    const staging = join(this.stateDirectory, "stage");
    await protectedStage(staging);
    const now = Date.now();
    const abandoned: string[] = [];
    const ownerDirectories: string[] = [];
    for (const owner of await readdir(root)) {
      if (!CONTAINER_ID.test(owner)) continue;
      const directory = join(root, owner);
      await protectedBind(directory, "directory");
      ownerDirectories.push(directory);
      for (const name of await readdir(directory)) {
        if (!SANDBOX_NAME.test(name)) continue;
        const path = this.path(owner, name);
        const stat = await protectedBind(path, "directory");
        // A name in the inventory or a recent create may still need its bind sources.
        if (engine.has(name) || stat.mtimeMs >= now - RECENT_VAULT_MS)
          this.admission.restore(path, owner, engine.get(name) ?? "standard");
        else abandoned.push(path);
      }
    }
    const expired: string[] = [];
    for (const name of await readdir(staging)) {
      if (RPC_STAGE_NAME.test(name)) {
        const path = join(staging, name);
        const stat = await lstat(path).catch(unlessMissing);
        if (stat?.isSocket() && stat.nlink === 1 && stat.mtimeMs < now - STAGED_ARCHIVE_MAX_AGE_MS)
          await unlink(path).catch(unlessMissing);
        continue;
      }
      if (!name.endsWith(".tgz")) continue;
      const sandbox = name.slice(0, -4);
      if (!SANDBOX_NAME.test(sandbox)) continue;
      const path = join(staging, name);
      const stat = await lstat(path).catch(unlessMissing);
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe staged extension archive");
      if (!engine.has(sandbox) && stat.mtimeMs < now - STAGED_ARCHIVE_MAX_AGE_MS)
        expired.push(path);
    }
    for (const path of abandoned) await this.remove(path);
    for (const directory of ownerDirectories) {
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY") throw error;
      });
    }
    for (const path of expired) await unlink(path).catch(unlessMissing);
  }
}
