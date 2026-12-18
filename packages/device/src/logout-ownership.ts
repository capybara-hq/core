import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { currentBootId } from "./boot-id.js";
import { type OperationRecord, readOperations, updateOperations } from "./operations.js";
import { isAlive, type ProcessLookup, psLookup } from "./pid.js";
import { bootTimeMs, mkdirDurable, takeOver, writePrivate } from "./state.js";

/** Another live process owns the connection: nothing was changed; retry when it is done. */
export class ConnectionBusy extends Error {
  override name = "ConnectionBusy";
  constructor(deviceId: string, what: "mutation" | "runtime") {
    super(
      what === "mutation"
        ? `Another capybara-device command is changing connection ${deviceId}; nothing was changed. Retry when it has finished.`
        : `capybara-device for connection ${deviceId} is still running; nothing was changed. Retry when it has stopped.`,
    );
  }
}

/** This holder's lock was taken over: it stops before writing anything more. */
export class LockLost extends Error {
  override name = "LockLost";
  constructor(lock: string) {
    super(`${lock} was taken over by another capybara-device process; stopping`);
  }
}

export interface OwnershipTarget {
  machineDir: string;
  deviceId: string;
}

/** What a lock file holds: who holds it, in which boot, since when it runs. */
interface Holder {
  pid: number;
  bootId: string | null;
  startedAt: string | null;
  /** Linux: the process's start in clock ticks since boot (`/proc/<pid>/stat`), immune to clock steps. */
  startTicks?: string;
}

/** Linux: a process's start time in ticks since boot (field 22 of `/proc/<pid>/stat`). */
function procStartTicks(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined;
  } catch {
    return undefined;
  }
}

/** How holders are judged (test seams). */
export interface OwnershipChecks {
  kill: typeof process.kill;
  ps: ProcessLookup;
  bootId: () => string | undefined;
  bootTime: () => number;
  sleep: (ms: number) => Promise<void>;
  pid: number;
  startTicks: (pid: number) => string | undefined;
}

const realChecks: OwnershipChecks = {
  kill: process.kill.bind(process),
  ps: psLookup,
  bootId: currentBootId,
  bootTime: bootTimeMs,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  pid: process.pid,
  startTicks: procStartTicks,
};
let checks = realChecks;

/** Replaces how holders are judged (tests only); undefined restores the real checks. */
export function setOwnershipForTest(over: Partial<OwnershipChecks> | undefined): void {
  checks = over === undefined ? realChecks : { ...realChecks, ...over };
}

/** `ps` reports whole seconds: a start this far from the recorded one is another process. */
const START_SLACK_MS = 2000;
const BOOT_MARGIN_MS = 5000;
/** An unparseable lock (its holder crashed between create and write) is stale after this. */
const TORN_LOCK_MS = 10_000;
const RUNTIME_POLL_MS = 50;
export const RUNTIME_WAIT_MS = 5000;

export function lockPath(t: OwnershipTarget, kind: "mutation" | "runtime"): string {
  return join(t.machineDir, "locks", `${t.deviceId}.${kind}`);
}

function readHolder(lock: string): Holder | undefined {
  try {
    const raw = JSON.parse(readFileSync(lock, "utf8")) as Holder;
    return Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the lock's holder is gone: dead, its pid now names another process (a different start
 * time), or it was taken in an earlier boot. Age alone never frees a live holder.
 */
function holderGone(holder: Holder | undefined, mtimeMs: number): boolean {
  if (holder === undefined) return Date.now() - mtimeMs >= TORN_LOCK_MS;
  const boot = checks.bootId();
  const known = holder.bootId !== null && boot !== undefined;
  if (known && holder.bootId !== boot) return true;
  const started = holder.startedAt === null ? Number.NaN : Date.parse(holder.startedAt);
  // the wall clock only decides the boot when no boot id does (it moves when the clock is stepped)
  if (!known && Number.isFinite(started) && started < checks.bootTime() - BOOT_MARGIN_MS)
    return true;
  if (!isAlive(holder.pid, checks.kill)) return true;
  // a reused pid: the kernel's start ticks when both are known, else ps's start time
  const ticks = holder.startTicks === undefined ? undefined : checks.startTicks(holder.pid);
  if (ticks !== undefined) return ticks !== holder.startTicks;
  const now = checks.ps(holder.pid)?.started?.getTime();
  return now !== undefined && Number.isFinite(started) && Math.abs(now - started) > START_SLACK_MS;
}

function selfHolder(): Holder {
  const started = checks.ps(checks.pid)?.started ?? new Date(Date.now() - process.uptime() * 1000);
  const ticks = checks.startTicks(checks.pid);
  return {
    pid: checks.pid,
    bootId: checks.bootId() ?? null,
    startedAt: started.toISOString(),
    ...(ticks !== undefined && { startTicks: ticks }),
  };
}

/** One attempt to take `lock` (taking over a gone holder's); its inode, or undefined when held. */
function tryLock(lock: string): number | undefined {
  mkdirDurable(join(lock, ".."));
  for (let round = 0; round < 3; round++) {
    // created with its content in place: a link either makes the whole file or fails
    const tmp = `${lock}.${checks.pid}.${randomBytes(6).toString("hex")}.new`;
    writePrivate(tmp, JSON.stringify(selfHolder()));
    try {
      linkSync(tmp, lock);
      return statSync(lock).ino;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      rmSync(tmp, { force: true });
    }
    let st: { ino: number; mtimeMs: number };
    try {
      st = statSync(lock);
    } catch {
      continue; // released in between
    }
    if (!holderGone(readHolder(lock), st.mtimeMs)) return undefined;
    takeOver(lock, st);
  }
  return undefined;
}

/** A lock held across awaits: checked before each write, removed only while still ours. */
class HeldLock {
  constructor(
    readonly path: string,
    private readonly ino: number,
  ) {}
  private released = false;
  assertHeld(): void {
    let ino: number | undefined;
    try {
      ino = statSync(this.path).ino;
    } catch {
      ino = undefined;
    }
    if (this.released || ino !== this.ino) throw new LockLost(this.path);
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      if (statSync(this.path).ino === this.ino) rmSync(this.path, { force: true });
    } catch {
      // already gone
    }
  }
}

/** The running program's ownership of a connection: from registration through its last write. */
export interface RuntimeOwner {
  update(change: (r: OperationRecord | undefined) => OperationRecord): OperationRecord;
  release(): void;
}

/** The ownership of a connection's changes: logout, service changes, login writes, start registration. */
export interface LogoutOwner {
  target: OwnershipTarget;
  record(): OperationRecord | undefined;
  update(change: (r: OperationRecord | undefined) => OperationRecord): OperationRecord;
  /** Waits for the runtime lock (default 5 s), then throws {@link ConnectionBusy}. */
  acquireRuntime(waitMs?: number): Promise<RuntimeOwner>;
}

/** A {@link LogoutOwner} the caller releases itself (`start`, `login`). */
export interface MutationHandle extends LogoutOwner {
  release(): void;
}

function runtimeOwner(target: OwnershipTarget, held: HeldLock): RuntimeOwner {
  return {
    update(change) {
      held.assertHeld();
      return updateOperations(target.machineDir, target.deviceId, change);
    },
    release: () => held.release(),
  };
}

/** Takes the connection's mutation lock at once, or throws {@link ConnectionBusy}. */
export async function acquireMutation(target: OwnershipTarget): Promise<MutationHandle> {
  const path = lockPath(target, "mutation");
  const ino = tryLock(path);
  if (ino === undefined) throw new ConnectionBusy(target.deviceId, "mutation");
  const held = new HeldLock(path, ino);
  return {
    target,
    record() {
      const r = readOperations(target.machineDir, target.deviceId);
      return typeof r === "string" ? undefined : r;
    },
    update(change) {
      held.assertHeld();
      return updateOperations(target.machineDir, target.deviceId, change);
    },
    async acquireRuntime(waitMs = RUNTIME_WAIT_MS) {
      const rpath = lockPath(target, "runtime");
      const deadline = Date.now() + waitMs;
      for (;;) {
        held.assertHeld();
        const rino = tryLock(rpath);
        if (rino !== undefined) return runtimeOwner(target, new HeldLock(rpath, rino));
        if (Date.now() >= deadline) throw new ConnectionBusy(target.deviceId, "runtime");
        await checks.sleep(RUNTIME_POLL_MS);
      }
    },
    release: () => held.release(),
  };
}

/** Runs `run` holding the connection's mutation lock across its awaits. */
export async function withLogoutOwner<T>(
  target: OwnershipTarget,
  run: (owner: LogoutOwner) => Promise<T>,
): Promise<T> {
  const owner = await acquireMutation(target);
  try {
    return await run(owner);
  } finally {
    owner.release();
  }
}
