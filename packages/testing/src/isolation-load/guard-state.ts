import { chmod, lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { engineGet } from "../isolation/engine.js";
import type { IsolationProfile } from "./environment.js";

export const GUARD_CONTAINER_DRAIN_TIMEOUT_MS = 15_000;
const GUARD_CONTAINER_POLL_MS = 100;

interface ListedContainer {
  Mounts?: { Source?: unknown }[];
}

export interface GuardState {
  profile: IsolationProfile;
  close(): Promise<void>;
}

async function listContainers(
  engineSocket: string,
  timeoutMs: number,
): Promise<unknown[] | undefined> {
  try {
    const result = await engineGet(engineSocket, "/containers/json?all=1", timeoutMs);
    if (result.status !== 200) return undefined;
    const parsed: unknown = JSON.parse(result.body);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A left container for a cleanup refusal: whether it is this run's, and how far its removal got. */
function describeContainer(container: unknown, stateDirectory: string): string {
  const { Id, State, Status } = (container ?? {}) as Record<string, unknown>;
  const owner = isGuardStateContainer(container, stateDirectory) ? "this run's" : "not this run's";
  return `${String(Id).slice(0, 12)} (${owner}, ${String(State)}, ${String(Status)})`;
}

/** Whether a listed Engine container mounts any bind source from this run's guard tree. */
export function isGuardStateContainer(container: unknown, stateDirectory: string): boolean {
  if (typeof container !== "object" || container === null) return false;
  const mounts = (container as ListedContainer).Mounts;
  if (!Array.isArray(mounts)) return false;
  const prefix = stateDirectory.endsWith("/") ? stateDirectory : `${stateDirectory}/`;
  return mounts.some(
    (mount) =>
      typeof mount === "object" &&
      mount !== null &&
      typeof mount.Source === "string" &&
      (mount.Source === stateDirectory || mount.Source.startsWith(prefix)),
  );
}

/**
 * Waits, bounded by `timeoutMs`, for containers bound into this run's guard tree to disappear
 * from the dedicated Engine (for example, Docker AutoRemove or an aborted launch's credential
 * timeout completing after replica teardown). Returns as soon as none remain, or immediately when
 * only foreign containers are present; never removes the guard directory itself.
 */
export async function waitForGuardContainersGone(
  engineSocket: string,
  stateDirectory: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? GUARD_CONTAINER_DRAIN_TIMEOUT_MS);
  const pollMs = Math.max(1, options.pollMs ?? GUARD_CONTAINER_POLL_MS);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    const requestTimeoutMs = Math.max(1, Math.min(5_000, remaining > 0 ? remaining : 5_000));
    const containers = await listContainers(engineSocket, requestTimeoutMs);
    if (containers === undefined) return false;
    if (!containers.some((c) => isGuardStateContainer(c, stateDirectory))) return true;
    const waitMs = deadline - Date.now();
    if (waitMs <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, waitMs)));
  }
}

/**
 * Waits for this run's containers to finish disappearing, then runs `owned.close()` so the
 * directory handle always closes and any remaining container still causes `close()` to refuse
 * and retain guard state.
 */
export async function closeGuardState(
  owned: GuardState,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  try {
    await waitForGuardContainersGone(
      owned.profile.engineSocket,
      owned.profile.stateDirectory,
      options,
    );
  } finally {
    await owned.close();
  }
}

/**
 * A private guard tree per infrastructure lifetime. Keep it inside binds so the
 * strict host preflight still detects interrupted runs. Never sweep sibling owners.
 */
export async function guardState(profile: IsolationProfile): Promise<GuardState> {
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
          throw new Error("Retaining guard state until the dedicated Engine is empty", {
            cause: Array.isArray(containers)
              ? `left: ${containers.map((c) => describeContainer(c, root)).join("; ")}`
              : `listing containers answered ${result.status}`,
          });
        await remove();
      } finally {
        await handle.close();
      }
    },
  };
}
