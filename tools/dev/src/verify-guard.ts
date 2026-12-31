import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";

export interface LockHolder {
  pid: number;
  cwd: string;
  startedAt: string;
}

export interface VerifyEnvOptions {
  cpuCount?: number;
  load1m?: number;
}

export interface VerifyEnvResult {
  env: NodeJS.ProcessEnv;
  applied: string[];
  cpuCount: number;
  load1m: number;
}

export interface VerifyLockOptions {
  lockPath: string;
  cwd: string;
  pid?: number;
  say?: (line: string) => void;
  pollMs?: number;
  waitTimeoutMs?: number;
  staleGraceMs?: number;
  isPidAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => void;
  now?: () => number;
}

export interface VerifyLockHandle {
  acquired: boolean;
  waited: boolean;
  release: () => void;
}

export function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function defaultWorkersForLoad(cpuCount: number, load1m: number): number {
  const idle = Math.max(1, Math.min(6, Math.floor(cpuCount / 2) || 1));
  const moderate = Math.max(1, Math.min(idle, Math.floor(cpuCount / 4) || 1));
  const busy = Math.min(moderate, 2);
  const ratio = load1m / cpuCount;
  if (ratio >= 0.75) return busy;
  if (ratio >= 0.35) return moderate;
  return idle;
}

/**
 * Applies gentle local defaults for `CAPYBARA_TEST_WORKERS` and `GOMAXPROCS` when neither CI nor
 * the caller set them, so concurrent agent sessions on one machine do not starve each other.
 */
export function resolveVerifyEnv(
  env: NodeJS.ProcessEnv,
  opts: VerifyEnvOptions = {},
): VerifyEnvResult {
  const cpuCount = Math.max(1, Math.floor(opts.cpuCount ?? availableParallelism()));
  const load1m = Math.max(0, opts.load1m ?? loadavg()[0] ?? 0);
  if (isTruthyEnv(env.CI)) {
    return { env, applied: [], cpuCount, load1m };
  }

  const hasWorkers = Boolean(env.CAPYBARA_TEST_WORKERS?.trim());
  const hasGomaxprocs = Boolean(env.GOMAXPROCS?.trim());
  if (hasWorkers && hasGomaxprocs) {
    return { env, applied: [], cpuCount, load1m };
  }

  const workers = defaultWorkersForLoad(cpuCount, load1m);
  const next: NodeJS.ProcessEnv = { ...env };
  const applied: string[] = [];

  if (!hasWorkers) {
    next.CAPYBARA_TEST_WORKERS = String(workers);
    applied.push(`CAPYBARA_TEST_WORKERS=${workers}`);
  }
  if (!hasGomaxprocs) {
    const goProcs = Math.max(1, Math.min(4, workers));
    next.GOMAXPROCS = String(goProcs);
    applied.push(`GOMAXPROCS=${goProcs}`);
  }

  return { env: next, applied, cpuCount, load1m };
}

/** Resolves a lock file shared across every git worktree of the same repository. */
export function resolveVerifyLockPath(root: string, env?: NodeJS.ProcessEnv): string {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  const commonDir = r.status === 0 ? r.stdout.trim() : "";
  if (commonDir) return join(commonDir, "capybara-verify.lock");
  return join(root, ".capybara-verify.lock");
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function defaultSleep(ms: number): void {
  if (ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function readLockHolder(lockPath: string): LockHolder | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockHolder>;
    if (typeof parsed.pid === "number" && typeof parsed.cwd === "string") {
      return {
        pid: parsed.pid,
        cwd: parsed.cwd,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isLockStale(
  lockPath: string,
  holder: LockHolder | null,
  isPidAlive: (pid: number) => boolean,
  nowMs: number,
  staleGraceMs: number,
): boolean {
  if (holder !== null) return !isPidAlive(holder.pid);
  try {
    const st = statSync(lockPath);
    return nowMs - st.mtimeMs >= staleGraceMs;
  } catch {
    return false;
  }
}

function tryUnlink(lockPath: string): boolean {
  try {
    unlinkSync(lockPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function tryCreateLock(lockPath: string, payload: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, payload, "utf8");
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Removes a stale lock. Only one process reclaims at a time, and it judges the lock again once it
 * is alone: the lock seen before may since have been reclaimed and taken by another process.
 */
function reclaimStaleLock(
  lockPath: string,
  isStale: () => boolean,
  nowMs: number,
  staleGraceMs: number,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  if (!tryCreateLock(reclaimPath, "")) {
    // Held for an instant only; an old one was left by a process that died while reclaiming.
    if (isLockStale(reclaimPath, null, () => false, nowMs, staleGraceMs)) tryUnlink(reclaimPath);
    return false;
  }
  try {
    return isStale() && tryUnlink(lockPath);
  } finally {
    tryUnlink(reclaimPath);
  }
}

function formatHolderDetail(holder: LockHolder | null): string {
  if (holder === null) return "another pnpm verify";
  return `another pnpm verify (pid ${holder.pid} in ${holder.cwd})`;
}

/**
 * Acquires a cooperative cross-worktree lock so heavy local `pnpm verify` runs serialize on one
 * machine. Stale locks from dead processes are automatically reclaimed, so there is no signal
 * handler: one would never run while a step blocks in `spawnSync`, and it would turn off the
 * default that ends the process on Ctrl-C.
 */
export function acquireVerifyLock(opts: VerifyLockOptions): VerifyLockHandle {
  const pid = opts.pid ?? process.pid;
  const pollMs = opts.pollMs ?? 500;
  const waitTimeoutMs = opts.waitTimeoutMs ?? 10 * 60 * 1000;
  const staleGraceMs = opts.staleGraceMs ?? 2000;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const say = opts.say ?? (() => {});

  const payload = JSON.stringify({
    pid,
    cwd: opts.cwd,
    startedAt: new Date(now()).toISOString(),
  } satisfies LockHolder);

  const startedWait = now();
  let waited = false;
  let announced = false;

  while (true) {
    if (tryCreateLock(opts.lockPath, payload)) {
      return createLockHandle(opts.lockPath, pid, waited);
    }

    const holder = readLockHolder(opts.lockPath);
    const isStale = () =>
      isLockStale(opts.lockPath, readLockHolder(opts.lockPath), isPidAlive, now(), staleGraceMs);
    if (isStale() && reclaimStaleLock(opts.lockPath, isStale, now(), staleGraceMs)) continue;

    if (now() - startedWait >= waitTimeoutMs) {
      say(
        `[verify] lock wait timed out after ${Math.round(waitTimeoutMs / 1000)}s ` +
          `(held by ${formatHolderDetail(holder)}); continuing without lock`,
      );
      return { acquired: false, waited, release: () => {} };
    }

    waited = true;
    if (!announced) {
      announced = true;
      say(`[verify] waiting for ${formatHolderDetail(holder)}; pass --no-lock to bypass`);
    }
    sleep(pollMs);
  }
}

function createLockHandle(lockPath: string, pid: number, waited: boolean): VerifyLockHandle {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = readLockHolder(lockPath);
    if (current !== null && current.pid === pid) {
      tryUnlink(lockPath);
    }
  };
  return { acquired: true, waited, release };
}
